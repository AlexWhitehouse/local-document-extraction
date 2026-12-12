export function pluralize(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function normalizeId(value) {
  return String(value || "").trim();
}

/**
 * @param {string} text
 * @param {number} length
 */
export function truncate(text, length) {
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

// A wait in whole minutes, or whole hours from an hour up: "1 minute", "9 minutes", "3 hours".
export function formatWait(seconds) {
  const minutes = Math.max(1, Math.ceil(seconds / 60));

  return minutes < 60 ? pluralize(minutes, "minute") : pluralize(Math.ceil(minutes / 60), "hour");
}
