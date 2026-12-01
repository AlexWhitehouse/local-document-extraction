import { createTestControlDatabase } from "./testing/controlDatabaseFixture";
import { readTextFieldsResponse } from "./testing/responseFixture";
import type { JsonValue } from "../../shared/json";
import { fetchFixture } from "./testing/fetchFixture";
import { expect, test } from "bun:test";
import { createLocalAuth, type LocalAuthSettings } from "./localAuth";
import { setLocalAuthRequestPeerAddress } from "./localAuthClientAddress";
import { createTestLocalApplication as createLocalApplication } from "./testing/localApplicationFixture";
import { createLocalWorkspaceControl } from "./localWorkspaceControl";
import type { LocalMailMessage } from "./localMailSink";

const origin = "http://127.0.0.1:8787";

const signup = () =>
  new Request(`${origin}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Ada", email: "ada@example.org", password: "Strong1!" }),
  });

async function fixture(settings: LocalAuthSettings = {}) {
  const database = await createTestControlDatabase();
  const messages: LocalMailMessage[] = [];

  const auth = await createLocalAuth({
    ...settings,
    baseURL: origin,
    pool: database.pool,
    googleClientId: "test-google-client",
    googleClientSecret: "test-google-secret",
    secret: "01234567890123456789012345678901",
    mailSink: {
      capture: async (message) => {
        messages.push(message);
      },
    },
  });

  return { database, messages, auth };
}

test("default signup establishes a session and bootstraps a Workspace without mail", async () => {
  const { database, messages, auth } = await fixture();

  try {
    const response = await auth.handler(signup());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ user: { emailVerified: false } });
    expect(messages).toHaveLength(0);

    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");

    expect(cookie).not.toBe("");
    const application = createLocalApplication({ auth, workspaceControl: createLocalWorkspaceControl(database) });
    const workspaces = await application(new Request(`${origin}/v1/workspaces`, { headers: { cookie } }));
    expect(workspaces.status).toBe(200);
    expect(await workspaces.json()).toMatchObject({ workspaces: [expect.objectContaining({ role: "owner" })] });

    const signIn = await auth.handler(
      new Request(`${origin}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "ada@example.org", password: "Strong1!" }),
      }),
    );

    expect(signIn.status).toBe(200);
    expect(signIn.headers.getSetCookie().length).toBeGreaterThan(0);
    expect(messages).toHaveLength(0);
  } finally {
    await database.close();
  }
});

test("invite-only registration and disabled password login block uninvited signup without creating accounts", async () => {
  for (const settings of [{ signupEnabled: false }, { emailPasswordEnabled: false, googleEnabled: true }]) {
    const { database, messages, auth } = await fixture(settings);

    try {
      const response = await auth.handler(signup());
      expect(response.status).toBe(settings.signupEnabled === false ? 403 : 400);
      expect(await database.get("SELECT COUNT(*)::integer AS count FROM \"user\"")).toEqual({ count: 0 });
      expect(messages).toHaveLength(0);
    } finally {
      await database.close();
    }
  }
});

test("Google login needs explicit enablement even when a complete credential pair is present", async () => {
  for (const googleEnabled of [false, true]) {
    const { database, auth } = await fixture({ googleEnabled, signupEnabled: false });

    try {
      const response = await auth.handler(
        new Request(`${origin}/api/auth/sign-in/social`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "google", callbackURL: origin }),
        }),
      );

      expect(response.status).toBe(googleEnabled ? 200 : 404);

      if (googleEnabled)
        expect(new URL((await readTextFieldsResponse(response, "url")).url).hostname).toBe("accounts.google.com");
    } finally {
      await database.close();
    }
  }
});

