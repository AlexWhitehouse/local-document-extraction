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
function signedRequests(configuration: S3SourceStorageConfiguration, ca?: string) {
  const endpoint = new URL(configuration.endpoint ?? `https://s3.${configuration.region}.amazonaws.com`);

  if (configuration.forcePathStyle) endpoint.pathname = `/${configuration.bucket}`;
  else endpoint.hostname = `${configuration.bucket}.${endpoint.hostname}`;

  const client = new AwsClient({ ...configuration, service: "s3", retries: 0 });

  return async (method: string, { query = "", key, ...options }: RequestInit & { query?: string; key?: string } = {}) => {
    const url = new URL(endpoint);
    url.search = query;

    if (key) url.pathname = `${url.pathname.replace(/\/$/, "")}/${key.split("/").map(encodeURIComponent).join("/")}`;

    const requestOptions: RequestInit = { signal: AbortSignal.timeout(5_000), ...options, method, redirect: "error" };

    if (ca) return fetch(await client.sign(url, requestOptions), { tls: { ca } });

    return await client.fetch(url, requestOptions);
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
