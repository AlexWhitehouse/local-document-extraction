import { SOURCE_CACHE_DIRECTORY } from "./sourceScratchCache";
import { readdir, stat, statfs } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { join } from "node:path";

import type { LocalExtractionQueueSnapshot } from "./localExtractionQueue";
import type { LocalMemoryPressureLevel } from "./localMemoryPressure";
import { measureWorkspaceProductDatabaseStorage } from "./localWorkspaceProductDatabaseFiles";

type GatewayOutcome = "failed" | "success" | "throttled" | "timeout";

type LocalResourceControllerSnapshot = {
  adaptive: boolean;
  completedJobs: number;
  completedJobsPerSecond: number;
  cpuRatio: number;
  disk: {
    availableBytes: number | null;
    reserveBytes: number;
    sourceBytes: number;
    sqliteBytes: number;
    walBytes: number;
  };
  eventLoopLagMs: number;
  gateway: Record<GatewayOutcome, number>;
  limits: {
    cpuRatio: number;
    memoryRatio: number;
  };
  memory: {
    externalBytes: number;
    heapUsedBytes: number;
    ratio: number;
    rssBytes: number;
    reservedForServicesBytes: number;
    totalBytes: number;
  };
  memoryPressure: {
    activeLevel: LocalMemoryPressureLevel | null;
    evictedIdleStores: number;
    healthySamples: number;
    lastLevel: LocalMemoryPressureLevel | null;
    permitAfter: number | null;
    permitBefore: number | null;
    policyReason: string | null;
    recoveredAt: string | null;
    recoveryDurationMs: number | null;
    signaledAt: string | null;
  };
  permits: {
    current: number;
    initial: number;
    maximum: number;
    lastChangeReason: string | null;
  };
  serviceCpuRatio: number;
  sampledAt: string;
};

