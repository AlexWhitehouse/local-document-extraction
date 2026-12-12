import { STOP_WORDS } from "./commandVocabulary.js";

/** Small text helpers shared by every stage of reading a command. */

/** @param {string} value */
export function phraseKey(value) {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** @param {string} value */
export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * @param {RegExp} pattern
 * @param {string} text
 * @param {number} index
 */
export function matchAt(pattern, text, index) {
  pattern.lastIndex = index;
  const match = pattern.exec(text);

  return match && match[0].length ? match[0] : null;
}

/** @param {string} value */
export function stripQuotes(value) {
  const trimmed = value.trim();
  const match = /^(["“'‘])([\s\S]*?)(["”'’])?$/u.exec(trimmed);

  return match ? match[2] : trimmed;
}

/** @param {string} value */
export function isQuoted(value) {
  return /^["“'‘]/u.test(value.trim());
}

/**
 * @param {string} text
 * @param {boolean} [keepOr] keep "or", which is otherwise a filler word
 */
export function significantWords(text, keepOr = false) {
  const words = text.match(/[\p{L}\p{N}][\p{L}\p{N}_'’.@/-]*/gu) ?? [];
  /** @type {string[]} */
  const kept = [];

  for (const raw of words) {
    const word = raw.replace(/[.'’-]+$/u, "");

    const key = word.toLowerCase().replace(/’/g, "'");

    if (word && (!STOP_WORDS.has(key) || (keepOr && key === "or"))) kept.push(word);
  }

  return kept;
}

/**
 * Cuts text to a limit without leaving whitespace at either end.
 * @param {string} text
 * @param {number} length
 */
export function clip(text, length) {
  return text.trim().slice(0, length).trim();
}

/**
 * @param {string} text
 * @param {number} length
 */
export function truncate(text, length) {
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

const NOT_USED = "Not used: ";

/**
 * The note listing words a reading left unused.
 * @param {string[]} words
 * @returns {import("../../../../shared/documentSearch.ts").InterpretationNote}
 */
export function notUsedNote(words) {
  return { kind: "unrecognised", text: truncate(`${NOT_USED}${words.map((word) => `“${word}”`).join(", ")}.`, 300) };
}

/**
 * Whether a note is the list of unused words from `notUsedNote`.
 * @param {import("../../../../shared/documentSearch.ts").InterpretationNote} note
 */
export function isNotUsedNote(note) {
  return note.kind === "unrecognised" && note.text.startsWith(NOT_USED);
}
