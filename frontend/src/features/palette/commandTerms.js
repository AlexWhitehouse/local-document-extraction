import { isCostTerm, SEARCH_LIMITS } from "../../../../shared/documentSearch.ts";
import {
  fitCondition,
  isCostPhrase,
  parseCondition,
  parseCostCondition,
  parseNumber,
  rangeCondition,
} from "./commandConditions.js";
import { fieldEntry, resolveField, resolveKnownValue } from "./commandEntities.js";
import { isQuoted, significantWords, stripQuotes } from "./commandText.js";
import { PROCESSING_COST_LABEL, STATUS_BY_WORD } from "./commandVocabulary.js";
import { formatRange, parseDatePhrase, resolveDateCore, resolveDateRange } from "./paletteCalendar.js";
import { phraseKey } from "./phraseKey.js";

/**
 * Reads the filter phrases of a document command (statuses, dates, field, value and cost conditions)
 * into terms on the interpretation state. Which field or Template a phrase means is left to
 * commandEntities.js, and how the terms combine into a filter to commandFilter.js.
 *
 * @typedef {import("../../../../shared/documentSearch.ts").FieldCondition} FieldCondition
 * @typedef {import("../../../../shared/documentSearch.ts").CostTerm} CostTerm
 * @typedef {import("../../../../shared/documentSearch.ts").SearchOperator} SearchOperator
 * @typedef {import("./commandLexicon.js").FieldEntry} FieldEntry
 * @typedef {import("./commandLexer.js").Segment} Segment
 * @typedef {import("./commandConditions.js").ParsedCondition} ParsedCondition
 * @typedef {import("./commandState.js").InterpretState} InterpretState
 * @typedef {import("./paletteCalendar.js").DateRange} DateRange
 */

const COST_UNAVAILABLE = "Only owners and admins can search by cost.";

/**
 * Reads statuses, dates, quantities and field conditions for document actions.
 * @param {InterpretState} state
 * @param {Set<number>} consumed
 */
