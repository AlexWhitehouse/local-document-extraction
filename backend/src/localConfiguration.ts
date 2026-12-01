import { existsSync, readFileSync } from "node:fs";
import { isJsonObject, isString, parseJson } from "../../shared/json";
import { DEFAULT_MAX_SOURCE_FILE_BYTES } from "../../shared/sourceFileTypes";
import { dirname, resolve } from "node:path";
import { homedir, tmpdir, totalmem, cpus } from "node:os";
import { isIP } from "node:net";
import type { InstallationReleaseTarget } from "./installationRelease";
import { detectedMachineAddress, isMachineAddress } from "./machineAddresses";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { validateMcpConfiguration } from "./mcp/configuration";
import { isLoopbackDataService, parsePostgresUrl, requireVerifiedPostgresTransport } from "./postgresConnection";
import { servicesCaFile } from "./managedServiceTrustPath";
import { LOCAL_MULTIPART_ENVELOPE_ALLOWANCE_BYTES, localDocumentRequestBodyLimit } from "./localDocumentBodyLimit";

export const DEFAULT_MODEL_GATEWAY_REQUEST_TIMEOUT_MS = 300_000;

type Environment = Record<string, string | undefined>;

function configurationBoolean(environment: Environment, name: string, fallback: boolean) {
  const value = environment[name]?.trim().toLowerCase();

  if (!value) return fallback;

  if (["true", "1", "yes", "on"].includes(value)) return true;

  if (["false", "0", "no", "off"].includes(value)) return false;
  throw new Error(`${name} must be true or false.`);
}

export function machineConfigurationEnvironment(): Environment {
  return process.env;
}

function configurationSecret(environment: Environment, name: string) {
  const value = environment[name]?.trim() || undefined;

  if (value && /[\r\n\0]/.test(value)) throw new Error(`${name} must not contain control characters.`);

  return value;
}

export function readPostgresConfiguration(environment = machineConfigurationEnvironment()) {
  const value = configurationSecret(environment, "DOCUMENT_EXTRACTION_POSTGRES_URL");
  const postgresUrl = value ? parsePostgresUrl(value) : undefined;
  const authSecret = configurationSecret(environment, "BETTER_AUTH_SECRET");

  if (postgresUrl) requireVerifiedPostgresTransport(postgresUrl, allowInsecureDataServices(environment));

  if (authSecret && authSecret.length < 32) throw new Error("BETTER_AUTH_SECRET must contain at least 32 characters.");

  return { postgresUrl, authSecret };
}

function allowInsecureDataServices(environment: Environment) {
  return configurationBoolean(environment, "DOCUMENT_EXTRACTION_ALLOW_INSECURE_DATA_SERVICES", false);
}

export function assertS3EndpointTransport(endpoint: string, allowInsecure = allowInsecureDataServices(machineConfigurationEnvironment())) {
  const url = new URL(endpoint);

  if (url.protocol === "http:" && !isLoopbackDataService(url.hostname) && !allowInsecure) {
    throw new Error("Remote S3 requires HTTPS. For an insecure service, explicitly set DOCUMENT_EXTRACTION_ALLOW_INSECURE_DATA_SERVICES=true.");
  }
}

export function parseMachineIdentity(value: string) {
  const uuid = value.toLowerCase();

  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(uuid)) return { id: uuid };

  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(value))
    throw new Error("Machine IDs must be 1 to 253 characters using letters, digits, periods, underscores or hyphens, starting with a letter or digit.");
  // Coordination and join records use UUIDs. UUID version 8 keeps named IDs distinct from random version 4 IDs.
  const hash = createHash("sha256").update(`document-extraction:machine:${value}`).digest("hex");

  return { id: `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`, name: value };
}

export function readMachineIdentity(environment = machineConfigurationEnvironment()) {
  const value = environment.DOCUMENT_EXTRACTION_MACHINE_ID?.trim();

  return value ? parseMachineIdentity(value) : undefined;
}

export type ManagedService = "postgres" | "objects";

export type SourceStorageProvider = "none" | "local" | "s3";

