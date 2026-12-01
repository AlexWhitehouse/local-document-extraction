import { onTestFinished, test, type Test, type TestOptions } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";

const testBody = new AsyncLocalStorage<Promise<void>>();

export function onFixtureTestFinished(cleanup: () => Promise<void>, { allowUnwrapped = false } = {}) {
  const settled = testBody.getStore();

  if (!settled && !allowUnwrapped) throw new Error("Register tests using this fixture with fixtureTest.");
  const bodyFinished = settled ?? Promise.resolve();
  // Bun can report a timeout while the async body is still using the fixture.
  onTestFinished((done: (error?: Error) => void) => {
    void bodyFinished.then(cleanup).then(() => done(), (error) => {
      done(error instanceof Error ? error : new Error(String(error)));
    });
  }, { timeout: 30_000 });
}

function withFixtureCleanup<Args extends readonly unknown[]>(register: Test<Args>) {
  return (label: string, body: Parameters<Test<Args>>[1], options?: number | TestOptions) => {
    register(label, async (...args) => {
      const settled = Promise.withResolvers<void>();

      try {
        await testBody.run(settled.promise, () => body(...args));
      } finally {
        settled.resolve();
      }
    }, options);
  };
}

function each<T extends Readonly<[unknown, ...unknown[]]>>(table: readonly T[]): ReturnType<typeof withFixtureCleanup<T>>;
function each<T extends readonly unknown[]>(table: readonly T[]): ReturnType<typeof withFixtureCleanup<T>>;
function each<const T>(table: readonly T[]): ReturnType<typeof withFixtureCleanup<[T]>>;
function each(table: readonly unknown[]) {
  return withFixtureCleanup(test.each(table));
}

export const fixtureTest = Object.assign(withFixtureCleanup(test), { each });
