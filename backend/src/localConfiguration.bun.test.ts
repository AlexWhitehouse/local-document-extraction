import { expect, test } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { createByteBudget } from "./lib/byteBudget";
import { publicLocalConfiguration, readLocalConfiguration, readLocalMemoryLimits } from "./localConfiguration";
import { detectedMachineAddress } from "./machineAddresses";

const read = (environment: Record<string, string | undefined> = {}) =>
  readLocalConfiguration({
    environment,
    repositoryRoot: "/tmp/document-extraction-config-test",
    totalMemoryBytes: 1024 ** 3,
  });

test("the installation owns the model request timeout and validates the operator override", () => {
  expect(read().modelGatewayRequestTimeoutMs).toBe(300_000);
  expect(read({ MODEL_GATEWAY_REQUEST_TIMEOUT_MS: "120000" }).modelGatewayRequestTimeoutMs).toBe(120_000);
  expect(() => read({ MODEL_GATEWAY_REQUEST_TIMEOUT_MS: "bad" })).toThrow("MODEL_GATEWAY_REQUEST_TIMEOUT_MS");
});

test("remote machines discover network addresses and accept provisioner IDs", () => {
  const environment = {
    BETTER_AUTH_URL: "https://documents.example.test",
    DOCUMENT_EXTRACTION_POSTGRES_URL: "postgres://owner:example@postgres.example.test/documents",
    DOCUMENT_EXTRACTION_S3_BUCKET: "documents",
    DOCUMENT_EXTRACTION_S3_REGION: "us-east-1",
    DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID: "example",
    DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY: "example",
    DOCUMENT_EXTRACTION_MACHINE_ID: "documents-75bb685968-fpw5r",
  };

  const automatic = read(environment);
  expect(automatic.remoteServices).toBe(true);
  expect(["0.0.0.0", "::"]).toContain(automatic.host);
  expect(automatic.advertisedAddress).toBe(detectedMachineAddress());
  expect(automatic.machineName).toBe(environment.DOCUMENT_EXTRACTION_MACHINE_ID);
  expect(automatic.machineId).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  expect(automatic.machineStaleAfterMs).toBe(600_000);

  const explicit = read({
    ...environment,
    HOST: "127.0.0.1",
    DOCUMENT_EXTRACTION_LISTEN_ADDRESS: "::",
    DOCUMENT_EXTRACTION_MACHINE_ADDRESS: "node.internal",
    DOCUMENT_EXTRACTION_MACHINE_STALE_AFTER_MS: "120000",
  });

  expect(explicit.host).toBe("::");
  expect(explicit.advertisedAddress).toBe("node.internal");
  expect(explicit.machineId).toBe(automatic.machineId);
  expect(explicit.machineStaleAfterMs).toBe(120_000);
  expect(() => read({ DOCUMENT_EXTRACTION_MACHINE_ID: "invalid/name" })).toThrow("Machine IDs");
  expect(() => read({ DOCUMENT_EXTRACTION_LISTEN_ADDRESS: "0.0.0.0:8787" })).toThrow("DOCUMENT_EXTRACTION_LISTEN_ADDRESS");
});

test("metrics is opt-in and a non-loopback listener requires a bearer token", () => {
  const enabled = { DOCUMENT_EXTRACTION_METRICS_PORT: "9091" };
  const remote = { ...enabled, DOCUMENT_EXTRACTION_METRICS_HOST: "10.0.0.4" };

  expect(read().metrics).toBeUndefined();
  expect(read(enabled).metrics).toEqual({ host: "127.0.0.1", port: 9091, token: undefined });
  expect(read({ ...enabled, DOCUMENT_EXTRACTION_METRICS_HOST: "::1" }).metrics?.host).toBe("::1");
  expect(() => read(remote)).toThrow("DOCUMENT_EXTRACTION_METRICS_TOKEN is required");
  expect(() => read({ ...remote, DOCUMENT_EXTRACTION_METRICS_TOKEN: "not a bearer token" })).toThrow("valid bearer token");
  expect(read({ ...remote, DOCUMENT_EXTRACTION_METRICS_TOKEN: "scrape-token" }).metrics?.token).toBe("scrape-token");
});

