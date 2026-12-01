import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { isBoolean, isJsonObject, isString, parseJson, type JsonObject, type JsonValue } from "../../shared/json";
import { errorResponse, HttpError, httpErrorResponse, toHttpError } from "./lib/http";
import {
  assertS3EndpointTransport,
  parseS3SourceStorageLocation,
  type S3SourceStorageConfiguration,
  type S3SourceStorageLocation,
  type SourceStorageProvider,
} from "./localConfiguration";
import type { LocalSourceObjectManifest } from "./localSourceObjectManifest";
import type {
  LocalSourceStorageDestinations,
  SourceStorageCredentials,
  WorkspaceSourceStorageDestination,
} from "./localSourceStorageDestinations";
import type { LocalWorkspaceControl } from "./localWorkspaceControl";
import { probeS3SourceStorage, SourceStorageProbeError } from "./s3SourceObjectStore";
import type { WorkspaceSourceObjectMoveHttp } from "./workspaceSourceObjectMoveHttp";

const noStore = { "cache-control": "no-store" };

/** Field labels as people see them in the storage form; errors name the field to fix. */
const FIELD_LABELS = {
  bucket: "Bucket",
  region: "Region",
  endpoint: "Endpoint",
  prefix: "Prefix",
  access_key_id: "Access key ID",
  secret_access_key: "Secret access key",
  session_token: "Session token",
} as const;

const PROBE_FAILURES = {
  write: "Couldn't write a test file to the bucket. Check the endpoint, bucket name, region and credentials.",
  read: "Wrote a test file but couldn't read it back. Check that the credentials allow reading objects.",
  delete: "Couldn't delete the test file. Check that the credentials allow deleting objects.",
} as const;

/** Instance metadata services: signed requests there could expose the host's own cloud credentials. */
const BLOCKED_HOSTNAMES = new Set(["metadata", "metadata.google.internal", "metadata.goog", "instance-data"]);

type EndpointAddressLookup = (hostname: string) => Promise<string[]>;

const lookupAddresses: EndpointAddressLookup = async (hostname) =>
  (await lookup(hostname, { all: true })).map((entry) => entry.address);

export type WorkspaceSourceStorageHttp = {
  /** `test` checks a bucket without saving; `move` gathers existing originals into the current location. */
  handle(input: {
    request: Request;
    workspaceId: string;
    userId: string;
    resource: "settings" | "test" | "move";
  }): Promise<Response>;
};

/**
 * Owner/admin control of a Workspace's own S3-compatible bucket. Every save is tested against the bucket
 * first, and a changed location only redirects new uploads: existing originals stay where they are until
 * a move gathers them.
 */
