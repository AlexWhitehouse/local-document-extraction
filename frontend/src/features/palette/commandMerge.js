import {
  conditionLeaves,
  isCostTerm,
  SEARCH_LIMITS,
  validateCommandInterpretation,
} from "../../../../shared/documentSearch.ts";
import { isNotUsedNote, notUsedNote } from "./commandText.js";
import { FILTER_ACTIONS } from "./commandVocabulary.js";

/**
 * Model merge and validation: combines the model's reading of a command with the local parser's and
 * checks the result against the catalogue.
 *
 * @typedef {import("../../../../shared/documentSearch.ts").SearchCatalog} SearchCatalog
 * @typedef {import("../../../../shared/documentSearch.ts").CommandInterpretation} CommandInterpretation
 * @typedef {import("../../../../shared/documentSearch.ts").DocumentSearchFilter} DocumentSearchFilter
 * @typedef {import("../../../../shared/documentSearch.ts").SearchCondition} SearchCondition
 * @typedef {import("../../../../shared/documentSearch.ts").CostTerm} CostTerm
 * @typedef {import("./commandLexer.js").Segment} Segment
 */

/**
 * The model's answer to a command the parser couldn't finish, checked against the catalogue and merged
 * with the parser's reading. The parser's reading wins for what it recognised; a merge the catalogue
 * rejects falls back to the model's checked answer. Throws when the model's answer itself is invalid.
 * @param {CommandInterpretation} local
 * @param {unknown} answer
 * @param {Segment[]} segments
 * @param {SearchCatalog} catalog
 * @returns {CommandInterpretation}
 */
export function acceptModelReading(local, answer, segments, catalog) {
  const answered = validateCommandInterpretation(answer, catalog);

  try {
    return validateCommandInterpretation(mergeInterpretations(local, answered, segments), catalog);
  } catch {
    return answered;
  }
}

/**
 * The model only fills the gaps. Whatever the local parser recognised (the action verb, upload
 * dates, statuses, Templates, field and cost conditions and arguments) stays exactly as the pills show it,
 * so the same request can't change meaning between runs. The model adds what the parser couldn't
 * read: leftover words, plain search text and conditions on other fields. When words were left
 * unread, the model's conditions on a field replace the parser's on that field, since an unread word
 * may change a condition the parser did read. The parser itself leaves out phrases next to a
 * negating word or an "or" it can't group, so those never reach this merge.
 * @param {CommandInterpretation} local
 * @param {CommandInterpretation} model
 * @param {Segment[]} segments
 * @returns {CommandInterpretation}
 */
