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

// Bun's S3 client handles object operations. Sign the bucket-level operations with the same credentials.
function bucketRequests(configuration: S3SourceStorageConfiguration) {
  const endpoint = new URL(configuration.endpoint ?? `https://s3.${configuration.region}.amazonaws.com`);

  if (configuration.forcePathStyle) endpoint.pathname = `/${configuration.bucket}`;
  else endpoint.hostname = `${configuration.bucket}.${endpoint.hostname}`;

  const client = new AwsClient({ ...configuration, service: "s3", retries: 0 });

  return async (method: string, query = "") => {
    const url = new URL(endpoint);
    url.search = query;

    return await client.fetch(url, { method, redirect: "error", signal: AbortSignal.timeout(5_000) });
  };
}

export async function checkS3Bucket(configuration: S3SourceStorageConfiguration) {
  try {
    const response = await bucketRequests(configuration)("HEAD");

    if (!response.ok) throw new Error(`S3 returned HTTP ${response.status}.`);
  } catch (error) {
    throw new Error("Could not reach the S3 bucket. Check the endpoint, bucket name and credentials.", { cause: error });
  }
}

export async function ensureS3Bucket(configuration: S3SourceStorageConfiguration) {
  const request = bucketRequests(configuration);
  const head = await request("HEAD");

  if (head.ok) return;

  if (head.status !== 404) throw new Error("Could not access the managed storage bucket.");
  const created = await request("PUT");

  if (!created.ok) throw new Error("Could not create the managed storage bucket.");
}

export async function checkS3BucketPolicy(configuration: S3SourceStorageConfiguration) {
  try {
    const request = bucketRequests(configuration);
    const versioning = await request("GET", "versioning");
    const versioningXml = await versioning.text();

    // Even suspended versioning can leave historical objects behind.
    if (!versioning.ok ||
        !/^(?:<\?xml[^?]*\?>\s*)?<VersioningConfiguration(?:\s+xmlns="[^"]*")?\s*(?:\/>|>\s*<\/VersioningConfiguration>)$/.test(versioningXml.trim()))
      throw new Error();

    const lock = await request("GET", "object-lock");
    const lockXml = await lock.text();

    if (lock.status !== 404 || !/<Code>ObjectLockConfigurationNotFoundError<\/Code>/.test(lockXml))
      throw new Error();
  } catch (error) {
    throw new Error("Could not confirm the S3 bucket has no versioning or Object Lock. Check the bucket settings and permissions.", { cause: error });
  }
}
