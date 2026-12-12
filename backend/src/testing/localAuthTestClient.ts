import { readObjectResponse, readUserResponse, responseError } from "./responseFixture";
import { createLocalAuth, type LocalAuth } from "../localAuth";
import { createLocalWorkspaceControl } from "../localWorkspaceControl";
import { createTestProductDirectory, testProductDatabase } from "./productDatabaseFixture";
import { fixtureRequestInit } from "./requestFixture";

type FetchApplication = (request: Request) => Response | Promise<Response>;

const baseURL = "http://127.0.0.1:8787";

export async function createProductAuth(prefix: string) {
  const stateDirectory = await createTestProductDirectory(prefix);
  const database = testProductDatabase(stateDirectory);
  const verificationLinks: string[] = [];

  const auth = await createLocalAuth({
    requireEmailVerification: true,
    baseURL,
    pool: database.pool,
    mailSink: {
      capture: async (message) => {
        const link = message.text.match(/https?:\/\/\S+/)?.[0];

        if (link) verificationLinks.push(link);
      },
    },
    secret: "01234567890123456789012345678901",
  });

  return { stateDirectory, database, auth, verificationLinks, workspaceControl: createLocalWorkspaceControl(database) };
}

function signupRequest(name: string, email: string) {
  return new Request(`${baseURL}/api/auth/sign-up/email`, fixtureRequestInit("POST", { name, email, password: "Strong1!" }));
}

export async function createOwnerWorkspace(prefix: string, name = "Ada Lovelace", email = "ada@example.com") {
  const fixture = await createProductAuth(prefix);
  const { user } = await readUserResponse(await fixture.auth.handler(signupRequest(name, email)));
  const [workspace] = await fixture.workspaceControl.listAcceptedWorkspaces({ userId: user.id, userName: user.name });

  return { ...fixture, user, workspace: workspace! };
}

/** Signs up, verifies and signs in a user through the application, returning their session cookie. */
export async function createSignedInUser({
  application,
  auth,
  email,
  name,
  verificationLinks,
}: {
  application: FetchApplication;
  auth: LocalAuth;
  email: string;
  name: string;
  verificationLinks: string[];
}) {
  await application(signupRequest(name, email));

  const verificationLink =
    verificationLinks.find((link) => link.includes(encodeURIComponent(email))) ?? verificationLinks.at(-1)!;

  await application(new Request(verificationLink, { redirect: "manual" }));

  const signIn = await application(
    new Request(`${baseURL}/api/auth/sign-in/email`, fixtureRequestInit("POST", { email, password: "Strong1!" })),
  );

  const cookie = signIn.headers.get("set-cookie")!.split(";", 1)[0]!;
  const session = await auth.getSession(new Request(baseURL, { headers: { cookie } }));

  return { cookie, session: session! };
}

export function createFetchRequest(application: FetchApplication, cookie: string, workspaceId?: string) {
  return createRequest(application, "cookie", cookie, workspaceId);
}

export function createApiKeyRequest(application: FetchApplication, apiKey: string) {
  return createRequest(application, "authorization", `Bearer ${apiKey}`);
}

function createRequest(application: FetchApplication, header: string, value: string, workspaceId?: string) {
  return async (path: string, options: RequestInit = {}) => {
    const headers = new Headers(options.headers);

    headers.set(header, value);

    if (workspaceId) headers.set("x-workspace-id", workspaceId);
    const response = await application(new Request(`${baseURL}/v1${path}`, { ...options, headers }));
    const data = await readObjectResponse(response);

    if (!response.ok) {
      throw responseError(data, response.status);
    }

    return data;
  };
}