export type S3SourceStorageConfiguration = {
  bucket: string;
  region: string;
  /** Custom S3-compatible endpoint origin; AWS S3 when absent. */
  endpoint?: string;
  forcePathStyle: boolean;
  /** Object key prefix owned by this installation, ending in "/". */
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  caFile?: string;
};

export type LocalSourceStorageConfiguration = {
  provider: SourceStorageProvider;
  /** Whether installation storage retains originals of new uploads; Workspaces may opt out. */
  originalRetentionEnabled: boolean;
  /** Workspace owners and admins may store their Workspace's originals in their own S3-compatible bucket. */
  workspaceOverridesEnabled: boolean;
  s3?: S3SourceStorageConfiguration;
};

export type LocalEmailConfiguration = {
  provider: "local" | "cloudflare";
  fromAddress: string;
  fromName: string;
  cloudflareAccountId?: string;
  cloudflareApiToken?: string;
};

/** Read deployment configuration without creating state or exposing supplied values in errors. */
export function readLocalConfiguration({
  environment: env = process.env,
  repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../.."),
  totalMemoryBytes = totalmem(),
  cpuCount = Math.max(1, cpus().length),
}: { environment?: Environment; repositoryRoot?: string; totalMemoryBytes?: number; cpuCount?: number } = {}) {
  const text = (name: string) => env[name]?.trim() || undefined;

  const integer = (name: string, fallback: number, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) => {
    const raw = text(name);
    const value = raw === undefined ? fallback : Number(raw);

    if (
      (raw !== undefined && !/^\d+$/.test(raw)) ||
      !Number.isSafeInteger(value) ||
      value < minimum ||
      value > maximum
    ) {
      throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
    }

    return value;
  };

  const boolean = (name: string, fallback: boolean) => configurationBoolean(env, name, fallback);

  const ratio = (name: string, fallback: number) => {
    const value = Number(text(name) ?? fallback);

    if (!Number.isFinite(value) || value <= 0 || value > 1)
      throw new Error(`${name} must be greater than zero and no greater than one.`);

    return value;
  };

  const list = (name: string) => [
    ...new Set(
      (text(name) ?? "").split(",").flatMap((item) => {
        const value = item.trim();

        return value ? [value] : [];
      }),
    ),
  ];

  const secret = (name: string) => configurationSecret(env, name);

  const origin = (value: string, name: string) => {
    try {
      const url = new URL(value);

      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash ||
        value.includes("*")
      )
        throw new Error();

      return url.origin;
    } catch {
      throw new Error(
        `${name} must contain only complete HTTP(S) origins without credentials, paths, queries or wildcards.`,
      );
    }
  };

  const emailAddress = (value: string, name: string) => {
    if (value.length > 254 || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(value))
      throw new Error(`${name} must contain valid email addresses.`);

    return value;
  };

  const mcp = { enabled: boolean("MCP_ENABLED", false), sensitiveActions: boolean("MCP_SENSITIVE_ACTIONS_ENABLED", false) };

  const authBaseURL = text("BETTER_AUTH_URL") ? origin(text("BETTER_AUTH_URL")!, "BETTER_AUTH_URL") : undefined;
  validateMcpConfiguration(authBaseURL ?? "http://127.0.0.1", mcp);

  const port = integer("PORT", 8787, 0, 65535);
  const listenAddress = text("DOCUMENT_EXTRACTION_LISTEN_ADDRESS");
  const legacyHost = text("HOST");
  const stateDirectory = resolve(repositoryRoot, text("DOCUMENT_EXTRACTION_STATE_DIR") ?? ".local");

  const machineAddress = text("DOCUMENT_EXTRACTION_MACHINE_ADDRESS");

  if (machineAddress && (!isMachineAddress(machineAddress) || machineAddress === "0.0.0.0" || machineAddress === "::"))
    throw new Error("DOCUMENT_EXTRACTION_MACHINE_ADDRESS must name a specific interface address.");

  const machineIdentity = readMachineIdentity(env);

  const joinedManagedObjects = boolean("DOCUMENT_EXTRACTION_JOINED_MANAGED_OBJECTS", false);
  const joinedManagedPostgres = boolean("DOCUMENT_EXTRACTION_JOINED_MANAGED_POSTGRES", false);
  const joinPort = integer("DOCUMENT_EXTRACTION_JOIN_PORT", 8788, 1, 65535);
  const metricsPort = text("DOCUMENT_EXTRACTION_METRICS_PORT");

  const metrics = metricsPort === undefined ? undefined : {
    port: integer("DOCUMENT_EXTRACTION_METRICS_PORT", 0, 0, 65535),
    host: text("DOCUMENT_EXTRACTION_METRICS_HOST") ?? "127.0.0.1",
    token: secret("DOCUMENT_EXTRACTION_METRICS_TOKEN"),
  };

  if (metrics) {
    const family = isIP(metrics.host);
    const loopback = metrics.host === "::1" || (family === 4 && metrics.host.startsWith("127."));

    if (!family) throw new Error("DOCUMENT_EXTRACTION_METRICS_HOST must be an IP address.");

    if (!loopback && !metrics.token)
      throw new Error("DOCUMENT_EXTRACTION_METRICS_TOKEN is required for a non-loopback metrics listener.");

    if (metrics.token && !/^[A-Za-z0-9._~+/-]+=*$/.test(metrics.token))
      throw new Error("DOCUMENT_EXTRACTION_METRICS_TOKEN must be a valid bearer token.");
  }

  const sharedDirectories = [
    "/",
    repositoryRoot,
    homedir(),
    tmpdir(),
    "/tmp",
    "/var/tmp",
    "/private/tmp",
    "/private/var/tmp",
  ].map((directory) => resolve(directory));

  if (sharedDirectories.includes(stateDirectory))
    throw new Error(
      "DOCUMENT_EXTRACTION_STATE_DIR must be a dedicated application state directory, not the filesystem, repository, home or shared temporary root.",
    );
  const emailPasswordEnabled = boolean("AUTH_EMAIL_PASSWORD_ENABLED", true);
  const googleEnabled = boolean("AUTH_GOOGLE_ENABLED", false);
  const googleClientId = secret("GOOGLE_CLIENT_ID");
  const googleClientSecret = secret("GOOGLE_CLIENT_SECRET");

  if (Boolean(googleClientId) !== Boolean(googleClientSecret) || (googleEnabled && !googleClientId))
    throw new Error(
      "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must both be set when Google is configured; AUTH_GOOGLE_ENABLED requires both.",
    );

  if (!emailPasswordEnabled && !googleEnabled)
    throw new Error("Enable AUTH_EMAIL_PASSWORD_ENABLED or AUTH_GOOGLE_ENABLED so users can sign in.");
  const trustedIpHeaders = list("AUTH_TRUSTED_IP_HEADERS").map((header) => header.toLowerCase());

  if (trustedIpHeaders.some((header) => !/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(header)))
    throw new Error("AUTH_TRUSTED_IP_HEADERS must contain HTTP header names.");
  const provider = text("EMAIL_PROVIDER") ?? "local";

  if (provider !== "local" && provider !== "cloudflare") throw new Error("EMAIL_PROVIDER must be local or cloudflare.");
  const cloudflareAccountId = text("CLOUDFLARE_ACCOUNT_ID");
  const cloudflareApiToken = secret("CLOUDFLARE_EMAIL_API_TOKEN");

  if (Boolean(cloudflareAccountId) !== Boolean(cloudflareApiToken))
    throw new Error(
      "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_EMAIL_API_TOKEN must both be set when Cloudflare email is configured.",
    );

  if (cloudflareAccountId && !/^[a-fA-F0-9]{32}$/.test(cloudflareAccountId))
    throw new Error("CLOUDFLARE_ACCOUNT_ID must be a 32-character hexadecimal account identifier.");

  if (provider === "cloudflare" && (!cloudflareAccountId || !cloudflareApiToken || !text("EMAIL_FROM_ADDRESS")))
    throw new Error(
      "Cloudflare email requires CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_EMAIL_API_TOKEN and EMAIL_FROM_ADDRESS.",
    );
  const fromAddress = emailAddress(text("EMAIL_FROM_ADDRESS") ?? "no-reply@example.com", "EMAIL_FROM_ADDRESS");
  const fromName = text("EMAIL_FROM_NAME") ?? "Document Extraction";

  if (fromName.length > 200 || /[\r\n\0]/.test(fromName))
    throw new Error("EMAIL_FROM_NAME must be a single line of at most 200 characters.");
  const maxSourceFileBytes = integer("MAX_SOURCE_FILE_BYTES", DEFAULT_MAX_SOURCE_FILE_BYTES, 1, Number.MAX_SAFE_INTEGER - 65536);
  const submissionMaxReservedBytes = integer("SUBMISSION_MAX_RESERVED_BYTES", 288 * 1024 * 1024);

  if (submissionMaxReservedBytes < localDocumentRequestBodyLimit(maxSourceFileBytes))
    throw new Error(
      `SUBMISSION_MAX_RESERVED_BYTES must accommodate MAX_SOURCE_FILE_BYTES plus ${LOCAL_MULTIPART_ENVELOPE_ALLOWANCE_BYTES} bytes of multipart overhead.`,
    );

  if (!Number.isSafeInteger(cpuCount) || cpuCount < 1) throw new Error("Invalid CPU count.");
  // Provider waits have their own allowance. Bound local work using CPU and
  // space for maximum-size responses, rather than the provider's latency.
  const goLocalConcurrency = Math.max(1, Math.min(cpuCount * 16, 256, Math.floor(totalMemoryBytes / (128 * 1024 * 1024))));
  const extractionMaxConcurrency = integer("EXTRACTION_MAX_CONCURRENCY", goLocalConcurrency);
  const extractionMaximumConcurrency = integer("EXTRACTION_MAX_CONCURRENCY_LIMIT", goLocalConcurrency);

  if (extractionMaxConcurrency > extractionMaximumConcurrency)
    throw new Error("EXTRACTION_MAX_CONCURRENCY must not exceed EXTRACTION_MAX_CONCURRENCY_LIMIT.");

  // Provider calls are independent of local permits. An explicit GO_MODEL_CONCURRENCY also bounds
  // the jobs suspended on provider waits; otherwise the queue suspends up to the local permits.
  const goModelConcurrency = text("GO_MODEL_CONCURRENCY");
  const explicitLocalConcurrency = text("EXTRACTION_MAX_CONCURRENCY") === undefined ? undefined : extractionMaxConcurrency;
  const modelConcurrency = providerConcurrency(goModelConcurrency, explicitLocalConcurrency);
  const extractionMaxWaiting = goModelConcurrency === undefined ? extractionMaxConcurrency : modelConcurrency;

  const goProcessor = {
    binary: env.GO_PROCESSOR_BINARY || resolve(repositoryRoot, "backend-go/bin/document-extraction"),
    modelConcurrency,
  };

  const memoryLimits = readLocalMemoryLimits(env, totalMemoryBytes);

  const email: LocalEmailConfiguration = { provider, fromAddress, fromName, cloudflareAccountId, cloudflareApiToken };
  const sourceStorage = readSourceStorageConfiguration(env);
  const managedServices: ManagedService[] = [];

  for (const service of list("DOCUMENT_EXTRACTION_MANAGED_SERVICES")) {
    if (service !== "postgres" && service !== "objects")
      throw new Error("DOCUMENT_EXTRACTION_MANAGED_SERVICES accepts postgres and objects.");
    managedServices.push(service);
  }

  const { postgresUrl, authSecret } = readPostgresConfiguration(env);
  const objectStorage = readS3Configuration("DOCUMENT_EXTRACTION_S3", text, boolean, secret);

  if (objectStorage?.endpoint) assertS3EndpointTransport(objectStorage.endpoint, allowInsecureDataServices(env));
  const remoteServices = Boolean(postgresUrl && objectStorage && !managedServices.length && !joinedManagedPostgres && !joinedManagedObjects);
  const configuredHost = listenAddress ?? legacyHost;
  const automaticNetwork = !configuredHost && remoteServices && authBaseURL;

  const interfaceAddress = automaticNetwork || configuredHost === "0.0.0.0" || configuredHost === "::"
    ? detectedMachineAddress() : undefined;

  const host = configuredHost ?? (interfaceAddress ? isIP(interfaceAddress) === 6 ? "::" : "0.0.0.0" : "127.0.0.1");

  if (!isMachineAddress(host))
    throw new Error(`${listenAddress ? "DOCUMENT_EXTRACTION_LISTEN_ADDRESS" : "HOST"} must be an IP address or hostname, without a port or URL scheme.`);

  const advertisedAddress = machineAddress ?? interfaceAddress ?? host;
  const machineStaleAfterMs = integer("DOCUMENT_EXTRACTION_MACHINE_STALE_AFTER_MS", 600_000, 3_000, 2_147_483_647);

  const serviceStateDirectory = resolve(repositoryRoot, text("DOCUMENT_EXTRACTION_SERVICE_STATE_DIR") ?? stateDirectory);

  const serviceBinaryDirectory = resolve(repositoryRoot,
    text("DOCUMENT_EXTRACTION_SERVICE_BINARY_DIR") ?? resolve(serviceStateDirectory, "services/bin"));

  const serviceCaFile = text("DOCUMENT_EXTRACTION_SERVICE_CA_FILE") ?? servicesCaFile(serviceStateDirectory);

  if (objectStorage?.endpoint?.startsWith("https://") && (joinedManagedObjects || managedServices.includes("objects")))
    objectStorage.caFile = serviceCaFile;

  if (managedServices.includes("postgres") && !postgresUrl)
    throw new Error("Managed PostgreSQL requires DOCUMENT_EXTRACTION_POSTGRES_URL.");

  if (managedServices.includes("objects") && !objectStorage)
    throw new Error("Managed RustFS requires DOCUMENT_EXTRACTION_S3 settings.");

  const modelCredentialKey = readModelCredentialKey(env);

  return {
    host,
    port,
    machineAddress,
    machineId: machineIdentity?.id,
    machineName: machineIdentity?.name,
    advertisedAddress,
    remoteServices,
    machineStaleAfterMs,
    joinPort,
    joinedManagedPostgres,
    joinedManagedObjects,
    serviceCaFile,
    serviceBinaryDirectory,
    metrics,
    stateDirectory,
    assetsDirectory: resolve(repositoryRoot, text("DOCUMENT_EXTRACTION_ASSETS_DIR") ?? "frontend/dist"),
    maxSourceFileBytes,
    maxJsonRequestBytes: integer("MAX_JSON_REQUEST_BYTES", 1024 * 1024),
    extractionRetryDelayMs: integer("EXTRACTION_RETRY_DELAY_MS", 1000, 1, 2147483647),
    extractionMaxConcurrency,
    extractionMaximumConcurrency,
    extractionMaxWaiting,
    goProcessor,
    extractionMaxBuffered: integer("EXTRACTION_MAX_BUFFERED", 10000),
    coordination: {
      release: installationRelease(env),
      leaseMs: env.NODE_ENV === "test" ? integer("TEST_WORK_LEASE_MS", 120_000) : 120_000,
      renewalMs: env.NODE_ENV === "test" ? integer("TEST_WORK_RENEWAL_MS", 30_000) : 30_000,
      pollMs: env.NODE_ENV === "test" ? integer("TEST_WORK_POLL_MS", 3_000) : 3_000,
      taskPollMs: env.NODE_ENV === "test" ? integer("TEST_TASK_POLL_MS", 3_000) : 3_000,
      taskIntervalMs: env.NODE_ENV === "test" && env.TEST_TASK_INTERVAL_MS ? integer("TEST_TASK_INTERVAL_MS", 1_000) : null,
    },
    submissionMaxConcurrency: integer("SUBMISSION_MAX_CONCURRENCY", 24),
    submissionMaxReservedBytes,
    extractionAdaptiveConcurrency: boolean("EXTRACTION_ADAPTIVE_CONCURRENCY", true),
    localCpuLimitRatio: ratio("LOCAL_CPU_LIMIT_RATIO", 0.85),
    memoryLimits,
    managedServices,
    postgresUrl,
    postgresPoolMax: integer("DOCUMENT_EXTRACTION_POSTGRES_POOL_MAX", 40),
    objectStorage,
    modelCredentialKey,
    installationConfigFile: text("DOCUMENT_EXTRACTION_CONFIG_FILE"),
    serviceStateDirectory,
    serviceReserve: {
      postgres: {
        memoryBytes: integer("DOCUMENT_EXTRACTION_POSTGRES_RESERVE_BYTES", 256 * 1024 ** 2, 0),
        cpuCores: integer("DOCUMENT_EXTRACTION_POSTGRES_RESERVE_MILLICORES", 250, 0) / 1000,
      },
      objects: {
        memoryBytes: integer("DOCUMENT_EXTRACTION_OBJECTS_RESERVE_BYTES", 256 * 1024 ** 2, 0),
        cpuCores: integer("DOCUMENT_EXTRACTION_OBJECTS_RESERVE_MILLICORES", 250, 0) / 1000,
      },
    },
    memoryPressureLargeSubmissionBytes: integer("MEMORY_PRESSURE_LARGE_SUBMISSION_BYTES", 4 * 1024 * 1024),
    localDiskReserveBytes: integer("LOCAL_DISK_RESERVE_BYTES", 1024 * 1024 * 1024, 0),
    sourceRetentionSweepIntervalMs: integer("SOURCE_RETENTION_SWEEP_INTERVAL_MS", 3600000, 1, 2147483647),
    failedSourceRetentionMs: integer("FAILED_SOURCE_RETENTION_MS", 604800000, 0, 8640000000000000),
    drainTimeoutMs: integer("DOCUMENT_EXTRACTION_DRAIN_TIMEOUT_MS", 120_000, 1, 2147483647),
    modelGatewayRequestTimeoutMs: integer("MODEL_GATEWAY_REQUEST_TIMEOUT_MS", DEFAULT_MODEL_GATEWAY_REQUEST_TIMEOUT_MS, 1, 2147483647),
    analyticsEnabled: boolean("LOCAL_ANALYTICS_ENABLED", true),
    sourceStorage,
    auth: {
      mcp,
      secret: authSecret,
      baseURL: authBaseURL,
      adminEmails: list("DOCUMENT_EXTRACTION_ADMIN_EMAILS").map((email) =>
        emailAddress(email, "DOCUMENT_EXTRACTION_ADMIN_EMAILS").toLowerCase(),
      ),
      trustedOrigins: list("AUTH_TRUSTED_ORIGINS").map((item) => origin(item, "AUTH_TRUSTED_ORIGINS")),
      trustedIpHeaders,
      emailPasswordEnabled,
      googleEnabled,
      googleClientId,
      googleClientSecret,
      signupEnabled: boolean("AUTH_SIGNUP_ENABLED", true),
      requireEmailVerification: boolean("AUTH_REQUIRE_EMAIL_VERIFICATION", true),
    },
    email,
  };
}

