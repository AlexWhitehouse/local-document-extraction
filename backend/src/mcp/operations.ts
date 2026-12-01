import { createHash, randomUUID } from "node:crypto";
import { assertLivePostgresWorkspace, type PostgresDatabase } from "../postgresConnection";
import { isJsonObject, parseJson, type JsonObject, type JsonValue } from "../../../shared/json";
import { HttpError } from "../lib/http";
import type { DelegatedActor } from "./grants";

type OperationRow = {
  id: string; grant_id: string; workspace_id: string; action: string; input_hash: string;
  input_json: string; status: "pending" | "executing" | "completed" | "denied" | "failed";
  result_json: string | null; expires_at: string; created_at: string; approval: number;
};

export type McpOperation = Omit<OperationRow, "input_json" | "result_json"> & { input: JsonObject; result: JsonObject | null };

function canonical(value: JsonValue | undefined): string {
  if (value === undefined) return "null";

  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;

  if (isJsonObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;

  return JSON.stringify(value);
}

export function mcpInputHash(input: JsonObject): string {
  return createHash("sha256").update(canonical(input)).digest("hex");
}

function jsonObject(text: string): JsonObject {
  const value = parseJson(text);

  if (!isJsonObject(value)) throw new Error("Invalid persisted MCP operation");

  return value;
}

const operationFields = "id, grant_id, workspace_id, action, input_hash, input_json, status, result_json, expires_at, created_at, approval";

function operation(row: OperationRow): McpOperation {
  const { input_json, result_json, ...rest } = row;

  return { ...rest, input: jsonObject(input_json), result: result_json ? jsonObject(result_json) : null };
}

export type McpOperationLeases = { machineId: string; leaseMs: number; renewalMs: number };

export function createMcpOperationStore(database: PostgresDatabase, leases?: McpOperationLeases) {
  async function recoverInterrupted() {
    // Product receipts and deterministic submission IDs reconcile committed work.
    await database.run(
      "SELECT recover_interrupted_mcp_operations($1)",
      JSON.stringify({ error: { code: "mcp_outcome_unknown" } }),
    );
  }

  async function get(id: string): Promise<McpOperation | null> {
    const row = await database.get<OperationRow>(`SELECT ${operationFields} FROM mcp_operations WHERE id = $1`, id);

    return row ? operation(row) : null;
  }

  return {
    get, recoverInterrupted,
    transaction: database.transaction,
    recover(actor: DelegatedActor, id: string, result: JsonObject) {
      return database.transaction(async (database) => {
        await assertLivePostgresWorkspace(database, actor.workspaceId);
        const saved = await get(id);

        if (!saved || saved.grant_id !== actor.grantId || saved.workspace_id !== actor.workspaceId) throw new HttpError(404, "not_found", "Operation not found.");

        const updated = await database.run("UPDATE mcp_operations SET status = 'completed', result_json = $1, claimed_by = NULL, lease_expires_at = NULL WHERE id = $2 AND status IN ('executing', 'failed')", JSON.stringify(result), id);

        if (updated) await database.run(`INSERT INTO mcp_security_activity
          (id,user_id,client_id,grant_id,workspace_id,action,request_id,approval_id,outcome,created_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, randomUUID(), actor.userId, actor.clientId, actor.grantId, actor.workspaceId, saved.action, id, saved.approval ? id : null, "recovered_commit", new Date().toISOString());
      });
    },
    async find(actor: DelegatedActor, action: string, key: string): Promise<McpOperation | null> {
      const row = await database.get<OperationRow>(`SELECT ${operationFields} FROM mcp_operations WHERE grant_id = $1 AND workspace_id = $2 AND action = $3 AND idempotency_key = $4`, actor.grantId, actor.workspaceId, action, key);

      return row ? operation(row) : null;
    },
    prepare(actor: DelegatedActor, action: string, key: string, input: JsonObject, approval: boolean): Promise<McpOperation> {
      const hash = mcpInputHash(input);

      return database.transaction(async (database) => {
        await assertLivePostgresWorkspace(database, actor.workspaceId);

        const inserted = await database.get<OperationRow>(`INSERT INTO mcp_operations
        (id,grant_id,workspace_id,action,idempotency_key,input_hash,input_json,status,approval,created_at,expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10)
        ON CONFLICT (grant_id, workspace_id, action, idempotency_key) DO NOTHING
        RETURNING ${operationFields}`, randomUUID(), actor.grantId, actor.workspaceId, action, key, hash, canonical(input), approval ? 1 : 0, new Date().toISOString(), new Date(Date.now() + (approval ? 600_000 : 30 * 86400_000)).toISOString());

        // Read in a separate statement so READ COMMITTED can see the winning insert.
        const saved = inserted ?? await database.get<OperationRow>(
          `SELECT ${operationFields} FROM mcp_operations WHERE grant_id = $1 AND workspace_id = $2 AND action = $3 AND idempotency_key = $4`,
          actor.grantId, actor.workspaceId, action, key,
        );

        if (!saved) throw new Error("MCP operation was not persisted");

        if (saved.input_hash !== hash) throw new HttpError(409, "mcp_idempotency_conflict", "This operation key was already used with different inputs.");

        return operation(saved);
      });
    },
    async claim(id: string): Promise<(() => void) | null> {
      if (!leases) throw new Error("MCP execution requires a machine lease");
      const { machineId, leaseMs, renewalMs } = leases;

      const claimed = await database.run(`
        UPDATE mcp_operations
        SET status = 'executing', claimed_by = $2, lease_expires_at = clock_timestamp() + $3 * interval '1 millisecond'
        WHERE id = $1 AND status = 'pending' AND expires_at > $4
      `, id, machineId, leaseMs, new Date().toISOString());

      if (!claimed) return null;
      let renewing = false;

      const timer = setInterval(async () => {
        if (renewing) return;
        renewing = true;

        try {
          const renewed = await database.run(`
            UPDATE mcp_operations SET lease_expires_at = clock_timestamp() + $3 * interval '1 millisecond'
            WHERE id = $1 AND claimed_by = $2 AND status = 'executing' AND lease_expires_at > clock_timestamp()
          `, id, machineId, leaseMs);

          if (!renewed) clearInterval(timer);
        } catch (error) {
          console.warn("Could not renew MCP operation", error);
        } finally {
          renewing = false;
        }
      }, renewalMs);

      timer.unref();

      return () => clearInterval(timer);
    },
    /** Returns a claimed operation to pending when its product store holds no committed result. */
    async release(id: string): Promise<void> {
      await database.run(`UPDATE mcp_operations SET status = 'pending', claimed_by = NULL, lease_expires_at = NULL
        WHERE id = $1 AND status = 'executing' AND claimed_by = $2`, id, leases?.machineId ?? null);
    },
    async deny(id: string): Promise<void> {
      await database.run("UPDATE mcp_operations SET status = 'denied' WHERE id = $1 AND status = 'pending'", id);
    },
    async complete(id: string, result: JsonObject): Promise<void> {
      await database.run(`UPDATE mcp_operations SET status = 'completed', result_json = $1, claimed_by = NULL, lease_expires_at = NULL
        WHERE id = $2 AND status = 'executing' AND claimed_by = $3`, JSON.stringify(result), id, leases?.machineId ?? null);
    },
    /** Invitation creation commits before best-effort delivery; retain its final delivery result on replay. */
    async settleInvitationEmail(id: string, result: JsonObject): Promise<void> {
      await database.run("UPDATE mcp_operations SET result_json = $1 WHERE id = $2 AND status = 'completed' AND action = 'workspace.invite'", JSON.stringify(result), id);
    },
    async fail(id: string, code: string): Promise<void> {
      await database.run(`UPDATE mcp_operations SET status = 'failed', result_json = $1, claimed_by = NULL, lease_expires_at = NULL
        WHERE id = $2 AND status = 'executing' AND claimed_by = $3`, JSON.stringify({ error: { code } }), id, leases?.machineId ?? null);
    },

  };
}

/** Mutations and their recovery receipts share the same Workspace transaction. */
export function createPostgresMcpProductReceipts(database: PostgresDatabase) {
  const readReceipt = (id: string) => database.get<{ input_hash: string; result_json: string }>(
    "SELECT input_hash, result_json FROM mcp_operation_receipts WHERE id = $1", id,
  );

  return {
    async getMcpOperationReceipt(id: string) {
      const receipt = await readReceipt(id);

      return receipt ? jsonObject(receipt.result_json) : null;
    },
    runMcpProductOperation(id: string, inputHash: string, work: () => Promise<JsonObject>) {
      return database.transaction(async () => {
        const claimed = await database.run(
          `INSERT INTO mcp_operation_receipts (id, input_hash, result_json, created_at) VALUES ($1, $2, '{}', $3)
           ON CONFLICT (workspace_id, id) DO NOTHING`, id, inputHash, new Date().toISOString(),
        );

        if (!claimed) {
          const prior = await readReceipt(id);

          if (!prior) throw new Error("The delegated operation receipt is missing");

          if (prior.input_hash !== inputHash) throw new HttpError(409, "mcp_idempotency_conflict", "Operation inputs changed.");

          return jsonObject(prior.result_json);
        }

        const result = await work();
        await database.run("UPDATE mcp_operation_receipts SET result_json = $2 WHERE id = $1", id, JSON.stringify(result));
        await database.run(
          `DELETE FROM mcp_operation_receipts WHERE id IN (
             SELECT id FROM mcp_operation_receipts WHERE created_at < $1 ORDER BY created_at, id LIMIT 100
           )`, new Date(Date.now() - 90 * 86400_000).toISOString(),
        );

        return result;
      });
    },
  };
}
