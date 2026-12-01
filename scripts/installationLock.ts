import { dlopen } from "bun:ffi";
import { constants } from "node:fs";
import { open } from "node:fs/promises";

const lockExclusive = 2;

const lockNonblocking = 4;

export async function withInstallationFileLock<T>(path: string, busy: string, action: () => Promise<T>): Promise<T> {
  const library = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: ["i32", "i32"], returns: "i32" },
  });

  try {
    const file = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);

    try {
      if (!(await file.stat()).isFile()) throw new Error(`The lock path is not a regular file: ${path}`);

      // Keep the inode in place so all contenders lock the same file. The kernel
      // drops the lock when the descriptor closes, including after SIGKILL.
      if (library.symbols.flock(file.fd, lockExclusive | lockNonblocking) !== 0) throw new Error(busy);

      return await action();
    } finally {
      await file.close();
    }
  } finally {
    library.close();
  }
}
