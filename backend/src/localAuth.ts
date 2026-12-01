import {
  MAX_ACCOUNT_PASSWORD_LENGTH,
  MIN_ACCOUNT_PASSWORD_LENGTH,
  unmetAccountPasswordRequirements,
} from "../../shared/accountPasswordPolicy";
import { isJsonObject, parseJson, isString } from "../../shared/json";
import { betterAuth } from "better-auth";
import { createAuthMiddleware, APIError } from "better-auth/api";
import { createLocalAccountAccess } from "./localAccountAccess";
import { admin } from "better-auth/plugins/admin";
import { jwt } from "better-auth/plugins/jwt";
import { requireMcpAuth } from "@better-auth/mcp";
import { defaultAc, userAc } from "better-auth/plugins/admin/access";
import type { Pool } from "pg";
import { postgresDatabase } from "./postgresConnection";

import { renderAccountEmailVerificationEmail, renderAccountPasswordResetEmail } from "./lib/email/accountEmails";
import type { LocalMailSink } from "./localMailSink";
import { createLocalAuthRateLimitStorage } from "./localAuthRateLimit";
import { LOCAL_AUTH_CLIENT_ADDRESS_HEADER, localAuthRequestHeaders } from "./localAuthClientAddress";
import { createMcpProviderPolicy, type McpAuthorization, type McpConfiguration } from "./mcp/authorization";
import { errorResponse, HttpError, httpErrorResponse } from "./lib/http";

type LocalAuthLogger = {
  error(message: string, cause: unknown): void;
};

export type LocalAuth = {
  mcp?: McpAuthorization;
  getSession(request: Request): Promise<LocalSession | null>;
  handler(request: Request, readOnly?: boolean): Promise<Response>;
  isTrustedOrigin?(origin: string): boolean;
};

export type LocalSession = {
  id: string;
  /** The Better Auth session, distinct from the user id, for state owned by one signed-in browser session. */
  sessionId?: string;
  createdAt?: number;
  email: string;
  name: string;
  role?: string;
  impersonatedBy?: string;
  /** Revalidate the persisted session immediately before delivering live data. */
  isActive?: () => Promise<boolean>;
};

export type LocalAuthSettings = {
  mcp?: McpConfiguration;
  emailPasswordEnabled?: boolean;
  googleEnabled?: boolean;
  signupEnabled?: boolean;
  requireEmailVerification?: boolean;
  trustedOrigins?: string[];
  trustedIpHeaders?: string[];
  emailFrom?: { name: string; email: string };
};

function authPlugins(baseURL: string, mcpPlugin: ReturnType<typeof createMcpProviderPolicy>["plugin"]) {
  return [
    jwt({ jwt: { issuer: `${new URL(baseURL).origin}/api/auth` } }),
    mcpPlugin,
    admin({
      roles: {
        admin: defaultAc.newRole({ user: ["list", "set-role", "ban", "impersonate"], session: [] }),
        user: userAc,
      },
    }),
  ];
}

