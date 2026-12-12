import { SEARCH_LIMITS } from "../../../../shared/documentSearch.ts";
import { isCostPhrase } from "./commandConditions.js";
import { lexiconFor, lookupPhrase, lookupWithPrefix, templateNameKey, workspaceIndex } from "./commandLexicon.js";
import { escapeRegExp, matchAt, significantWords } from "./commandText.js";
import {
  ACTION_BY_VERB,
  COMPARE_BY_PHRASE,
  COST_COMPARE_BY_PHRASE,
  COST_PHRASES,
  NEGATION_LEAD,
  PAGE_BY_WORD,
  RESERVED_VALUES,
  STATE_BY_PHRASE,
  STATUS_BY_WORD,
  STOP_WORDS,
  TEXT_BY_PHRASE,
} from "./commandVocabulary.js";
import { DATE_CORE, DATE_PHRASE, DATE_RANGE_PHRASE, DAY_OR_MONTH } from "./paletteCalendar.js";
import { phraseKey } from "./phraseKey.js";

/**
 * Lexing: splits a command into typed phrases (segments) using the fixed vocabulary and the catalogue
 * lexicon. Pure and synchronous: it runs on every keystroke. It decides what each phrase is, not what
 * the command means.
 *
 * @typedef {import("../../../../shared/documentSearch.ts").SearchCatalog} SearchCatalog
 * @typedef {import("../../../../shared/documentSearch.ts").CommandAction} CommandAction
 * @typedef {import("./commandLexicon.js").Lexicon} Lexicon
 * @typedef {import("./commandLexicon.js").PhraseIndex} PhraseIndex
 * @typedef {import("./commandLexicon.js").PaletteWorkspace} PaletteWorkspace
 *
 * @typedef {"plain"|"action"|"quantity"|"subject"|"template"|"field"|"condition"|"value"|"date"|"status"|"person"|"role"|"format"|"page"|"workspace"|"instruction"} SegmentType
 * @typedef {{ type: SegmentType, text: string, start: number, end: number }} Segment
 * @typedef {{ workspaces?: PaletteWorkspace[] }} LexOptions
 */

const WORD_END = "(?![\\p{L}\\p{N}_])";

const NUMBER = "[£$€]?\\s?-?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?";

const QUOTED =
  "\"[^\"]*(?:\"|$)|“[^”]*(?:”|$)|'(?:[^']|'(?=[\\p{L}\\p{N}]))*(?:'|$)|‘(?:[^’]|’(?=[\\p{L}\\p{N}]))*(?:’|$)";

const BARE_VALUE = '[^\\s,;"“”()[\\]{}]*[^\\s,;"“”()[\\]{}.?!:]';

const COST_AMOUNT = "(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?|\\.\\d+";

const DOLLAR_AMOUNT = `(?:us\\s?)?\\$\\s?(?:${COST_AMOUNT})(?:\\s*(?:usd|dollars?))?`;

/** An amount with a currency: "$0.03", "3 cents", "3c", "2 dollars". */
const MARKED_AMOUNT = `${DOLLAR_AMOUNT}|(?:${COST_AMOUNT})(?:\\s*(?:cents?|usd|dollars?)|\\s?¢|c)`;

/** Plain numbers are dollars. */
const AMOUNT = `${MARKED_AMOUNT}|${COST_AMOUNT}`;

/** "is", "was" or "of" may come between the cost phrase and its comparison: "a cost of more than $1". */
const COST_LEAD = "(?:(?:is|are|was|were|of)\\s+)?";

/**
 * Longest phrases first, so a regex alternation picks the longest match.
 * @param {Iterable<string>} phrases
 */
function alternation(phrases) {
  /** @type {Set<string>} */
  const unique = new Set();

  for (const phrase of phrases) {
    const key = phraseKey(phrase);

    if (key) unique.add(key);
  }

  if (!unique.size) return "(?!)";

  return [...unique]
    .sort((a, b) => b.length - a.length)
    .map((phrase) => escapeRegExp(phrase).replace(/ /g, "\\s+"))
    .join("|");
}

/** @param {string} source */
function sticky(source) {
  return new RegExp(`(?:${source})${WORD_END}`, "iuy");
}

/** Like sticky, for phrases that may end in a symbol such as "=". */
function stickyLoose(source) {
  return new RegExp(`(?:${source})`, "iuy");
}

/** @param {Iterable<string>} phrases */
function wordPhrases(phrases) {
  return [...phrases].filter((phrase) => /^[a-z]/i.test(phrase));
}