export type LocalConfiguration = ReturnType<typeof readLocalConfiguration>;

/** The Go processor accepts 1 to 4096 simultaneous model calls; see backend-go/cmd/document-extraction. */
function providerConcurrency(goModelConcurrency: string | undefined, explicitLocalConcurrency: number | undefined): number {
  const value = goModelConcurrency === undefined ? (explicitLocalConcurrency ?? 96) : /^\+?\d+$/.test(goModelConcurrency) ? Number(goModelConcurrency) : Number.NaN;

  if (!Number.isSafeInteger(value) || value < 1 || value > 4096)
    throw new Error(
      goModelConcurrency === undefined
        ? "EXTRACTION_MAX_CONCURRENCY must be at most 4096 unless GO_MODEL_CONCURRENCY is set."
        : "GO_MODEL_CONCURRENCY must be an integer from 1 to 4096.",
    );

  return value;
}

/**
 * Source file retention is distinct from processing cleanup: FAILED_SOURCE_RETENTION_MS and
 * SOURCE_RETENTION_SWEEP_INTERVAL_MS govern processing files whose originals are not retained.
 */
export function readSourceStorageConfiguration(environment: Environment): LocalSourceStorageConfiguration {
  return {
    provider: "s3",
    originalRetentionEnabled: configurationBoolean(environment, "SOURCE_ORIGINAL_RETENTION_ENABLED", false),
    workspaceOverridesEnabled: configurationBoolean(environment, "SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED", true),
  };
}

