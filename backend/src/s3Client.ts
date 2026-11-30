import { S3Client } from "bun";
import { AwsClient } from "aws4fetch";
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

// Sign requests that need headers beyond those exposed by Bun's S3 client.
function signedRequests(configuration: S3SourceStorageConfiguration) {
  const endpoint = new URL(configuration.endpoint ?? `https://s3.${configuration.region}.amazonaws.com`);

  if (configuration.forcePathStyle) endpoint.pathname = `/${configuration.bucket}`;
  else endpoint.hostname = `${configuration.bucket}.${endpoint.hostname}`;

  const client = new AwsClient({ ...configuration, service: "s3", retries: 0 });

  return async (method: string, { query = "", key, ...options }: RequestInit & { query?: string; key?: string } = {}) => {
    const url = new URL(endpoint);
    url.search = query;

    if (key) url.pathname = `${url.pathname.replace(/\/$/, "")}/${key.split("/").map(encodeURIComponent).join("/")}`;

    return await client.fetch(url, { signal: AbortSignal.timeout(5_000), ...options, method, redirect: "error" });
  };
}

export function createS3ObjectWriter(configuration: S3SourceStorageConfiguration) {
  const request = signedRequests(configuration);

  return async ({ key, file, mimeType, deadlineMs }: { key: string; file: Blob; mimeType: string; deadlineMs: number }) => {
    const response = await request("PUT", {
      key,
      body: file,
      headers: { "content-type": mimeType, "if-none-match": "*", "x-amz-content-sha256": "UNSIGNED-PAYLOAD" },
      signal: AbortSignal.timeout(deadlineMs),
    });

    await response.body?.cancel();

    return response.status;
  };
}

export function createS3ObjectBatchDeleter(configuration: S3SourceStorageConfiguration) {
  const request = signedRequests(configuration);

  return async (keys: string[], deadlineMs: number): Promise<boolean> => {
    if (!keys.length) return true;

    if (keys.length > 1_000) throw new Error("S3 batch deletion supports at most 1,000 keys");
    const objects = keys.map((key) => `<Object><Key>${key.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</Key></Object>`);
    const body = `<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>true</Quiet>${objects.join("")}</Delete>`;

    const response = await request("POST", {
      query: "delete",
      body,
      headers: { "content-type": "application/xml", "content-md5": new Bun.CryptoHasher("md5").update(body).digest("base64") },
      signal: AbortSignal.timeout(deadlineMs),
    });

    const result = await response.text();

    // Quiet mode lists errors only. A partial or unrecognized result is retried by key.
    return response.ok && /^(?:<\?xml[^?]*\?>\s*)?<DeleteResult(?:\s+xmlns="[^"]*")?\s*(?:\/>|>\s*<\/DeleteResult>)\s*$/.test(result);
  };
}

export async function checkS3Bucket(configuration: S3SourceStorageConfiguration) {
  try {
    const response = await signedRequests(configuration)("HEAD");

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

export async function checkS3BucketPolicy(configuration: S3SourceStorageConfiguration) {
  try {
    const request = signedRequests(configuration);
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