export function createWorkspaceSourceStorageHttp({
  workspaceControl,
  destinations,
  manifest,
  installationProvider,
  overridesEnabled,
  moves,
  probe = probeS3SourceStorage,
  resolveAddresses = lookupAddresses,
}: {
  workspaceControl: Pick<LocalWorkspaceControl, "getAcceptedWorkspaceContext">;
  destinations: LocalSourceStorageDestinations;
  manifest: Pick<LocalSourceObjectManifest, "countsByDestination">;
  installationProvider: SourceStorageProvider;
  overridesEnabled: () => boolean;
  moves?: WorkspaceSourceObjectMoveHttp;
  probe?: (configuration: S3SourceStorageConfiguration) => Promise<void>;
  resolveAddresses?: EndpointAddressLookup;
}): WorkspaceSourceStorageHttp {
  const represent = async (workspaceId: string, current: WorkspaceSourceStorageDestination | null) => {
    const headers = new Headers(noStore);

    if (current) headers.set("etag", sourceStorageETag(current.revision));

    const repair = (await destinations.credentialRepairs(workspaceId)).map((destination) => ({
      id: destination.id, bucket: destination.location.bucket, endpoint: destination.location.endpoint ?? null,
      region: destination.location.region, revision: destination.revision, retired: destination.retiredAt !== null,
    }));

    const data = {
      workspace_id: workspaceId,
        overrides_enabled: overridesEnabled(),
        installation_provider: installationProvider,
        override: current && publicOverride(current, await credentialStatus(destinations, current)),
      previous_locations_pending: await destinations.previousLocationsPending(workspaceId, await manifest.countsByDestination(workspaceId)),
    };

    return Response.json(repair.length ? { ...data, credential_repairs: repair } : data, { headers });
  };

  const storedConfiguration = async (current: WorkspaceSourceStorageDestination) => {
    try {
      return await destinations.configuration(current);
    } catch {
      throw credentialsUnreadable();
    }
  };

  const testedConfiguration = async (
    body: JsonObject,
    current: WorkspaceSourceStorageDestination | null,
  ): Promise<{ location: S3SourceStorageLocation; credentials: SourceStorageCredentials | null }> => {
    const location = parseLocation(body);
    const credentials = parseCredentials(body);

    if (!credentials && !current)
      throw invalid("Enter an access key ID and secret access key for the bucket.");
    await assertEndpointAllowed(location, resolveAddresses);

    const configuration: S3SourceStorageConfiguration = {
      ...location,
      ...(credentials ?? pickCredentials(await storedConfiguration(current!))),
    };

    try {
      await probe(configuration);
    } catch (error) {
      if (!(error instanceof SourceStorageProbeError)) throw error;
      console.warn("Workspace storage test failed", error);
      throw new ProbeFailure(error.stage);
    }

    return { location, credentials };
  };

  const assertManager = async (workspaceId: string, userId: string) => {
    const workspace = await workspaceControl.getAcceptedWorkspaceContext({ workspaceId, userId });

    if (!workspace) throw new HttpError(403, "forbidden", "Workspace access is unavailable.");

    if (workspace.role !== "owner" && workspace.role !== "admin")
      throw new HttpError(
        403,
        "insufficient_workspace_role",
        "Only Workspace owners and admins can manage document storage.",
      );
  };

  return {
    async handle({ request, workspaceId, userId, resource }) {
      try {
        await assertManager(workspaceId, userId);

        if (resource === "move") {
          if (!moves) throw new HttpError(404, "not_found", "Route not found");

          return await moves.handle({ request, workspaceId, userId });
        }

        const test = resource === "test";
        const allowed = test ? ["POST"] : ["GET", "PUT", "DELETE"];

        if (!allowed.includes(request.method))
          return errorResponse(405, "method_not_allowed", "Method not allowed", { ...noStore, allow: allowed.join(", ") });
        const current = await destinations.current(workspaceId);

        if (request.method === "GET") return await represent(workspaceId, current);

        if (request.method === "DELETE") {
          const revision = matchedRevision(request, current);

          if (revision === null || !await destinations.clear({ workspaceId, expectedRevision: revision }))
            throw failedCondition();

          return new Response(null, { status: 204, headers: noStore });
        }

        const repairId = new URL(request.url).searchParams.get("repair");

        if (request.method === "PUT" && repairId) {
          const bucket = await destinations.get(repairId, workspaceId);

          if (!bucket || matchedRevision(request, bucket) === null) throw failedCondition();
          const credentials = parseCredentials(await readBody(request));

          if (!credentials) throw invalid("Re-enter the access key ID and secret access key for the bucket.");
          await assertEndpointAllowed(bucket.location, resolveAddresses);

          try {
            await probe({ ...bucket.location, ...credentials });
          } catch (error) {
            if (error instanceof SourceStorageProbeError) throw new ProbeFailure(error.stage);

            throw error;
          }

          await assertManager(workspaceId, userId);

          if (!await destinations.repairCredentials({ destination: bucket, credentials })) throw failedCondition();

          return await represent(workspaceId, await destinations.current(workspaceId));
        }

        if (!overridesEnabled())
          throw new HttpError(
            409,
            "source_storage_overrides_disabled",
            "Workspace storage is turned off for this installation.",
          );

        const body = await readBody(request);

        if (test) {
          await testedConfiguration(body, current);

          return Response.json({ ok: true }, { headers: noStore });
        }

        const expectedRevision = current ? matchedRevision(request, current) : null;

        if (current ? expectedRevision === null : !createsNew(request)) throw failedCondition();

        if (body.confirm_unversioned_bucket !== true)
          throw new HttpError(
            400,
            "source_storage_confirmation_required",
            "Confirm that the bucket does not use object versioning or Object Lock.",
          );
        const { location, credentials } = await testedConfiguration(body, current);
        // The bucket test can take many seconds; a member removed or demoted meanwhile must not save.
        await assertManager(workspaceId, userId);
        let saved: WorkspaceSourceStorageDestination | null;

        try {
          saved = await destinations.save({ workspaceId, location, credentials, expectedRevision });
        } catch {
          throw credentialsUnreadable();
        }

        if (!saved) throw failedCondition();

        return await represent(workspaceId, saved);
      } catch (error) {
        if (error instanceof ProbeFailure) return probeFailureResponse(error);

        if (!(error instanceof HttpError)) console.error("Workspace storage request failed", error);

        return httpErrorResponse(toHttpError(error), noStore);
      }
    },
  };
}