function readS3Configuration(
  prefix: string,
  text: (name: string) => string | undefined,
  boolean: (name: string, fallback: boolean) => boolean,
  secret: (name: string) => string | undefined,
) {
  const bucket = text(`${prefix}_BUCKET`);
  const region = text(`${prefix}_REGION`);
  const accessKeyId = secret(`${prefix}_ACCESS_KEY_ID`);
  const secretAccessKey = secret(`${prefix}_SECRET_ACCESS_KEY`);
  const endpoint = text(`${prefix}_ENDPOINT`);
  const keyPrefix = text(`${prefix}_PREFIX`);
  const forcePathStyle = text(`${prefix}_FORCE_PATH_STYLE`);
  const sessionToken = secret(`${prefix}_SESSION_TOKEN`);

  if (![bucket, region, accessKeyId, secretAccessKey, endpoint, keyPrefix, forcePathStyle, sessionToken].some(Boolean))
    return undefined;

  if (!bucket || !region || !accessKeyId || !secretAccessKey)
    throw new Error(
      `${prefix} requires ${prefix}_BUCKET, ${prefix}_REGION, ${prefix}_ACCESS_KEY_ID and ${prefix}_SECRET_ACCESS_KEY.`,
    );

  const location = parseS3SourceStorageLocation(
    {
      bucket,
      region,
      endpoint,
      prefix: keyPrefix,
      forcePathStyle: forcePathStyle === undefined ? undefined : boolean(`${prefix}_FORCE_PATH_STYLE`, false),
    },
    (field) => `${prefix}_${field.toUpperCase()}`,
  );

  const s3: S3SourceStorageConfiguration = { ...location, accessKeyId, secretAccessKey };

  if (sessionToken) s3.sessionToken = sessionToken;

  return s3;
}

