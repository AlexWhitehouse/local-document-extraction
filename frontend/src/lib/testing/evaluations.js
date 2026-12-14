import { createResultCache } from "../../features/evaluations/resultCache.js";
import { FakeKeyRange } from "../../test/fakeIndexedDB.js";

export function createTestResultCache(indexedDB) {
  return createResultCache({ indexedDB, keyRange: FakeKeyRange });
}
