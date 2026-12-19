import { S3Client } from "bun";
import { AwsClient } from "aws4fetch";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { SaxesParser } from "saxes";
import type { S3SourceStorageConfiguration } from "./localConfiguration";

export function createS3Client(configuration: S3SourceStorageConfiguration) {
  return new S3Client({
    bucket: configuration.bucket,
    region: configuration.region,
    endpoint: configuration.endpoint,
    virtualHostedStyle: !configuration.forcePathStyle,
    accessKeyId: configuration.accessKeyId,
    secretAccessKey: configuration.secretAccessKey,
    sessionToken: configuration.sessionToken,
  });
}

const caBundles = new Map<string, { revision: string; contents: Promise<string> }>();

async function readS3TrustBundle(path: string) {
  // Check metadata because rotation can replace the file from another process.
  const { dev, ino, ctimeNs } = await stat(path, { bigint: true });
  const revision = `${dev}:${ino}:${ctimeNs}`;
  const cached = caBundles.get(path);

  if (cached?.revision === revision) return cached.contents;

  const contents = readFile(path, "utf8").catch((error) => {
    if (caBundles.get(path)?.contents === contents) caBundles.delete(path);
    throw error;
  });

  caBundles.set(path, { revision, contents });

  return contents;
}

// Sign requests that need headers beyond those exposed by Bun's S3 client.
function signedRequests(configuration: S3SourceStorageConfiguration, pinnedCa?: string) {
  const endpoint = new URL(configuration.endpoint ?? `https://s3.${configuration.region}.amazonaws.com`);

  if (configuration.forcePathStyle) endpoint.pathname = `/${configuration.bucket}`;
  else endpoint.hostname = `${configuration.bucket}.${endpoint.hostname}`;

  const client = new AwsClient({ ...configuration, service: "s3", retries: 0 });

  return async (method: string, { query = "", key, ...options }: RequestInit & { query?: string; key?: string } = {}) => {
    const url = new URL(endpoint);
    url.search = query;

    if (key) url.pathname = `${url.pathname.replace(/\/$/, "")}/${key.split("/").map(encodeURIComponent).join("/")}`;

    const requestOptions: RequestInit = { signal: AbortSignal.timeout(5_000), ...options, method, redirect: "error" };
    const ca = pinnedCa ?? (configuration.caFile ? await readS3TrustBundle(configuration.caFile) : undefined);

    if (ca) return fetch(await client.sign(url, requestOptions), { tls: { ca }, keepalive: !pinnedCa });

    return await client.fetch(url, requestOptions);
  };
}

type ListedObject = { key: string; size: number; eTag?: string; lastModified?: string };

function parseObjectListing(xml: string) {
  const contents: ListedObject[] = [];
  const commonPrefixes: { prefix: string }[] = [];
  const parser = new SaxesParser({ xmlns: true });
  const path: string[] = [];
  let fields = new Map<string, string>();
  let nextContinuationToken: string | undefined;
  let encoded = false;

  parser.on("opentag", ({ local }) => {
    path.push(local);

    if ((local === "Contents" || local === "CommonPrefixes") && path.length === 2) fields = new Map();
  });
  parser.on("text", (value) => {
    const field = path.join("/");

    fields.set(field, (fields.get(field) ?? "") + value);
  });
  parser.on("closetag", ({ local }) => {
    if (path.length === 2 && path[0] === "ListBucketResult") {
      if (local === "Contents") {
        const key = fields.get("ListBucketResult/Contents/Key");
        const size = Number(fields.get("ListBucketResult/Contents/Size"));
        const eTag = fields.get("ListBucketResult/Contents/ETag");
        const lastModified = fields.get("ListBucketResult/Contents/LastModified");

        if (key === undefined) throw new Error("An S3 listing entry is missing its object key.");

        if (!Number.isSafeInteger(size) || size < 0) throw new Error("S3 returned an invalid object size.");
        const item: ListedObject = { key, size };

        if (eTag !== undefined) item.eTag = eTag;

        if (lastModified !== undefined) item.lastModified = lastModified;
        contents.push(item);
      } else if (local === "CommonPrefixes") {
        const prefix = fields.get("ListBucketResult/CommonPrefixes/Prefix");

        if (prefix === undefined) throw new Error("An S3 listing entry is missing its common prefix.");
        commonPrefixes.push({ prefix });
      } else if (local === "EncodingType") {
        encoded = fields.get("ListBucketResult/EncodingType") === "url";
      } else if (local === "NextContinuationToken") {
        nextContinuationToken = fields.get("ListBucketResult/NextContinuationToken");
      }
    }

    if (path.length === 1 && local !== "ListBucketResult") throw new Error("Invalid S3 object listing.");
    path.pop();
  });
  parser.write(xml).close();

  if (encoded) {
    for (const item of contents) item.key = decodeURIComponent(item.key);

    for (const item of commonPrefixes) item.prefix = decodeURIComponent(item.prefix);
  }

  return { contents, commonPrefixes, nextContinuationToken };
}