/** @param {Iterable<string>} phrases */
function symbolPhrases(phrases) {
  return [...phrases].filter((phrase) => !/^[a-z]/i.test(phrase));
}

const STATIC_PATTERNS = {
  action: sticky(alternation(ACTION_BY_VERB.keys())),
  person: stickyLoose("[\\p{L}\\p{N}._%+'-]+@[\\p{L}\\p{N}-]+(?:\\.[\\p{L}\\p{N}-]+)+"),
  role: sticky("as\\s+(?:an?\\s+)?(?:administrator|admin|member|editor|viewer)"),
  format: sticky(
    "(?:as|to|in|into)\\s+(?:an?\\s+)?(?:csv|json|excel|xlsx|spreadsheet)(?:\\s+(?:file|workbook|spreadsheet))?",
  ),
  page: sticky(`(?:the\\s+)?(?:${alternation(PAGE_BY_WORD.keys())})(?:\\s+page)?`),
  status: sticky(alternation(STATUS_BY_WORD.keys())),
  quantity: sticky(
    "all(?:\\s+(?:of\\s+)?the)?|every|(?:the\\s+)?(?:latest|newest|most\\s+recent)(?:\\s+\\d{1,4})?|(?:the\\s+)?(?:first|top|last)\\s+\\d{1,4}|(?:just\\s+|only\\s+)?one|a\\s+single",
  ),
  countBeforeSubject: stickyLoose("\\d{1,4}\\s+"),
  stateCondition: stickyLoose(`(?:${alternation(STATE_BY_PHRASE.keys())})${WORD_END}`),
  compareCondition: stickyLoose(
    `(?:(?:is|are|was)\\s+)?(?:(?:${alternation(wordPhrases(COMPARE_BY_PHRASE.keys()))})\\s+|(?:${alternation(symbolPhrases(COMPARE_BY_PHRASE.keys()))})\\s*)(?:${DATE_CORE}|${NUMBER})${WORD_END}`,
  ),
  betweenCondition: stickyLoose(
    `(?:(?:is|are|was)\\s+)?between\\s+(?:${DAY_OR_MONTH}|${NUMBER})\\s+(?:and|to|-|–)\\s+(?:${DAY_OR_MONTH}|${NUMBER})${WORD_END}`,
  ),
  textOperator: stickyLoose(
    `(?:${alternation(wordPhrases(TEXT_BY_PHRASE.keys()))})(?:\\s+|(?=["“'‘]))|(?:${alternation(symbolPhrases(TEXT_BY_PHRASE.keys()))})\\s*`,
  ),
  bareValue: stickyLoose(BARE_VALUE),
  negation: stickyLoose("(?:(?:is|are)\\s+)?(?:un|non-?|not\\s+)"),
  negatedLead: stickyLoose(`(?:${NEGATION_LEAD})(?:\\s+|(?=["“'‘]))`),
  date: sticky(DATE_PHRASE),
  dateRange: sticky(DATE_RANGE_PHRASE),
  quoted: stickyLoose(QUOTED),
  instruction: stickyLoose("(?::|(?:so\\s+that|to|for|with|that|which|by)(?=\\s))\\s*"),
  word: stickyLoose("[\\p{L}\\p{N}_]+(?:['’.\\-/][\\p{L}\\p{N}_]+)*|\\S"),
  whitespace: stickyLoose("\\s+"),
  the: stickyLoose("the\\s+"),
  fromOrBy: stickyLoose("(?:from|by)\\s+"),
  costPhrase: sticky(`(?:the\\s+)?(?:${alternation(COST_PHRASES)})`),
  costCondition: sticky(
    `${COST_LEAD}(?:between\\s+(?:${AMOUNT})\\s+(?:and|to|-|–)\\s+(?:${AMOUNT})` +
      `|(?:(?:${alternation(wordPhrases(COST_COMPARE_BY_PHRASE.keys()))})\\s+|(?:${alternation(symbolPhrases(COST_COMPARE_BY_PHRASE.keys()))})\\s*)(?:${AMOUNT})` +
      `|${MARKED_AMOUNT})`,
  ),
  templateSuffix: sticky("\\s+templates?"),
  workspaceSuffix: sticky("\\s+workspace"),
};