test("remote data services use verified TLS unless the operator opts out", () => {
  const postgres = "postgres://owner:example@postgres.example.test/documents";
  const remote = { DOCUMENT_EXTRACTION_POSTGRES_URL: postgres };
  const weak = { DOCUMENT_EXTRACTION_POSTGRES_URL: postgres + "?sslmode=require" };
  const insecure = { DOCUMENT_EXTRACTION_ALLOW_INSECURE_DATA_SERVICES: "true" };

  expect(read(remote).postgresUrl?.searchParams.get("sslmode")).toBe("verify-full");
  expect(() => read(weak)).toThrow("requires sslmode=verify-full");
  expect(read({ ...weak, ...insecure }).postgresUrl?.searchParams.get("sslmode")).toBe("require");
  expect(read({ ...remote, ...insecure }).postgresUrl?.searchParams.get("sslmode")).toBe("verify-full");
  expect(read({ ...insecure, DOCUMENT_EXTRACTION_POSTGRES_URL: postgres + "?sslmode=disable" }).postgresUrl?.searchParams.get("sslmode")).toBe("disable");
  expect(() => read({ DOCUMENT_EXTRACTION_POSTGRES_URL: postgres + "?sslmode=verify-full&sslmode=disable" })).toThrow("one value");
  expect(read({ DOCUMENT_EXTRACTION_POSTGRES_URL: "postgres://localhost/db?host=/private/socket" }).postgresUrl?.searchParams.has("sslmode")).toBe(false);
  expect(read({ DOCUMENT_EXTRACTION_POSTGRES_URL: "postgres://127.0.0.2/db" }).postgresUrl?.searchParams.has("sslmode")).toBe(false);

  const objects = {
    DOCUMENT_EXTRACTION_S3_BUCKET: "documents",
    DOCUMENT_EXTRACTION_S3_REGION: "us-east-1",
    DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID: "example",
    DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY: "example",
  };

  const plaintext = { ...objects, DOCUMENT_EXTRACTION_S3_ENDPOINT: "http://storage.example.test" };

  expect(() => read(plaintext)).toThrow("Remote S3 requires HTTPS");
  expect(read({ ...plaintext, ...insecure }).objectStorage?.endpoint).toBe("http://storage.example.test");
  expect(read({ ...objects, DOCUMENT_EXTRACTION_S3_ENDPOINT: "http://[::1]:9000" }).objectStorage?.endpoint).toBe("http://[::1]:9000");
});

test("a clean local install has usable private defaults and a secret-free public configuration", () => {
  const config = read();
  expect(config.stateDirectory).toBe("/tmp/document-extraction-config-test/.local");
  expect(config.host).toBe("127.0.0.1");
  expect(config.extractionMaxConcurrency).toBe(8);
  expect(config.extractionMaximumConcurrency).toBe(8);
  expect(config.extractionAdaptiveConcurrency).toBe(true);
  expect(config.submissionMaxConcurrency).toBe(24);
  expect(config.submissionMaxReservedBytes).toBe(288 * 1024 * 1024);
  expect(config.extractionMaxBuffered).toBe(10000);
  expect(publicLocalConfiguration(config)).toEqual({
    auth: {
      emailPasswordEnabled: true,
      googleEnabled: false,
      signupEnabled: true,
      requireEmailVerification: true,
      mailDelivery: "local",
    },
    limits: { maxSourceFileBytes: 10485760 },
    sourceStorage: { configured: false, retainsOriginals: false },
  });
  // No installation store; Workspace buckets keep originals under their own switch.
  expect(config.sourceStorage).toEqual({
    originalRetentionEnabled: false,
    workspaceOverridesEnabled: true,
  });
  expect(read({ SOURCE_STORAGE_WORKSPACE_OVERRIDES_ENABLED: "false" }).sourceStorage).toEqual({
    originalRetentionEnabled: false,
    workspaceOverridesEnabled: false,
  });
});

