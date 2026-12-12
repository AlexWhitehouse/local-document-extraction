import { templateNameKey } from "./commandLexicon.js";
import { truncate } from "./commandText.js";
import { phraseKey } from "./phraseKey.js";

/**
 * Entity resolution: decides which catalogue Template or field a phrase means when the lexicon offers
 * several, and notes each choice the user may want to change. Reads and writes the interpretation state
 * (`resolved` labels, `notes`, `incomplete`) but never adds conditions itself.
 *
 * @typedef {import("../../../../shared/documentSearch.ts").SearchCatalogTemplate} SearchCatalogTemplate
 * @typedef {import("../../../../shared/documentSearch.ts").FieldCondition} FieldCondition
 * @typedef {import("./commandLexicon.js").Lexicon} Lexicon
 * @typedef {import("./commandLexicon.js").FieldEntry} FieldEntry
 * @typedef {import("./commandLexicon.js").ValueEntry} ValueEntry
 * @typedef {import("./commandLexer.js").Segment} Segment
 * @typedef {import("./commandState.js").InterpretState} InterpretState
 */

/**
 * @typedef {{
 *   templateIds: string[],
 *   kind: "documents"|"templates"|null,
 *   singular: boolean,
 *   templateSegment: boolean,
 * }} Subjects
 */

/**
 * @param {InterpretState} state
 * @returns {Subjects}
 */
export function readSubjects(state) {
  /** @type {Subjects} */
  const subjects = { templateIds: [], kind: null, singular: false, templateSegment: false };

  for (const [index, segment] of state.segments.entries()) {
    if (segment.type === "subject") {
      const entry = state.lexicon.subjects.get(phraseKey(segment.text));

      if (!entry) continue;
      subjects.kind ??= entry.kind;
      subjects.singular ||= !entry.plural;

      if (entry.template && !state.guarded.has(index)) {
        if (!subjects.templateIds.includes(entry.template.id)) subjects.templateIds.push(entry.template.id);
        state.resolved[index] = entry.template.name;
        noteTemplateOrField(state, entry.template, phraseKey(segment.text));
      }
    }

    if (segment.type === "template") {
      const name = phraseKey(segment.text)
        .replace(/^the /, "")
        .replace(/ templates?$/, "");

      const template = state.lexicon.templateNames.get(name);

      subjects.templateSegment = true;
      subjects.kind ??= "templates";

      if (template && !state.guarded.has(index)) {
        if (!subjects.templateIds.includes(template.id)) subjects.templateIds.push(template.id);
        state.resolved[index] = `v${template.current_version}`;
      }
    }
  }

  return subjects;
}

/**
 * A Template name that is also a field label could mean either; the lexer only reads it as the field
 * when a Template with that field was named earlier.
 * @param {InterpretState} state
 * @param {SearchCatalogTemplate} template
 * @param {string} key
 */
function noteTemplateOrField(state, template, key) {
  const fields = (state.lexicon.fields.get(key) ?? []).filter((candidate) => candidate.template.id !== template.id);

  if (!fields.length) return;
  const places = [...new Set(fields.map((candidate) => candidate.template.name))].join(" and ");

  state.incomplete = true;
  state.notes.push({
    kind: "ambiguous_field",
    text: truncate(`“${template.name}” is a template and a field on ${places}. Using the template.`, 300),
    alternatives: fields.slice(0, 5).map((candidate) => ({
      template_id: candidate.template.id,
      field_id: candidate.field.field_id,
    })),
  });
}

/**
 * @param {Lexicon} lexicon
 * @param {FieldCondition} condition
 * @returns {FieldEntry|null}
 */
export function fieldEntry(lexicon, condition) {
  const template = lexicon.templates.find((candidate) => candidate.id === condition.template_id);
  const field = template?.fields.find((candidate) => candidate.field_id === condition.field_id);

  return template && field ? { template, field } : null;
}

/**
 * Picks the field for a label. A Template named in the sentence wins. When several named Templates, or no
 * named Template but several others, have the label, the first is used and the choice is reported.
 * @param {InterpretState} state
 * @param {string} label
 * @param {number} index
 * @returns {FieldEntry | null}
 */