/**
 * Splits a command into typed phrases. The segments cover the whole input: connecting words,
 * punctuation and whitespace are `plain` segments, so joining every `text` gives back the input.
 * Only the first 1,000 characters are read; anything after them is one `plain` segment.
 *
 * - Only the first verb is an `action`.
 * - After an edit or create action and a template or subject, the rest after "to", "so that", ":",
 *   "for", "with" or "that" is one `instruction` segment.
 * - Template names, field labels and known values come from the catalogue, longest match first, case-insensitive.
 *   A phrase that is both a Template name and a field on a Template already named is read as the field.
 * - Workspace names come from `options.workspaces`. A bare name is only a workspace after "switch";
 *   elsewhere it needs the word "workspace" after it.
 *
 * @param {string} text
 * @param {SearchCatalog|null|undefined} catalog
 * @param {LexOptions} [options]
 * @returns {Segment[]}
 */
export function lexCommand(text, catalog, options = {}) {
  const lexicon = lexiconFor(catalog);
  const source = text.slice(0, SEARCH_LIMITS.interpretationTextCharacters);

  /** @type {LexContext} */
  const context = {
    lexicon,
    workspaces: workspaceIndex(options.workspaces),
    action: null,
    afterField: false,
    afterCost: false,
    listing: null,
    named: new Set(),
  };

  /** @type {Segment[]} */
  const segments = [];
  let wantsInstruction = false;
  let index = 0;

  /** @param {SegmentType} type @param {number} end */
  const push = (type, end) => {
    const last = segments[segments.length - 1];
    const piece = text.slice(index, end);

    if (type === "plain" && last?.type === "plain") {
      last.text += piece;
      last.end = end;
    } else segments.push({ type, text: piece, start: index, end });

    index = end;
  };

  while (index < source.length) {
    const space = matchAt(STATIC_PATTERNS.whitespace, source, index);

    if (space) {
      push("plain", index + space.length);
      continue;
    }

    if (wantsInstruction) {
      wantsInstruction = false;
      const connector = matchAt(STATIC_PATTERNS.instruction, source, index);

      if (connector && source.slice(index + connector.length).trim()) {
        push("plain", index + connector.length);
        push("instruction", source.length);
        break;
      }
    }

    const best = bestMatch(source, index, context);

    if (best) {
      push(best.type, index + best.text.length);
      context.afterField = best.type === "field";
      // "cost over 3 cents and under 5 cents": a second amount is still about the cost.
      context.afterCost =
        best.type === "field" ? isCostPhrase(best.text) : best.type === "condition" && context.afterCost;
      context.listing = LISTED_TYPES.has(best.type) ? "after_item" : null;
      noteNamedTemplate(context, best);

      if (best.type === "action") context.action = ACTION_BY_VERB.get(phraseKey(best.text)) ?? null;

      if (
        (best.type === "template" || best.type === "subject") &&
        (context.action === "edit_template" || context.action === "create_template")
      )
        wantsInstruction = true;

      continue;
    }

    const word = matchAt(STATIC_PATTERNS.word, source, index) ?? source[index];
    const key = word.toLowerCase();

    // "is X1, X2 or X3", "is 5 or 10": a bare word after "or" or a comma is another value in the list.
    if (context.listing === "after_joiner" && /^[\p{L}\p{N}]/u.test(word) && !STOP_WORDS.has(key)) {
      push("value", index + word.length);
      context.listing = "after_item";
      continue;
    }

    context.listing = context.listing && (key === "or" || word === ",") ? "after_joiner" : null;

    if (significantWords(word).length) {
      context.afterField = false;
      context.afterCost = false;
    }

    push("plain", index + word.length);
  }

  if (index < text.length) push("plain", text.length);

  return segments;
}

/**
 * @param {LexContext} context
 * @param {{ type: SegmentType, text: string }} segment
 */
function noteNamedTemplate(context, segment) {
  const key = phraseKey(segment.text);

  if (segment.type === "subject") {
    const template = context.lexicon.subjects.get(key)?.template;

    if (template) context.named.add(template.id);
  }

  if (segment.type === "template") {
    const template = context.lexicon.templateNames.get(templateNameKey(key));

    if (template) context.named.add(template.id);
  }
}

/**
 * @typedef {{
 *   lexicon: Lexicon,
 *   workspaces: PhraseIndex,
 *   action: CommandAction|null,
 *   afterField: boolean,
 *   afterCost: boolean,
 *   listing: "after_item"|"after_joiner"|null,
 *   named: Set<string>,
 * }} LexContext
 * @typedef {{ type: SegmentType, test: (text: string, index: number, context: LexContext) => string|null }} LexRule
 */

/**
 * @param {string} text
 * @param {number} start
 * @param {{ end: number } | null} match
 */
function sliceMatch(text, start, match) {
  return match ? text.slice(start, match.end) : null;
}

/** Phrases that can start a list of values continued by "or" or a comma. */
const LISTED_TYPES = new Set(["condition", "value", "date"]);