/**
 * Starts a GET and resolves once its headers arrive, so one request gives the object's size, type and
 * body. The deadline covers only the headers; callers bound each body read themselves.
 */
export function createS3ObjectReader(configuration: S3SourceStorageConfiguration, headerDeadlineMs: number) {
  const request = signedRequests(configuration);

  return async (key: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`S3 GET returned no headers within ${headerDeadlineMs}ms.`)), headerDeadlineMs);
    let response: Response;

    try {
      response = await request("GET", { key, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      await response.body?.cancel();
      const error = new Error(`S3 returned HTTP ${response.status}.`);

      if (response.status === 404) throw Object.assign(error, { code: "NoSuchKey" });
      throw error;
    }

    let length = response.headers.get("content-length");

    // S3 sends the length with every object GET. A chunked reply from another endpoint costs a HEAD,
    // so callers can still compare the bytes they receive with the stored size.
    if (length === null) {
      const stored = await request("HEAD", { key, signal: AbortSignal.timeout(headerDeadlineMs) }).catch(() => null);

      await stored?.body?.cancel();
      length = stored?.ok ? stored.headers.get("content-length") : null;
    }

    const size = Number(length);

    if (length === null || !Number.isSafeInteger(size) || size < 0 || !response.body) {
      await response.body?.cancel();
      throw new Error("S3 returned an invalid object size.");
    }

    return { size, type: response.headers.get("content-type") ?? "application/octet-stream", body: response.body };
  };
}

export function createManagedS3ObjectClient(configuration: S3SourceStorageConfiguration, readDeadlineMs: number, writeDeadlineMs: number) {
  const request = signedRequests(configuration);

  async function send(method: string, key: string, deadlineMs: number, options: RequestInit = {}) {
    const response = await request(method, { ...options, key, signal: AbortSignal.timeout(deadlineMs) });

    if (response.ok || (method === "DELETE" && response.status === 404)) return response;
    await response.body?.cancel();
    const error = new Error(`S3 returned HTTP ${response.status}.`);

    if (response.status === 404) throw Object.assign(error, { code: "NoSuchKey" });
    throw error;
  }

  return {
    file(key: string) {
      return {
        arrayBuffer: async () => (await send("GET", key, readDeadlineMs)).arrayBuffer(),
      };
    },
    async list({ prefix, continuationToken, delimiter }: {
      prefix: string; continuationToken: string | undefined; delimiter?: string;
    }) {
      const query = new URLSearchParams({ "list-type": "2", "encoding-type": "url", prefix });

      if (delimiter) query.set("delimiter", delimiter);

      if (continuationToken) query.set("continuation-token", continuationToken);
      const response = await request("GET", { query: query.toString(), signal: AbortSignal.timeout(readDeadlineMs) });

      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`S3 listing returned HTTP ${response.status}.`);
      }

      return parseObjectListing(await response.text());
    },
    async write(key: string, file: Blob, { type }: { type: string }) {
      const response = await send("PUT", key, writeDeadlineMs, {
        body: file, headers: { "content-type": type, "x-amz-content-sha256": "UNSIGNED-PAYLOAD" },
      });

      await response.body?.cancel();

      return file.size;
    },
    async delete(key: string) {
      const response = await send("DELETE", key, writeDeadlineMs);
      await response.body?.cancel();
    },
  };
}

function escapeXmlKey(key: string) {
  return key.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\r", "&#13;");
}

export function createS3BatchDelete(configuration: S3SourceStorageConfiguration, deadlineMs: number) {
  const request = signedRequests(configuration);
  let supported = true;

  async function deleteIndividually(keys: string[], signal: AbortSignal) {
    const deleted: string[] = [];

    for (let start = 0; start < keys.length && !signal.aborted; start += 16) {
      await Promise.allSettled(keys.slice(start, start + 16).map(async (key) => {
        const response = await request("DELETE", { key, signal });

        await response.body?.cancel();

        if (response.ok || response.status === 404) deleted.push(key);
      }));
    }

    return deleted;
  }

  return async (keys: string[], cancellation?: AbortSignal) => {
    const deadline = AbortSignal.timeout(deadlineMs);
    const signal = cancellation ? AbortSignal.any([cancellation, deadline]) : deadline;

    if (!supported) return deleteIndividually(keys, signal);
    const objects = keys.map((key) => `<Object><Key>${escapeXmlKey(key)}</Key></Object>`).join("");
    const body = `<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${objects}</Delete>`;

    const response = await request("POST", {
      query: "delete=",
      body,
      headers: { "content-type": "application/xml", "content-md5": createHash("md5").update(body).digest("base64") },
      signal,
    });

    if (response.status === 405 || response.status === 501) {
      await response.body?.cancel();
      supported = false;

      return deleteIndividually(keys, signal);
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`S3 DeleteObjects returned HTTP ${response.status}.`);
    }

    const requested = new Set(keys);
    const deleted = new Set<string>();
    const path: string[] = [];
    const parser = new SaxesParser({ xmlns: true });
    let key = "";

    parser.on("opentag", ({ local }) => {
      path.push(local);

      if (path.length === 1 && local !== "DeleteResult") throw new Error("Invalid S3 DeleteObjects response.");

      if (path.length === 3 && local === "Key") key = "";
    });
    parser.on("text", (value) => {
      if (path.length === 3 && path[1] === "Deleted" && path[2] === "Key") key += value;
    });
    parser.on("closetag", ({ local }) => {
      if (path.length === 3 && path[1] === "Deleted" && local === "Key" && requested.has(key)) deleted.add(key);
      path.pop();
    });
    parser.write(await response.text()).close();

    return [...deleted];
  };
}