export function readFilterSegments(state, consumed) {
  /** @type {{ index: number, entry: FieldEntry, used: boolean } | null} */
  let pendingField = null;
  /** @type {{ index: number, op: SearchOperator } | null} */
  let pendingState = null;
  /** @type {Set<number>} amounts a cost phrase already took, used or not */
  const costAmounts = new Set();

  const settleField = () => {
    if (pendingField && !pendingField.used) {
      const { entry, index } = pendingField;
      const op = entry.field.type === "boolean" ? "is_true" : "has_value";

      // "invoice number is A)" that the parser couldn't finish reading must not become "has a value",
      // which matches far more: the field is left unused for the model.
      if (startsComparison(state.segments[index + 1])) {
        consumed.delete(index);
        state.resolved[index] = null;
      } else {
        addTerm(state, { template_id: entry.template.id, field_id: entry.field.field_id, op }, index);

        if (entry.field.type === "boolean") state.resolved[index] = `${entry.field.name}: yes`;
      }
    }

    pendingField = null;
  };

  for (const [index, segment] of state.segments.entries()) {
    if (costAmounts.has(index)) continue;

    if (state.guarded.has(index)) {
      settleField();
      continue;
    }

    if (!pendingField && readFollowing(state, index)) {
      consumed.add(index);
      continue;
    }

    switch (segment.type) {
      case "field": {
        settleField();
        const amountIndex = readCost(state, index, consumed);

        if (amountIndex !== null) {
          costAmounts.add(amountIndex);
          break;
        }

        const entry = resolveField(state, segment.text, index);

        if (!entry) break;
        consumed.add(index);
        pendingField = { index, entry, used: false };

        if (pendingState) {
          addCondition(state, entry, { op: pendingState.op, values: [], word: "", kind: "state" }, pendingState.index, index);
          consumed.add(pendingState.index);
          pendingField.used = true;
          pendingState = null;
        }

        break;
      }

      case "condition": {
        const parsed = parseCondition(segment.text, state.lexicon);

        if (!parsed) break;

        if (parsed.negatedLabel) {
          settleField();
          const entry = resolveField(state, parsed.negatedLabel, index);

          if (entry) {
            addTerm(state, { template_id: entry.template.id, field_id: entry.field.field_id, op: "is_false" }, index);
            state.resolved[index] = `${entry.field.name}: no`;
            consumed.add(index);
          }

          break;
        }

        if (pendingField) {
          if (addCondition(state, pendingField.entry, parsed, index, pendingField.index)) {
            consumed.add(index);
            pendingField.used = true;
          }

          pendingField = null;
          break;
        }

        if (parsed.kind === "state") pendingState = { index, op: parsed.op };
        else if (parsed.kind === "text" && parsed.op === "is_not") {
          // "excluding Acme" or "isn't Acme" without a field: a known value names its field.
          if (applyKnownValue(state, parsed.values[0], index, "is_not")) consumed.add(index);
        } else if (applyLooseCondition(state, parsed, index)) consumed.add(index);

        break;
      }

      case "value": {
        // A value names its own field unless it directly follows a field that can hold it.
        // "from Acme" or "by Acme" always names the field it belongs to.
        const prefixed = /^(?:from|by)\s/i.test(segment.text);

        const holder =
          pendingField && !prefixed && (pendingField.entry.field.type === "text" || isQuoted(segment.text));

        if (!holder) settleField();
        const target = holder ? pendingField : null;

        if (applyValue(state, segment.text, index, target)) {
          consumed.add(index);

          if (target) target.used = true;
        }

        pendingField = null;
        break;
      }

      case "date": {
        // "uploaded last week" is about the upload date even straight after a date field.
        const upload = /^(?:uploaded|added|created|received)\s/i.test(segment.text);
        const dateField = !upload && pendingField?.entry.field.type === "date" ? pendingField : null;

        if (!dateField) settleField();
        const range = parseDatePhrase(segment.text, state.today, !dateField);

        if (range) state.resolved[index] = formatRange(range, state.today);

        if (range && dateField) {
          addTerm(state, rangeCondition(dateField.entry, range), dateField.index, index);
          dateField.used = true;
          consumed.add(index);
        } else if (range && mergeUploaded(state, range)) consumed.add(index);

        pendingField = null;
        break;
      }

      case "status": {
        settleField();
        const status = STATUS_BY_WORD.get(phraseKey(segment.text));

        if (status && !state.statuses.includes(status)) state.statuses.push(status);

        if (status) consumed.add(index);

        break;
      }

      case "quantity":
        settleField();
        break;
      case "plain":
        break;
      default:
        settleField();
    }
  }

  settleField();
}

/**
 * Reads a cost phrase and the amount after it ("cost over $0.03") as the processing cost. Returns the
 * amount's segment index once both are handled, or null to read the phrase as a field label instead:
 * when no amount follows, or a Template named in the request has a field with that label.
 * Without access to costs a catalogue field of that name is still used; otherwise both stay unused.
 * @param {InterpretState} state
 * @param {number} index
 * @param {Set<number>} consumed
 * @returns {number|null}
 */
function readCost(state, index, consumed) {
  const segment = state.segments[index];

  if (!isCostPhrase(segment.text)) return null;
  const amountIndex = state.segments.findIndex((candidate, position) => position > index && candidate.text.trim());
  const amount = state.segments[amountIndex];
  const cost = amount?.type === "condition" ? parseCostCondition(amount.text) : null;

  if (!cost) return null;
  const fields = state.lexicon.fields.get(phraseKey(segment.text).replace(/^the /, "")) ?? [];

  if (fields.some((entry) => state.hints.includes(entry.template.id))) return null;

  if (!state.lexicon.costAvailable) {
    if (fields.length) return null;

    if (!state.notes.some((note) => note.text === COST_UNAVAILABLE))
      state.notes.push({ kind: "unrecognised", text: COST_UNAVAILABLE });

    return amountIndex;
  }

  addTerm(state, { cost }, index, amountIndex);
  state.resolved[index] = PROCESSING_COST_LABEL;
  consumed.add(index);
  consumed.add(amountIndex);

  return amountIndex;
}

/**
 * Words and symbols that begin a comparison after a field label, as in "vendor is", "total over",
 * "number isn't", "name starts with", "date before" or "total >=". Contractions are written with "'".
 */
