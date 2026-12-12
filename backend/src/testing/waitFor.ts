type PollLimit =
  | { attempts: number }
  | { timeoutMs: number; now?: () => number; alwaysProbe?: true };

type PollOptions = PollLimit & {
  intervalMs: number;
  syncProbe?: true;
  acceptFalsy?: true;
  timeoutMessage?: (description: string) => string;
};

function probeBudget(limit: PollLimit, timeoutMs?: number) {
  if ("attempts" in limit) return (attempt: number) => attempt < limit.attempts;

  const now = limit.now ?? Date.now;
  const deadline = now() + (timeoutMs ?? limit.timeoutMs);

  return (attempt: number) => (limit.alwaysProbe && attempt === 0) || now() < deadline;
}

function isReady<T>(value: T, acceptFalsy?: true): value is Exclude<T, null | false> {
  // An exit code of 0 can be a successful probe result.
  return value !== null && value !== false && (acceptFalsy === true || Boolean(value));
}

export function createWaitFor(options: PollOptions) {
  return async function waitFor<T>(
    read: () => T | Promise<T>,
    description = "the condition",
    timeoutMs?: number,
  ): Promise<Exclude<T, null | false>> {
    const canProbe = probeBudget(options, timeoutMs);

    for (let attempt = 0; canProbe(attempt); attempt += 1) {
      const result = read();
      const value = options.syncProbe && !(result instanceof Promise) ? result : await result;

      if (isReady(value, options.acceptFalsy)) return value;

      await Bun.sleep(options.intervalMs);
    }

    throw new Error(options.timeoutMessage?.(description) ?? `Timed out waiting for ${description}`);
  };
}
