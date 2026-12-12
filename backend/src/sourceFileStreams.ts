import { createWriteStream } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { readableFromWeb } from "./localWebStream";

export async function writeBoundedSourceStream(
  stream: ReadableStream<Uint8Array>, path: string, maxBytes: number, signal?: AbortSignal,
  limitMessage = "Source exceeds its allowed byte size",
): Promise<number> {
  let size = 0;

  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.byteLength;
      callback(size > maxBytes ? new Error(limitMessage) : null, chunk);
    },
  });

  await pipeline(readableFromWeb(stream), limit, createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal });

  return size;
}