test("MCP needs no callback allowlist and still requires HTTPS outside loopback", () => {
  expect(read().auth.mcp).toEqual({ enabled: false, sensitiveActions: false });
  expect(read({ MCP_ENABLED: "true", BETTER_AUTH_URL: "https://documents.example.com" }).auth.mcp).toEqual({ enabled: true, sensitiveActions: false });
  expect(read({ MCP_ENABLED: "true", BETTER_AUTH_URL: "http://127.0.0.1:8787" }).auth.mcp.enabled).toBe(true);
  expect(() => read({ MCP_ENABLED: "true", BETTER_AUTH_URL: "http://documents.example.com" })).toThrow("MCP_ENABLED requires an HTTPS BETTER_AUTH_URL");
});

test("installation storage is configured separately from retention and keeps credentials private", () => {
  const s3 = {
    DOCUMENT_EXTRACTION_S3_BUCKET: "document-extraction-qual",
    DOCUMENT_EXTRACTION_S3_REGION: "us-east-1",
    DOCUMENT_EXTRACTION_S3_ENDPOINT: "https://rustfs.internal:9000/",
    DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID: "private-access",
    DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY: "private-secret",
  };

  const config = read(s3);

  expect(config.objectStorage).toMatchObject({
    bucket: "document-extraction-qual",
    endpoint: "https://rustfs.internal:9000",
    prefix: "document-extraction/",
    forcePathStyle: true,
  });
  expect(JSON.stringify(publicLocalConfiguration(config))).not.toMatch(/private-|rustfs|qual/);
  expect(publicLocalConfiguration(config).sourceStorage).toEqual({ configured: true, retainsOriginals: false });
  expect(publicLocalConfiguration(read({ ...s3, SOURCE_ORIGINAL_RETENTION_ENABLED: "yes" })).sourceStorage)
    .toEqual({ configured: true, retainsOriginals: true });
  expect(read({ ...s3, DOCUMENT_EXTRACTION_S3_ENDPOINT: undefined }).objectStorage?.forcePathStyle).toBe(false);
  expect(() => read({ ...s3, DOCUMENT_EXTRACTION_S3_ENDPOINT: "http://user:pass@host:9000" })).toThrow(
    "DOCUMENT_EXTRACTION_S3_ENDPOINT",
  );
  expect(() => read({ ...s3, DOCUMENT_EXTRACTION_S3_PREFIX: "../escape/" })).toThrow("DOCUMENT_EXTRACTION_S3_PREFIX");
  expect(() => read({ ...s3, DOCUMENT_EXTRACTION_S3_BUCKET: "Bad_Bucket" })).toThrow("valid S3 bucket name");
});

test("configured deployment and secret values remain outside the public response", () => {
  const config = read({
    AUTH_REQUIRE_EMAIL_VERIFICATION: "true",
    AUTH_GOOGLE_ENABLED: "yes",
    GOOGLE_CLIENT_ID: "private-client",
    GOOGLE_CLIENT_SECRET: "private-secret",
    EMAIL_PROVIDER: "cloudflare",
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    CLOUDFLARE_EMAIL_API_TOKEN: "private-mail-token",
    EMAIL_FROM_ADDRESS: "mail@example.org",
    AUTH_TRUSTED_ORIGINS: "https://app.example.org/,https://admin.example.org",
    AUTH_TRUSTED_IP_HEADERS: "CF-Connecting-IP",
    AUTH_EMAIL_PASSWORD_ENABLED: "false",
    AUTH_SIGNUP_ENABLED: "off",
    BETTER_AUTH_URL: "https://app.example.org/",
    DOCUMENT_EXTRACTION_STATE_DIR: "runtime-state",
  });

  expect(publicLocalConfiguration(config).auth.requireEmailVerification).toBe(true);
  expect(config.auth.trustedOrigins).toEqual(["https://app.example.org", "https://admin.example.org"]);
  expect(config.auth.trustedIpHeaders).toEqual(["cf-connecting-ip"]);
  expect(config.stateDirectory).toBe("/tmp/document-extraction-config-test/runtime-state");
  expect(JSON.stringify(publicLocalConfiguration(config))).not.toMatch(/private-|example\.org|aaaaaaaa/);
});

