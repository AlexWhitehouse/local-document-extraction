import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLocalConfiguration } from "../backend/src/localConfiguration";
import { renderInstallerConfiguration } from "../backend/src/localConfigurationFile";
import { inTerminal } from "./installerTestSupport";
import { checkServiceConnections } from "./managedServices";
import {
  collectDataConfiguration,
  collectInstallerConfiguration,
  shouldPromptForConfiguration,
} from "./installerConfiguration";

function answers(responses: string[]) {
  const questions: { question: string; secret: boolean }[] = [];
  const messages: string[] = [];

  return {
    questions,
    messages,
    prompt: {
      async ask(question: string, secret = false) {
        questions.push({ question, secret });
        const response = responses.shift();

        if (response === undefined) throw new Error(`Unexpected question: ${question}`);

        return response;
      },
      say(message: string) {
        messages.push(message);
      },
    },
  };
}

describe("first-install configuration", () => {
  test("rejects either invalid installation secret before creating config.env and allows a retry", async () => {
    const directory = await mkdtemp(join(tmpdir(), "installer-secret-validation-"));

    try {
      const configFile = join(directory, "config.env");

      const setup = (secrets: Record<string, string>) => Bun.spawnSync([
        process.execPath, "--no-env-file", join(import.meta.dir, "installSetup.ts"), configFile, directory, "non-interactive",
      ], { env: { HOME: process.env.HOME!, PATH: process.env.PATH!, ...secrets }, stderr: "pipe" });

      const valid = { BETTER_AUTH_SECRET: "a".repeat(32), MODEL_CREDENTIAL_KEY: "c".repeat(64) };

      for (const name of ["BETTER_AUTH_SECRET", "MODEL_CREDENTIAL_KEY"]) {
        const result = setup({ ...valid, [name]: "fixture-invalid-secret" });
        expect(result.exitCode).toBe(1);
        const output = Buffer.from(result.stderr).toString();
        expect(output).toContain(name);
        expect(output).not.toContain("fixture-invalid-secret");
        expect(await Bun.file(configFile).exists()).toBe(false);
      }

      expect(setup(valid).exitCode).toBe(0);
      expect(await Bun.file(configFile).exists()).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("setup and doctor accept remote S3 credentials without bucket listing permission", async () => {
    const objects = new Map<string, string>();
    const bucketRequests: string[] = [];

    const endpoint = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        const { pathname, searchParams } = new URL(request.url);

        if (pathname === "/fixture-bucket") {
          bucketRequests.push(request.method);

          if (searchParams.has("versioning")) return new Response("<VersioningConfiguration/>");

          if (searchParams.has("object-lock"))
            return new Response("<Error><Code>ObjectLockConfigurationNotFoundError</Code></Error>", { status: 404 });

          return new Response(null, { status: 403 });
        }

        if (request.method === "PUT") {
          if (request.headers.get("if-none-match") === "*" && objects.has(pathname)) return new Response(null, { status: 412 });

          objects.set(pathname, await request.text());

          return new Response(null);
        }

        if (request.method === "DELETE") {
          objects.delete(pathname);

          return new Response(null, { status: 204 });
        }

        const body = objects.get(pathname);

        if (!body) return new Response(null, { status: 404 });

        return new Response(request.method === "HEAD" ? null : body, {
          headers: { "Content-Length": String(Buffer.byteLength(body)), "Content-Type": "text/plain" },
        });
      },
    });

    try {
      const settings = await collectDataConfiguration({ state: tmpdir(), environment: {
        DOCUMENT_EXTRACTION_S3_ENDPOINT: endpoint.url.origin,
        DOCUMENT_EXTRACTION_S3_BUCKET: "fixture-bucket",
        DOCUMENT_EXTRACTION_S3_REGION: "us-east-1",
        DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID: "fixture-access-id",
        DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY: "fixture-access-key",
      } });

      const configuration = readLocalConfiguration({ environment: {
        ...settings, DOCUMENT_EXTRACTION_MANAGED_SERVICES: "", DOCUMENT_EXTRACTION_POSTGRES_URL: "",
      } });

      await checkServiceConnections(configuration);
      expect(bucketRequests).toEqual(["GET", "GET", "GET", "GET"]);
      expect(objects.size).toBe(0);
    } finally {
      await endpoint.stop(true);
    }
  });

  test("local defaults ask only three questions and keep email login usable", async () => {
    const fixture = answers(["", "", ""]);
    expect(await collectInstallerConfiguration(fixture.prompt)).toMatchObject({
      AUTH_GOOGLE_ENABLED: "false",
      AUTH_EMAIL_PASSWORD_ENABLED: "true",
      EMAIL_PROVIDER: "local",
      AUTH_REQUIRE_EMAIL_VERIFICATION: "true",
    });
    expect(fixture.questions).toHaveLength(3);
  });

  test("configures the public origin, Google, Cloudflare and optional verification", async () => {
    const fixture = answers([
      "yes",
      "https://docs.example.com/",
      "y",
      "test-client",
      "test-google-secret",
      "",
      "y",
      "a".repeat(32),
      "test-email-token",
      "sender@example.com",
      "Example App",
      "",
    ]);

    expect(await collectInstallerConfiguration(fixture.prompt)).toMatchObject({
      BETTER_AUTH_URL: "https://docs.example.com",
      AUTH_GOOGLE_ENABLED: "true",
      GOOGLE_CLIENT_ID: "test-client",
      GOOGLE_CLIENT_SECRET: "test-google-secret",
      AUTH_EMAIL_PASSWORD_ENABLED: "true",
      EMAIL_PROVIDER: "cloudflare",
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      CLOUDFLARE_EMAIL_API_TOKEN: "test-email-token",
      EMAIL_FROM_ADDRESS: "sender@example.com",
      EMAIL_FROM_NAME: "Example App",
      AUTH_REQUIRE_EMAIL_VERIFICATION: "true",
    });
    expect(fixture.questions.filter((q) => q.secret).map((q) => q.question)).toEqual([
      "Google client secret (hidden)",
      "Cloudflare Email API token (hidden)",
    ]);
    expect(fixture.messages.join("\n")).toContain("https://docs.example.com/api/auth/callback/google");
    expect(fixture.messages.join("\n")).not.toContain("test-google-secret");
    expect(fixture.messages.join("\n")).not.toContain("test-email-token");
  });

  test("Google-only access skips signup verification even with Cloudflare", async () => {
    const fixture = answers([
      "n",
      "y",
      "test-client",
      "test-secret",
      "n",
      "y",
      "b".repeat(32),
      "test-token",
      "sender@example.com",
      "",
    ]);

    expect(await collectInstallerConfiguration(fixture.prompt)).toMatchObject({
      AUTH_EMAIL_PASSWORD_ENABLED: "false",
      AUTH_REQUIRE_EMAIL_VERIFICATION: "true",
      EMAIL_PROVIDER: "cloudflare",
    });
    expect(fixture.questions.some((q) => q.question.startsWith("Require email verification"))).toBe(false);
  });

  test("retries invalid answers without reflecting values, and allows declining verification", async () => {
    const fixture = answers([
      "perhaps",
      "y",
      "https://bad.example/path",
      "https://docs.example.com",
      "n",
      "y",
      "not-an-account",
      "c".repeat(32),
      "",
      "test-token",
      "invalid-email",
      "sender@example.com",
      "N".repeat(201),
      "Example",
      "n",
    ]);

    const settings = await collectInstallerConfiguration(fixture.prompt);
    expect(settings.AUTH_REQUIRE_EMAIL_VERIFICATION).toBe("false");
    expect(settings.EMAIL_FROM_NAME).toBe("Example");
    const messages = fixture.messages.join("\n");

    for (const input of ["not-an-account", "test-token", "invalid-email", "N".repeat(201)])
      expect(messages).not.toContain(input);
    expect(messages).toContain("Please answer yes or no");
  });

  test("noninteractive installs never prompt and explicit interactive mode requires a terminal", () => {
    expect(shouldPromptForConfiguration("auto", false)).toBe(false);
    expect(shouldPromptForConfiguration("auto", true)).toBe(true);
    expect(shouldPromptForConfiguration("non-interactive", true)).toBe(false);
    expect(() => shouldPromptForConfiguration("interactive", false)).toThrow("requires a terminal");
    expect(() => shouldPromptForConfiguration("invalid", true)).toThrow("Invalid installer setup mode");
  });

  test("saved values round-trip through Bun dotenv without credential expansion or corruption", async () => {
    const directory = await mkdtemp(join(tmpdir(), "installer-dotenv-"));

    try {
      const values = [
        "",
        "plain",
        "name with spaces # hash",
        "double\"single'quote",
        "all\"three'quotes`",
        "literal\\n\\r",
        "back\\slash",
        "trailing\\",
        "test$HOME${PATH}#token",
        "back\\$HOME",
        "$(ignored)`ignored`",
        "Unicode café",
      ];

      const settings = Object.fromEntries(values.map((value, index) => [`SETUP_PROBE_${index}`, value]));
      const contents = renderInstallerConfiguration("# comment\nSETUP_PROBE_1=old\nUNRELATED=kept\n", settings);
      expect(contents).toContain("# comment\n");
      expect(contents).toContain("UNRELATED=kept");
      expect(contents.match(/^SETUP_PROBE_1=/gm)).toHaveLength(1);
      await writeFile(join(directory, "config.env"), contents, { mode: 0o600 });

      const child = Bun.spawn(
        [
          process.execPath,
          "--env-file=config.env",
          "-e",
          `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(settings))}.map(key => [key, process.env[key]]))))`,
        ],
        {
          cwd: directory,
          env: { HOME: process.env.HOME!, PATH: process.env.PATH! },
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      expect(JSON.parse(await new Response(child.stdout).text())).toEqual(settings);
      expect(await child.exited).toBe(0);
      expect(() => renderInstallerConfiguration("", { BAD: "line\ninjection" })).toThrow();
      expect(() => renderInstallerConfiguration("", { "BAD=KEY": "value" })).toThrow();
      expect(() => renderInstallerConfiguration("", { BAD: "all\"three'quotes`#" })).toThrow("cannot be saved safely");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("a real terminal hides secrets and cancellation saves no answers", async () => {
    const directory = await mkdtemp(join(tmpdir(), "installer-terminal-"));
    const destination = join(directory, "answers.json");
    const script = join(directory, "prompt.ts");
    await writeFile(
      script,
      `import {createSetupTerminal,collectInstallerConfiguration} from ${JSON.stringify(join(import.meta.dir, "installerConfiguration.ts"))}; const prompt=createSetupTerminal(); try { const settings=await collectInstallerConfiguration(prompt); await Bun.write(${JSON.stringify(destination)},JSON.stringify(settings)); } catch(error) { console.error(error.message); process.exitCode=1; } finally { prompt.close(); }`,
    );
    const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, TERM: "xterm" };

    try {
      const secret = "synthetic-secret-$HOME-123";

      const result = await inTerminal(
        [process.execPath, "--no-env-file", script],
        [
          ["reverse proxy? [y/N]: ", "y\n"],
          ["Public app URL (for example https://documents.example.com): ", "https://docs.example.com\n"],
          ["Google sign-in? [y/N]: ", "y\n"],
          ["Google client ID: ", "synthetic-client\n"],
          ["Google client secret (hidden): ", `${secret}\n`],
          ["email and password login? [Y/n]: ", "y\n"],
          ["with Cloudflare? [y/N]: ", "n\n"],
        ],
        { cwd: directory, env },
      );

      expect(result.code).toBe(0);
      expect(result.answered).toBe(7);
      expect(result.output).not.toContain(secret);
      expect(JSON.parse(await readFile(destination, "utf8"))).toMatchObject({
        BETTER_AUTH_URL: "https://docs.example.com",
        GOOGLE_CLIENT_SECRET: secret,
      });
      await rm(destination);

      const cancelled = await inTerminal(
        [process.execPath, "--no-env-file", script],
        [
          ["reverse proxy? [y/N]: ", "n\n"],
          ["Google sign-in? [y/N]: ", "y\n"],
          ["Google client ID: ", "synthetic-client\n"],
          ["Google client secret (hidden): ", `${secret}\u0003`],
        ],
        { cwd: directory, env },
      );

      expect(cancelled.code).not.toBe(0);
      expect(cancelled.output).not.toContain(secret);
      expect(cancelled.output).toContain("Setup cancelled");
      expect(await Bun.file(destination).exists()).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("installation data setup", () => {
  const state = join(tmpdir(), "installer-data-settings");
  const postgres = "postgresql://operator:example@localhost/extraction";

  const remoteObjects = {
    DOCUMENT_EXTRACTION_S3_ENDPOINT: "https://objects.example.test",
    DOCUMENT_EXTRACTION_S3_REGION: "us-east-1",
    DOCUMENT_EXTRACTION_S3_BUCKET: "example-bucket",
    DOCUMENT_EXTRACTION_S3_ACCESS_KEY_ID: "example-access",
    DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY: "example-secret",
  };

  test("Enter and non-interactive both configure the two local services with generated credentials", async () => {
    const fixture = answers([""]);
    const prompted = await collectDataConfiguration({ state, environment: {}, prompt: fixture.prompt });
    const unattended = await collectDataConfiguration({ state, environment: {} });

    for (const settings of [prompted, unattended]) {
      expect(settings.DOCUMENT_EXTRACTION_MANAGED_SERVICES).toBe("postgres,objects");
      expect(new URL(settings.DOCUMENT_EXTRACTION_POSTGRES_URL!).searchParams.get("host")).toContain("socket");
      expect(new URL(settings.DOCUMENT_EXTRACTION_S3_ENDPOINT!).hostname).toBe("127.0.0.1");
    }

    expect(prompted.DOCUMENT_EXTRACTION_POSTGRES_URL).not.toBe(unattended.DOCUMENT_EXTRACTION_POSTGRES_URL);
    expect(prompted.DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY).not.toBe(unattended.DOCUMENT_EXTRACTION_S3_SECRET_ACCESS_KEY);
    expect(fixture.questions).toEqual([{ question: "Choose 1 or 2 [1]", secret: false }]);
  });

  test("remote setup hides credentials and validates PostgreSQL, bucket policy and object access", async () => {
    const fixture = answers(["2", postgres, remoteObjects.DOCUMENT_EXTRACTION_S3_ENDPOINT, "", "example-bucket", "example-access", "example-secret"]);
    const checks: string[] = [];

    const settings = await collectDataConfiguration({
      state, environment: {}, prompt: fixture.prompt,
      postgresProbe: async (url) => { expect(url.href).toBe(postgres); checks.push("postgres"); },
      bucketPolicy: async (configuration) => { expect(configuration.bucket).toBe("example-bucket"); checks.push("policy"); },
      bucketProbe: async (_, options) => { expect(options?.writeOnce).toBe(true); checks.push("object"); },
    });

    expect(settings).toMatchObject({ DOCUMENT_EXTRACTION_MANAGED_SERVICES: "", ...remoteObjects });
    expect(checks).toEqual(["postgres", "policy", "object"]);
    expect(fixture.questions.filter(({ secret }) => secret).map(({ question }) => question)).toEqual([
      "PostgreSQL URL (hidden)", "S3 access key ID (hidden)", "S3 secret access key (hidden)",
    ]);
  });

  test("non-interactive settings allow one remote service, and failed checks reject the setup", async () => {
    const mixed = await collectDataConfiguration({
      state, environment: { DOCUMENT_EXTRACTION_POSTGRES_URL: postgres }, postgresProbe: async () => {},
    });

    expect(mixed.DOCUMENT_EXTRACTION_MANAGED_SERVICES).toBe("objects");
    const environment = { ...remoteObjects, DOCUMENT_EXTRACTION_POSTGRES_URL: postgres };

    await expect(collectDataConfiguration({
      state, environment,
      postgresProbe: async () => { throw new Error("PostgreSQL 16 or later is required."); },
      bucketPolicy: async () => { throw new Error("Unexpected bucket check"); },
    })).rejects.toThrow("PostgreSQL 16 or later");

    await expect(collectDataConfiguration({
      state, environment,
      postgresProbe: async () => {},
      bucketPolicy: async () => {},
      bucketProbe: async () => { throw new Error("Could not delete the test object."); },
    })).rejects.toThrow("Could not delete");
  });
});
