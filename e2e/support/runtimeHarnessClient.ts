import { isJsonObject, isString, parseJson, type JsonValue } from "../../shared/json";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { sanitizeConsoleText } from "./browserEvidence";
import { runtimeHarnessProtocol, type RuntimeHarnessReady } from "./runtimeHarnessProtocol";

const expectedBunVersion: string = JSON.parse(readFileSync(resolve("package.json"), "utf8")).packageManager.replace(
  /^bun@/,
  "",
);

export type RuntimeHarness = Awaited<ReturnType<typeof startRuntimeHarness>>;

export async function startRuntimeHarness({
  timeoutMs = 20_000,
  requireEmailVerification = false,
  signupEnabled = true,
  keepOriginals,
  mcp,
}: {
  timeoutMs?: number;
  /** Installations verify email by default; journeys opt in so most can sign up straight into a session. */
  requireEmailVerification?: boolean;
  /** `false` makes sign-up invite-only. */
  signupEnabled?: boolean;
  keepOriginals?: boolean;
  mcp?: { sensitiveActions?: boolean };
} = {}) {
  const rootDirectory = resolve(process.cwd());

  const environment = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    BACKEND_TEST_SERVICES_CONFIG_FILE: process.env.BACKEND_TEST_SERVICES_CONFIG_FILE,
    DOCUMENT_EXTRACTION_STATE_DIR: process.env.DOCUMENT_EXTRACTION_STATE_DIR,
    AUTH_REQUIRE_EMAIL_VERIFICATION: String(requireEmailVerification),
    AUTH_SIGNUP_ENABLED: String(signupEnabled),
    SOURCE_ORIGINAL_RETENTION_ENABLED: String(keepOriginals === true),
    MCP_ENABLED: String(Boolean(mcp)),
    MCP_SENSITIVE_ACTIONS_ENABLED: String(mcp?.sensitiveActions === true),
    [runtimeHarnessProtocol.parentPidVariable]: String(process.pid),
  };

  const child = spawn(process.env.E2E_BUN_EXECUTABLE || "bun", ["--no-env-file", "e2e/support/runtimeHarness.ts"], {
    cwd: rootDirectory,
    env: environment,
    stdio: ["pipe", "pipe", "pipe"],
  });

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  let stdout = "";
  let stderr = "";
  let pendingLine = "";
  let resolveReady!: (payload: RuntimeHarnessReady) => void;
  let rejectReady!: (error: Error) => void;
  let readySettled = false;

  const ready = new Promise<RuntimeHarnessReady>((resolvePromise, rejectPromise) => {
    resolveReady = resolvePromise;
    rejectReady = rejectPromise;
  });

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolvePromise) => {
    child.once("exit", (code, signal) => {
      resolvePromise({ code, signal });

      if (!readySettled) {
        readySettled = true;
        rejectReady(new Error(`harness exited before readiness (code=${code}, signal=${signal || "none"})`));
      }
    });
  });

  child.once("error", (error) => {
    if (!readySettled) {
      readySettled = true;
      rejectReady(error);
    }
  });
  child.stdout.on("data", (chunk: string) => {
    stdout = boundedTail(stdout + chunk);
    pendingLine += chunk;
    const lines = pendingLine.split(/\r?\n/);
    pendingLine = lines.pop() || "";

    const prefix = runtimeHarnessProtocol.readyPrefix;

    for (const line of lines) {
      if (!line.startsWith(prefix) || readySettled) continue;

      try {
        const payload = validateReadyPayload(parseJson(line.slice(prefix.length)));
        readySettled = true;
        resolveReady(payload);
      } catch (error) {
        readySettled = true;
        rejectReady(error instanceof Error ? error : new Error(String(error)));
      }
    }
  });
  child.stderr.on("data", (chunk: string) => {
    stderr = boundedTail(stderr + chunk);
  });

  const timer = setTimeout(() => {
    if (!readySettled) {
      readySettled = true;
      rejectReady(new Error("harness did not report readiness before the deadline"));
    }
  }, timeoutMs);

  let payload: RuntimeHarnessReady;

  try {
    payload = await ready;
  } catch (error) {
    await terminateChild(child, exited);
    throw new Error(
      [
        `Browser runtime harness startup failed: ${errorMessage(error)}`,
        `stdout:\n${sanitizeProcessOutput(stdout)}`,
        `stderr:\n${sanitizeProcessOutput(stderr)}`,
      ].join("\n"),
      { cause: error },
    );
  } finally {
    clearTimeout(timer);
  }

  let stopPromise: Promise<void> | undefined;

  return {
    bunVersion: payload.bunVersion,
    origin: payload.origin,
    gatewayOrigin: payload.controlOrigin,
    stateDirectory: payload.stateDirectory,
    waitForVerificationMail: (email: string) =>
      waitForTransactionalMail({
        email,
        expectedPath: "/api/auth/verify-email",
        controlOrigin: payload.controlOrigin,
        origin: payload.origin,
        stateDirectory: payload.stateDirectory,
        type: "account_email_verification",
      }),
    waitForPasswordResetMail: (email: string) =>
      waitForTransactionalMail({
        email,
        expectedPath: "/api/auth/reset-password/",
        controlOrigin: payload.controlOrigin,
        pathMatch: "prefix",
        origin: payload.origin,
        stateDirectory: payload.stateDirectory,
        type: "account_password_reset",
      }),
    waitForInvitationMail: (email: string) =>
      waitForTransactionalMail({
        email,
        expectedPath: "/invitations/",
        controlOrigin: payload.controlOrigin,
        pathMatch: "prefix",
        origin: payload.origin,
        stateDirectory: payload.stateDirectory,
        type: "workspace_invitation",
      }),
    async endInvitationEmailCooldown(): Promise<void> {
      const response = await fetch(`${payload.controlOrigin}${runtimeHarnessProtocol.invitationEmailCooldownPath}`, {
        method: "POST",
      });

      if (!response.ok) throw new Error(`Couldn't end the invitation email cooldown (${response.status})`);
    },
    async expireUpload(uploadId: string): Promise<void> {
      const url = new URL(runtimeHarnessProtocol.expireUploadPath, payload.controlOrigin);
      url.searchParams.set("id", uploadId);
      const response = await fetch(url, { method: "POST" });

      if (!response.ok) throw new Error(`Couldn't expire the upload (${response.status})`);
    },
    stop(): Promise<void> {
      stopPromise ??= stopHarness(child, exited, payload.controlOrigin, () => ({ stderr, stdout }));

      return stopPromise;
    },
  };
}

