import { groupMembers, isConditionGroup, isCostTerm, isIsoDate } from "../../../../shared/documentSearch.ts";
import { JOB_STATUSES } from "../../../../shared/documentStatuses.ts";
import { statusLabel } from "../../lib/status.js";
import { formatDay, formatRange } from "./paletteCalendar.js";
import { utcToday } from "./utcToday.js";

/**
 * @typedef {import("../../../../shared/documentSearch.ts").SearchCatalog} SearchCatalog
 * @typedef {import("../../../../shared/documentSearch.ts").DocumentSearchFilter} DocumentSearchFilter
 * @typedef {import("../../../../shared/documentSearch.ts").FieldCondition} FieldCondition
 * @typedef {import("../../../../shared/documentSearch.ts").CostCondition} CostCondition
 * @typedef {import("../../../../shared/documentSearch.ts").CostTerm} CostTerm
 * @typedef {import("../../../../shared/documentSearch.ts").SearchCondition} SearchCondition
 */

const STATUS_LABELS = new Map(JOB_STATUSES.map((status) => [status, statusLabel(status).toLowerCase()]));

const OPERATOR_WORDS = {
  text: { contains: "contains", starts_with: "starts with", ends_with: "ends with", is: "is", is_not: "is not" },
  number: { eq: "is", gt: "over", gte: "at least", lt: "under", lte: "at most", between: "between" },
  date: { eq: "is", gt: "after", gte: "on or after", lt: "before", lte: "on or before", between: "between" },
  state: {
    has_value: "has a value",
    not_found: "is missing",
    invalid: "is invalid",
    empty: "is empty",
    is_true: "is yes",
    is_false: "is no",
  },
};

const NUMBER_FORMAT = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 6 });

const COST_WORDS = { eq: "of", gt: "over", gte: "at least", lt: "under", lte: "at most", between: "between" };

const USD_FORMAT = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

/**
 * "over $0.03", "between $0.01 and $0.05", written after the word "cost".
 * @param {CostCondition} cost
 */
function describeCost(cost) {
  const word = COST_WORDS[cost.op] ?? cost.op;
  const first = USD_FORMAT.format(cost.value);

  if (cost.op === "between") return `${word} ${first} and ${USD_FORMAT.format(cost.value2 ?? cost.value)}`;

  return `${word} ${first}`;
}

/**
 * A condition or a group: "Invoice › Vendor is “Acme” or Invoice › Vendor is “Globex”". A group inside
 * another is bracketed.
 * @param {SearchCondition} condition
 * @param {SearchCatalog|null|undefined} catalog
 * @param {boolean} nested
 * @returns {string}
 */
function describeSearchCondition(condition, catalog, nested) {
  if (!isConditionGroup(condition)) {
    const { subject, predicate } = describeLeaf(condition, catalog);

    return `${subject} ${predicate}`;
  }

  const { any, members } = groupMembers(condition);
  const joiner = any ? " or " : " and ";
  const leaves = members.flatMap((member) => (isConditionGroup(member) ? [] : [describeLeaf(member, catalog)]));

  // Conditions on one field name it once: "Invoice › Total under 10 or over 100".
  const text =
    leaves.length === members.length && leaves.every((leaf) => leaf.subject === leaves[0].subject)
      ? `${leaves[0].subject} ${leaves.map((leaf) => leaf.predicate).join(joiner)}`
      : members.map((member) => describeSearchCondition(member, catalog, true)).join(joiner);

  return nested && members.length > 1 ? `(${text})` : text;
}

/**
 * @param {FieldCondition|CostTerm} condition
 * @param {SearchCatalog|null|undefined} catalog
 * @returns {{ subject: string, predicate: string }}
 */
function describeLeaf(condition, catalog) {
  return isCostTerm(condition)
    ? { subject: "cost", predicate: describeCost(condition.cost) }
    : describeCondition(condition, catalog);
}

/**
 * @param {string|number|undefined} value
 * @param {string|null} type
 */
function describeValue(value, type) {
  if (value === undefined) return "";

  if (type === "number" && Number.isFinite(Number(value))) return NUMBER_FORMAT.format(Number(value));

  if (type === "date" && isIsoDate(String(value))) return formatDay(String(value), null);

  return `“${value}”`;
}

/**
 * @param {FieldCondition} condition
 * @param {SearchCatalog|null|undefined} catalog
 * @returns {{ subject: string, predicate: string }} "Invoice › Total" and "over 500"
 */
function describeCondition(condition, catalog) {
  const template = findTemplate(catalog, condition.template_id);
  const field = template?.fields.find((candidate) => candidate.field_id === condition.field_id);
  const type = field?.type ?? null;
  const place = `${template?.name ?? condition.template_id} › ${field?.name ?? condition.field_id}`;
  const stateWord = OPERATOR_WORDS.state[condition.op];

  if (stateWord) return { subject: place, predicate: stateWord };
  const words = type === "number" || type === "date" ? OPERATOR_WORDS[type] : OPERATOR_WORDS.text;
  const word = words[condition.op] ?? condition.op.replace(/_/g, " ");
  const first = describeValue(condition.value, type);

  if (condition.op === "between")
    return { subject: place, predicate: `${word} ${first} and ${describeValue(condition.value2, type)}` };

  return { subject: place, predicate: `${word} ${first}` };
}

/**
 * @param {SearchCatalog|null|undefined} catalog
 * @param {string} id
 */
function findTemplate(catalog, id) {
  return catalog?.templates.find((template) => template.id === id);
}

/**
 * A one-line summary of a filter in UK style, e.g.
 * `Invoice › Invoice number starts with “hnh” · failed · uploaded 5 Oct – 11 Oct · text “acme”`.
 * Returns an empty string for a filter that matches every document.
 *
 * @param {DocumentSearchFilter|null|undefined} filter
 * @param {SearchCatalog|null|undefined} catalog
 * @param {{ today?: string }} [options] years are shown only when they differ from today's
 */
export function describeFilter(filter, catalog, options = {}) {
  if (!filter) return "";
  const today = options.today ?? utcToday();
  /** @type {string[]} */
  const parts = [];

  if (filter.template_ids?.length)
    parts.push(filter.template_ids.map((id) => findTemplate(catalog, id)?.name ?? id).join(" or "));

  for (const condition of filter.conditions ?? []) parts.push(describeSearchCondition(condition, catalog, false));

  if (filter.statuses?.length)
    parts.push(filter.statuses.map((status) => STATUS_LABELS.get(status) ?? status).join(" or "));

  if (filter.uploaded_from || filter.uploaded_to) {
    const range = { from: filter.uploaded_from ?? null, to: filter.uploaded_to ?? null };
    const label = formatRange(range, today);

    if (range.from && range.to) parts.push(`uploaded ${label}`);
    else parts.push(`uploaded ${label.replace(/^From/, "since").replace(/^Until/, "up to")}`);
  }

  if (filter.model) parts.push(`model “${filter.model}”`);

  if (filter.text) parts.push(`text “${filter.text}”`);

  return parts.join(" · ");
}
