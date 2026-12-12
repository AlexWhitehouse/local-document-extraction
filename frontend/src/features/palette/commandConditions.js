import { operatorsFor, SEARCH_LIMITS } from "../../../../shared/documentSearch.ts";
import { escapeRegExp, isQuoted, stripQuotes } from "./commandText.js";
import {
  COMPARE_BY_PHRASE,
  COST_COMPARE_BY_PHRASE,
  COST_PHRASES,
  NEGATION_LEAD,
  STATE_BY_PHRASE,
  TEXT_BY_PHRASE,
} from "./commandVocabulary.js";
import { isDateCore, resolveDateCore, resolveDateRange } from "./paletteCalendar.js";
import { phraseKey } from "./phraseKey.js";

/**
 * Structured filter conditions: reads a condition phrase ("is missing", "over 100", "between May and
 * June", "cost under 3 cents") into an operator and values, and fits it to a field's type. Knows nothing
 * about the rest of the sentence.
 *
 * @typedef {import("../../../../shared/documentSearch.ts").FieldCondition} FieldCondition
 * @typedef {import("../../../../shared/documentSearch.ts").CostCondition} CostCondition
 * @typedef {import("../../../../shared/documentSearch.ts").SearchOperator} SearchOperator
 * @typedef {import("./commandLexicon.js").Lexicon} Lexicon
 * @typedef {import("./commandLexicon.js").FieldEntry} FieldEntry
 * @typedef {import("./paletteCalendar.js").DateRange} DateRange
 */

const NEGATED_PATTERN = new RegExp(`^(${NEGATION_LEAD})(?:\\s+|(?=["“'‘]))([\\s\\S]+)$`, "iu");

const COST_PHRASE_KEYS = new Set(COST_PHRASES);

/**
 * @typedef {{
 *   op: SearchOperator,
 *   values: string[],
 *   word: string,
 *   negatedLabel?: string,
 *   kind: "state"|"text"|"compare"|"between"|"boolean",
 * }} ParsedCondition
 */

