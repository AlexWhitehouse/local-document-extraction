import { groupMembers, isConditionGroup, isCostTerm, SEARCH_LIMITS } from "../../../../shared/documentSearch.ts";
import { templateName } from "./commandEntities.js";
import { segmentTemplate } from "./commandLexicon.js";
import { clip, significantWords, truncate } from "./commandText.js";

/**
 * Builds the document filter from the terms a command named: joins them with "and" and "or" the way the
 * request reads, checks that some document could match, and applies the search limits.
 *
 * @typedef {import("../../../../shared/documentSearch.ts").CommandAction} CommandAction
 * @typedef {import("../../../../shared/documentSearch.ts").DocumentSearchFilter} DocumentSearchFilter
 * @typedef {import("../../../../shared/documentSearch.ts").SearchCondition} SearchCondition
 * @typedef {import("./commandEntities.js").Subjects} Subjects
 * @typedef {import("./commandState.js").Term} Term
 * @typedef {import("./commandState.js").InterpretState} InterpretState
 */

/**
 * Joins the request's conditions the way it reads, and marks the "or" words that joined them.
 *
 * Conditions on one field come together first: "vendor is Acme or Globex and total over 100" is
 * (Acme or Globex) and total over 100. Then "and" binds tighter than "or", as in "vendor is Acme or
 * total over 500 and paid": Acme, or (over 500 and paid). In "A, B or C" the commas take the word that
 * ends the list. Exact values of one field joined by "and" are alternatives, since a field can't hold
 * both, and excluded values joined by "or" all stay excluded: "excluding Acme or Globex" leaves out both.
 * @param {InterpretState} state
 * @returns {SearchCondition[]} the filter's conditions, all of which must hold
 */
export function groupTerms(state) {
  const terms = [...state.terms].sort((a, b) => a.start - b.start).slice(0, SEARCH_LIMITS.conditions);

  if (!terms.length) return [];
  const links = terms.slice(1).map((term, position) => readLink(state, terms[position], term));

  for (const link of links) for (const index of link.ors) state.joined.add(index);

  // "A, B or C": each comma takes the word after the last item.
  const kinds = links.map((link, position) => {
    if (link.kind !== "list") return link.kind;

    return links.slice(position).find((next) => next.kind !== "list")?.kind === "or" ? "or" : "and";
  });

  /** @type {SearchCondition[]} */
  const runs = [];
  /** @type {Array<"and"|"or">} */
  const between = [];
  let start = 0;

  for (let end = 1; end <= terms.length; end += 1) {
    if (end < terms.length && termSubject(terms[end]) === termSubject(terms[start])) continue;
    const run = terms.slice(start, end);
    let inner = kinds.slice(start, end - 1);

    if (run.every((term) => "op" in term.condition && term.condition.op === "is_not")) inner = inner.map(() => "and");
    else if (run.length > 1 && run.every((term) => term.exclusive) && inner.every((kind) => kind === "and"))
      inner = inner.map(() => "or");

    runs.push(combineByPrecedence(run.map((term) => term.condition), inner));

    if (end < terms.length) between.push(kinds[end - 1]);
    start = end;
  }

  const root = combineByPrecedence(runs, between);

  return "all" in root ? root.all : [root];
}

/**
 * How two conditions are joined: by "or", by a comma, or otherwise by "and". Only words, punctuation and
 * the Template the next condition is on may come between them; any other phrase means "and", and an
 * "or" there joins nothing.
 * @param {InterpretState} state
 * @param {Term} previous
 * @param {Term} next
 * @returns {{ kind: "and"|"or"|"list", ors: number[] }}
 */
function readLink(state, previous, next) {
  /** @type {number[]} */
  const ors = [];
  let comma = false;

  for (let index = previous.end + 1; index < next.start; index += 1) {
    const segment = state.segments[index];

    if (segmentTemplate(segment, state.lexicon)) continue;

    if (segment.type !== "plain") return { kind: "and", ors: [] };

    if (significantWords(segment.text, true).some((word) => word.toLowerCase() === "or")) ors.push(index);

    comma ||= segment.text.includes(",");
  }

  return { kind: ors.length ? "or" : comma ? "list" : "and", ors };
}

/** @param {Term} term */
function termSubject(term) {
  const { condition } = term;

  return isCostTerm(condition) ? "cost" : `${condition.template_id}\u0000${condition.field_id}`;
}

/**
 * Combines conditions joined by "and" and "or", "and" first: [a, b, c] with ["and", "or"] is (a and b) or c.
 * Groups of the same kind are merged, so the result is never `{ all: [{ all: ... }] }`.
 * @param {SearchCondition[]} items
 * @param {Array<"and"|"or">} kinds `kinds[i]` joins `items[i]` and `items[i + 1]`
 * @returns {SearchCondition}
 */
