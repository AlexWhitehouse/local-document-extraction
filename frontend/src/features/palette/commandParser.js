import { SEARCH_LIMITS } from "../../../../shared/documentSearch.ts";
import { truncate } from "../../lib/text.js";
import { chooseAction, readArgs } from "./commandArgs.js";
import { readSubjects, templatesScopeConditions } from "./commandEntities.js";
import { buildFilter, groupTerms } from "./commandFilter.js";
import { askLooksLikeQuestion, lexCommand } from "./commandLexer.js";
import { lexiconFor } from "./commandLexicon.js";
import { createInterpretState } from "./commandState.js";
import { readFilterSegments } from "./commandTerms.js";
import { notUsedNote, phraseKey, significantWords } from "./commandText.js";
import { FILTER_ACTIONS } from "./commandVocabulary.js";
import { utcToday } from "./paletteCalendar.js";

/**
 * Local command interpretation for the command palette. Pure and synchronous: it runs on every keystroke.
 * Reading a command goes through these stages, each in its own module:
 *
 * 1. commandLexer.js splits the text into typed phrases, using the fixed words in commandVocabulary.js
 *    and the catalogue phrases in commandLexicon.js.
 * 2. This module guards phrases a word it can't read would change, then hands the rest on.
 * 3. commandEntities.js picks the Template or field a phrase means.
 * 4. commandTerms.js reads filter phrases into terms, with commandConditions.js reading each condition.
 * 5. commandFilter.js joins the terms into the filter; commandArgs.js picks the action and its arguments.
 * 6. When the reading is incomplete and a model is available, commandMerge.js combines the model's
 *    reading with this one and validates the result.
 *
 * @typedef {import("../../../../shared/documentSearch.ts").SearchCatalog} SearchCatalog
 * @typedef {import("../../../../shared/documentSearch.ts").CommandInterpretation} CommandInterpretation
 * @typedef {import("../../../../shared/documentSearch.ts").CommandArgs} CommandArgs
 * @typedef {import("./commandLexer.js").Segment} Segment
 * @typedef {import("./commandLexicon.js").Lexicon} Lexicon
 * @typedef {import("./commandLexicon.js").PaletteWorkspace} PaletteWorkspace
 * @typedef {{ today?: string, workspaces?: PaletteWorkspace[] }} InterpretOptions
 * @typedef {{ interpretation: CommandInterpretation, complete: boolean, resolved: Array<string|null>, unused: string[] }} LocalInterpretation
 */

/**
 * Words that turn the phrases after them around ("except failed", "not from last week") when the parser
 * can't read them as part of a phrase.
 */
const NEGATING_WORDS = new Set(
  (
    "not no never except excepting excluding exclude excludes without other besides apart but minus sans unless " +
    "nor neither non isn't aren't wasn't weren't doesn't don't didn't instead rather omit omitting ignore ignoring " +
    "skip skipping"
  ).split(" "),
);

/** The same for the phrases before them: "Acme excluded". */
const NEGATING_AFTER_WORDS = new Set(["excluded", "excepted", "omitted", "aside", "ignored", "skipped"]);

/** Segment types that add to a document filter. */
const PREDICATE_TYPES = new Set(["field", "value", "condition", "date", "status"]);

/**
 * Reads a command as the palette does, on every keystroke and on Enter: the phrases, the local reading,
 * whether the text reads as a question, and whether the model should read it. The model is only asked
 * when the local reading is incomplete and the catalogue says a model is available, so every command
 * still works without the gateway.
 * @param {string} text
 * @param {SearchCatalog} catalog
 * @param {InterpretOptions} [options]
 * @returns {{ segments: Segment[], local: LocalInterpretation, askFirst: boolean, needsModel: boolean }}
 */
export function readCommand(text, catalog, options = {}) {
  const segments = lexCommand(text, catalog, { workspaces: options.workspaces });
  const local = interpretLocally(segments, catalog, options);

  return {
    segments,
    local,
    askFirst: askLooksLikeQuestion(text, segments),
    needsModel: !local.complete && catalog.interpretation?.available === true,
  };
}

/**
 * Turns lexed segments into a `CommandInterpretation` without the model. The result always passes
 * `validateCommandInterpretation` for the same catalogue.
 *
 * `complete` is true when every phrase was used, nothing was ambiguous and nothing was cut to fit the limits;
 * otherwise the palette asks the model.
 * `resolved` is aligned with `segments`: a short label of what each phrase matched, or null.
 * `unused` lists words, and phrases that couldn't be applied, exactly as written.
 *
 * @param {Segment[]} segments
 * @param {SearchCatalog|null|undefined} catalog
 * @param {InterpretOptions} [options]
 * @returns {LocalInterpretation}
 */
export function interpretLocally(segments, catalog, options = {}) {
  const lexicon = lexiconFor(catalog);
  // Upload dates are UTC days, so callers pass today's UTC date.
  const today = options.today ?? utcToday();
  const first = interpretWith(segments, lexicon, today, options, new Set());

  // An "or" that joins no two conditions ("failed or from Acme") can't be expressed. Read again with
  // the phrases beside it left out, so the model reads them instead of the parser applying them with AND.
  return first.loose.length ? interpretWith(segments, lexicon, today, options, new Set(first.loose)).result : first.result;
}

