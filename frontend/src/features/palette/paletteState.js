import {
  checkCondition,
  conditionLeaves,
  findCatalogField,
  isFieldCondition,
  mapConditionLeaves,
  normalizeSearchText,
  usesCost,
} from "../../../../shared/documentSearch.ts";
import { isCostPhrase } from "./commandConditions.js";
import { PROCESSING_COST_LABEL } from "./commandVocabulary.js";

// Pure helpers shared by the command palette shell, its results and its flows.

export const PILL_TYPE_LABELS = {
  action: "Action",
  quantity: "Quantity",
  subject: "Subject",
  template: "Template",
  field: "Field",
  condition: "Condition",
  value: "Value",
  date: "Date",
  status: "Status",
  person: "Person",
  role: "Role",
  format: "Format",
  page: "Page",
  workspace: "Workspace",
  instruction: "Instruction",
};

// Several pill types share a colour family (see the --pill-* tokens in styles.css).
const PILL_FAMILIES = {
  template: "subject",
  page: "subject",
  workspace: "subject",
  value: "condition",
  person: "quantity",
  role: "quantity",
  format: "quantity",
};

export function pillFamily(type) {
  return PILL_FAMILIES[type] || type;
}

export const NO_MODEL_MESSAGE = "Set up a model in workspace settings to ask in plain language";

export const EMPTY_CATALOG = Object.freeze({
  templates: [],
  models: [],
  interpretation: { available: false, reason: "model_unavailable" },
  capabilities: { cost: false },
});

function isApplePlatform() {
  const platform = globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || "";

  return /mac|iphone|ipad/i.test(platform);
}

// The platform's command key as shown in shortcut lists: "⌘" or "Ctrl".
export function commandKeyLabel() {
  return isApplePlatform() ? "⌘" : "Ctrl";
}

// The shortcut as shown ("⌘K" or "Ctrl K") and in aria-keyshortcuts form.
export function paletteShortcutLabel() {
  return isApplePlatform()
    ? { text: "⌘K", keys: ["⌘", "K"], aria: "Meta+K", ask: ["⌘", "↵"] }
    : { text: "Ctrl K", keys: ["Ctrl", "K"], aria: "Control+K", ask: ["Ctrl", "↵"] };
}

// Changes whenever a document is added, removed or changes status, so open results can refresh.
export function documentsSignature(rows, counts, total) {
  return [
    total ?? "",
    ...Object.keys(counts || {})
      .sort()
      .map((status) => `${status}:${counts[status]}`),
    ...(rows || []).map((row) => `${row.job_id}:${row.status}:${row.updated_at || ""}`),
  ].join("|");
}

export function templatesSignature(templates) {
  return (templates || [])
    .map((template) => `${template.id}:${template.current_version ?? ""}:${template.name ?? ""}`)
    .join("|");
}

const fieldKey = (name) => normalizeSearchText(String(name || "").replace(/^the\s+/i, ""));

/**
 * What each pill matched, once an interpretation is known. The local parser's labels are kept,
 * and field pills name the Template the interpretation chose for them.
 */
export function pillLabels(segments, localResolved, interpretation, catalog) {
  const conditions = conditionLeaves(interpretation?.filter?.conditions).filter(isFieldCondition);

  return segments.map((segment, index) => {
    if (segment.type === "field") {
      const key = fieldKey(segment.text);

      // "cost over $0.03" is the processing cost unless a condition uses a field of that name.
      if (usesCost(interpretation?.filter) && isCostPhrase(segment.text)) {
        const named = conditions.some(
          (candidate) => fieldKey(findCatalogField(catalog, candidate.template_id, candidate.field_id)?.field.name) === key,
        );

        if (!named) return PROCESSING_COST_LABEL;
      }

      const condition = conditions.find((candidate) => {
        const match = findCatalogField(catalog, candidate.template_id, candidate.field_id);

        return match && (fieldKey(match.field.name) === key || key.includes(fieldKey(match.field.name)));
      });

      const match = condition && findCatalogField(catalog, condition.template_id, condition.field_id);

      if (match) return match.template.name;
    }

    return localResolved?.[index] ?? null;
  });
}