const moveIdentityHeader = "x-amz-meta-document-extraction-move";

export function createS3ObjectWriter(configuration: S3SourceStorageConfiguration, moveIdentity?: string) {
  const request = signedRequests(configuration);

  return async ({ key, file, mimeType, deadlineMs }: { key: string; file: Blob; mimeType: string; deadlineMs: number }) => {
    const headers = new Headers({ "content-type": mimeType, "if-none-match": "*", "x-amz-content-sha256": "UNSIGNED-PAYLOAD" });

    if (moveIdentity) headers.set(moveIdentityHeader, moveIdentity);

    const response = await request("PUT", {
      key,
      body: file,
      headers,
      signal: AbortSignal.timeout(deadlineMs),
    });

    await response.body?.cancel();

    return response.status;
  };
}

export function createS3MoveObjectAccess(configuration: S3SourceStorageConfiguration, identity: string) {
  const request = signedRequests(configuration);

  async function ownedObjectETag(key: string) {
    const response = await request("HEAD", { key });

    if (response.status === 404) return undefined;
    const etag = response.headers.get("etag");

    if (!response.ok || response.headers.get(moveIdentityHeader) !== identity || !etag) {
      throw new Error("The destination holds an object outside this move.");
    }

    return etag;
  }

  return {
    async verifyOwnership(key: string) {
      return Boolean(await ownedObjectETag(key));
    },
    async deleteOwned(key: string) {
      const etag = await ownedObjectETag(key);

      if (!etag) return;
      const response = await request("DELETE", { key, headers: { "if-match": etag } });

      await response.body?.cancel();

      if (!response.ok && response.status !== 404) throw new Error("Could not delete an object from this move.");
    },
  };
}

export async function uploadS3Archive(
  configuration: S3SourceStorageConfiguration, key: string, file: Bun.BunFile, signal: AbortSignal,
) {
  signal.throwIfAborted();
  const type = "application/octet-stream";

  if (configuration.caFile) {
    const response = await signedRequests(configuration)("PUT", {
      key, body: file, headers: { "content-type": type, "x-amz-content-sha256": "UNSIGNED-PAYLOAD" },
      signal,
    });

    await response.body?.cancel();

    if (!response.ok) throw new Error(`S3 archive upload returned HTTP ${response.status}.`);

    return;
  }

  const partSize = Math.max(16 * 1024 * 1024, Math.ceil(file.size / 10_000));
  const body = file.stream().pipeThrough(new TransformStream(), { signal });
  await createS3Client(configuration).write(key, new Response(body), { type, partSize, queueSize: 2 });
}

export async function checkS3Bucket(configuration: S3SourceStorageConfiguration, ca?: string) {
  try {
    const response = await signedRequests(configuration, ca)("HEAD");

    if (!response.ok) throw new Error(`S3 returned HTTP ${response.status}.`);
  } catch (error) {
    throw new Error("Could not reach the S3 bucket. Check the endpoint, bucket name and credentials.", { cause: error });
  }
}

export async function ensureS3Bucket(configuration: S3SourceStorageConfiguration) {
  const request = signedRequests(configuration);
  const head = await request("HEAD");

  if (head.ok) return;

  if (head.status !== 404) throw new Error("Could not access the managed storage bucket.");
  const created = await request("PUT");

  if (!created.ok) throw new Error("Could not create the managed storage bucket.");
}

export async function checkS3BucketPolicy(configuration: S3SourceStorageConfiguration, ca?: string) {
  try {
    const request = signedRequests(configuration, ca);
    const versioning = await request("GET", { query: "versioning" });
    const versioningXml = await versioning.text();

    // Even suspended versioning can leave historical objects behind.
    if (!versioning.ok ||
        !/^(?:<\?xml[^?]*\?>\s*)?<VersioningConfiguration(?:\s+xmlns="[^"]*")?\s*(?:\/>|>\s*<\/VersioningConfiguration>)$/.test(versioningXml.trim()))
      throw new Error();

    const lock = await request("GET", { query: "object-lock" });
    const lockXml = await lock.text();

    if (lock.status !== 404 || !/<Code>ObjectLockConfigurationNotFoundError<\/Code>/.test(lockXml))
      throw new Error();
  } catch (error) {
    throw new Error("Could not confirm the S3 bucket has no versioning or Object Lock. Check the bucket settings and permissions.", { cause: error });
  }
}