export function readModelCredentialKey(env: Environment = process.env) {
  const key = env.MODEL_CREDENTIAL_KEY?.trim();

  if (key && !/^[a-fA-F0-9]{64}$/.test(key))
    throw new Error("MODEL_CREDENTIAL_KEY must contain 64 hexadecimal characters.");

  return key ? Buffer.from(key, "hex") : undefined;
}

export function requireInstallationSecrets(configuration: LocalConfiguration): asserts configuration is LocalConfiguration & {
  auth: { secret: string };
  modelCredentialKey: Buffer;
} {
  if (!configuration.auth.secret) throw new Error("Set BETTER_AUTH_SECRET in your installation configuration.");

  if (!configuration.modelCredentialKey) throw new Error("Set MODEL_CREDENTIAL_KEY in your installation configuration.");
}

const S3_LOCATION_ENVIRONMENT = {
  bucket: "DOCUMENT_EXTRACTION_S3_BUCKET",
  region: "DOCUMENT_EXTRACTION_S3_REGION",
  endpoint: "DOCUMENT_EXTRACTION_S3_ENDPOINT",
  prefix: "DOCUMENT_EXTRACTION_S3_PREFIX",
} as const;

const DEFAULT_S3_SOURCE_STORAGE_PREFIX = "document-extraction/";