function combineByPrecedence(items, kinds) {
  /** @type {SearchCondition[][]} */
  const groups = [[items[0]]];

  for (const [position, item] of items.slice(1).entries()) {
    if (kinds[position] === "or") groups.push([item]);
    else groups[groups.length - 1].push(item);
  }

  const alternatives = groups.map((group) =>
    group.length === 1 ? group[0] : { all: group.flatMap((item) => ("all" in item ? item.all : [item])) },
  );

  return alternatives.length === 1
    ? alternatives[0]
    : { any: alternatives.flatMap((item) => ("any" in item ? item.any : [item])) };
}

/**
 * The Templates a document must have to match, or null when any Template can. `conflict` lists the
 * Templates of an "all" group whose members need different Templates, which nothing can match.
 * @param {SearchCondition} condition
 * @returns {{ templates: string[]|null, conflict: string[]|null }}
 */
function conditionTemplates(condition) {
  if (isCostTerm(condition)) return { templates: null, conflict: null };

  if (!isConditionGroup(condition)) return { templates: [condition.template_id], conflict: null };
  const { any, members } = groupMembers(condition);
  const read = members.map(conditionTemplates);

  // An alternative that can't match is harmless while another can; the group only conflicts when none can.
  if (any) {
    const possible = read.filter((member) => !member.conflict);

    if (!possible.length) return { templates: [], conflict: read[0].conflict };

    return possible.some((member) => member.templates === null)
      ? { templates: null, conflict: null }
      : { templates: [...new Set(possible.flatMap((member) => member.templates ?? []))], conflict: null };
  }

  const conflict = read.find((member) => member.conflict)?.conflict ?? null;
  const known = read.flatMap((member) => (member.templates ? [member.templates] : []));

  if (!known.length) return { templates: null, conflict };
  const shared = known.reduce((common, templates) => common.filter((id) => templates.includes(id)));

  return { templates: shared, conflict: conflict ?? (shared.length ? null : [...new Set(known.flat())]) };
}

/**
 * How deeply groups nest in a list of conditions.
 * @param {SearchCondition[]} conditions
 * @returns {number}
 */
function conditionDepth(conditions) {
  return Math.max(
    0,
    ...conditions.map((condition) =>
      isConditionGroup(condition) ? 1 + conditionDepth(groupMembers(condition).members) : 0,
    ),
  );
}

/**
 * @param {InterpretState} state
 * @param {CommandAction} action
 * @param {Subjects} subjects
 * @param {SearchCondition[]} conditions from `groupTerms`
 * @returns {DocumentSearchFilter}
 */
export function buildFilter(state, action, subjects, conditions) {
  /** @type {DocumentSearchFilter} */
  const filter = {};

  /** @param {string} text */
  const cut = (text) => {
    state.incomplete = true;
    state.notes.push({ kind: "unrecognised", text: truncate(text, 300) });
  };

  if (state.terms.length > SEARCH_LIMITS.conditions) cut(`Only the first ${SEARCH_LIMITS.conditions} conditions are used.`);

  // A document has one Template, so conditions on different Templates can only be alternatives.
  const { templates: pinned, conflict } = conditionTemplates({ all: conditions });

  if (conflict) {
    const names = conflict.map((id) => templateName(state.lexicon, id)).join(" and ");

    cut(`These conditions use fields from ${names}, so no document can match.`);
  } else if (pinned) {
    const left = subjects.templateIds.filter((id) => !pinned.includes(id)).map((id) => templateName(state.lexicon, id));
    const names = pinned.map((id) => templateName(state.lexicon, id)).join(" and ");

    if (left.length) cut(`The conditions only apply to ${names}, so ${left.join(" and ")} is left out.`);
  }

  if (state.text.length) {
    const text = state.text.join(" ").trim();

    filter.text = clip(text, SEARCH_LIMITS.textCharacters);

    if (text.length > SEARCH_LIMITS.textCharacters)
      cut(`Search text is limited to ${SEARCH_LIMITS.textCharacters} characters.`);
  }

  const statuses = state.statuses.length ? state.statuses : action === "retry" ? ["failed"] : [];

  if (statuses.length) filter.statuses = statuses.slice(0, SEARCH_LIMITS.statuses);

  if (!pinned && subjects.templateIds.length) {
    filter.template_ids = subjects.templateIds.slice(0, SEARCH_LIMITS.templates);

    if (subjects.templateIds.length > SEARCH_LIMITS.templates)
      cut(`Only the first ${SEARCH_LIMITS.templates} templates are used.`);
  }

  if (state.uploaded.from) filter.uploaded_from = state.uploaded.from;

  if (state.uploaded.to) filter.uploaded_to = state.uploaded.to;

  if (conditions.length) {
    if (conditionDepth(conditions) > SEARCH_LIMITS.conditionDepth)
      cut("These conditions mix “and” and “or” too deeply to search for.");
    else filter.conditions = conditions;
  }

  // With nothing else to go on, plain words become a text search so the palette still shows results.
  if (!Object.keys(filter).length && state.unused.length)
    filter.text = clip(state.unused.join(" "), SEARCH_LIMITS.textCharacters);

  return filter;
}