async function waitForTransactionalMail({
  controlOrigin,
  email,
  expectedPath,
  origin,
  pathMatch = "exact",
  stateDirectory,
  type,
}: {
  controlOrigin: string;
  email: string;
  expectedPath: string;
  origin: string;
  stateDirectory: string;
  type: "account_email_verification" | "account_password_reset" | "workspace_invitation";
  pathMatch?: "exact" | "prefix";
}): Promise<{ actionUrl: string }> {
  const mailDirectory = join(stateDirectory, "mail");
  const deadline = Date.now() + 10_000;
  const mailUrl = new URL(runtimeHarnessProtocol.mailPath, controlOrigin);
  mailUrl.searchParams.set("recipient", email);
  mailUrl.searchParams.set("type", type);

  while (Date.now() < deadline) {
    const response = await fetch(mailUrl);
    const records = response.status === 501 ? await readMailFiles(mailDirectory) : parseJson(await response.text());

    if (!Array.isArray(records)) throw new Error(`Couldn't read captured mail (${response.status})`);

    for (const record of records) {
      if (!isJsonObject(record) || record.type !== type || (record.to ?? record.recipient) !== email) continue;
      const actionUrl = new URL(String(record.action_url || ""));
      const pathMatches = pathMatch === "prefix" ? actionUrl.pathname.startsWith(expectedPath) : actionUrl.pathname === expectedPath;

      if (actionUrl.origin !== origin || !pathMatches) {
        throw new Error(`Local ${type} mail contained an unexpected action origin or path`);
      }

      return { actionUrl: actionUrl.toString() };
    }

    await delay(25);
  }

  throw new Error(`Timed out waiting for isolated ${type} mail`);
}

async function readMailFiles(directory: string) {
  const files = await readdir(directory).catch(() => []);
  const records: JsonValue[] = [];

  for (const file of files.filter((value) => value.endsWith(".jsonl")).sort()) {
    const content = await readFile(join(directory, file), "utf8");

    for (const line of content.trim().split("\n").filter(Boolean)) records.push(parseJson(line));
  }

  return records;
}

function validateReadyPayload(candidate: JsonValue): RuntimeHarnessReady {
  if (!isJsonObject(candidate)) throw new Error("ready payload must be an object");
  const origin = new URL(String(candidate.origin || ""));
  const controlOrigin = new URL(String(candidate.controlOrigin || ""));

  if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port) {
    throw new Error("ready origin must be an explicit loopback HTTP listener");
  }

  if (controlOrigin.protocol !== "http:" || controlOrigin.hostname !== "127.0.0.1" || !controlOrigin.port) {
    throw new Error("ready control origin must be an explicit loopback HTTP listener");
  }

  if (candidate.bunVersion !== expectedBunVersion) {
    throw new Error(
      `browser harness requires Bun ${expectedBunVersion}, received ${String(candidate.bunVersion || "unknown")}`,
    );
  }

  if (!isString(candidate.stateDirectory) || !candidate.stateDirectory) {
    throw new Error("ready payload did not include an isolated state directory");
  }

  return {
    bunVersion: expectedBunVersion,
    controlOrigin: controlOrigin.origin,
    origin: origin.origin,
    stateDirectory: candidate.stateDirectory,
  };
}

async function stopHarness(
  child: ChildProcessWithoutNullStreams,
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
  controlOrigin: string,
  output: () => { stderr: string; stdout: string },
): Promise<void> {
  if (!child.killed && child.exitCode === null) {
    await fetch(`${controlOrigin}${runtimeHarnessProtocol.shutdownPath}`, { method: "POST" }).catch(() => {
      child.kill("SIGTERM");
    });
  }

  const result = await Promise.race([exited, delay(10_000).then(() => null)]);

  if (!result) {
    child.kill("SIGKILL");
    await exited;
    const captured = output();
    throw new Error(
      [
        "Browser runtime harness did not stop within 10 seconds and was killed",
        `stdout:\n${sanitizeProcessOutput(captured.stdout)}`,
        `stderr:\n${sanitizeProcessOutput(captured.stderr)}`,
      ].join("\n"),
    );
  }

  if (result.code !== 0) {
    const captured = output();
    throw new Error(
      [
        `Browser runtime harness exited with code ${result.code} (signal=${result.signal || "none"})`,
        `stdout:\n${sanitizeProcessOutput(captured.stdout)}`,
        `stderr:\n${sanitizeProcessOutput(captured.stderr)}`,
      ].join("\n"),
    );
  }
}

async function terminateChild(
  child: ChildProcessWithoutNullStreams,
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await exited;
}

function sanitizeProcessOutput(input: string): string {
  return sanitizeConsoleText(input || "<empty>");
}

function boundedTail(input: string): string {
  return input.length > 40_000 ? input.slice(-40_000) : input;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