/** @type {LexRule[]} */
const CONDITION_RULES = [
  // After a cost phrase, amounts may be written "3 cents" or "$0.03".
  {
    type: "condition",
    test: (text, index, { afterCost }) => (afterCost ? matchAt(STATIC_PATTERNS.costCondition, text, index) : null),
  },
  { type: "condition", test: (text, index) => matchAt(STATIC_PATTERNS.stateCondition, text, index) },
  {
    type: "condition",
    test: (text, index, { lexicon }) => {
      const prefix = matchAt(STATIC_PATTERNS.negation, text, index);

      if (!prefix) return null;

      return sliceMatch(text, index, lookupPhrase(lexicon.index.booleanLabels, text, index + prefix.length));
    },
  },
  { type: "condition", test: (text, index) => matchAt(STATIC_PATTERNS.betweenCondition, text, index) },
  { type: "condition", test: (text, index) => matchAt(STATIC_PATTERNS.compareCondition, text, index) },
];

/** @type {LexRule} */
const DATE_RULE = {
  type: "date",
  test: (text, index) => {
    const range = matchAt(STATIC_PATTERNS.dateRange, text, index);
    const match = matchAt(STATIC_PATTERNS.date, text, index);

    if (range && (!match || range.length > match.length)) return range;

    // "May" alone is too common a word; it needs a prefix ("in May") or a year.
    if (match && /^may$/i.test(match.trim())) return null;

    return match;
  },
};

/** @type {LexRule[]} */
const LATER_RULES = [
  {
    type: "quantity",
    test: (text, index, { lexicon }) => {
      const fixed = matchAt(STATIC_PATTERNS.quantity, text, index);

      if (fixed) return fixed;
      const count = matchAt(STATIC_PATTERNS.countBeforeSubject, text, index);

      return count && lookupPhrase(lexicon.index.subjects, text, index + count.length) ? count.trimEnd() : null;
    },
  },
  {
    type: "template",
    test: (text, index, { lexicon }) => {
      const name = lookupWithPrefix(lexicon.index.templateNames, text, index, STATIC_PATTERNS.the);
      const suffix = name ? matchAt(STATIC_PATTERNS.templateSuffix, text, name.end) : null;

      return name && suffix ? text.slice(index, name.end + suffix.length) : null;
    },
  },
  {
    type: "subject",
    test: (text, index, { lexicon }) => sliceMatch(text, index, lookupPhrase(lexicon.index.subjects, text, index)),
  },
  { type: "status", test: (text, index) => matchAt(STATIC_PATTERNS.status, text, index) },
  // "cost over $0.03": a cost phrase followed by an amount. Before the page rule, which also reads "cost".
  {
    type: "field",
    test: (text, index) => {
      const phrase = matchAt(STATIC_PATTERNS.costPhrase, text, index);
      const gap = phrase ? matchAt(STATIC_PATTERNS.whitespace, text, index + phrase.length) : null;

      if (!phrase || !gap) return null;

      return matchAt(STATIC_PATTERNS.costCondition, text, index + phrase.length + gap.length) ? phrase : null;
    },
  },
  {
    type: "field",
    test: (text, index, { lexicon }) =>
      sliceMatch(text, index, lookupWithPrefix(lexicon.index.fields, text, index, STATIC_PATTERNS.the)),
  },
  {
    type: "condition",
    test: (text, index, { lexicon, afterField }) => {
      const lead = matchAt(STATIC_PATTERNS.negatedLead, text, index);

      if (!lead) return null;
      const start = index + lead.length;
      const quoted = matchAt(STATIC_PATTERNS.quoted, text, start);

      if (quoted) return text.slice(index, start + quoted.length);
      const known = lookupPhrase(lexicon.index.values, text, start);

      if (known) return text.slice(index, known.end);

      // Straight after a field any word is its value, except after "without", which usually names a field.
      if (!afterField || /^without/i.test(lead)) return null;

      if (lookupPhrase(lexicon.index.fields, text, start) || lookupPhrase(lexicon.index.subjects, text, start))
        return null;
      const value = matchAt(STATIC_PATTERNS.bareValue, text, start);

      return value && isValueWord(value, text, start + value.length) ? text.slice(index, start + value.length) : null;
    },
  },
  {
    type: "condition",
    test: (text, index, { lexicon }) => {
      const operator = matchAt(STATIC_PATTERNS.textOperator, text, index);

      if (!operator) return null;
      const start = index + operator.length;
      const quoted = matchAt(STATIC_PATTERNS.quoted, text, start);

      if (quoted) return text.slice(index, start + quoted.length);
      const known = lookupPhrase(lexicon.index.values, text, start);
      const value = known ? text.slice(start, known.end) : matchAt(STATIC_PATTERNS.bareValue, text, start);

      return value && isValueWord(value, text, start + value.length) ? text.slice(index, start + value.length) : null;
    },
  },
  {
    type: "value",
    test: (text, index, { lexicon }) =>
      sliceMatch(text, index, lookupWithPrefix(lexicon.index.values, text, index, STATIC_PATTERNS.fromOrBy)),
  },
  { type: "value", test: (text, index) => matchAt(STATIC_PATTERNS.quoted, text, index) },
  { type: "page", test: (text, index) => matchAt(STATIC_PATTERNS.page, text, index) },
  {
    type: "workspace",
    test: (text, index, { workspaces, action }) => {
      const name = lookupWithPrefix(workspaces, text, index, STATIC_PATTERNS.the);

      if (!name) return null;
      const suffix = matchAt(STATIC_PATTERNS.workspaceSuffix, text, name.end);

      if (suffix) return text.slice(index, name.end + suffix.length);

      return action === "switch_workspace" ? text.slice(index, name.end) : null;
    },
  },
];

