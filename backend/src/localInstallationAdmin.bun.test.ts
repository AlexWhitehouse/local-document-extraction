import { expect, test } from "bun:test";
import { createLocalApplication } from "./localApplication";
import type { LocalSession } from "./localAuth";
import { createPostgresMachineRegistry } from "./postgresMachineRegistry";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";

test("only a direct application admin session can read installation status", async () => {
  let session: LocalSession | null = null;
  let reads = 0;
  let unavailable = false;
  const status = { maintenance: true, move_state: "moving", machines: [], scheduled_export: null };

  const app = createLocalApplication({
    auth: {
      getSession: async () => session,
      handler: async () => new Response(null),
    },
    installationStatus: async () => {
      reads++;

      if (unavailable) throw new Error("private database details");

      return status;
    },
  });

  const request = (method = "GET") => new Request("http://localhost/v1/admin/installation", { method });

  expect((await app(request())).status).toBe(401);
  session = { id: "user", email: "admin@example.test", name: "Admin", role: "user" };
  expect((await app(request())).status).toBe(403);
  session = { ...session, role: "admin", impersonatedBy: "another-user" };
  expect((await app(request())).status).toBe(403);
  expect(reads).toBe(0);
  delete session.impersonatedBy;
  expect((await app(request("POST"))).status).toBe(404);

  const response = await app(request(), true);

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual(status);
  expect(reads).toBe(1);

  unavailable = true;
  const failed = await app(request());

  expect(failed.status).toBe(503);
  expect(failed.headers.get("cache-control")).toBe("no-store");
  expect(await failed.json()).toEqual({
    error: { code: "machine_unavailable", message: "Installation status is temporarily unavailable" },
  });
});

test("installation status reads machines, maintenance and the export schedule from PostgreSQL", async () => {
  await using database = await createTestControlDatabase();
  const status = await createPostgresMachineRegistry(database.admin).installationStatus();

  expect(status).toEqual({ maintenance: false, move_state: "idle", machines: [], scheduled_export: null });
});