/**
 * Swaps an ambiguous field for one of its alternatives: the conditions that use the same field
 * name on another Template, wherever they sit in the filter, move to the alternative's Template and
 * field. Returns null when the alternative can't take them (for example a number condition on a text field).
 */
export function applyAlternative(interpretation, alternative, catalog) {
  const filter = interpretation?.filter;
  const target = findCatalogField(catalog, alternative.template_id, alternative.field_id);

  if (!filter?.conditions || !target) return null;
  const name = fieldKey(target.field.name);

  const previous = conditionLeaves(filter.conditions).find((condition) => {
    const match = isFieldCondition(condition) && findCatalogField(catalog, condition.template_id, condition.field_id);

    return match && condition.template_id !== alternative.template_id && fieldKey(match.field.name) === name;
  });

  if (!previous) return null;
  let conditions;

  try {
    conditions = mapConditionLeaves(filter.conditions, (condition) =>
      isFieldCondition(condition) &&
      condition.template_id === previous.template_id &&
      condition.field_id === previous.field_id
        ? checkCondition(
            { ...condition, template_id: alternative.template_id, field_id: alternative.field_id },
            target.field.type,
          )
        : condition,
    );
  } catch {
    return null;
  }

  const nextFilter = { ...filter, conditions };

  if (filter.template_ids) {
    nextFilter.template_ids = [
      ...new Set(filter.template_ids.map((id) => (id === previous.template_id ? alternative.template_id : id))),
    ];
  }

  const notes = interpretation.notes.map((note) => {
    if (note.kind !== "ambiguous_field" || !note.alternatives.includes(alternative)) return note;

    const alternatives = [
      { template_id: previous.template_id, field_id: previous.field_id },
      ...note.alternatives.filter((candidate) => candidate !== alternative),
    ];

    const templateNames = [target.template.name, ...alternatives.map((candidate) => templateName(catalog, candidate.template_id))];

    return {
      kind: "ambiguous_field",
      text: `“${target.field.name}” is on ${listNames(templateNames)}. Using ${target.template.name}.`,
      alternatives,
    };
  });

  return { ...interpretation, filter: nextFilter, notes };
}

export function templateName(catalog, templateId) {
  return catalog.templates.find((template) => template.id === templateId)?.name || "";
}

function listNames(names) {
  const unique = [...new Set(names.filter(Boolean))];

  if (unique.length <= 1) return unique.join("");

  return `${unique.slice(0, -1).join(", ")} and ${unique.at(-1)}`;
}

/** Whether an alternative can take the ambiguous condition, so its button is only offered when it works. */
export function canUseAlternative(interpretation, alternative, catalog) {
  return applyAlternative(interpretation, alternative, catalog) !== null;
}

/**
 * Splits a matched value into plain and highlighted parts. Text conditions highlight the part
 * they matched; plain-word searches highlight the words. Everything else is shown unmarked.
 */
export function highlightParts(display, { condition, text } = {}) {
  const value = String(display ?? "");
  const lower = value.toLowerCase();
  let start = -1;
  let length = 0;
  const needle = String(condition?.value ?? text ?? "").toLowerCase();

  if (needle && (!condition || ["contains", "starts_with", "ends_with", "is"].includes(condition.op))) {
    if (condition?.op === "starts_with") start = lower.startsWith(needle) ? 0 : -1;
    else if (condition?.op === "ends_with") start = lower.endsWith(needle) ? value.length - needle.length : -1;
    else if (condition?.op === "is") start = lower.trim() === needle.trim() ? 0 : -1;
    else start = lower.indexOf(needle);

    length = condition?.op === "is" ? value.length : needle.length;
  }

  if (start < 0 || !length) return [{ text: value, match: false }];

  return [
    { text: value.slice(0, start), match: false },
    { text: value.slice(start, start + length), match: true },
    { text: value.slice(start + length), match: false },
  ].filter((part) => part.text);
}

export function optionId(listboxId, item) {
  return `${listboxId}-${item.id.replace(/[^\w-]/g, "_")}`;
}

export function formatUploadDay(value) {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return "";
  const options = { day: "numeric", month: "short" };

  if (date.getFullYear() !== new Date().getFullYear()) options.year = "numeric";

  return date.toLocaleDateString("en-GB", options);
}
