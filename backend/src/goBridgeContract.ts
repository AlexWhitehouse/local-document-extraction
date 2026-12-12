import declaration from "../../backend-go/internal/pipeline/bridge_contract.json";
import { isBoolean, isJsonArray, isJsonObject, isNumber, isString, parseJson, type JsonValue } from "../../shared/json";
import { HttpError } from "./lib/http";

/** Values of the Go callback bridge. backend-go/internal/pipeline/bridge_contract.json owns them. */
export const GO_BRIDGE = Object.freeze({
  version: declaration.version,
  resumeHeader: declaration.resumeHeader,
  usageSuffix: declaration.usage.suffix,
  rejectionStatus: declaration.rejection.status,
  limits: Object.freeze({ ...declaration.limits }),
});

type Fields = ReadonlyMap<string, string>;

type MessageSchema = string | Fields;

type Operation = { request: MessageSchema; response: MessageSchema; usage: boolean; afterCancellation: boolean };

const types = new Map<string, (value: JsonValue) => boolean>([
  ["json", () => true],
  ["null", (value) => value === null],
  ["string", isString],
  ["number", isNumber],
  ["boolean", isBoolean],
  ["array", isJsonArray],
  ["object", isJsonObject],
]);

const contract: JsonValue = declaration;

function invalidContract(reason: string): never {
  throw new Error(`Invalid bridge_contract.json: ${reason}`);
}

function readFields(value: JsonValue | undefined): Fields {
  if (!isJsonObject(value)) invalidContract("expected declared fields");
  const fields = new Map<string, string>();

  for (const [field, schema] of Object.entries(value)) {
    if (!isString(schema)) invalidContract(`field ${field} needs a type`);
    fields.set(field, schema);
  }

  return fields;
}

const schemas = new Map<string, Fields>();

const operations = new Map<string, Operation>();

const usageRequest = isJsonObject(contract) && isJsonObject(contract.usage) ? readFields(contract.usage.request) : invalidContract("expected a usage envelope");

function readSchema(value: JsonValue | undefined): MessageSchema {
  return isString(value) ? value : readFields(value);
}

if (isJsonObject(contract) && isJsonObject(contract.schemas) && isJsonObject(contract.operations)) {
  for (const [name, fields] of Object.entries(contract.schemas)) schemas.set(name, readFields(fields));

  for (const [name, operation] of Object.entries(contract.operations)) {
    if (!isJsonObject(operation) || !/^[a-z]+(\/[a-z]+)?$/.test(name)) invalidContract(`invalid operation ${name}`);

    operations.set(name, {
      request: readSchema(operation.request),
      response: readSchema(operation.response),
      usage: operation.usage === true,
      afterCancellation: operation.afterCancellation === true,
    });
  }
} else invalidContract("expected schemas and operations");

function knownType(schema: string, field: boolean): boolean {
  const type = field && schema.endsWith("?") ? schema.slice(0, -1) : schema;

  return type.startsWith("#") ? schemas.has(type.slice(1)) : types.has(type);
}

function knownSchema(schema: MessageSchema): boolean {
  return isString(schema) ? knownType(schema, false) : [...schema.values()].every((field) => knownType(field, true));
}

if (![usageRequest, ...schemas.values(), ...[...operations.values()].flatMap((operation) => [operation.request, operation.response])].every(knownSchema))
  invalidContract("unknown schema or type");

/** Checks declared fields only, so either runtime may add fields an older peer ignores. */
function conforms(schema: MessageSchema, value: JsonValue): boolean {
  if (isString(schema)) {
    const reference = schema.startsWith("#") ? schemas.get(schema.slice(1)) : undefined;

    return reference ? conforms(reference, value) : types.get(schema)?.(value) === true;
  }

  if (!isJsonObject(value)) return false;

  return [...schema].every(([field, declared]) => {
    const optional = declared.endsWith("?");
    const member = Object.hasOwn(value, field) ? value[field] : undefined;

    if (member === undefined) return optional;

    return conforms(optional ? declared.slice(0, -1) : declared, member);
  });
}

function declaredOperation(name: string): Operation | null {
  const usage = name.endsWith(GO_BRIDGE.usageSuffix);
  const operation = operations.get(usage ? name.slice(0, -GO_BRIDGE.usageSuffix.length) : name);

  return operation?.usage === usage ? operation : null;
}

/** True for receipt settlement, which Go sends even while a run is cancelled. */
export function goBridgeRunsAfterCancellation(name: string): boolean {
  return declaredOperation(name)?.afterCancellation === true;
}

/** Parses a callback from Go. Undeclared operations and bodies that miss declared fields are rejected. */
export function readGoBridgeCallback(name: string, text: string): JsonValue {
  const operation = declaredOperation(name);

  if (!operation) throw new HttpError(404, "unknown_processor_operation", "Unknown processor operation");
  const invalid = new HttpError(400, "invalid_processor_callback", "Invalid processor callback");
  let body: JsonValue;

  try { body = parseJson(text); } catch { throw invalid; }

  const accepted = operation.usage
    ? conforms(usageRequest, body) && isJsonObject(body) && conforms(operation.request, body.result ?? null)
    : conforms(operation.request, body);

  if (!accepted) throw invalid;

  return body;
}

/** Encodes Bun's reply to a declared callback within the response limit Go reads. */
export function goBridgeResponse(name: string, body: JsonValue): Response {
  const operation = declaredOperation(name);

  if (!operation || !conforms(operation.response, body)) throw new HttpError(500, "invalid_processor_response", "Invalid processor callback response");
  const text = JSON.stringify(body);

  if (Buffer.byteLength(text) > GO_BRIDGE.limits.responseBytes)
    throw new HttpError(413, "processor_response_too_large", "Processor callback response exceeds its size limit");

  return new Response(text, { headers: { "content-type": "application/json" } });
}