export function resolveField(state, label, index) {
  const key = phraseKey(label).replace(/^the /, "");
  const candidates = state.lexicon.fields.get(key) ?? [];

  if (!candidates.length) return null;

  // "invoices with total over 100 or receipts with total over 50": each field is on the Template before it.
  if (state.scoped) {
    const scope = scopeTemplate(state, index);
    const scoped = candidates.find((candidate) => candidate.template.id === scope);

    if (scoped) {
      state.resolved[index] = scoped.template.name;

      return scoped;
    }
  }

  const named = candidates.filter((candidate) => state.hints.includes(candidate.template.id));
  const pool = named.length ? named : candidates;
  const chosen = pool[0];
  const others = pool.slice(1);

  state.resolved[index] = chosen.template.name;

  if (!named.length && state.hints.length) {
    const names = state.hints.map((id) => templateName(state.lexicon, id)).join(" or ");

    state.incomplete = true;
    state.notes.push({
      kind: "unrecognised",
      text: truncate(`“${chosen.field.name}” isn't on ${names}. Using ${chosen.template.name}.`, 300),
    });
  } else if (others.length) {
    const names = [...new Set(pool.map((candidate) => candidate.template.name))].join(" and ");

    state.incomplete = true;
    state.notes.push({
      kind: "ambiguous_field",
      text: truncate(`“${chosen.field.name}” is on ${names}. Using ${chosen.template.name}.`, 300),
      alternatives: others.slice(0, 5).map((candidate) => ({
        template_id: candidate.template.id,
        field_id: candidate.field.field_id,
      })),
    });
  }

  return chosen;
}

/**
 * @param {Lexicon} lexicon
 * @param {string} id
 */
export function templateName(lexicon, id) {
  return lexicon.templates.find((template) => template.id === id)?.name ?? id;
}

/**
 * The field a known value without a field belongs to: "Acme" is on Vendor. Notes a choice between
 * several fields, and that leaving a value out ("excluding Acme") limits the search to one Template.
 * @param {InterpretState} state
 * @param {string} value
 * @param {number} index
 * @param {"contains"|"is_not"} op
 * @returns {ValueEntry|null}
 */
export function resolveKnownValue(state, value, index, op) {
  const candidates = state.lexicon.values.get(phraseKey(value)) ?? [];

  // With Templates named, only their fields count; a value from another Template would match nothing.
  // Where Templates are named between conditions, the value is on the Template named before it.
  const scope = state.scoped ? scopeTemplate(state, index) : null;
  const scoped = candidates.filter((candidate) => candidate.template.id === scope);

  const pool = scoped.length
    ? scoped
    : state.hints.length
      ? candidates.filter((candidate) => state.hints.includes(candidate.template.id))
      : candidates;

  const chosen = pool[0];

  if (!chosen) return null;

  // A condition limits the search to its Template, so "documents excluding Acme" would quietly leave out
  // every other Template's documents.
  if (op === "is_not" && !state.hints.length) {
    state.incomplete = true;
    state.notes.push({
      kind: "unrecognised",
      text: truncate(`Only ${chosen.template.name} documents can leave out “${chosen.value}”, so others aren't included.`, 300),
    });
  }

  /** @type {Array<{ template_id: string, field_id: string }>} */
  const alternatives = [];

  for (const candidate of pool) {
    const seen = alternatives.some(
      (item) => item.template_id === candidate.template.id && item.field_id === candidate.field.field_id,
    );

    if (candidate !== chosen && !seen && (candidate.template !== chosen.template || candidate.field !== chosen.field))
      alternatives.push({ template_id: candidate.template.id, field_id: candidate.field.field_id });
  }

  if (alternatives.length) {
    const place = (entry) => `${entry.template.name} › ${entry.field.name}`;

    const others = alternatives.map((item) => {
      const match = pool.find(
        (candidate) => candidate.template.id === item.template_id && candidate.field.field_id === item.field_id,
      );

      return match ? place(match) : item.field_id;
    });

    state.incomplete = true;
    state.notes.push({
      kind: "ambiguous_field",
      text: truncate(
        `“${chosen.value}” appears in ${[place(chosen), ...others].join(" and ")}. Using ${place(chosen)}.`,
        300,
      ),
      alternatives: alternatives.slice(0, 5),
    });
  }

  return chosen;
}

/**
 * The Template a subject or Template phrase names, if any.
 * @param {Segment} segment
 * @param {Lexicon} lexicon
 * @returns {string|null}
 */
export function segmentTemplate(segment, lexicon) {
  const key = phraseKey(segment.text);

  if (segment.type === "subject") return lexicon.subjects.get(key)?.template?.id ?? null;

  if (segment.type === "template") return lexicon.templateNames.get(templateNameKey(key))?.id ?? null;

  return null;
}

/**
 * The Template named last before a segment, which its field belongs to when `state.scoped`.
 * @param {InterpretState} state
 * @param {number} index
 */
function scopeTemplate(state, index) {
  return (
    state.segments
      .slice(0, index)
      .map((segment) => segmentTemplate(segment, state.lexicon))
      .findLast(Boolean) ?? null
  );
}

/**
 * Whether Templates are named between conditions, as in "invoices with total over 100 or receipts with
 * total over 50", so each field belongs to the Template named before it.
 * @param {Segment[]} segments
 * @param {Lexicon} lexicon
 */
export function templatesScopeConditions(segments, lexicon) {
  const firstCondition = segments.findIndex((segment) => ["field", "condition", "value"].includes(segment.type));

  return (
    firstCondition >= 0 &&
    segments.some((segment, index) => index > firstCondition && segmentTemplate(segment, lexicon) !== null)
  );
}
