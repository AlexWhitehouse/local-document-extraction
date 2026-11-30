import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readInstallationArchive, writeInstallationArchive } from "./installationArchive"

describe("installation archives", () => {
  test("round trips streamed entries and rejects wrong passphrases and truncation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "installation-archive-"))
    const path = join(directory, "backup.dxa")
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 1, 42)
    const seen: string[] = []

    async function visit(name: string, content: AsyncIterable<Uint8Array>) {
      seen.push(name)
      let size = 0

      for await (const part of content) {
        expect(Buffer.from(part).equals(bytes.subarray(size, size + part.byteLength))).toBe(true)
        size += part.byteLength
      }

      expect(size).toBe(name === "large" ? bytes.length : 0)
    }

    try {
      await writeInstallationArchive(path, "passphrase", [
        { name: "large", content: [bytes] },
        { name: "empty", content: [] },
      ])
      await expect(readInstallationArchive(path, "wrong", visit)).rejects.toThrow("passphrase")
      expect(seen).toEqual([])
      await readInstallationArchive(path, "passphrase", visit)
      expect(seen).toEqual(["large", "empty"])

      const ciphertext = await readFile(path)

      await writeFile(path, ciphertext.subarray(0, -21))
      await expect(readInstallationArchive(path, "passphrase", visit)).rejects.toThrow("truncated")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("removes partial output on cancellation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "installation-archive-"))
    const cancellation = new AbortController()

    async function* content() {
      yield Buffer.alloc(7)
      cancellation.abort()
      yield Buffer.alloc(7)
    }

    try {
      await expect(writeInstallationArchive(
        join(directory, "backup.dxa"), "passphrase", [{ name: "entry", content: content() }], cancellation.signal,
      )).rejects.toThrow()
      expect(await readdir(directory)).toEqual([])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
