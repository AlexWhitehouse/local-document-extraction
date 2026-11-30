import { createTestControlDatabase, type TestControlDatabase } from "./testing/controlDatabaseFixture";
import { expect, test } from "bun:test";

import { MAX_ACCOUNT_PASSWORD_LENGTH, MIN_ACCOUNT_PASSWORD_LENGTH } from "../../shared/accountPasswordPolicy";
import { createTestLocalApplication as createLocalApplication } from "./testing/localApplicationFixture";
import { createLocalAuth } from "./localAuth";
import type { LocalMailMessage } from "./localMailSink";

const baseURL = "http://127.0.0.1:8787";

const email = "ada@example.com";

const complexityError = {
  error: { code: "password_policy_not_met", message: "Password must meet all complexity requirements." },
};

const shortError = { code: "PASSWORD_TOO_SHORT", message: "At least 8 characters" };

const longError = { code: "PASSWORD_TOO_LONG", message: "At most 128 characters" };

function passwordOfLength(length: number): string {
  return "A1!+&=" + "a".repeat(length - 6);
}

const belowMin = passwordOfLength(MIN_ACCOUNT_PASSWORD_LENGTH - 1);

const atMin = passwordOfLength(MIN_ACCOUNT_PASSWORD_LENGTH);

const atMax = passwordOfLength(MAX_ACCOUNT_PASSWORD_LENGTH);

const aboveMax = passwordOfLength(MAX_ACCOUNT_PASSWORD_LENGTH + 1);

const weakPassword = "password";

type Encoding = "json" | "form" | "multipart" | "vendor-json";

function post(path: string, fields: Record<string, string>, encoding: Encoding = "json"): Request {
  switch (encoding) {
    case "json":
    case "vendor-json":
      return new Request(baseURL + path, {
        method: "POST",
        headers: { "content-type": encoding === "json" ? "application/json; charset=utf-8" : "application/vnd.test+json" },
        body: JSON.stringify(fields),
      });
    case "form":
      return new Request(baseURL + path, { method: "POST", body: new URLSearchParams(fields) });
    case "multipart": {
      const body = new FormData();

      for (const [field, value] of Object.entries(fields)) {
        body.set(field, value);
      }

      return new Request(baseURL + path, { method: "POST", body });
    }
  }
}

async function passwordContractFixture(database: TestControlDatabase) {
  const messages: LocalMailMessage[] = [];

  const auth = await createLocalAuth({
    baseURL,
    pool: database.pool,
    mailSink: {
      capture: async (message) => {
        messages.push(message);
      },
    },
    secret: "01234567890123456789012345678901",
  });

  return { application: createLocalApplication({ auth }), messages };
}

const signUpCases = [
  ["JSON below the minimum", "json", belowMin, 400, shortError],
  ["JSON at the minimum", "json", atMin, 200, null],
  ["JSON at the maximum", "json", atMax, 200, null],
  ["JSON above the maximum", "json", aboveMax, 400, longError],
  ["JSON lacking complexity", "json", weakPassword, 400, complexityError],
  ["form below the minimum", "form", belowMin, 400, shortError],
  ["form at the minimum", "form", atMin, 200, null],
  ["form at the maximum", "form", atMax, 200, null],
  ["form above the maximum", "form", aboveMax, 400, longError],
  ["form lacking complexity", "form", weakPassword, 400, complexityError],
  ["multipart", "multipart", atMin, 415, { code: "UNSUPPORTED_MEDIA_TYPE" }],
  ["vendor JSON", "vendor-json", atMin, 415, { code: "UNSUPPORTED_MEDIA_TYPE" }],
] as const;

test.each(signUpCases)("sign-up accepts or rejects %s", async (_name, encoding, password, status, error) => {
  await using database = await createTestControlDatabase();
  const { application } = await passwordContractFixture(database);
  const response = await application(post("/api/auth/sign-up/email", { name: "Ada Lovelace", email, password }, encoding));

  expect(response.status).toBe(status);

  if (error) await expect(response.json()).resolves.toMatchObject(error);
});

const resetCases = [
  ["JSON below the minimum", "json", belowMin, 400, shortError],
  ["JSON at the minimum", "json", atMin, 200, null],
  ["JSON at the maximum", "json", atMax, 200, null],
  ["JSON above the maximum", "json", aboveMax, 400, longError],
  ["JSON lacking complexity", "json", weakPassword, 400, complexityError],
  ["form", "form", atMin, 415, { code: "UNSUPPORTED_MEDIA_TYPE" }],
  ["multipart", "multipart", atMin, 415, { code: "UNSUPPORTED_MEDIA_TYPE" }],
  ["vendor JSON", "vendor-json", atMin, 415, { code: "UNSUPPORTED_MEDIA_TYPE" }],
] as const;

test.each(resetCases)("password reset accepts or rejects %s", async (_name, encoding, newPassword, status, error) => {
  await using database = await createTestControlDatabase();
  const { application, messages } = await passwordContractFixture(database);
  const signUp = await application(post("/api/auth/sign-up/email", { name: "Ada Lovelace", email, password: "Strong1!" }));
  expect(signUp.status).toBe(200);

  const resetLink = await application(post("/api/auth/request-password-reset", { email, redirectTo: "/reset-password" }));
  expect(resetLink.status).toBe(200);

  const resetUrl = messages.find((message) => message.type === "account_password_reset")?.text.match(/https?:\/\/\S+/)?.[0];

  if (!resetUrl) throw new Error("The password reset email did not contain a link");
  const token = new URL(resetUrl).pathname.split("/").at(-1);

  if (!token) throw new Error("The password reset link did not contain a token");
  const response = await application(post("/api/auth/reset-password", { token, newPassword }, encoding));
  expect(response.status).toBe(status);

  if (error) await expect(response.json()).resolves.toMatchObject(error);
});