/**
 * Whether a bare word after an operator is its value. Reserved words aren't, except "a" or "an" that ends
 * the condition: in "starts with A" it is the letter, while in "is a supplier" it begins a longer phrase.
 * @param {string} value
 * @param {string} text
 * @param {number} end where the value ends in `text`
 */
function isValueWord(value, text, end) {
  const key = phraseKey(value);

  if (!RESERVED_VALUES.has(key)) return true;

  if (key !== "a" && key !== "an") return false;

  if (/^\s*(?:$|[,;.?!)\]}”’"'])/u.test(text.slice(end))) return true;
  const next = end + (matchAt(STATIC_PATTERNS.whitespace, text, end)?.length ?? 0);

  return (
    /^(?:and|or)\b/i.test(text.slice(next)) ||
    Boolean(matchAt(STATIC_PATTERNS.date, text, next) || matchAt(STATIC_PATTERNS.status, text, next))
  );
}

/** @type {LexRule[]} */
const LEADING_RULES = [
  { type: "action", test: (text, index, { action }) => (action ? null : matchAt(STATIC_PATTERNS.action, text, index)) },
  { type: "person", test: (text, index) => matchAt(STATIC_PATTERNS.person, text, index) },
  { type: "role", test: (text, index) => matchAt(STATIC_PATTERNS.role, text, index) },
  { type: "format", test: (text, index) => matchAt(STATIC_PATTERNS.format, text, index) },
];

const RULES_AFTER_FIELD = [...LEADING_RULES, ...CONDITION_RULES, DATE_RULE, ...LATER_RULES];

const RULES_ELSEWHERE = [...LEADING_RULES, DATE_RULE, ...CONDITION_RULES, ...LATER_RULES];

/**
 * The longest match wins; on a tie the earlier rule wins. Straight after a field, conditions beat dates.
 * A phrase that is both a Template name and a field on a Template already named is the field.
 * @param {string} text
 * @param {number} index
 * @param {LexContext} context
 */
function bestMatch(text, index, context) {
  /** @type {{ type: SegmentType, text: string } | null} */
  let best = null;
  /** @type {string|null} */
  let field = null;

  for (const rule of context.afterField ? RULES_AFTER_FIELD : RULES_ELSEWHERE) {
    const match = rule.test(text, index, context);

    if (!match) continue;

    if (rule.type === "field") field = match;

    if (!best || match.length > best.text.length) best = { type: rule.type, text: match };
  }

  if (best?.type === "subject" && field?.length === best.text.length) {
    const candidates = context.lexicon.fields.get(phraseKey(field).replace(/^the /, "")) ?? [];

    if (candidates.some((candidate) => context.named.has(candidate.template.id))) return { type: "field", text: field };
  }

  return best;
}

const QUESTION_WORDS =
  /^(?:how|what|what's|whats|why|which|who|when|where|can|could|should|does|do|is|are|will|would|explain|tell me)\b/i;

/**
 * Whether the text reads as a question, so the palette offers the Ask row first.
 * @param {string} text
 * @param {Segment[]} segments
 */
export function askLooksLikeQuestion(text, segments) {
  const trimmed = text.trim();

  if (!trimmed) return false;

  if (trimmed.endsWith("?")) return true;
  const first = segments.find((segment) => segment.text.trim());

  return first?.type !== "action" && QUESTION_WORDS.test(trimmed);
}
