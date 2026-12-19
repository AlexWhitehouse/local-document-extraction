import { z } from "zod";

export const address = z.ipv4().refine((ip) => {
  const [first, second] = ip.split(".").map(Number);

  return ip === "127.0.0.1" || (first === 100 && second >= 64 && second <= 127);
}, "Use loopback or a Tailscale IPv4 address");

const origin = z.url().refine((s) => {
  const url = new URL(s);

  return s === url.origin && url.protocol === "http:" && address.safeParse(url.hostname).success;
});

const count = z.int().min(1).max(64);

const delay = z.int().min(0).max(1000);

const permits = z.int().min(1).max(256);

const modelSlots = z.int().min(1).max(4096);

/** How a loader without a balancer spreads uploads across the apps. */
const routing = z.enum(["round-robin", "least-outstanding"]);

/** A file name in providerProfiles/, so an agent never reads an arbitrary path. */
const profileName = z.string().regex(/^[a-z0-9-]{1,64}$/);

export const topology = z
  .strictObject({
    services: address,
    gateway: address,
    apps: z.array(address).min(1).max(64),
    loaders: z.array(address).min(1).max(64),
    balancer: origin.optional(),
    routing: routing.default("round-robin"),
    documents: z.int().min(1).max(100000).default(64),
    submitters: count.default(4),
    workers: permits.default(4),
    modelConcurrency: modelSlots.default(512),
    gatewayProfile: profileName.default("default"),
    extraRttMs: z.array(delay).min(1).default([0]),
  })
  .refine((t) => new Set(t.loaders).size === t.loaders.length && t.documents >= t.loaders.length);

const port = z.int().min(1).max(65535);

const service = z.object({
  host: address,
  postgres: port,
  s3: port,
  key: z.string().length(64),
  url: z.string(),
  bucket: z.string(),
  region: z.string(),
  access: z.string(),
  secret: z.string(),
  prefix: z.string(),
  auth: z.string(),
  model: z.string(),
});

export const command = z.discriminatedUnion("op", [
  z.object({ op: z.literal("app"), id: z.uuid(), service, workers: permits, modelConcurrency: modelSlots, extraRttMs: delay, port }),
  z.object({ op: z.literal("gateway"), profile: profileName }),
  z.object({
    op: z.literal("load"),
    targets: z.array(origin).min(1),
    routing,
    apiKey: z.string(),
    templateId: z.string(),
    documents: z.int().min(1).max(100000),
    submitters: count,
    offset: z.int().nonnegative(),
  }),
  z.object({ op: z.literal("sample") }),
  z.object({ op: z.literal("stop") }),
]);

export type Command = z.infer<typeof command>;

export const envelope = z.object({ run: z.uuid(), command });

export function token() {
  const value = process.env.MULTI_MACHINE_TOKEN;

  if (!value || !/^[0-9a-f]{64}$/.test(value)) throw new Error("Set MULTI_MACHINE_TOKEN to 32 random bytes in hex");

  return value;
}

/**
 * Round-robin gives upload i to target i. Least-outstanding gives it to the
 * target with the fewest uploads this loader has in flight, starting the tie
 * break at target i, like a least-outstanding-requests balancer.
 */
export function targetPicker(targets: readonly string[], strategy: z.infer<typeof routing>) {
  const outstanding = targets.map(() => 0);

  return (index: number) => {
    let chosen = index % targets.length;

    if (strategy === "least-outstanding") {
      for (let step = 1; step < targets.length; step++) {
        const candidate = (index + step) % targets.length;

        if (outstanding[candidate] < outstanding[chosen]) chosen = candidate;
      }
    }

    outstanding[chosen] += 1;

    return {
      target: targets[chosen],
      release: () => {
        outstanding[chosen] -= 1;
      },
    };
  };
}

export const admission = z.object({ target: origin, status: z.int(), ms: z.number(), rejected: z.int().nonnegative() });

export const sample = z.object({
  at: z.number(),
  cpuPercent: z.number(),
  rssMiB: z.number(),
  probes: z.array(z.object({ id: z.uuid(), dbMs: z.number(), s3Ms: z.number() })),
});

export function percentiles(values: number[]): (number | null)[] {
  const sorted = values.slice().sort((a, b) => a - b);

  return [50, 95, 99].map((p) => sorted[Math.ceil((sorted.length * p) / 100) - 1] ?? null);
}

// Lease retries can move a job to a different node. Count the completion only once.
export function leaseOwners(claims: { node: string; ids: string[] }[]) {
  const owners = new Map<string, string>();
  let repeats = 0;

  for (const claim of claims) {
    for (const id of claim.ids) {
      if (owners.has(id)) repeats++;
      owners.set(id, claim.node);
    }
  }

  return { owners, repeats };
}

export const basePort = z.coerce
  .number()
  .int()
  .min(1024)
  .max(65448)
  .parse(process.env.MULTI_MACHINE_PORT ?? 9876);