export async function createLocalAuth({
  adminEmails = [],
  baseURL,
  pool,
  googleClientId,
  googleClientSecret,
  emailPasswordEnabled = true,
  googleEnabled = false,
  signupEnabled = true,
  requireEmailVerification = false,
  trustedOrigins = [],
  trustedIpHeaders = [],
  emailFrom,
  mcp: mcpConfiguration,
  logger = console,
  mailSink,
  secret,
}: LocalAuthSettings & {
  adminEmails?: string[];
  baseURL: string;
  pool: Pool;
  googleClientId?: string;
  googleClientSecret?: string;
  logger?: LocalAuthLogger;
  mailSink: LocalMailSink;
  secret: string;
}): Promise<LocalAuth> {
  const database = postgresDatabase(pool);
  const allowedOrigins = localTrustedOrigins(baseURL, trustedOrigins);
  const access = createLocalAccountAccess(database, { signupEnabled, adminEmails });

  const configuredGoogleClientId = googleClientId?.trim();
  const configuredGoogleClientSecret = googleClientSecret?.trim();

  const socialProviders =
    googleEnabled && configuredGoogleClientId && configuredGoogleClientSecret
      ? {
          google: {
            clientId: configuredGoogleClientId,
            clientSecret: configuredGoogleClientSecret,
            disableSignUp: false,
            prompt: "select_account" as const,
          },
        }
      : undefined;

  type ProviderConfiguration = { socialProviders?: typeof socialProviders };

  const providerConfiguration: ProviderConfiguration = {};

  if (socialProviders) providerConfiguration.socialProviders = socialProviders;

  const configuration = mcpConfiguration ?? { enabled: false, sensitiveActions: false };
  const mcpPolicy = createMcpProviderPolicy({ database, secret, baseURL, configuration, requireEmailVerification });

  const auth = betterAuth({
    advanced: {
      ipAddress: {
        ipAddressHeaders: [LOCAL_AUTH_CLIENT_ADDRESS_HEADER],
        ipv6Subnet: 64,
      },
    },
    appName: "Document Extraction",
    baseURL,
    database: pool,
    secret,
    session: { deferSessionRefresh: true },
    disabledPaths: ["/token"],
    rateLimit: { enabled: true, customStorage: createLocalAuthRateLimitStorage(database) },
    trustedOrigins: allowedOrigins,
    emailAndPassword: {
      enabled: emailPasswordEnabled,
      disableSignUp: false,
      minPasswordLength: MIN_ACCOUNT_PASSWORD_LENGTH,
      maxPasswordLength: MAX_ACCOUNT_PASSWORD_LENGTH,
      requireEmailVerification,
      resetPasswordTokenExpiresIn: 60 * 60,
      revokeSessionsOnPasswordReset: true,
      onPasswordReset: async ({ user }) => { await mcpPolicy.grants.revokeUser(user.id); },
      sendResetPassword: async ({ user, url }) => {
        await captureMail(mailSink, logger, {
          ...renderAccountPasswordResetEmail({ resetUrl: url, from: emailFrom }),
          to: user.email,
          type: "account_password_reset",
        });
      },
      customSyntheticUser: ({ coreFields, additionalFields, id }) => ({
        ...coreFields,
        role: "user",
        banned: false,
        banReason: null,
        banExpires: null,
        ...additionalFields,
        id,
      }),
    },
    emailVerification: {
      sendOnSignUp: requireEmailVerification,
      sendOnSignIn: requireEmailVerification,
      autoSignInAfterVerification: true,
      sendVerificationEmail: async ({ user, url }) => {
        await captureMail(mailSink, logger, {
          ...renderAccountEmailVerificationEmail({ verificationUrl: url, from: emailFrom }),
          to: user.email,
          type: "account_email_verification",
        });
      },
    },
    ...providerConfiguration,
    plugins: authPlugins(baseURL, mcpPolicy.plugin),
    hooks: {
      before: createAuthMiddleware(async (context) => {
        const { path, body } = context;

        if (path === "/sign-up/email" || path === "/reset-password" || path === "/change-password") {
          // Better Auth has already decoded the body using the route's accepted media types.
          const password = path === "/sign-up/email" ? body?.password : body?.newPassword;

          if (isString(password)) {
            const unmet = unmetAccountPasswordRequirements(password);
            const lengthFailure = unmet.find((requirement) => "code" in requirement);

            if (path !== "/change-password" && lengthFailure) {
              throw new APIError("BAD_REQUEST", { code: lengthFailure.code, message: lengthFailure.label });
            }

            // Preserve the change-password response contract. Better Auth handles its maximum.
            if (unmet.some((requirement) => requirement.id !== "max_length")) {
              return errorResponse(400, "password_policy_not_met", "Password must meet all complexity requirements.");
            }
          }
        }

        // With verification enabled, Better Auth deliberately masks 403s thrown
        // during user creation as generic success. Reject before that catch.
        if (path === "/sign-up/email" && isString(body?.email) && !await access.canRegister(body.email)) {
          throw new APIError("FORBIDDEN", { code: "INVITATION_REQUIRED", message: "Sign-up is by invitation only. Ask a workspace admin to invite this email address." });
        }
      }),
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session, request) => {
            if (signupEnabled || session.impersonatedBy) return;

            // Better Auth may create the first session before its user transaction commits.
            const user = await request?.context.internalAdapter.findUserById(session.userId);
            const role = user && "role" in user && isString(user.role) ? user.role : null;

            if (!await access.qualifies(session.userId, user ? { email: user.email, role } : undefined)) {
              throw new APIError("FORBIDDEN", { code: "ACCESS_REQUIRED", message: "This account doesn't have access to any workspace. Ask a workspace admin to invite you." });
            }
          },
        },
      },
      user: {
        create: {
          before: async (user) => {
            if (!await access.canRegister(user.email)) {
              throw new APIError("FORBIDDEN", { code: "INVITATION_REQUIRED", message: "Sign-up is by invitation only. Ask a workspace admin to invite this email address." });
            }

            // Only nonblank email addresses seed the persisted admin role.
            if (user.email.trim() && access.isConfiguredAdminEmail(user.email)) {
              return { data: { ...user, role: "admin" } };
            }
          },
        },
      },
    },
  });

  await auth.$context;

  const readSession = (headers: Headers) => auth.api.getSession({
    headers, query: { disableRefresh: true, disableCookieCache: true },
  });

  const sessionAllowed = async (session: NonNullable<Awaited<ReturnType<typeof readSession>>>) =>
    Boolean("impersonatedBy" in session.session && session.session.impersonatedBy) || await access.qualifies(session.user.id);

  const localAuth: LocalAuth = {
    isTrustedOrigin: (origin) => allowedOrigins.includes(origin),
    getSession: async (request) => {
      // OAuth credentials never acquire browser authority, even with cookies.
      if (request.headers.has("authorization")) return null;
      const session = await readSession(localAuthRequestHeaders(request, trustedIpHeaders));

      if (!session?.user?.id || !await sessionAllowed(session)) {
        return null;
      }

      const localSession: LocalSession = {
        id: session.user.id,
        sessionId: session.session.id,
        createdAt: session.session.createdAt.getTime(),
        email: session.user.email,
        name: session.user.name,
        isActive: async () =>
          (Boolean("impersonatedBy" in session.session && session.session.impersonatedBy) || await access.qualifies(session.user.id)) && Boolean(
            await database.get(`SELECT 1 FROM "session" s JOIN "user" u ON u.id = s."userId"
          WHERE s.id = $1 AND s."userId" = $2 AND s."expiresAt" > $3
          AND (u.banned IS NOT TRUE OR (u."banExpires" IS NOT NULL AND u."banExpires" <= $4))`, session.session.id, session.user.id, new Date().toISOString(), new Date().toISOString()),
          ),
      };

      if ("role" in session.user && isString(session.user.role)) localSession.role = session.user.role;

      if ("impersonatedBy" in session.session && isString(session.session.impersonatedBy)) localSession.impersonatedBy = session.session.impersonatedBy;

      return localSession;
    },
    handler: async (request, readOnly) => {
      if (readOnly) {
        const session = await readSession(localAuthRequestHeaders(request, trustedIpHeaders));

        return Response.json(session && await sessionAllowed(session) ? session : null, { headers: { "cache-control": "no-store" } });
      }

      request = new Request(request, { headers: localAuthRequestHeaders(request, trustedIpHeaders) });
      const mcpRejection = await mcpPolicy?.guardAuthRequest(request);

      if (mcpRejection) return mcpRejection;
      const session = await readSession(request.headers);

      if (session && !await sessionAllowed(session)) {
        const path = new URL(request.url).pathname;

        if (path === "/api/auth/get-session") return Response.json(null);

        if (path !== "/api/auth/sign-out") {
          // Treat revoked browser authority as signed out while preserving OAuth
          // state cookies and public recovery/sign-in routes.
          const context = await auth.$context;
          const sessionCookieName = context.authCookies.sessionToken.name;
          const headers = new Headers(request.headers);
          const remainingCookies = (headers.get("cookie") ?? "").split(";").filter((cookie) => cookie.trim().split("=", 1)[0] !== sessionCookieName);
          headers.set("cookie", remainingCookies.join(";"));
          request = new Request(request, { headers });

          return auth.handler(request);
        }
      }

      return (await validateLocalAdminAction(request, session?.user)) ?? auth.handler(request);
    },
  };

  {
    localAuth.mcp = {
      configuration,
      resource: mcpPolicy.resource,
      database,
      grants: mcpPolicy.grants,
      consentInfo: (oauthQuery) => mcpPolicy.consentInfo(oauthQuery, async (clientId) => {
        const context = await auth.$context;

        const client = await context.adapter.findOne<{ clientId: string; name?: string; uri?: string; disabled?: boolean }>({
          model: "oauthClient", where: [{ field: "clientId", value: clientId }],
        });

        if (!client || client.disabled) throw new HttpError(400, "mcp_client_unavailable", "This app is no longer available.");

        return { client_id: client.clientId, client_name: client.name, client_uri: client.uri };
      }),
      consent: async ({ request, oauthQuery, accept, grantId, scopes }) => {
        if (!signupEnabled && !(await localAuth.getSession(request))) throw new HttpError(401, "unauthorized", "Sign in to continue.");
        const headers = localAuthRequestHeaders(request, trustedIpHeaders);
        headers.set("content-type", "application/json");
        headers.delete("content-length");

        type ConsentSubmission = { oauth_query: string; accept: boolean; scope?: string };

        const consentBody: ConsentSubmission = { oauth_query: oauthQuery, accept };

        if (scopes) consentBody.scope = scopes.join(" ");

        const response = await mcpPolicy.consentContext.run(grantId ?? "denied", () => auth.handler(new Request(
          `${new URL(baseURL).origin}/api/auth/oauth2/consent`, {
            method: "POST", headers,
            body: JSON.stringify(consentBody),
          },
        )));

        const result = parseJson(await response.text());

        if (!response.ok || !isJsonObject(result) || !isString(result.url)) {
          throw new HttpError(400, "mcp_authorization_invalid", "This connection request could not be completed. Connect the app again.");
        }

        return result.url;
      },
      protect: (request, handler) => requireMcpAuth(auth, async (verifiedRequest, claims) => {
        try {
          return await handler(verifiedRequest, await mcpPolicy.actor(claims));
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;

          return httpErrorResponse(error);
        }
      }, { resource: mcpPolicy.resource, requiredScopes: ["workspace:read"] })(request),
    };
  }

  return localAuth;
}

