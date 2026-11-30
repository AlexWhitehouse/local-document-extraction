import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto"
import { link, open, unlink } from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"

const magic = Buffer.from("DEARCH01")

const saltSize = 32

const tagSize = 16

const chunkSize = 1024 * 1024

const nameLimit = 4096

const entryRecord = 1

const dataRecord = 2

const endEntryRecord = 3

const endArchiveRecord = 4

type Bytes = Iterable<Uint8Array> | AsyncIterable<Uint8Array>

type Entry = { name: string; content: Bytes }

function deriveKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  if (!passphrase) throw new Error("Enter an archive passphrase.")

  return new Promise((resolve, reject) => {
    scrypt(passphrase, salt, 32, { N: 65536, r: 8, p: 1, maxmem: 96 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error)
      else resolve(key)
    })
  })
}

function recordNonce(index: bigint): Buffer {
  const nonce = Buffer.alloc(12)

  nonce.writeBigUInt64BE(index, 4)

  return nonce
}

async function readBytes(file: FileHandle, size: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(size)
  let offset = 0

  while (offset < size) {
    const { bytesRead } = await file.read(bytes, offset, size - offset, null)

    if (bytesRead === 0) throw new Error("The installation archive is truncated.")

    offset += bytesRead
  }

  return bytes
}

// Each record authenticates its position, length and version header. The
// authenticated end record makes truncation detectable even at a record boundary.
export async function writeInstallationArchive(
  path: string,
  passphrase: string,
  entries: Iterable<Entry> | AsyncIterable<Entry>,
  signal?: AbortSignal,
): Promise<void> {
  const header = Buffer.concat([magic, randomBytes(saltSize)])
  const key = await deriveKey(passphrase, header.subarray(magic.length))
  const temporary = path + "." + randomBytes(12).toString("hex") + ".partial"
  const file = await open(temporary, "wx", 0o600)
  let index = 0n

  async function writeRecord(kind: number, content: Uint8Array): Promise<void> {
    signal?.throwIfAborted()

    const length = Buffer.alloc(4)
    const cipher = createCipheriv("aes-256-gcm", key, recordNonce(index++))

    length.writeUInt32BE(content.byteLength + 1)
    cipher.setAAD(Buffer.concat([header, length]))
    await file.writeFile(Buffer.concat([
      length,
      cipher.update(Buffer.from([kind])),
      cipher.update(content),
      cipher.final(),
      cipher.getAuthTag(),
    ]))
  }

  const empty = Buffer.alloc(0)
  const names = new Set<string>()

  try {
    await file.writeFile(header)

    for await (const { name, content } of entries) {
      const nameBytes = Buffer.from(name)

      if (!nameBytes.length || nameBytes.length > nameLimit || names.has(name)) {
        throw new Error("Invalid or duplicate installation archive entry name.")
      }

      names.add(name)
      await writeRecord(entryRecord, nameBytes)

      for await (const bytes of content) {
        for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
          await writeRecord(dataRecord, bytes.subarray(offset, offset + chunkSize))
        }
      }

      await writeRecord(endEntryRecord, empty)
    }

    await writeRecord(endArchiveRecord, empty)
    await file.sync()
    await file.close()
    signal?.throwIfAborted()
    await link(temporary, path)
  } finally {
    key.fill(0)
    await file.close()
    await unlink(temporary)
  }
}

// The visitor must consume each entry before it returns. Bytes are only
// released after their record authenticates. Success also authenticates EOF.
export async function readInstallationArchive(
  path: string,
  passphrase: string,
  visit: (name: string, content: AsyncIterable<Uint8Array>) => Promise<void>,
): Promise<void> {
  const file = await open(path, "r")

  try {
    const header = await readBytes(file, magic.length + saltSize)

    if (!header.subarray(0, magic.length).equals(magic)) throw new Error("Unknown installation archive format.")

    const key = await deriveKey(passphrase, header.subarray(magic.length))
    let index = 0n

    async function readRecord(): Promise<Buffer> {
      const length = await readBytes(file, 4)
      const size = length.readUInt32BE()

      if (size < 1 || size > chunkSize + 1) throw new Error("Invalid installation archive record.")

      const bytes = await readBytes(file, size + tagSize)
      const decipher = createDecipheriv("aes-256-gcm", key, recordNonce(index++))

      decipher.setAAD(Buffer.concat([header, length]))
      decipher.setAuthTag(bytes.subarray(size))

      try {
        return Buffer.concat([decipher.update(bytes.subarray(0, size)), decipher.final()])
      } catch {
        throw new Error("The passphrase is wrong or the installation archive was changed.")
      }
    }

    try {
      const names = new Set<string>()

      for (;;) {
        const record = await readRecord()

        if (record[0] === endArchiveRecord && record.length === 1) break

        if (record[0] !== entryRecord || record.length < 2 || record.length > nameLimit + 1) {
          throw new Error("Invalid installation archive entry.")
        }

        const name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(record.subarray(1))

        if (names.has(name)) throw new Error("Duplicate installation archive entry.")

        names.add(name)
        let complete = false

        async function* content(): AsyncGenerator<Uint8Array> {
          for (;;) {
            const part = await readRecord()

            if (part[0] === endEntryRecord && part.length === 1) {
              complete = true

              return
            }

            if (part[0] !== dataRecord) throw new Error("Invalid installation archive entry contents.")

            yield part.subarray(1)
          }
        }

        await visit(name, content())

        if (!complete) throw new Error("The installation archive entry was not fully read.")
      }

      const { bytesRead } = await file.read(Buffer.alloc(1), 0, 1, null)

      if (bytesRead) throw new Error("Unexpected bytes after the installation archive.")
    } finally {
      key.fill(0)
    }
  } finally {
    await file.close()
  }
}