test("invalid environment values fail with variable names, never supplied values", () => {
  const cases = [
    ["AUTH_GOOGLE_ENABLED", "private-invalid"],
    ["PORT", "-1"],
    ["PORT", "65536"],
    ["PORT", "1.5"],
    ["MAX_SOURCE_FILE_BYTES", "9007199254740992"],
    ["EXTRACTION_ADAPTIVE_CONCURRENCY", "typo"],
    ["LOCAL_MEMORY_LIMIT_RATIO", "NaN"],
    ["LOCAL_CPU_LIMIT_RATIO", "1.1"],
    ["MODEL_GATEWAY_REQUEST_TIMEOUT_MS", "0"],
    ["MODEL_GATEWAY_REQUEST_TIMEOUT_MS", "2147483648"],
    ["MAX_JSON_REQUEST_BYTES", "-1"],
    ["BETTER_AUTH_URL", "https://user:private-secret@example.org/path"],
    ["AUTH_TRUSTED_ORIGINS", "https://*.example.org"],
    ["AUTH_TRUSTED_IP_HEADERS", "x-ip: invalid"],
    ["HOST", "http://localhost:8080"],
    ["EMAIL_PROVIDER", "private-invalid"],
    ["EMAIL_FROM_ADDRESS", "private-invalid"],
    ["MODEL_PREPARATION_MAX_BYTES", "999999999999"],
  ];

  for (const [name, value] of cases) {
    let error: unknown;

    try {
      read({ [name!]: value! });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);

    if (!(error instanceof Error)) throw new Error("Expected a configuration error");
    expect(error.message).toContain(name!);

    if (!(error instanceof Error)) throw new Error("Expected a configuration error");
    expect(error.message).not.toContain("private-");
  }
});

test("provider completeness and capacity relationships are checked before startup", () => {
  for (const environment of [
    { GOOGLE_CLIENT_ID: "client" },
    { AUTH_GOOGLE_ENABLED: "true" },
    { AUTH_EMAIL_PASSWORD_ENABLED: "false" },
    { EMAIL_PROVIDER: "cloudflare" },
    { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32) },
    { MAX_SOURCE_FILE_BYTES: String(288 * 1024 * 1024) },
    { EXTRACTION_MAX_CONCURRENCY: "33" },
  ])
    expect(() => read(environment)).toThrow();
  expect(
    read({ MAX_SOURCE_FILE_BYTES: "200000000", SUBMISSION_MAX_RESERVED_BYTES: "200040960" }).maxSourceFileBytes,
  ).toBe(200000000);
  expect(
    read({
      EXTRACTION_MAX_CONCURRENCY: "8",
      EXTRACTION_MAX_CONCURRENCY_LIMIT: "16",
      EXTRACTION_ADAPTIVE_CONCURRENCY: "false",
    }),
  ).toMatchObject({
    extractionMaxConcurrency: 8,
    extractionMaximumConcurrency: 16,
    extractionAdaptiveConcurrency: false,
  });
  expect(
    read({ SUBMISSION_MAX_CONCURRENCY: "5", SUBMISSION_MAX_RESERVED_BYTES: String(64 * 1024 * 1024) }),
  ).toMatchObject({ submissionMaxConcurrency: 5, submissionMaxReservedBytes: 64 * 1024 * 1024 });
});

test("state configuration cannot chmod shared filesystem roots", () => {
  for (const directory of ["/", ".", homedir(), tmpdir(), "/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp"])
    expect(() => read({ DOCUMENT_EXTRACTION_STATE_DIR: directory })).toThrow("dedicated application state");
});