function sourceStorageETag(revision: number): string {
  return `"source-storage-${revision}"`;
}

class ProbeFailure extends Error {
  constructor(readonly stage: SourceStorageProbeError["stage"]) {
    super(PROBE_FAILURES[stage]);
  }
}

function probeFailureResponse(failure: ProbeFailure): Response {
  return errorResponse(422, "source_storage_test_failed", failure.message, noStore, { stage: failure.stage });
}

function publicOverride(destination: WorkspaceSourceStorageDestination, credential_status: "configured" | "unavailable") {
  return {
    endpoint: destination.location.endpoint ?? null,
    region: destination.location.region,
    bucket: destination.location.bucket,
    prefix: destination.location.prefix,
    force_path_style: destination.location.forcePathStyle,
    access_key_id_hint: destination.accessKeyIdHint,
    credential_status,
    revision: destination.revision,
    updated_at: destination.updatedAt,
  };
}

async function credentialStatus(
  destinations: Pick<LocalSourceStorageDestinations, "configuration">,
  destination: WorkspaceSourceStorageDestination,
): Promise<"configured" | "unavailable"> {
  try {
    await destinations.configuration(destination);

    return "configured";
  } catch {
    return "unavailable";
  }
}

/** The revision an `If-Match` names, or null when it is missing or stale. */
function matchedRevision(request: Request, current: WorkspaceSourceStorageDestination | null): number | null {
  const ifMatch = request.headers.get("if-match");

  if (!ifMatch && !request.headers.get("if-none-match"))
    throw new HttpError(428, "precondition_required", "A storage settings precondition is required.");

  return current && ifMatch === sourceStorageETag(current.revision) ? current.revision : null;
}

function createsNew(request: Request): boolean {
  const ifNoneMatch = request.headers.get("if-none-match");

  if (!ifNoneMatch && !request.headers.get("if-match"))
    throw new HttpError(428, "precondition_required", "A storage settings precondition is required.");

  return ifNoneMatch?.trim() === "*";
}

function failedCondition() {
  return new HttpError(412, "precondition_failed", "The storage settings changed. Reload them before trying again.");
}

function credentialsUnreadable() {
  return new HttpError(
    409,
    "source_storage_credentials_unavailable",
    "The saved storage credentials can't be read. Enter the access key ID and secret access key again.",
  );
}

function invalid(message: string) {
  return new HttpError(400, "invalid_source_storage", message);
}

