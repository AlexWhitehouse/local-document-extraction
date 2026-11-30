import receiptContract from "../../../backend-go/internal/pipeline/usage_receipt.json";
import { isString, isNumber, isJsonObject, type JsonValue, type JsonObject } from "../../../shared/json";

// This label is persisted with the receipt.
const headerCostSource = "x-litellm-response-cost";

export type ModelCallUsage = {
  cost: number | null;
  currency: "USD" | null;
  cost_source: "usage.cost" | "cost_breakdown.total_cost" | typeof headerCostSource | null;
  request_id: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
};

export type ModelCallObserver = {
  started(): string | Promise<string>;
  finished(callId: string, usage: ModelCallUsage): void | Promise<void>;
};

const record = (value: JsonValue | undefined): JsonObject => (isJsonObject(value) ? value : {});

const nonnegative = (value: JsonValue | undefined): value is number =>
  isNumber(value) && Number.isFinite(value) && value >= 0;

const tokens = (value: JsonValue | undefined): number | null =>
  nonnegative(value) && Number.isSafeInteger(value) ? value : null;

const identifier = (value: JsonValue | undefined): string | null =>
  isString(value) && value.length > 0 && value.length <= 256 ? value : null;

/** Known USD response conventions. No endpoint hostname or provider selection is needed.
 * A body total wins over a header total; components are never added to a total.
 */
export function readModelCallUsage(body?: JsonValue | undefined, headers = new Headers()): ModelCallUsage {
  const fields = receiptContract.body;

  const response = record(body),
    usage = record(response[fields.usage]),
    breakdown = record(response[fields.costBreakdown]);

  const details = record(usage.prompt_tokens_details ?? usage.input_tokens_details);

  let requestId = identifier(response[fields.requestId]);

  for (const name of receiptContract.headers.requestIds) {
    if (requestId !== null) break;
    requestId = identifier(headers.get(name));
  }

  const result: ModelCallUsage = {
    cost: null,
    currency: null,
    cost_source: null,
    request_id: requestId,
    input_tokens: tokens(usage.prompt_tokens ?? usage.input_tokens),
    output_tokens: tokens(usage.completion_tokens ?? usage.output_tokens),
    cached_input_tokens: tokens(details.cached_tokens),
  };

  const currency = usage.currency ?? breakdown.currency ?? response[fields.currency];

  // Never silently combine another currency with the known USD conventions.
  if (currency != null && currency !== "USD") return result;
  const header = headers.get(receiptContract.headers.cost);

  const candidates = [
    ["usage.cost", usage.cost],
    ["cost_breakdown.total_cost", breakdown.total_cost],
    [
      headerCostSource,
      header?.trim() && /^[+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(header.trim()) ? Number(header) : null,
    ],
  ] as const;

  for (const [source, amount] of candidates) {
    if (nonnegative(amount)) return { ...result, cost: amount, currency: "USD", cost_source: source };
  }

  return result;
}