/** Where originals live; credentials are separate so that rotating them keeps the location. */
export type S3SourceStorageLocation = Pick<
  S3SourceStorageConfiguration,
  "bucket" | "region" | "endpoint" | "prefix" | "forcePathStyle"
>;

/**
 * Validates an S3-compatible location from the environment or a Workspace setting. `name` maps each
 * field to the name the person supplied it under, so errors point at the right setting.
 */
export function parseS3SourceStorageLocation(
  input: {
    bucket: string;
    region: string;
    /** Absent for AWS S3. */
    endpoint: string | undefined;
    /** Absent for the default prefix. */
    prefix: string | undefined;
    /** Absent to use path-style addressing exactly when a custom endpoint is set. */
    forcePathStyle: boolean | undefined;
  },
  name: (field: keyof typeof S3_LOCATION_ENVIRONMENT) => string,
): S3SourceStorageLocation {
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(input.bucket))
    throw new Error(`${name("bucket")} must be a valid S3 bucket name.`);

  if (!/^[a-z0-9-]{1,64}$/.test(input.region))
    throw new Error(`${name("region")} must be an S3 region name such as eu-west-2.`);
  let endpoint: string | undefined;

  if (input.endpoint) {
    try {
      const url = new URL(input.endpoint);

      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash
      )
        throw new Error();
      endpoint = url.origin;
    } catch {
      throw new Error(`${name("endpoint")} must be an HTTP(S) origin without credentials, a path or a query.`);
    }
  }

  const prefix = input.prefix ?? DEFAULT_S3_SOURCE_STORAGE_PREFIX;

  if (
    !/^(?:[A-Za-z0-9!_.*'()-]+\/)+$/.test(prefix) ||
    prefix.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new Error(`${name("prefix")} must be one or more safe path segments ending in "/".`);
  }

  const location: S3SourceStorageLocation = {
    bucket: input.bucket,
    region: input.region,
    prefix,
    forcePathStyle: input.forcePathStyle ?? Boolean(endpoint),
  };

  if (endpoint) location.endpoint = endpoint;

  return location;
}

export function readLocalMemoryLimits(
  env: Environment = process.env,
  totalMemoryBytes = totalmem(),
) {
  if (!Number.isSafeInteger(totalMemoryBytes) || totalMemoryBytes < 1)
    throw new Error("System memory must be a positive integer byte count.");
  const memoryLimitRatio = Number(env.LOCAL_MEMORY_LIMIT_RATIO?.trim() || 0.8);

  if (!Number.isFinite(memoryLimitRatio) || memoryLimitRatio <= 0 || memoryLimitRatio > 1)
    throw new Error("LOCAL_MEMORY_LIMIT_RATIO must be greater than zero and no greater than one.");
  const processLimitBytes = Math.floor(totalMemoryBytes * memoryLimitRatio);
  // Keep preparation below the RSS threshold, leaving 10% for uploads and runtime overhead.
  const defaultPreparationBytes = Math.floor(processLimitBytes * 0.9);
  const raw = env.MODEL_PREPARATION_MAX_BYTES?.trim();
  const preparationMaxBytes = raw ? Number(raw) : defaultPreparationBytes;

  if (
    (raw && !/^\d+$/.test(raw)) ||
    !Number.isSafeInteger(preparationMaxBytes) ||
    preparationMaxBytes < 1 ||
    preparationMaxBytes > defaultPreparationBytes
  ) {
    throw new Error(
      `MODEL_PREPARATION_MAX_BYTES must be a positive integer no greater than ${defaultPreparationBytes}.`,
    );
  }

  return { totalMemoryBytes, memoryLimitRatio, processLimitBytes, preparationMaxBytes };
}

/** The origin a browser on this machine uses to reach a listener bound to `host`. */
export function localBrowserOrigin(host: string, port: number): string {
  const browserHost =
    host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "[::1]" : host.includes(":") ? `[${host}]` : host;

  return `http://${browserHost}:${port}`;
}

export function publicLocalConfiguration(configuration: LocalConfiguration) {
  const { emailPasswordEnabled, googleEnabled, signupEnabled, requireEmailVerification } = configuration.auth;

  return {
    auth: {
      emailPasswordEnabled,
      googleEnabled,
      signupEnabled,
      requireEmailVerification,
      mailDelivery: configuration.email.provider,
    },
    limits: { maxSourceFileBytes: configuration.maxSourceFileBytes },
    sourceStorage: {
      configured: Boolean(configuration.objectStorage),
      retainsOriginals:
        Boolean(configuration.objectStorage) && configuration.sourceStorage.originalRetentionEnabled,
    },
  };
}

export function installationRelease(environment: NodeJS.ProcessEnv) {
  return installationReleaseTarget(environment).release;
}

export function installationReleaseTarget(environment: NodeJS.ProcessEnv): InstallationReleaseTarget {
  const override = configurationSecret(environment, "DOCUMENT_EXTRACTION_RELEASE");

  if (override) return { release: override };
  const metadata = resolve(dirname(fileURLToPath(import.meta.url)), "../../release.json");

  if (!existsSync(metadata)) return { release: "development" };
  const release = parseJson(readFileSync(metadata, "utf8"));

  if (!isJsonObject(release) || !isString(release.version) || !isString(release.revision)) {
    throw new Error("Application release metadata is invalid.");
  }

  const target: InstallationReleaseTarget = { release: `${release.version} (${release.revision})` };

  if (isString(release.previousRelease)) target.previousRelease = release.previousRelease;

  return target;
}