async function readBody(request: Request): Promise<JsonObject> {
  let value: JsonValue;

  try {
    value = parseJson(await request.text());
  } catch {
    throw invalid("Provide valid JSON for the storage settings.");
  }

  if (!isJsonObject(value)) throw invalid("Provide valid JSON for the storage settings.");

  return value;
}

function parseLocation(body: JsonObject): S3SourceStorageLocation {
  const text = (field: "bucket" | "region" | "endpoint" | "prefix", required: boolean): string | undefined => {
    const value = body[field];

    if (value === undefined || value === null || (isString(value) && !value.trim())) {
      if (required) throw invalid(`Enter the ${FIELD_LABELS[field].toLowerCase()}.`);

      return undefined;
    }

    if (!isString(value) || value.length > 2048) throw invalid(`${FIELD_LABELS[field]} must be text.`);

    return value.trim();
  };

  const forcePathStyle = body.force_path_style;

  if (forcePathStyle !== undefined && forcePathStyle !== null && !isBoolean(forcePathStyle))
    throw invalid("Path-style addressing must be on or off.");
  const endpoint = text("endpoint", false);
  const prefix = text("prefix", false);

  try {
    if (endpoint) assertS3EndpointTransport(endpoint);

    return parseS3SourceStorageLocation(
      {
        bucket: text("bucket", true)!,
        region: text("region", true)!,
        endpoint,
        prefix,
        forcePathStyle: isBoolean(forcePathStyle) ? forcePathStyle : undefined,
      },
      (field) => FIELD_LABELS[field],
    );
  } catch (error) {
    throw invalid(error instanceof Error ? error.message : "The storage location is not valid.");
  }
}

/** Both keys together replace the credentials; neither keeps the saved ones. */
function parseCredentials(body: JsonObject): SourceStorageCredentials | null {
  const secret = (field: "access_key_id" | "secret_access_key" | "session_token", maximum: number) => {
    const value = body[field];

    if (value === undefined || value === null || value === "") return undefined;

    // Credentials go into signed request headers, so control characters are never valid.
    if (!isString(value) || value.length > maximum || /[\s\p{Cc}]/u.test(value))
      throw invalid(`${FIELD_LABELS[field]} isn't valid. Paste it again without spaces.`);

    return value;
  };

  const accessKeyId = secret("access_key_id", 256);
  const secretAccessKey = secret("secret_access_key", 1024);
  const sessionToken = secret("session_token", 8192);

  if (!accessKeyId && !secretAccessKey) {
    if (sessionToken) throw invalid("A session token needs an access key ID and secret access key.");

    return null;
  }

  if (!accessKeyId || !secretAccessKey) throw invalid("Enter both the access key ID and the secret access key.");

  const credentials: SourceStorageCredentials = { accessKeyId, secretAccessKey };

  if (sessionToken) credentials.sessionToken = sessionToken;

  return credentials;
}

function pickCredentials(configuration: S3SourceStorageConfiguration): SourceStorageCredentials {
  const credentials: SourceStorageCredentials = {
    accessKeyId: configuration.accessKeyId,
    secretAccessKey: configuration.secretAccessKey,
  };

  if (configuration.sessionToken) credentials.sessionToken = configuration.sessionToken;

  return credentials;
}

/**
 * Workspace admins choose the endpoint, so the server refuses link-local and cloud metadata addresses for
 * every host a request goes to, including a virtual-hosted bucket's own hostname.
 * Private networks stay allowed, as for the model gateway. The check runs on save and test; a hostname
 * that later resolves elsewhere is not re-checked.
 */
