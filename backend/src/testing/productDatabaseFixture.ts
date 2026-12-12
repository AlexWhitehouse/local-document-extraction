import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { onFixtureTestFinished } from "./fixtureTest";
import { createLocalWorkspaceProductStoreRegistry as createRegistry } from "../localWorkspaceProductStoreRegistry";
import { bindPostgresWorkspace, postgresDatabase } from "../postgresConnection";
import { createPostgresWorkspaceProductStore } from "../postgresWorkspaceProductStore";
import { createTestControlDatabase, type TestControlDatabase } from "./controlDatabaseFixture";

export type TestProductLocation = { stateDirectory: string; workspaceId: string };

export type LocalWorkspaceProductStore = ReturnType<typeof createPostgresWorkspaceProductStore>;

const fixtures = new Map<string, { database: TestControlDatabase; cleanup: AsyncDisposableStack }>();

export function registerTestProductDatabase(stateDirectory: string, database: TestControlDatabase) {
  const cleanup = new AsyncDisposableStack();
  fixtures.set(stateDirectory, { database, cleanup });

  return async () => {
    fixtures.delete(stateDirectory);
    await cleanup.disposeAsync();
  };
}

export async function createTestProductDirectory(prefix: string, workspaceIds: readonly string[] = []) {
  const cleanup = new AsyncDisposableStack();
  onFixtureTestFinished(() => cleanup.disposeAsync());
  const stateDirectory = await mkdtemp(join(tmpdir(), prefix));
  cleanup.defer(() => rm(stateDirectory, { recursive: true, force: true }));
  const database = cleanup.use(await createTestControlDatabase());
  cleanup.defer(registerTestProductDatabase(stateDirectory, database));

  if (workspaceIds.length) await database.seedWorkspaces(...workspaceIds);

  return stateDirectory;
}

function productFixture(stateDirectory: string) {
  const fixture = fixtures.get(stateDirectory);

  if (!fixture) throw new Error("Register a PostgreSQL product fixture for the test state directory.");

  return fixture;
}

export const testProductDatabase = (stateDirectory: string) => productFixture(stateDirectory).database;

export function createLocalWorkspaceProductStore({ stateDirectory, workspaceId }: TestProductLocation): LocalWorkspaceProductStore {
  const { database, cleanup } = productFixture(stateDirectory);
  const store = createPostgresWorkspaceProductStore(bindPostgresWorkspace(database.pool, workspaceId));
  cleanup.defer(store.close);

  return store;
}

export function createLocalWorkspaceProductStoreRegistry({ stateDirectory }: { stateDirectory: string }) {
  const { database, cleanup } = productFixture(stateDirectory);
  const registry = createRegistry({ postgres: database.pool });
  cleanup.defer(registry.closeAll);

  return registry;
}

export function withTestProductDatabase<T>({ stateDirectory, workspaceId }: TestProductLocation, work: (db: ReturnType<typeof postgresDatabase>) => Promise<T>) {
  return bindPostgresWorkspace(testProductDatabase(stateDirectory).pool, workspaceId).cleanupTransaction(work);
}

type QueryParameters = Parameters<ReturnType<typeof postgresDatabase>["run"]> extends [string, ...infer Rest] ? Rest : never;

export function testProductQueries(location: TestProductLocation) {
  return {
    all<Row extends object>(sql: string, ...parameters: QueryParameters) {
      return withTestProductDatabase(location, (db) => db.all<Row>(sql, ...parameters));
    },
    get<Row extends object>(sql: string, ...parameters: QueryParameters) {
      return withTestProductDatabase(location, (db) => db.get<Row>(sql, ...parameters));
    },
    run(...parameters: Parameters<ReturnType<typeof postgresDatabase>["run"]>) {
      return withTestProductDatabase(location, (db) => db.run(...parameters));
    },
  };
}
