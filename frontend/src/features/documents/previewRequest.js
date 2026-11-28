/** Owns the abort signal and object URL for one preview effect. */
export function createPreviewRequest({ readBlob, onReady, onError }) {
  const controller = new AbortController();
  const { signal } = controller;
  let url = "";

  return {
    signal,
    resolve(result) {
      if (signal.aborted) return;
      const blob = readBlob(result);
      url = URL.createObjectURL(blob);
      onReady(url, blob);
    },
    reject(error) {
      if (!signal.aborted) onError(error);
    },
    cleanup() {
      controller.abort();

      if (url) URL.revokeObjectURL(url);
    },
  };
}