test("verification uses the configured sender and ignores untrusted forwarding headers", async () => {
  const { database, messages, auth } = await fixture({
    requireEmailVerification: true,
    emailFrom: { email: "support@example.org", name: "My App" },
  });

  try {
    await auth.handler(signup());
    expect(messages[0]?.from).toEqual({ email: "support@example.org", name: "My App" });
    const url = messages[0]!.text.match(/https?:\/\/\S+/)![0];
    await auth.handler(new Request(url, { redirect: "manual" }));
    await auth.handler(
      new Request(`${origin}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.42",
          "x-forwarded-for": "203.0.113.99",
        },
        body: JSON.stringify({ email: "ada@example.org", password: "Strong1!" }),
      }),
    );
    const sessions = await database.all("SELECT \"ipAddress\" FROM \"session\"");
    expect(JSON.stringify(sessions)).not.toContain("203.0.113");
  } finally {
    await database.close();
  }
});

test("invite-only Google registration admits admins and invitees and gates existing accounts", async () => {
  const originalFetch = globalThis.fetch;
  const database = await createTestControlDatabase();
  let identity = "existing";
  const clientAddresses = new Map([["existing", "192.0.2.1"], ["new", "192.0.2.2"], ["operator", "192.0.2.3"]]);
  globalThis.fetch = fetchFixture(async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);

    if (url !== "https://oauth2.googleapis.com/token") throw new Error("Unexpected OAuth network request");
    const encode = (value: JsonValue) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const token = `${encode({ alg: "none" })}.${encode({ sub: identity, email: `${identity}@example.org`, email_verified: true, name: "Google User" })}.test`;

    return Response.json({
      access_token: "mock-access-token",
      token_type: "Bearer",
      expires_in: 3600,
      id_token: token,
    });
  });

  try {
    const authFor = (signupEnabled: boolean) =>
      createLocalAuth({
        baseURL: origin,
        pool: database.pool,
        signupEnabled,
        adminEmails: ["operator@example.org"],
        googleEnabled: true,
        googleClientId: "test-google-client",
        googleClientSecret: "test-google-secret",
        secret: "01234567890123456789012345678901",
        mailSink: { capture: async () => {} },
      });

    const completeGoogleLogin = async (signupEnabled: boolean) => {
      const auth = await authFor(signupEnabled);

      const request = new Request(`${origin}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "google", callbackURL: origin, errorCallbackURL: `${origin}/auth`, requestSignUp: true }),
      });

      setLocalAuthRequestPeerAddress(request, clientAddresses.get(identity));
      const start = await auth.handler(request);

      const state = new URL((await readTextFieldsResponse(start, "url")).url).searchParams.get("state")!;

      const cookie = start.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");

      return auth.handler(
        new Request(`${origin}/api/auth/callback/google?code=mock-code&state=${encodeURIComponent(state)}`, {
          headers: { cookie },
        }),
      );
    };

    const created = await completeGoogleLogin(true);
    expect(created.headers.get("location")).toBe(origin);
    expect(await database.get("SELECT COUNT(*)::integer AS count FROM \"user\"")).toEqual({ count: 1 });
    const existingId = (await database.get<{ id: string }>("SELECT id FROM \"user\" WHERE email = 'existing@example.org'"))!.id;
    const control = createLocalWorkspaceControl(database, { signupEnabled: false, adminEmails: ["operator@example.org"] });
    const existing = await completeGoogleLogin(false);
    expect(new URL(existing.headers.get("location")!).pathname).toBe("/auth");
    expect(new URL(existing.headers.get("location")!).searchParams.get("error")).toBe("ACCESS_REQUIRED");
    identity = "new";
    const blocked = await completeGoogleLogin(false);
    expect(new URL(blocked.headers.get("location")!).searchParams.get("error")).toBe("INVITATION_REQUIRED");
    expect(await database.get("SELECT COUNT(*)::integer AS count FROM \"user\"")).toEqual({ count: 1 });
    identity = "operator";
    expect((await completeGoogleLogin(false)).headers.get("location")).toBe(origin);
    const operatorId = (await database.get<{ id: string }>("SELECT id FROM \"user\" WHERE email = 'operator@example.org'"))!.id;
    const workspace = (await control.listAcceptedWorkspaces({ userId: operatorId }))[0]!;

    for (const email of ["existing@example.org", "new@example.org"]) {
      await control.createInvitation({ workspaceId: workspace.id, inviterUserId: operatorId, email });
      identity = email.split("@")[0]!;
      expect((await completeGoogleLogin(false)).headers.get("location")).toBe(origin);
    }

    expect(await control.listAcceptedWorkspaces({ userId: existingId })).toHaveLength(1);
    expect((await completeGoogleLogin(false)).headers.get("location")).toBe(origin);
    expect(await database.get("SELECT COUNT(*)::integer AS count FROM \"user\"")).toEqual({ count: 3 });
  } finally {
    globalThis.fetch = originalFetch;
    await database.close();
  }
});