const COMPARISON_WORDS = new Set([
  ..."is isnt isn't are arent aren't was wasnt wasn't were werent weren't".split(" "),
  ..."does doesnt doesn't do dont don't has hasnt hasn't have not no".split(" "),
  ..."equals equal equalling contains contain containing includes include including".split(" "),
  ..."excludes exclude excluding except starts start starting begins begin beginning ends end ending".split(" "),
  ..."matches match like over under above below before after between since until from".split(" "),
  ..."more less greater fewer higher lower exactly at least most".split(" "),
]);

/**
 * Whether unread text straight after a field label begins a comparison the parser couldn't read.
 * @param {Segment|undefined} segment
 */
function startsComparison(segment) {
  if (segment?.type !== "plain") return false;
  const text = segment.text.trim().toLowerCase().replace(/’/g, "'");

  if (/^[=<>!≠≤≥]/u.test(text)) return true;
  const first = text.match(/^\p{L}+(?:'\p{L}+)?/u)?.[0];

  return first !== undefined && COMPARISON_WORDS.has(first);
}

/**
 * Records a field or cost condition read from segments `start` to `end`.
 * @param {InterpretState} state
 * @param {FieldCondition|CostTerm} condition
 * @param {number} start
 * @param {number} [end]
 * @param {boolean} [exclusive] defaults to whether the condition is an exact value
 */
function addTerm(state, condition, start, end = start, exclusive) {
  const exact = "op" in condition && (condition.op === "is" || condition.op === "eq");

  state.terms.push({ condition, start, end, exclusive: exclusive ?? exact });
}

/**
 * Reads a phrase that continues the condition just before it, joined only by "and", "or" or a comma:
 * "cost over $0.03 and under $0.05", "total under 10 or over 100", "vendor is Acme or Globex",
 * "invoice number is X1, X2 or X3", "issued before 1 March or after 1 June". The phrase is on the same
 * field, and a bare value takes the same operator. Returns whether the segment was used.
 * @param {InterpretState} state
 * @param {number} index
 */
function readFollowing(state, index) {
  const segment = state.segments[index];
  const last = state.terms.at(-1);

  if (!last || !["condition", "value", "date"].includes(segment.type) || !joinsTerms(state, last.end, index)) return false;

  if (isCostTerm(last.condition)) {
    const cost = segment.type === "condition" ? parseCostCondition(segment.text) : null;

    if (!cost) return false;
    addTerm(state, { cost }, index);

    return true;
  }

  const entry = fieldEntry(state.lexicon, last.condition);

  if (!entry) return false;

  if (segment.type === "date") {
    // "uploaded last week" is about the upload date, never the field.
    if (entry.field.type !== "date" || /^(?:uploaded|added|created|received)\s/i.test(segment.text)) return false;
    const range = parseDatePhrase(segment.text, state.today, false);

    if (!range) return false;
    state.resolved[index] = formatRange(range, state.today);
    addTerm(state, rangeCondition(entry, range), index);

    return true;
  }

  if (segment.type === "value") {
    const value = (isQuoted(segment.text) ? stripQuotes(segment.text) : segment.text.replace(/^(?:from|by)\s+/i, "")).trim();
    const { op } = last.condition;
    const takesValue = last.condition.value !== undefined && op !== "between";
    const kind = entry.field.type === "text" ? "text" : "compare";

    if (!value || value.length > SEARCH_LIMITS.valueCharacters) return false;
    const parsed = { op: takesValue ? op : entry.field.type === "text" ? "is" : "eq", values: [value], word: "", kind };

    return addCondition(state, entry, parsed, index, index, last.exclusive);
  }

  const parsed = parseCondition(segment.text, state.lexicon);

  if (!parsed || parsed.negatedLabel) return false;

  return addCondition(state, entry, parsed, index);
}

/**
 * Whether only "and", "or", commas and filler words come between two segments.
 * @param {InterpretState} state
 * @param {number} after
 * @param {number} before
 */
function joinsTerms(state, after, before) {
  for (let index = after + 1; index < before; index += 1) {
    const segment = state.segments[index];

    if (segment.type !== "plain" || significantWords(segment.text, true).some((word) => word.toLowerCase() !== "or"))
      return false;
  }

  return true;
}

/**
 * Applies a parsed condition to a field, converting it to the operator the field's type takes.
 * @param {InterpretState} state
 * @param {FieldEntry} entry
 * @param {ParsedCondition} parsed
 * @param {number} index the condition's segment
 * @param {number} [end] the last segment the condition was read from, when it isn't `index`
 * @param {boolean} [exclusive]
 */
function addCondition(state, entry, parsed, index, end = index, exclusive) {
  const condition = fitCondition(entry, parsed, state.today);

  if (!condition) return false;
  addTerm(state, condition, Math.min(index, end), Math.max(index, end), exclusive);

  if (state.resolved[index] === null && entry.field.type === "boolean")
    state.resolved[index] = `${entry.field.name}: ${condition.op === "is_true" ? "yes" : "no"}`;

  return true;
}

/**
 * Narrows the upload range. Returns false when the ranges don't overlap.
 * @param {InterpretState} state
 * @param {DateRange} range
 */
function mergeUploaded(state, range) {
  const from =
    [state.uploaded.from, range.from]
      .filter((value) => value !== null)
      .sort()
      .pop() ?? null;

  const to =
    [state.uploaded.to, range.to]
      .filter((value) => value !== null)
      .sort()
      .shift() ?? null;

  if (from && to && from > to) return false;
  state.uploaded = { from, to };

  return true;
}

/**
 * A condition without a field: plain text, an upload date range, or the only number field on the subject.
 * @param {InterpretState} state
 * @param {ParsedCondition} parsed
 * @param {number} index
 */
function applyLooseCondition(state, parsed, index) {
  const [first, second] = parsed.values;

  if (parsed.kind === "text" && (parsed.op === "contains" || parsed.op === "is") && first?.trim()) {
    state.text.push(first.trim());
    state.resolved[index] = "Any text";

    return true;
  }

  if (first === undefined) return false;
  const isNumber = parseNumber(first) !== null && (second === undefined || parseNumber(second) !== null);

  if (!isNumber) {
    if (!["between", "eq"].includes(parsed.op)) return false;

    const range =
      second === undefined
        ? resolveDateCore(first, state.today, true)
        : resolveDateRange(first, second, state.today, true);

    if (!range || !mergeUploaded(state, range)) return false;
    state.resolved[index] = formatRange(range, state.today);

    return true;
  }

  if (state.hints.length !== 1) return false;
  const template = state.lexicon.templates.find((candidate) => candidate.id === state.hints[0]);
  const numbers = template?.fields.filter((field) => field.type === "number") ?? [];

  if (!template || numbers.length !== 1) return false;
  const entry = { template, field: numbers[0] };

  if (!addCondition(state, entry, parsed, index)) return false;
  state.resolved[index] = entry.field.name;

  return true;
}

/**
 * A known value ("Acme", "from Northwind") or a quoted phrase.
 * @param {InterpretState} state
 * @param {string} text
 * @param {number} index
 * @param {{ index: number, entry: FieldEntry } | null} pendingField
 */
function applyValue(state, text, index, pendingField) {
  const quoted = isQuoted(text);
  const raw = quoted ? stripQuotes(text) : text.trim().replace(/^(?:from|by)\s+/i, "");
  const value = raw.trim();

  if (!value || value.length > SEARCH_LIMITS.valueCharacters) return false;

  if (pendingField) {
    const kind = pendingField.entry.field.type === "text" ? "text" : "compare";
    const op = pendingField.entry.field.type === "text" ? "contains" : "eq";

    return addCondition(state, pendingField.entry, { op, values: [value], word: "", kind }, index, pendingField.index);
  }

  if (quoted) {
    state.text.push(value);
    state.resolved[index] = "Any text";

    return true;
  }

  return applyKnownValue(state, value, index, "contains");
}

/**
 * A known value without a field takes the field it is known in: "Acme" is Vendor contains “Acme”,
 * "excluding Acme" is Vendor is not “Acme”.
 * @param {InterpretState} state
 * @param {string} value
 * @param {number} index
 * @param {"contains"|"is_not"} op
 */
function applyKnownValue(state, value, index, op) {
  const chosen = resolveKnownValue(state, value, index, op);

  if (!chosen) return false;
  // A known value is a whole value, so two of them on one field are alternatives.
  addTerm(state, { template_id: chosen.template.id, field_id: chosen.field.field_id, op, value: chosen.value }, index, index, op !== "is_not");
  state.resolved[index] = chosen.field.name;

  return true;
}