async function assertEndpointAllowed(location: S3SourceStorageLocation, resolveAddresses: EndpointAddressLookup) {
  if (!location.endpoint) return;
  const hostname = new URL(location.endpoint).hostname.replace(/^\[|\]$/g, "").toLowerCase();

  // Virtual-hosted requests go to `<bucket>.<endpoint host>`, which can resolve differently from the host.
  const requestHosts =
    location.forcePathStyle || isIP(hostname) ? [hostname] : [hostname, `${location.bucket}.${hostname}`];

  for (const host of requestHosts) {
    if (BLOCKED_HOSTNAMES.has(host)) throw blockedEndpoint();
    let addresses: string[];

    try {
      addresses = isIP(host) ? [host] : await resolveAddresses(host);
    } catch {
      // An unresolvable endpoint fails the bucket test with a clearer message.
      continue;
    }

    if (addresses.some(isBlockedAddress)) throw blockedEndpoint();
  }
}

function blockedEndpoint() {
  return new HttpError(
    400,
    "source_storage_endpoint_blocked",
    "This endpoint uses a link-local or cloud metadata address. Choose the address of your storage server.",
  );
}

/** AWS (fd00:ec2::254) and Google Compute Engine (fd20:ce::254) IPv6 instance metadata services. */
const METADATA_IPV6 = [
  [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254],
  [0xfd20, 0x00ce, 0, 0, 0, 0, 0, 0x0254],
];

export function isBlockedAddress(address: string): boolean {
  const normalized = address.toLowerCase();
  const embedded = isIP(normalized) === 6 ? embeddedIPv4(normalized) : null;

  if (embedded) return isBlockedAddress(embedded);

  if (isIP(normalized) === 4) {
    const [first, second] = normalized.split(".").map(Number);

    // 0.0.0.0/8 reaches the host itself; 169.254.0.0/16 is link-local; 100.100.100.200 is Alibaba Cloud metadata.
    return first === 0 || (first === 169 && second === 254) || normalized === "100.100.100.200";
  }

  if (isIP(normalized) === 6) {
    const groups = ipv6Groups(normalized);

    if (!groups) return false;
    const [first = 0] = groups;

    // `::` reaches the host itself; fe80::/10 is link-local.
    return (
      groups.every((group) => group === 0) ||
      (first & 0xffc0) === 0xfe80 ||
      METADATA_IPV6.some((metadata) => metadata.every((group, index) => group === groups[index]))
    );
  }

  return false;
}

/**
 * The IPv4 address inside an IPv4-mapped (`::ffff:a.b.c.d`), IPv4-translated (`::ffff:0:a.b.c.d`) or
 * IPv4-compatible (`::a.b.c.d`) IPv6 address, in any spelling. `URL` rewrites dotted forms as hex
 * (`::ffff:a9fe:a9fe`), so both must be decoded before the IPv4 rules apply.
 */
function embeddedIPv4(address: string): string | null {
  const groups = ipv6Groups(address);

  if (!groups || groups.slice(0, 4).some((group) => group !== 0)) return null;
  const [marker = 0, translation = 0, high = 0, low = 0] = groups.slice(4);
  const mapped = marker === 0 && translation === 0xffff;
  const translated = marker === 0xffff && translation === 0;
  // `::` and `::1` are IPv6's own unspecified and loopback addresses, not embedded IPv4.
  const compatible = marker === 0 && translation === 0 && (high !== 0 || low > 1);

  if (!mapped && !translated && !compatible) return null;

  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

/** Eight 16-bit groups of a valid IPv6 address, expanding `::` and a trailing dotted IPv4 part. */
function ipv6Groups(address: string): number[] | null {
  let text = address;
  const dotted = text.match(/(\d+\.\d+\.\d+\.\d+)$/)?.[1];

  if (dotted) {
    const [a = 0, b = 0, c = 0, d = 0] = dotted.split(".").map(Number);
    text = `${text.slice(0, -dotted.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const [head = "", tail, extra] = text.split("::");

  if (extra !== undefined) return null;
  const parse = (part: string) => (part ? part.split(":").map((group) => Number.parseInt(group, 16)) : []);
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const missing = 8 - left.length - right.length;

  if (tail === undefined ? missing !== 0 : missing < 0) return null;
  const groups = [...left, ...new Array<number>(missing).fill(0), ...right];

  return groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null;
}
