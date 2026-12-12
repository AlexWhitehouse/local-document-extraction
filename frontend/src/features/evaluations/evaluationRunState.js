import { describeError } from "../../lib/describeError";

const BUSY = ["staged", "submitting", "queued", "running", "retrying"];

// Takes a pair, or a candidate as shown for one document (which carries its pair's status).
export const pairBusy = (pair) => BUSY.includes(pair?.status);

export const documentRunnable = (document) => (document.availability || "ok") === "ok";

export const SOURCE_FAILURES = {
  source_missing: ["missing", "The saved original is missing, so this document can’t run."],
  source_unavailable: ["unavailable", "The saved original can’t be read right now. Try again, then run it."],
  document_not_found: ["deleted", "Deleted from the library."],
};

export const resultCacheError = (error) => ({
  message: describeError(error, "Results can’t be saved in this browser."),
  code: error.code,
});

export function markUnavailable(state, docKey, candidateId, recordId, error) {
  const pair = state.pairs[docKey]?.[candidateId];

  if (!pair) return state;

  const next =
    pair.result?.recordId === recordId
      ? { ...pair, detail: "unavailable" }
      : pair.previous?.recordId === recordId
        ? { ...pair, previous: null }
        : pair;

  return {
    ...state,
    cacheError: state.cacheError || resultCacheError(error),
    pairs: { ...state.pairs, [docKey]: { ...state.pairs[docKey], [candidateId]: next } },
  };
}