/** Admin-plugin guard rails Better Auth does not provide itself. */
async function validateLocalAdminAction(
  request: Request,
  sessionUser: { id: string; role?: string | null } | undefined,
): Promise<Response | null> {
  if (request.method !== "POST" || sessionUser?.role !== "admin") {
    return null;
  }

  const path = decodeURIComponent(new URL(request.url).pathname).replace(/\/+$/, "");

  if (path !== "/api/auth/admin/set-role" && path !== "/api/auth/admin/ban-user") {
    return null;
  }

  const decoded = await request
    .clone()
    .text()
    .then(parseJson)
    .catch(() => null);

  const body = isJsonObject(decoded) ? decoded : null;

  if (path === "/api/auth/admin/set-role" && isString(body?.userId) && body.userId === sessionUser.id) {
    return Response.json(
      {
        code: "local_admin_self_role_change_not_allowed",
        message: "Application admins cannot change their own role.",
      },
      { status: 400 },
    );
  }

  if (path === "/api/auth/admin/set-role" && body?.role !== "admin" && body?.role !== "user") {
    return Response.json(
      {
        code: "local_application_role_not_allowed",
        message: "Application roles must be admin or user.",
      },
      { status: 400 },
    );
  }

  if (path === "/api/auth/admin/ban-user" && (!isString(body?.banReason) || !body.banReason.trim())) {
    return Response.json(
      {
        code: "local_admin_ban_reason_required",
        message: "A ban reason is required.",
      },
      { status: 400 },
    );
  }

  return null;
}

async function captureMail(
  mailSink: LocalMailSink,
  logger: LocalAuthLogger,
  message: Parameters<LocalMailSink["capture"]>[0],
): Promise<void> {
  try {
    await mailSink.capture(message);
  } catch {
    const error = new Error("Transactional email delivery failed. Check the configured email provider.");
    logger.error("Transactional email delivery failed", error);
    throw error;
  }
}

export function localTrustedOrigins(baseURL: string, additionalOrigins: string[] = []): string[] {
  const url = new URL(baseURL);

  const localOrigins = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    ? [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        ...["localhost", "127.0.0.1"].map((host) => `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`),
      ]
    : [];

  return [...new Set([url.origin, ...localOrigins, ...additionalOrigins])];
}
