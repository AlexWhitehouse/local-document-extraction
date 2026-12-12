// Each status's label and tone. One tone vocabulary for every status display:
// neutral | info | success | warning | danger. The info statuses are the busy ones.
const STATUSES = {
  queued: ["Queued", "neutral"],
  pending: ["Queued", "neutral"],
  processing: ["Processing", "info"],
  running: ["Processing", "info"],
  processing_children: ["Extracting", "info"],
  materializing: ["Preparing", "info"],
  assessing: ["Assessing", "info"],
  splitting: ["Splitting", "info"],
  completed: ["Completed", "success"],
  success: ["Completed", "success"],
  failed: ["Failed", "danger"],
  error: ["Failed", "danger"],
  interrupted: ["Interrupted", "warning"],
  cancelled: ["Cancelled", "neutral"],
  canceled: ["Cancelled", "neutral"],
  awaiting_template: ["Needs template", "warning"],
  awaiting_review: ["Needs review", "warning"],
};

const known = (status) => STATUSES[String(status || "").toLowerCase()];

export function statusLabel(status) {
  const key = String(status || "").toLowerCase();

  if (!key) return "";

  if (STATUSES[key]) return STATUSES[key][0];

  const words = key.replace(/[_-]+/g, " ").trim();

  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function statusTone(status) {
  return known(status)?.[1] || "neutral";
}

export function isBusyStatus(status) {
  return known(status)?.[1] === "info";
}
