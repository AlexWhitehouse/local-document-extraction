import { createS3Client, createS3ObjectWriter } from "../src/s3Client";
import { readLocalConfiguration } from "../src/localConfiguration";

const [fixture, countValue = "64", roundsValue = "2"] = process.argv.slice(2);

const count = Number(countValue);

const rounds = Number(roundsValue);

if (!fixture || !Number.isSafeInteger(count) || count < 64 || !Number.isSafeInteger(rounds) || rounds < 1)
  throw new Error("Usage: bun sourceStorage.bench.ts <pdf> [objects per pass, at least 64] [rounds]");

const { objectStorage } = readLocalConfiguration();

if (!objectStorage || new URL(objectStorage.endpoint ?? "https://s3.amazonaws.com").hostname !== "127.0.0.1")
  throw new Error("The Source storage benchmark requires a loopback S3 endpoint");

const client = createS3Client(objectStorage);

const conditionalPut = createS3ObjectWriter(objectStorage);

const bytes = await Bun.file(fixture).arrayBuffer();

const mimeType = "application/pdf";

const file = new Blob([bytes], { type: mimeType });

const runPrefix = `${objectStorage.prefix}benchmark-${crypto.randomUUID()}/`;

const written: string[] = [];

async function measure(keys: string[], concurrency: number, work: (key: string, index: number) => Promise<void>) {
  let next = 0;
  const times: number[] = [];
  const started = performance.now();

  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (;;) {
      const index = next++;
      const key = keys[index];

      if (!key) return;
      const before = performance.now();
      await work(key, index);
      times.push(performance.now() - before);
    }
  }));

  const elapsed = performance.now() - started;
  times.sort((a, b) => a - b);

  return {
    perSecond: Number((times.length * 1_000 / elapsed).toFixed(2)),
    p50Ms: Number((times[Math.floor(times.length / 2)] ?? 0).toFixed(2)),
    p95Ms: Number((times[Math.floor(times.length * 0.95)] ?? 0).toFixed(2)),
  };
}

try {
  for (let round = 1; round <= rounds; round += 1) {
    for (const concurrency of [1, 8, 64]) {
      const variants = ["bun", "conditional", "presigned", "presigned-conditional"] as const;
      const order = round % 2 ? variants : [...variants].reverse();

      for (const variant of order) {
        const keys = Array.from({ length: count }, (_, index) =>
          `${runPrefix}${round}/${concurrency}/${variant}/job-${index}/source.pdf`);

        written.push(...keys);
        const urls = variant.startsWith("presigned") ? keys.map((key) => client.presign(key, { method: "PUT" })) : [];

        const put = await measure(keys, concurrency, async (key, index) => {
          if (variant === "bun") {
            await client.write(key, file, { type: mimeType, partSize: Math.max(5 * 1024 * 1024, file.size + 1), retry: 0 });

            return;
          }

          if (variant === "conditional") {
            const status = await conditionalPut({ key, file, mimeType, deadlineMs: 60_000 });

            if (status !== 200) throw new Error(`S3 returned ${status}`);

            return;
          }

          const headers = new Headers({ "content-type": mimeType });

          if (variant === "presigned-conditional") headers.set("if-none-match", "*");

          const response = await fetch(urls[index]!, { method: "PUT", headers, body: file }).catch(() => {
            throw new Error("Presigned S3 request failed");
          });

          await response.body?.cancel();

          if (!response.ok) throw new Error(`S3 returned ${response.status}`);
        });

        const get = await measure(keys, concurrency, async (key) => {
          if ((await client.file(key).arrayBuffer()).byteLength !== file.size) throw new Error("Unexpected object size");
        });

        console.log(JSON.stringify({ round, bytes: file.size, count, concurrency, variant, put, get }));
      }
    }
  }
} finally {
  if (written.length) console.log(JSON.stringify({ deleted: written.length, ...await measure(written, 32, (key) => client.delete(key)) }));
}
