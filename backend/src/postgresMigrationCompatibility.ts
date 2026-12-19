import { compareInstallationReleases } from "./installationRelease";

export const firstRollingMigrationVersion = 25;

type IndexReplacement = { oldIndex: string; newIndex: string };

type WorkspaceOperation = { signature: string; returns: string; sql: string };

export type WorkspaceTablePolicy = {
  table: string;
  erase: "rows" | "retain";
  workspaceColumn?: "id" | "workspace_id";
};

export type RollingPostgresMigration = {
  version: number;
  statements: readonly string[];
  workspaceTables?: readonly WorkspaceTablePolicy[];
} & ({
  kind: "expand";
  addOperation?: WorkspaceOperation;
  invokerOperations?: readonly WorkspaceOperation[];
  requiresExclusiveRuntime?: true;
  replaceOperation?: WorkspaceOperation;
  replaceIndex?: IndexReplacement;
} | { kind: "contract"; retirement: string; contractIn: string });

export const hourlyCostIndexes = "cost_uploads_hour_* and cost_documents_hour_sample indexes";

// Append a shape here in the release that stops reading and writing it.
const retiredContracts: ReadonlyMap<string, string> = new Map([
  // Forced row-level security keeps the non-leakproof `substr` key out of index conditions,
  // so v3.1.0 hourly reads already scan without these indexes. See backend ADR 0034.
  [hourlyCostIndexes, "v3.1.0"],
]);

function expandsSchema(sql: string) {
  // Expand statements use plain SQL, with one statement per entry.
  const statement = sql.trim().replace(/;$/, "").replace(/'(?:''|[^'])*'/g, "''");

  if (/[;\\]|--|\/\*|\$/.test(statement)) return false;

  if (/^CREATE TRIGGER \w+ AFTER (?:UPDATE OF \w+ |(?:INSERT |UPDATE |DELETE |OR )+)ON \w+\s+FOR EACH ROW\s+(?:WHEN \([^;]*\)\s+)?EXECUTE FUNCTION notify_installation_event\(''(?:, '')*\)$/i.test(statement)) {
    return true;
  }

  // The projection's persisted schema and trigger function stay compatible.
  if (/^CREATE OR REPLACE TRIGGER packets_cost_dirty AFTER INSERT ON document_packets\s+FOR EACH ROW EXECUTE FUNCTION mark_workspace_cost_dirty\(\)$/i.test(statement)) {
    return true;
  }

  if (/^CREATE TRIGGER packets_cost_changed AFTER UPDATE OF [a-z_, ]+ ON document_packets\s+FOR EACH ROW WHEN \(\s+\([a-z.,_ ]+\)\s+IS DISTINCT FROM\s+\([a-z.,_ ]+\)\s+\) EXECUTE FUNCTION mark_workspace_cost_dirty\(\)$/i.test(statement)) {
    return true;
  }

  if (
      /\b(DROP|RENAME|TRUNCATE|DELETE|REPLACE|REVOKE|CASCADE)\b/i.test(statement)) return false;

  if (/^(CREATE\s+(?:TABLE|INDEX)|UPDATE)\s/i.test(statement)) return true;

  if (!/^ALTER\s+TABLE\s+\S+\s+ADD\s+COLUMN\s/i.test(statement)) return false;

  if (/,|\b(ALTER|GENERATED|REFERENCES|CHECK|UNIQUE|PRIMARY|EXCLUDE)\b/i.test(statement.replace(/^ALTER/i, ""))) return false;

  return !/\bNOT\s+NULL\b/i.test(statement) || /\bDEFAULT\s+(?!NULL\b)\S+/i.test(statement);
}

function expandsWithIndexReplacement({ oldIndex, newIndex }: IndexReplacement, statements: readonly string[]) {
  const identifier = /^[a-z_][a-z_0-9]*$/;

  return oldIndex !== newIndex && identifier.test(oldIndex) && identifier.test(newIndex) &&
    statements.some((sql) => new RegExp(`^CREATE INDEX ${newIndex} ON `, "i").test(sql.trimStart()));
}

export function checkRollingMigration(
  migration: RollingPostgresMigration,
  { release, previousRelease, retirements = retiredContracts }: {
    release?: string;
    previousRelease?: string;
    retirements?: ReadonlyMap<string, string>;
  } = {},
) {
  if (migration.kind === "expand") {
    const invalidWorkspaceTable = migration.workspaceTables?.some(({ table }) =>
      !/^[a-z_][a-z_0-9]*$/.test(table) ||
      !migration.statements.some((sql) => sql.trimStart().toLowerCase().startsWith(`create table ${table} (`)),
    );

    if (!migration.statements.every(expandsSchema) || invalidWorkspaceTable ||
        (migration.replaceIndex && !expandsWithIndexReplacement(migration.replaceIndex, migration.statements)) ||
        [migration.addOperation, migration.replaceOperation, ...migration.invokerOperations ?? []].some((operation) =>
          operation && !/^\w+\((?:\w+(?:, \w+)*)?\)$/.test(operation.signature))) {
      throw new Error(`Migration ${migration.version} contains a statement outside the expand policy.`);
    }

    return;
  }

  const retiredIn = retirements.get(migration.retirement);
  const order = retiredIn ? compareInstallationReleases(migration.contractIn, retiredIn) : null;

  if (!retiredIn || order !== 1) {
    throw new Error(`Migration ${migration.version} must contract a shape retired in an earlier release.`);
  }

  const releaseOrder = release === undefined ? null : compareInstallationReleases(release, migration.contractIn);
  const previousOrder = previousRelease === undefined ? null : compareInstallationReleases(previousRelease, retiredIn);

  if (releaseOrder === -1 || (previousRelease !== undefined && (previousOrder === null || previousOrder < 0))) {
    throw new Error(`Migration ${migration.version} cannot contract ${migration.retirement} in this compatibility range.`);
  }
}
