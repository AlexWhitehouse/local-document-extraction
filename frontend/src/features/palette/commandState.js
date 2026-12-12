/**
 * What one reading of a command has found so far. The interpretation stages share it: each reads the
 * segments and records labels, notes and terms here.
 *
 * @typedef {import("../../../../shared/documentSearch.ts").FieldCondition} FieldCondition
 * @typedef {import("../../../../shared/documentSearch.ts").CostTerm} CostTerm
 * @typedef {import("../../../../shared/documentSearch.ts").InterpretationNote} InterpretationNote
 * @typedef {import("../../../../shared/documentStatuses.ts").JobStatus} JobStatus
 * @typedef {import("./commandLexer.js").Segment} Segment
 * @typedef {import("./commandLexicon.js").Lexicon} Lexicon
 * @typedef {import("./paletteCalendar.js").DateRange} DateRange
 *
 * A field or cost condition the request names, with the segments it was read from. `exclusive` marks an
 * exact value ("vendor is Acme", "from Acme"): one field can't hold two of them, so "and" between two
 * means either.
 * @typedef {{ condition: FieldCondition|CostTerm, start: number, end: number, exclusive: boolean }} Term
 *
 * @typedef {{
 *   lexicon: Lexicon,
 *   today: string,
 *   segments: Segment[],
 *   resolved: Array<string|null>,
 *   unused: string[],
 *   notes: InterpretationNote[],
 *   incomplete: boolean,
 *   hints: string[],
 *   terms: Term[],
 *   joined: Set<number>,
 *   statuses: JobStatus[],
 *   text: string[],
 *   uploaded: DateRange,
 *   guarded: Set<number>,
 *   scoped: boolean,
 * }} InterpretState
 */

/**
 * A fresh state for reading `segments`.
 * @param {{ lexicon: Lexicon, today: string, segments: Segment[], guarded: Set<number>, scoped: boolean }} start
 *   `guarded` holds segments the reading must leave out; `scoped` is whether each field belongs to the
 *   Template named before it.
 * @returns {InterpretState}
 */
export function createInterpretState({ lexicon, today, segments, guarded, scoped }) {
  return {
    lexicon,
    today,
    segments,
    resolved: segments.map(() => null),
    unused: [],
    notes: [],
    incomplete: false,
    hints: [],
    terms: [],
    joined: new Set(),
    statuses: [],
    text: [],
    uploaded: { from: null, to: null },
    guarded,
    scoped,
  };
}