export function mergeInterpretations(local, model, segments) {
  const action = segments.some((segment) => segment.type === "action") ? local.action : model.action;
  const args = { ...model.args, ...local.args };
  const notes = [];
  // The parser's list of unused words is from before the model read them; the model's list replaces it.
  const localNotes = local.notes.filter((note) => !isNotUsedNote(note));
  const unusedNotes = model.unrecognised.length ? [notUsedNote(model.unrecognised)] : [];

  for (const note of [...unusedNotes, ...localNotes, ...model.notes])
    if (notes.length < SEARCH_LIMITS.notes && !notes.some((kept) => kept.text === note.text)) notes.push(note);

  const merged = { action, args, filter: null, unrecognised: model.unrecognised, notes };

  if (!FILTER_ACTIONS.has(action) && action !== "find_templates") {
    merged.filter = model.filter ?? local.filter;

    return merged;
  }

  const mine = local.filter ?? {};
  const theirs = model.filter ?? {};
  /** @type {DocumentSearchFilter} */
  const filter = {};
  // Local text built from unused words is a stand-in; the model's reading of those words replaces it.
  const text = theirs.text ?? (local.unrecognised.length ? undefined : mine.text);

  if (text) filter.text = text;
  const statuses = mine.statuses?.length ? mine.statuses : theirs.statuses;

  if (statuses?.length) filter.statuses = statuses;
  const templateIds = mine.template_ids?.length ? mine.template_ids : theirs.template_ids;

  if (templateIds?.length) filter.template_ids = templateIds;
  const dates = mine.uploaded_from || mine.uploaded_to ? mine : theirs;

  if (dates.uploaded_from) filter.uploaded_from = dates.uploaded_from;

  if (dates.uploaded_to) filter.uploaded_to = dates.uploaded_to;
  const modelName = mine.model ?? theirs.model;

  if (modelName) filter.model = modelName;

  // Local conditions stay and model conditions are added for other fields, on the same Templates. Each
  // member of the conditions list, a group included, is kept or added whole, keyed by the fields it uses.
  // When the parser left words unread, any of them could change a condition it did read ("bar Acme"),
  // so the model's conditions replace the parser's on each field the model also filtered. A locally
  // recognised cost always stays as its pills show it: a member holding one is only replaced when the
  // model's conditions keep that same cost, so a correction can never drop it and widen the search.
  const replace = local.unrecognised.length > 0;
  const localConditions = mine.conditions ?? [];

  const pinned = new Set([
    ...(templateIds ?? []),
    ...conditionLeaves(localConditions).flatMap((leaf) => (isCostTerm(leaf) ? [] : [leaf.template_id])),
  ]);

  // Model conditions on other Templates are never used, so they can't replace anything either.
  const offered = (theirs.conditions ?? []).filter(
    (condition) =>
      !pinned.size || conditionLeaves([condition]).every((leaf) => isCostTerm(leaf) || pinned.has(leaf.template_id)),
  );

  const offeredKeys = new Set(offered.flatMap(conditionKeys));

  // A parser condition is replaced when the model read one of its fields again and kept all of its costs.
  let replaced = new Set(
    localConditions.filter(
      (condition) =>
        replace &&
        conditionKeys(condition).some((key) => key !== "cost" && offeredKeys.has(key)) &&
        costsKept(condition, offered),
    ),
  );

  /**
   * The kept parser conditions and the model's additions, for a set of replaced parser conditions.
   * @param {Set<SearchCondition>} without
   */
  const combine = (without) => {
    const kept = localConditions.filter((condition) => !without.has(condition));
    const localKeys = new Set(kept.flatMap(conditionKeys));
    /** @type {SearchCondition[]} */
    const added = [];

    for (const condition of offered) {
      if (conditionKeys(condition).some((key) => localKeys.has(key))) continue;

      if (conditionLeaves([...kept, ...added, condition]).length <= SEARCH_LIMITS.conditions) added.push(condition);
    }

    return { kept, added };
  };

  // Replacing is only safe once the replacement is actually added: a parser condition whose fields or
  // costs didn't make it into the result is restored, and the model's conditions are chosen again.
  let combined = combine(replaced);

  for (;;) {
    const addedKeys = new Set(combined.added.flatMap(conditionKeys));

    const lost = [...replaced].filter(
      (condition) =>
        !costsKept(condition, combined.added) ||
        !conditionKeys(condition).some((key) => key !== "cost" && offeredKeys.has(key) && addedKeys.has(key)),
    );

    if (!lost.length) break;
    replaced = new Set([...replaced].filter((condition) => !lost.includes(condition)));
    combined = combine(replaced);
  }

  const conditions = [...combined.kept, ...combined.added];

  if (conditions.length) filter.conditions = conditions;
  merged.filter = filter;

  return merged;
}

/**
 * Whether every cost in a condition is also in `others`, exactly.
 * @param {SearchCondition} condition
 * @param {SearchCondition[]} others
 */
function costsKept(condition, others) {
  const costs = conditionLeaves(others).filter(isCostTerm);

  return conditionLeaves([condition])
    .filter(isCostTerm)
    .every((cost) => costs.some((candidate) => sameCost(candidate, cost)));
}

/**
 * @param {CostTerm} a
 * @param {CostTerm} b
 */
function sameCost(a, b) {
  return a.cost.op === b.cost.op && a.cost.value === b.cost.value && a.cost.value2 === b.cost.value2;
}

/**
 * The fields a condition uses, at any depth, as `template\u0000field`, and "cost" for the processing cost.
 * @param {SearchCondition} condition
 * @returns {string[]}
 */
function conditionKeys(condition) {
  return conditionLeaves([condition]).map((leaf) =>
    isCostTerm(leaf) ? "cost" : `${leaf.template_id}\u0000${leaf.field_id}`,
  );
}
