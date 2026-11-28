import { expect, test } from "bun:test";
import fixture from "../../../backend-go/internal/pdf/testdata/worker_wire.json";
import type { JsonObject } from "../../../shared/json";
import { PDF_PAGE_OPERATION_LIMITS } from "./pdfPageOperations";
import { createPdfFrameReader, createPdfProcessPool, exchangePdfWorker } from "./pdfProcessPool";
import { PDF_WORKER_WIRE as wire } from "./pdfWorkerWire";

const bounds = { maxArtifacts: wire.artifactFrames, artifactBytes: wire.artifactBytes, totalBytes: wire.totalArtifactBytes };

async function exchangeWithFixture(
  request: JsonObject,
  source: string | Uint8Array,
  requestHex: string,
  responseHex: string,
  exitCode = 0,
) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", `
    const expected = Buffer.from(process.argv[1], "hex");
    let offset = 0;
    for await (const chunk of Bun.stdin.stream()) {
      if (!expected.subarray(offset, offset + chunk.length).equals(chunk)) process.exit(1);
      offset += chunk.length;
      if (offset === expected.length) break;
    }
    if (offset !== expected.length) process.exit(1);
    await Bun.write(Bun.stdout, Buffer.from(process.argv[2], "hex"));
    process.exit(Number(process.argv[3]));
  `, requestHex, responseHex, String(exitCode)], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });

  const reader = createPdfFrameReader(child.stdout);

  try {
    return await exchangePdfWorker({ child, reader }, request, source, bounds);
  } finally {
    child.kill();
    await child.exited;
    await reader.close();
  }
}

test("Bun PDF wire constants match the Go worker contract", () => {
  expect(fixture.constants).toEqual(wire);
});

test.each(fixture.responses)("decodes the worker response for $name", async (response) => {
  const request = fixture.requests.path;
  const result = exchangeWithFixture(request.metadata, request.sourcePath, request.framesHex, response.framesHex, response.exitCode);

  if (response.status !== undefined || response.exitCode === fixture.constants.memoryCeilingExit) {
    await expect(result).rejects.toMatchObject({ status: response.status ?? fixture.constants.limitStatus });
  } else if (response.retirement !== fixture.constants.keepAlive && response.retirement !== fixture.constants.retire) {
    await expect(result).rejects.toThrow("Invalid PDF worker retirement flag");
  } else {
    const { artifacts, reusable } = await result;

    expect(reusable).toBe(response.retirement === fixture.constants.keepAlive);
    expect(artifacts.map((artifact) => Buffer.from(artifact).toString("hex"))).toEqual(response.artifactsHex);
  }
});

test("encodes a byte-backed request without source_path", async () => {
  const request = fixture.requests.bytes;
  const response = fixture.responses.find(({ retirement }) => retirement === fixture.constants.retire)!;
  const result = await exchangeWithFixture(request.metadata, Buffer.from(request.sourceHex, "hex"), request.framesHex, response.framesHex);

  expect(result).toEqual({ artifacts: [], reusable: false });
});

const boundary = fixture.metadataBoundary;

const boundaryCases = [
  { name: "at limit", suffix: "", headerHex: boundary.atLimitHeaderHex, status: fixture.constants.invalidStatus },
  { name: "over limit", suffix: boundary.overLimitSuffix, headerHex: boundary.overLimitHeaderHex },
];

test.each(boundaryCases)("the page-operation precheck excludes source_path while the worker checks the encoded size $name", async ({ suffix, headerHex, status }) => {
  const operation = {
    operation: boundary.operation,
    padding: boundary.paddingCharacter.repeat(boundary.paddingRepeats) + suffix,
  };

  expect(Buffer.byteLength(JSON.stringify(operation))).toBeLessThanOrEqual(PDF_PAGE_OPERATION_LIMITS.metadataBytes);
  expect(Buffer.byteLength(JSON.stringify({ ...operation, source_path: boundary.sourcePath }))).toBe(Buffer.from(headerHex, "hex").readUInt32BE());

  const pool = createPdfProcessPool(
    1000,
    { documents: 1, recycleRssBytes: 384 * 1024 * 1024, hardRssBytes: 1024 * 1024 * 1024 },
    { maxConcurrent: 1, maxQueued: 0, queueTimeoutMs: 1000, cancellationMessage: "PDF operation cancelled" },
  );

  const release = await pool.acquire(0);
  let worker: Awaited<ReturnType<typeof pool.take>> | undefined;

  try {
    worker = await pool.take();
    // At the cap the worker can reject the unknown operation. One more byte makes it close before dispatch.
    const result = exchangePdfWorker(worker, operation, boundary.sourcePath, bounds);

    if (status !== undefined) await expect(result).rejects.toMatchObject({ status });
    else await expect(result).rejects.toThrow("PDF worker ended unexpectedly");
  } finally {
    await release(worker, false);
    await pool.close();
  }
});