/**
 * @param {Segment[]} segments
 * @param {Lexicon} lexicon
 * @param {string} today
 * @param {InterpretOptions} options
 * @param {Set<number>} guardedOrs "or" segments whose neighbouring phrases are left out
 * @returns {{ result: LocalInterpretation, loose: number[] }} `loose` lists "or" segments that joined nothing
 */
function interpretWith(segments, lexicon, today, options, guardedOrs) {
  const { guarded, disjunctions } = findGuards(segments, lexicon, guardedOrs);

  const state = createInterpretState({
    lexicon,
    today,
    segments,
    guarded,
    scoped: templatesScopeConditions(segments, lexicon),
  });

  const subjects = readSubjects(state);

  state.hints = subjects.templateIds;
  const action = chooseAction(segments, subjects);
  /** @type {CommandArgs} */
  const args = {};
  const filterAction = FILTER_ACTIONS.has(action);

  /** @type {Set<number>} segment indexes the action consumed */
  const consumed = new Set();

  if (filterAction) readFilterSegments(state, consumed);

  const grouped = filterAction ? groupTerms(state) : [];

  readArgs(state, action, subjects, args, consumed, options.workspaces);

  for (const [index, segment] of segments.entries()) {
    if (consumed.has(index)) continue;

    // "or" joins statuses or Templates into one list, or conditions into a group; anywhere else the
    // filter can't express it.
    const disjunction =
      disjunctions.has(index) && !state.joined.has(index) && (disjunctions.get(index) === null || !filterAction);

    if (segment.type === "plain") state.unused.push(...significantWords(segment.text, disjunction));
    else if (guarded.has(index) || !["action", "subject", "template", "page"].includes(segment.type)) {
      state.unused.push(segment.text.trim());
      state.resolved[index] = null;
    }
  }

  const filter = filterAction ? buildFilter(state, action, subjects, grouped) : null;

  if (state.unused.length) state.notes.push(notUsedNote(state.unused));

  /** @type {CommandInterpretation} */
  const interpretation = {
    action,
    args,
    filter,
    unrecognised: state.unused.slice(0, SEARCH_LIMITS.unrecognised).map((word) => truncate(word, 100)),
    notes: state.notes.slice(0, SEARCH_LIMITS.notes),
  };

  const loose = filterAction
    ? [...disjunctions].flatMap(([index, kind]) => (kind === null && !state.joined.has(index) && !guardedOrs.has(index) ? [index] : []))
    : [];

  return {
    result: {
      interpretation,
      complete: !state.incomplete && state.unused.length === 0,
      resolved: state.resolved,
      unused: state.unused,
    },
    loose,
  };
}

/**
 * Phrases the parser must not apply because a word it can't read changes their meaning: a negating
 * word ("except failed", "not from last week", "Acme excluded"), or an "or" in `guardedOrs`, one the
 * filter can't express. A guard covers the run of filter phrases on that side of the word, up to an
 * unread word or another kind of phrase, so a field goes with its value. Template names in the run are
 * guarded after a negating word and passed over after "or". "or" between two statuses or two Templates
 * is a list the filter holds, and "or" between conditions is a group, so neither is guarded.
 * @param {Segment[]} segments
 * @param {Lexicon} lexicon
 * @param {Set<number>} guardedOrs
 * @returns {{ guarded: Set<number>, disjunctions: Map<number, "status"|"template"|null> }}
 */
function findGuards(segments, lexicon, guardedOrs) {
  /** @type {Set<number>} */
  const guarded = new Set();
  /** @type {Map<number, "status"|"template"|null>} */
  const disjunctions = new Map();

  /** @param {Segment|undefined} segment */
  const namesTemplate = (segment) =>
    segment?.type === "template" ||
    (segment?.type === "subject" && Boolean(lexicon.subjects.get(phraseKey(segment.text))?.template));

  /**
   * @param {number} start
   * @param {1|-1} step
   * @param {boolean} templates
   */
  const guardRun = (start, step, templates) => {
    for (let index = start; index >= 0 && index < segments.length; index += step) {
      const segment = segments[index];

      if (segment.type === "plain") {
        if (significantWords(segment.text).length) return;
        continue;
      }

      if (PREDICATE_TYPES.has(segment.type) || (templates && namesTemplate(segment))) guarded.add(index);
      else if (segment.type !== "subject" && segment.type !== "template") return;
    }
  };

  for (const [index, segment] of segments.entries()) {
    if (segment.type !== "plain") continue;
    const words = segment.text.toLowerCase().replace(/’/g, "'").match(/[\p{L}\p{N}']+/gu) ?? [];

    if (words.includes("or")) {
      const before = segments[index - 1];
      const after = segments[index + 1];
      const statuses = before?.type === "status" && after?.type === "status";
      const kind = statuses ? "status" : namesTemplate(before) && namesTemplate(after) ? "template" : null;

      disjunctions.set(index, kind);

      if (!kind && guardedOrs.has(index)) {
        guardRun(index - 1, -1, false);
        guardRun(index + 1, 1, false);
      }
    }

    if (words.some((word) => NEGATING_WORDS.has(word))) guardRun(index + 1, 1, true);

    if (words.some((word) => NEGATING_AFTER_WORDS.has(word))) guardRun(index - 1, -1, true);
  }

  return { guarded, disjunctions };
}
