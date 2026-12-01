import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkS3Bucket } from "./s3Client";

test("S3 requests read the CA once and reload it after atomic rotation", async () => {
  const directory = await fs.mkdtemp(join(tmpdir(), "s3-trust-"));
  const ca = join(directory, "ca.pem");
  const key = join(directory, "key.pem");

  try {
    const certificate = Bun.spawn([
      "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=localhost", "-keyout", key, "-out", ca,
    ], { stdout: "ignore", stderr: "pipe" });

    expect(await certificate.exited, await new Response(certificate.stderr).text()).toBe(0);
    const bundle = await Bun.file(ca).text();

    const server = Bun.serve({
      hostname: "localhost", port: 0, tls: { cert: bundle, key: Bun.file(key) },
      fetch: () => new Response(null),
    });

    const reads = spyOn(fs, "readFile");

    try {
      const configuration = {
        endpoint: server.url.origin, prefix: "", bucket: "test", region: "us-east-1",
        accessKeyId: "test", secretAccessKey: "test", forcePathStyle: true, caFile: ca,
      };

      const caReads = () => reads.mock.calls.filter(([path]) => path === ca).length;

      await checkS3Bucket(configuration);
      await Promise.all(Array.from({ length: 4 }, () => checkS3Bucket(configuration)));
      expect(caReads()).toBe(1);

      const replacement = join(directory, "replacement.pem");

      await fs.writeFile(replacement, bundle + "\n");
      await fs.rename(replacement, ca);
      const deadline = Date.now() + 2_000;

      while (caReads() === 1 && Date.now() < deadline) {
        await checkS3Bucket(configuration);
        await Bun.sleep(10);
      }

      expect(caReads()).toBeGreaterThan(1);
    } finally {
      reads.mockRestore();
      server.stop(true);
    }
  } finally {
    await fs.rm(directory, { force: true, recursive: true });
  }
});