test("Go local concurrency scales with CPU and response memory, independently of provider capacity", () => {
  const defaults = readLocalConfiguration({ environment: {}, cpuCount: 6, totalMemoryBytes: 1024 ** 3 });

  expect(defaults).toMatchObject({
    extractionMaxConcurrency: 8, extractionMaximumConcurrency: 8, extractionMaxWaiting: 2_048,
    goProcessor: { modelConcurrency: 2_048 },
  });
  const environment = { GO_MODEL_CONCURRENCY: "1500" };
  const large = readLocalConfiguration({ environment, cpuCount: 6, totalMemoryBytes: 12 * 1024 ** 3 });
  expect(large.extractionMaxConcurrency).toBe(96);
  expect(large.extractionMaximumConcurrency).toBe(96);
  const small = readLocalConfiguration({ environment, cpuCount: 6, totalMemoryBytes: 1024 ** 3 });
  expect(small.extractionMaxConcurrency).toBe(8);
  const explicit = readLocalConfiguration({ environment: { ...environment, EXTRACTION_MAX_CONCURRENCY: "12" }, cpuCount: 6, totalMemoryBytes: 12 * 1024 ** 3 });
  expect(explicit.extractionMaxConcurrency).toBe(12);
});

test.each(["0", "abc", "1.5", "-1", "5000"])("invalid local processing permits fail configuration: %s", (value) => {
  expect(() => read({ EXTRACTION_MAX_CONCURRENCY: value })).toThrow("EXTRACTION_MAX_CONCURRENCY");
});

test("an empty Go binary override uses the default and a nonempty path is passed through", () => {
  const binary = "/tmp/document-extraction-config-test/backend-go/bin/document-extraction";

  expect(read().goProcessor.binary).toBe(binary);
  expect(read({ GO_PROCESSOR_BINARY: "" }).goProcessor.binary).toBe(binary);
  expect(read({ GO_PROCESSOR_BINARY: "./custom processors/go" }).goProcessor.binary).toBe("./custom processors/go");
});

const GiB = 1024 ** 3;

test("a 64 GiB host admits eight PDF preparation reservations within the shared allowance", async () => {
  const { memoryLimits } = readLocalConfiguration({ environment: {}, totalMemoryBytes: 64 * GiB });

  expect(memoryLimits.processLimitBytes).toBe(Math.floor(64 * GiB * 0.8));
  expect(memoryLimits.preparationMaxBytes / GiB).toBeCloseTo(46.08);
  const budget = createByteBudget(memoryLimits.preparationMaxBytes);
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let active = 0;

  const calls = Array.from({ length: 8 }, () =>
    budget.run(208 * 1024 ** 2, async () => {
      if (++active === 8) started.resolve();
      await gate.promise;
    }),
  );

  try {
    await started.promise;
    expect(budget.snapshot()).toMatchObject({ reservedBytes: 8 * 208 * 1024 ** 2, waiting: 0 });
  } finally {
    gate.resolve();
    await Promise.all(calls);
  }

  expect(budget.snapshot().reservedBytes).toBe(0);
});

test("the preparation allowance scales down with system RAM and the configured process ceiling", () => {
  const limits = readLocalMemoryLimits({ LOCAL_MEMORY_LIMIT_RATIO: "0.5" }, 2 * GiB);

  expect(limits.processLimitBytes).toBe(GiB);
  expect(limits.preparationMaxBytes).toBe(Math.floor(GiB * 0.9));
  const constrained = readLocalMemoryLimits({}, 256 * 1024 ** 2);

  expect(constrained.preparationMaxBytes).toBeLessThan(256 * 1024 ** 2);
});

test("operators can lower the preparation budget but cannot remove process headroom", () => {
  expect(readLocalMemoryLimits({ MODEL_PREPARATION_MAX_BYTES: String(GiB) }, 64 * GiB).preparationMaxBytes).toBe(GiB);
  expect(() => readLocalMemoryLimits({ MODEL_PREPARATION_MAX_BYTES: String(50 * GiB) }, 64 * GiB)).toThrow(
    "MODEL_PREPARATION_MAX_BYTES",
  );

  for (const value of ["0", "-1", "invalid", "Infinity", "1.5"]) {
    expect(() => readLocalMemoryLimits({ MODEL_PREPARATION_MAX_BYTES: value }, 64 * GiB)).toThrow(
      "MODEL_PREPARATION_MAX_BYTES",
    );
  }

  for (const value of ["0", "-1", "invalid", "Infinity", "1.1"]) {
    expect(() => readLocalMemoryLimits({ LOCAL_MEMORY_LIMIT_RATIO: value }, 64 * GiB)).toThrow(
      "LOCAL_MEMORY_LIMIT_RATIO",
    );
  }
});