/** @param {string} text */
function splitTextCondition(text) {
  const key = text.replace(/\s+/g, " ");
  let best = null;

  for (const phrase of TEXT_BY_PHRASE.keys()) {
    if (!key.toLowerCase().startsWith(phrase)) continue;
    const rest = key.slice(phrase.length);

    if (/^[a-z]/i.test(phrase) && rest && !/^[\s"“'‘]/u.test(rest)) continue;

    if (!best || phrase.length > best.phrase.length) best = { phrase, value: rest.trim() };
  }

  return best && best.value ? best : null;
}

/**
 * @param {string} text
 * @param {Lexicon} lexicon
 * @returns {ParsedCondition | null}
 */
export function parseCondition(text, lexicon) {
  const key = phraseKey(text);
  const state = STATE_BY_PHRASE.get(key);

  if (state) return { op: state, values: [], word: key, kind: "state" };
  const excluded = NEGATED_PATTERN.exec(text.trim());

  if (excluded) return { op: "is_not", values: [stripQuotes(excluded[2])], word: phraseKey(excluded[1]), kind: "text" };

  const negation = /^(?:(?:is|are) )?(?:un|non-?|not )(.+)$/.exec(key);

  if (negation && lexicon.booleanLabels.has(negation[1]))
    return { op: "is_false", values: [], word: key, negatedLabel: negation[1], kind: "boolean" };

  const between = /^(?:(?:is|are|was) )?between (.+?) (?:and|to|-|–) (.+)$/.exec(key);

  if (between) return { op: "between", values: [between[1], between[2]], word: "between", kind: "between" };

  let compare = null;

  for (const [phrase, pattern] of COMPARE_PREFIXES) {
    const prefixed = pattern.exec(key);

    if (prefixed && (!compare || phrase.length > compare.word.length) && isComparableValue(prefixed[1]))
      compare = { word: phrase, value: prefixed[1] };
  }

  const textual = splitTextCondition(text.trim());

  if (compare && (!textual || compare.word !== "is" || !isQuoted(textual.value))) {
    const op = COMPARE_BY_PHRASE.get(compare.word);

    if (op) return { op, values: [compare.value], word: compare.word, kind: "compare" };
  }

  if (textual) {
    const op = TEXT_BY_PHRASE.get(textual.phrase.toLowerCase());

    if (op) return { op, values: [stripQuotes(textual.value)], word: textual.phrase.toLowerCase(), kind: "text" };
  }

  return null;
}

const COMPARE_PREFIXES = [...COMPARE_BY_PHRASE.keys()].map((phrase) => [
  phrase,
  new RegExp(`^(?:(?:is|are|was) )?${escapeRegExp(phrase)}\\s*(.+)$`),
]);

/** @param {string} value */
function isComparableValue(value) {
  return parseNumber(value) !== null || isDateCore(value);
}

/** @param {string} value */
export function parseNumber(value) {
  const cleaned = value
    .trim()
    .replace(/^[£$€]\s?/, "")
    .replace(/,(?=\d{3}(?:\D|$))/g, "");

  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const number = Number(cleaned);

  return Number.isFinite(number) ? number : null;
}

/**
 * Whether a phrase names a document's processing cost, such as "cost", "the total cost" or "spent".
 * @param {string} text
 */
export function isCostPhrase(text) {
  return COST_PHRASE_KEYS.has(phraseKey(text).replace(/^the /, ""));
}

const AMOUNT_PARTS = /^(?:us ?)?(\$)? ?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+) ?(cents?|¢|c|usd|dollars?)?$/;

/**
 * An amount in USD: "$0.03", "0.03" and "3 cents" are all 0.03.
 * @param {string} text
 * @param {"cents"|"dollars"|null} [unitIfMissing] a range's unit, written once at its end ("1 to 5 cents")
 * @returns {{ value: number, unit: "cents"|"dollars"|null, marked: boolean } | null}
 */
function parseAmount(text, unitIfMissing = null) {
  const match = AMOUNT_PARTS.exec(phraseKey(text));

  if (!match) return null;
  const [, dollarSign, digits, word] = match;
  const written = word ? (/^(?:cents?|¢|c)$/.test(word) ? "cents" : "dollars") : null;

  if (dollarSign && written === "cents") return null;
  const unit = written ?? (dollarSign ? "dollars" : unitIfMissing);
  // Shifting the decimal point in the text keeps "3 cents" exactly 0.03.
  const value = Number(`${digits.replace(/,/g, "")}${unit === "cents" ? "e-2" : ""}`);

  return Number.isFinite(value) ? { value, unit, marked: Boolean(dollarSign || written) } : null;
}

/**
 * A comparison with an amount, as written after a cost phrase: "over 3 cents", "between $0.01 and $0.05",
 * "of $1", ">= 0.5". A bare amount needs a currency ("costing $0.05") to count as "equals".
 * @param {string} text
 * @returns {CostCondition | null}
 */
export function parseCostCondition(text) {
  const key = phraseKey(text).replace(/^(?:is|are|was|were|of) /, "");
  const between = /^between (.+?) (?:and|to|-|–) (.+)$/.exec(key);

  if (between) {
    const second = parseAmount(between[2]);
    const first = second && parseAmount(between[1], second.unit);

    return first && second && second.value >= first.value
      ? { op: "between", value: first.value, value2: second.value }
      : null;
  }

  let best = null;

  for (const [phrase, op] of COST_COMPARE_BY_PHRASE) {
    if (!key.startsWith(phrase)) continue;
    const rest = key.slice(phrase.length);

    if (/^[a-z]/.test(phrase) && !/^ /.test(rest)) continue;

    if (!best || phrase.length > best.phrase.length) best = { phrase, op, rest: rest.trim() };
  }

  const amount = parseAmount(best ? best.rest : key);

  if (!amount || (!best && !amount.marked)) return null;

  return { op: best?.op ?? "eq", value: amount.value };
}

const YES_WORDS = new Set(["yes", "true", "y"]);

const NO_WORDS = new Set(["no", "false", "n"]);

/**
 * @param {FieldEntry} entry
 * @param {ParsedCondition} parsed
 * @param {string} today
 * @returns {FieldCondition | null}
 */
export function fitCondition(entry, parsed, today) {
  const type = entry.field.type;
  const base = { template_id: entry.template.id, field_id: entry.field.field_id };
  let { op } = parsed;
  const [first, second] = parsed.values;

  if (!type) return null;

  if (op === "has_value" || op === "not_found" || op === "invalid" || op === "empty") return { ...base, op };

  if (type === "boolean") {
    const word = first === undefined ? "" : phraseKey(first);

    if (op === "is_true" || op === "is_false") return { ...base, op };

    if ((op === "is" || op === "eq") && YES_WORDS.has(word)) return { ...base, op: "is_true" };

    if ((op === "is" || op === "eq") && NO_WORDS.has(word)) return { ...base, op: "is_false" };

    if (op === "is_not" && YES_WORDS.has(word)) return { ...base, op: "is_false" };

    if (op === "is_not" && NO_WORDS.has(word)) return { ...base, op: "is_true" };

    return null;
  }

  if (op === "is_true" || op === "is_false") {
    if (type !== "text") return null;

    return { ...base, op: "is", value: parsed.word.replace(/^(?:is|=)\s*/, "") };
  }

  if (type === "text") {
    if (op === "eq") op = "is";

    if (!operatorsFor("text").includes(op) || first === undefined) return null;
    const value = (parsed.kind === "compare" ? first : stripQuotes(first)).trim();

    return value && value.length <= SEARCH_LIMITS.valueCharacters ? { ...base, op, value } : null;
  }

  if (op === "is") op = "eq";

  if (!["eq", "gt", "gte", "lt", "lte", "between"].includes(op) || first === undefined) return null;

  if (type === "number") {
    const value = parseNumber(stripQuotes(first));
    const value2 = second === undefined ? null : parseNumber(second);

    if (value === null) return null;

    if (op !== "between") return { ...base, op, value };

    return value2 !== null && value2 >= value ? { ...base, op, value, value2 } : null;
  }

  if (op === "between") {
    const span = second === undefined ? null : resolveDateRange(stripQuotes(first), second, today, false);

    return span ? { ...base, op, value: span.from, value2: span.to } : null;
  }

  const range = resolveDateCore(stripQuotes(first), today, false);

  if (!range) return null;

  if (op === "eq")
    return range.from === range.to
      ? { ...base, op, value: range.from }
      : { ...base, op: "between", value: range.from, value2: range.to };

  if (op === "gt" || op === "lte") return { ...base, op, value: range.to };

  return { ...base, op, value: range.from };
}

/**
 * A date phrase next to a date field filters that field instead of the upload date.
 * @param {FieldEntry} entry
 * @param {DateRange} range
 * @returns {FieldCondition}
 */
export function rangeCondition(entry, range) {
  const base = { template_id: entry.template.id, field_id: entry.field.field_id };

  if (range.from && range.to)
    return range.from === range.to
      ? { ...base, op: "eq", value: range.from }
      : { ...base, op: "between", value: range.from, value2: range.to };

  return range.from ? { ...base, op: "gte", value: range.from } : { ...base, op: "lte", value: range.to ?? "" };
}