export function createLocalResourceController({
  adaptive = true,
  cpuLimitRatio = 0.85,
  diskReserveBytes = 1024 * 1024 * 1024,
  evictIdleStores = () => 0,
  getQueueSnapshot,
  initialPermits = 16,
  maximumPermits = 32,
  memoryLimitRatio = 0.8,
  memoryPressureLargeSubmissionBytes = 4 * 1024 * 1024,
  now = Date.now,
  sampleIntervalMs = 5_000,
  setPermits,
  serviceResources = { initial: { memoryBytes: 0, cpuCores: 0 }, sample: async () => ({ memoryBytes: 0, cpuCores: 0 }) },
  onServiceMemoryChanged = () => {},
  sourceInventoryIntervalMs = 15 * 60_000,
  stateDirectory,
  totalMemoryBytes = totalmem(),
}: {
  adaptive?: boolean;
  cpuLimitRatio?: number;
  diskReserveBytes?: number;
  evictIdleStores?: () => number;
  getQueueSnapshot: () => LocalExtractionQueueSnapshot;
  initialPermits?: number;
  maximumPermits?: number;
  memoryLimitRatio?: number;
  memoryPressureLargeSubmissionBytes?: number;
  now?: () => number;
  sampleIntervalMs?: number;
  setPermits: (permits: number) => void;
  serviceResources?: {
    initial: { memoryBytes: number; cpuCores: number };
    sample: () => Promise<{ memoryBytes: number; cpuCores: number }>;
  };
  onServiceMemoryChanged?: (memoryBytes: number) => void;
  /**
   * How often the diagnostic Source byte total walks the Source tree. The Go processor and
   * several Bun paths write and remove Sources, so the total is sampled rather than tracked.
   */
  sourceInventoryIntervalMs?: number;
  stateDirectory: string;
  totalMemoryBytes?: number;
}) {
  const cores = Math.max(1, cpus().length);
  const normalizedInitialPermits = positiveInteger(initialPermits, 16);

  const normalizedMaximumPermits = Math.max(
    normalizedInitialPermits,
    positiveInteger(maximumPermits, normalizedInitialPermits),
  );

  const normalizedSampleIntervalMs = positiveInteger(sampleIntervalMs, 5_000);

  const normalizedLargeSubmissionBytes = positiveInteger(memoryPressureLargeSubmissionBytes, 4 * 1024 * 1024);

  let currentPermits = normalizedInitialPermits;
  let timer: ReturnType<typeof setInterval> | null = null;
  let sampling: Promise<void> | null = null;
  let expectedSampleAt = now() + normalizedSampleIntervalMs;
  let previousCpu = process.cpuUsage();
  let previousCpuSampleAt = now();
  let healthySamples = 0;
  let memoryPressureRecoveryPermits = currentPermits;
  let memoryPressureSignaledAtMs: number | null = null;
  let storageSampledAt = Number.NEGATIVE_INFINITY;
  let sourceInventoryAt = Number.NEGATIVE_INFINITY;
  const normalizedSourceInventoryIntervalMs = positiveInteger(sourceInventoryIntervalMs, 15 * 60_000);
  let capacitySampledAt = Number.NEGATIVE_INFINITY;
  let capacitySampling: Promise<void> | null = null;
  let completedJobs = 0;
  const completedAt: number[] = [];
  const gateway = { failed: 0, success: 0, throttled: 0, timeout: 0 };
  let gatewayWindow = { ...gateway };

  const readMemory = (serviceMemoryBytes: number) => {
    const usage = process.memoryUsage();

    return {
      externalBytes: usage.external,
      heapUsedBytes: usage.heapUsed,
      ratio: (usage.rss + serviceMemoryBytes) / totalMemoryBytes,
      reservedForServicesBytes: serviceMemoryBytes,
      rssBytes: usage.rss,
      totalBytes: totalMemoryBytes,
    };
  };

  const state: LocalResourceControllerSnapshot = {
    adaptive,
    completedJobs: 0,
    completedJobsPerSecond: 0,
    cpuRatio: 0,
    disk: {
      availableBytes: null,
      reserveBytes: Math.max(0, Math.trunc(diskReserveBytes)),
      sourceBytes: 0,
      sqliteBytes: 0,
      walBytes: 0,
    },
    eventLoopLagMs: 0,
    gateway,
    limits: { cpuRatio: cpuLimitRatio, memoryRatio: memoryLimitRatio },
    memory: readMemory(serviceResources.initial.memoryBytes),
    serviceCpuRatio: serviceResources.initial.cpuCores / cores,
    memoryPressure: {
      activeLevel: null,
      evictedIdleStores: 0,
      healthySamples: 0,
      lastLevel: null,
      permitAfter: null,
      permitBefore: null,
      policyReason: null,
      recoveredAt: null,
      recoveryDurationMs: null,
      signaledAt: null,
    },
    permits: {
      current: currentPermits,
      initial: normalizedInitialPermits,
      maximum: normalizedMaximumPermits,
      lastChangeReason: null,
    },
    sampledAt: new Date().toISOString(),
  };

  const updatePermits = (next: number, reason: string) => {
    const normalized = Math.max(0, Math.min(normalizedMaximumPermits, Math.trunc(next)));

    if (normalized === currentPermits) return;
    currentPermits = normalized;
    state.permits.current = normalized;
    state.permits.lastChangeReason = reason;
    setPermits(normalized);
  };

  const sample = async () => {
    const sampledAt = now();
    const elapsedMicros = Math.max(1, (sampledAt - previousCpuSampleAt) * 1_000);
    const cpu = process.cpuUsage(previousCpu);
    previousCpu = process.cpuUsage();
    previousCpuSampleAt = sampledAt;
    const services = await serviceResources.sample();
    state.serviceCpuRatio = Math.min(1, services.cpuCores / cores);
    state.cpuRatio = Math.min(1, (cpu.user + cpu.system) / elapsedMicros / cores + state.serviceCpuRatio);
    state.eventLoopLagMs = Math.max(0, sampledAt - expectedSampleAt);
    expectedSampleAt = sampledAt + normalizedSampleIntervalMs;

    if (state.memory.reservedForServicesBytes !== services.memoryBytes) onServiceMemoryChanged(services.memoryBytes);
    state.memory = readMemory(services.memoryBytes);

    while (completedAt[0] !== undefined && completedAt[0] < sampledAt - 60_000) completedAt.shift();
    state.completedJobs = completedJobs;
    state.completedJobsPerSecond = completedAt.length / 60;
    state.sampledAt = new Date(sampledAt).toISOString();

    if (sampledAt - storageSampledAt >= 60_000) {
      await refreshStorageSample();
    }

    const hardPressure = state.memory.ratio >= memoryLimitRatio || state.eventLoopLagMs >= 250;
    const resumePressure = state.memory.ratio < memoryLimitRatio * 0.9 && state.eventLoopLagMs < 100;

    if (state.memoryPressure.activeLevel) {
      if (hardPressure || !resumePressure) {
        state.memoryPressure.healthySamples = 0;

        if (hardPressure) {
          updatePermits(0, state.memory.ratio >= memoryLimitRatio ? "memory_limit" : "event_loop_limit");
        }
      } else {
        state.memoryPressure.healthySamples += 1;

        if (state.memoryPressure.healthySamples >= 3) {
          state.memoryPressure.activeLevel = null;
          state.memoryPressure.recoveredAt = new Date(sampledAt).toISOString();
          state.memoryPressure.recoveryDurationMs =
            memoryPressureSignaledAtMs === null ? null : Math.max(0, sampledAt - memoryPressureSignaledAtMs);
          updatePermits(memoryPressureRecoveryPermits, "os_memory_pressure_recovered");
        }
      }
    } else if (hardPressure) {
      healthySamples = 0;
      updatePermits(0, state.memory.ratio >= memoryLimitRatio ? "memory_limit" : "event_loop_limit");
    } else if (currentPermits === 0 && resumePressure) {
      updatePermits(normalizedInitialPermits, "resource_pressure_recovered");
    } else if (adaptive) {
      if (gatewayWindow.throttled > 0) {
        healthySamples = 0;
        updatePermits(Math.max(1, Math.floor(currentPermits * 0.7)), "gateway_throttled");
      } else if (gatewayWindow.timeout > 0) {
        healthySamples = 0;
        updatePermits(Math.max(1, currentPermits - 1), "gateway_timeout");
      } else if (state.cpuRatio >= cpuLimitRatio) {
        healthySamples = 0;
        updatePermits(Math.max(1, Math.floor(currentPermits * 0.8)), "cpu_limit");
      } else {
        const queue = getQueueSnapshot();
        const saturated = queue.pending + queue.deferred > 0 && queue.active >= currentPermits;

        const hasHeadroom =
          state.cpuRatio < cpuLimitRatio * 0.88 &&
          state.memory.ratio < memoryLimitRatio * 0.9 &&
          state.eventLoopLagMs < 50;

        healthySamples = saturated && hasHeadroom ? healthySamples + 1 : 0;

        if (healthySamples >= 3 && currentPermits < normalizedMaximumPermits) {
          healthySamples = 0;
          updatePermits(currentPermits + 1, "sustained_resource_headroom");
        }
      }
    }

    gatewayWindow = { failed: 0, success: 0, throttled: 0, timeout: 0 };
  };

  const sampleNow = () => {
    if (sampling) return sampling;
    sampling = sample().finally(() => {
      sampling = null;
    });

    return sampling;
  };

  // Admission needs free disk space, not an inventory of historical Sources.
  // Share an in-flight sample so simultaneous uploads see the same fresh value.
  const refreshDiskCapacity = () => {
    if (capacitySampling) return capacitySampling;
    capacitySampling = (async () => {
      const fileSystem = await statfs(stateDirectory).catch(() => null);

      if (fileSystem) state.disk.availableBytes = Number(fileSystem.bavail) * Number(fileSystem.bsize);
      capacitySampledAt = now();
    })().finally(() => {
      capacitySampling = null;
    });

    return capacitySampling;
  };

  // Database files are one flat directory and cheap to stat every minute. The Source tree grows
  // with retained history, so its diagnostic total is walked far less often.
  const refreshStorageSample = async () => {
    await refreshDiskCapacity();
    const startedAt = now();
    const inventorySources = startedAt - sourceInventoryAt >= normalizedSourceInventoryIntervalMs;

    const [sourceBytes, databaseBytes] = await Promise.all([
      inventorySources ? directoryBytes(join(stateDirectory, SOURCE_CACHE_DIRECTORY)) : null,
      measureWorkspaceProductDatabaseStorage(stateDirectory),
    ]);

    if (sourceBytes !== null) {
      state.disk.sourceBytes = sourceBytes;
      sourceInventoryAt = startedAt;
    }

    state.disk.sqliteBytes = databaseBytes.sqliteBytes;
    state.disk.walBytes = databaseBytes.walBytes;
    storageSampledAt = now();
  };

  return {
    canReserveSubmission: async ({ requestBytes, reservedBytes }: { requestBytes: number; reservedBytes: number }) => {
      const pressureLevel = state.memoryPressure.activeLevel;

      if (pressureLevel === "critical") return false;

      if (pressureLevel === "warning" && requestBytes >= normalizedLargeSubmissionBytes) return false;

      if (capacitySampling || now() - capacitySampledAt >= 2_000) await refreshDiskCapacity();
      const usage = process.memoryUsage();

      const withinMemory =
        usage.rss + state.memory.reservedForServicesBytes + Math.max(0, requestBytes) < totalMemoryBytes * memoryLimitRatio;

      const availableBytes = state.disk.availableBytes;

      const withinDisk =
        availableBytes === null ||
        availableBytes - Math.max(0, reservedBytes) - Math.max(0, requestBytes) >= state.disk.reserveBytes;

      return withinMemory && withinDisk;
    },
    recordCompletedJob: () => {
      completedJobs += 1;
      completedAt.push(now());
    },
    recordGatewayOutcome: (outcome: GatewayOutcome) => {
      gateway[outcome] += 1;
      gatewayWindow[outcome] += 1;
    },
    handleMemoryPressure: async (level: LocalMemoryPressureLevel) => {
      const signaledAt = now();

      if (!state.memoryPressure.activeLevel) {
        memoryPressureRecoveryPermits = currentPermits;
      }

      const effectiveLevel =
        state.memoryPressure.activeLevel === "critical" || level === "critical" ? "critical" : "warning";

      const permitBefore = currentPermits;
      const policyReason = `os_memory_pressure_${effectiveLevel}`;
      const evicted = effectiveLevel === "critical" ? evictIdleStores() : 0;
      memoryPressureSignaledAtMs = signaledAt;
      state.memoryPressure = {
        activeLevel: effectiveLevel,
        evictedIdleStores: evicted,
        healthySamples: 0,
        lastLevel: effectiveLevel,
        permitAfter: permitBefore,
        permitBefore,
        policyReason,
        recoveredAt: null,
        recoveryDurationMs: null,
        signaledAt: new Date(signaledAt).toISOString(),
      };
      updatePermits(effectiveLevel === "critical" ? 0 : Math.max(1, Math.floor(currentPermits / 2)), policyReason);
      state.memoryPressure.permitAfter = currentPermits;
      await sampleNow();
    },
    sampleNow,
    snapshot: (): LocalResourceControllerSnapshot => structuredClone(state),
    start: () => {
      if (timer) return;
      expectedSampleAt = now() + normalizedSampleIntervalMs;
      void sampleNow();
      timer = setInterval(() => void sampleNow(), normalizedSampleIntervalMs);
    },
    stop: () => {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
  };
}

async function directoryBytes(root: string): Promise<number> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  let bytes = 0;

  for (const entry of entries) {
    const path = join(root, entry.name);

    if (entry.isDirectory()) {
      bytes += await directoryBytes(path);
    } else if (entry.isFile()) {
      bytes += (await stat(path).catch(() => null))?.size ?? 0;
    }
  }

  return bytes;
}

function positiveInteger(value: number, fallback: number): number {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
