import { SEARCH_LIMITS } from "../../../../shared/documentSearch.ts";
import { clip, significantWords } from "./commandText.js";
import { ACTION_BY_VERB, FILTER_ACTIONS, PAGE_BY_WORD, PAGE_LABELS } from "./commandVocabulary.js";
import { phraseKey } from "./phraseKey.js";

/**
 * The command's action and its arguments: which verb applies, and the limit, email, role, format,
 * page, workspace, Template and instruction it takes.
 *
 * @typedef {import("../../../../shared/documentSearch.ts").CommandAction} CommandAction
 * @typedef {import("../../../../shared/documentSearch.ts").CommandArgs} CommandArgs
 * @typedef {import("./commandLexer.js").Segment} Segment
 * @typedef {import("./commandLexicon.js").PaletteWorkspace} PaletteWorkspace
 * @typedef {import("./commandEntities.js").Subjects} Subjects
 * @typedef {import("./commandState.js").InterpretState} InterpretState
 */

/**
 * @param {Segment[]} segments
 * @param {Subjects} subjects
 * @returns {CommandAction}
 */
export function chooseAction(segments, subjects) {
  const verb = segments.find((segment) => segment.type === "action");
  const has = (type) => segments.some((segment) => segment.type === type);
  let action = verb ? (ACTION_BY_VERB.get(phraseKey(verb.text)) ?? "find_documents") : null;

  if (!action) {
    if (has("person")) action = "invite";
    else if (has("workspace")) action = "switch_workspace";
    else if (has("page") && !has("subject") && !has("template")) action = "go_to";
    else action = "find_documents";
  }

  if (action === "go_to" && has("workspace")) return "switch_workspace";

  if (action === "find_documents") {
    const subjectIsTemplates = subjects.kind === "templates" || subjects.templateSegment;

    if (subjectIsTemplates) return "find_templates";

    if (has("page") && !has("subject")) return "go_to";
  }

  return action;
}

/**
 * Fills the action's arguments and marks the segments it used.
 * @param {InterpretState} state
 * @param {CommandAction} action
 * @param {Subjects} subjects
 * @param {CommandArgs} args
 * @param {Set<number>} consumed
 * @param {PaletteWorkspace[]|undefined} workspaces
 */
export function readArgs(state, action, subjects, args, consumed, workspaces) {
  const { segments } = state;
  const singleTemplate = subjects.templateIds[0];

  for (const [index, segment] of segments.entries()) {
    const key = phraseKey(segment.text);

    if (segment.type === "action") consumed.add(index);

    if ((segment.type === "subject" || segment.type === "template") && !state.guarded.has(index)) consumed.add(index);

    if (segment.type === "quantity") {
      const limit = quantityLimit(key, subjects);

      // "all" and "every" mean no limit. Other quantities only count when the action takes a limit.
      if (limit === null && /^(?:all|every)\b/.test(key)) consumed.add(index);
      else if (limit !== null && FILTER_ACTIONS.has(action)) {
        args.limit = limit;
        state.resolved[index] = `Newest ${limit}`;
        consumed.add(index);
      }
    }

    if (segment.type === "person" && action === "invite" && segment.text.trim().length <= 254) {
      args.email = segment.text.trim();
      consumed.add(index);
    }

    if (segment.type === "role" && action === "invite") {
      args.role = /admin/.test(key) ? "admin" : "member";
      state.resolved[index] = args.role === "admin" ? "Admin" : "Member";
      consumed.add(index);
    }

    if (segment.type === "format" && action === "export") {
      args.format = /json/.test(key) ? "json" : /csv/.test(key) ? "csv" : "xlsx";
      state.resolved[index] = { json: "JSON", csv: "CSV", xlsx: "Excel" }[args.format];
      consumed.add(index);
    }

    if (segment.type === "page") {
      const page = PAGE_BY_WORD.get(key.replace(/^the /, "").replace(/ page$/, ""));

      if (page) state.resolved[index] = PAGE_LABELS[page];

      if (page && action === "go_to") args.page = page;

      consumed.add(index);
    }

    if (segment.type === "workspace" && action === "switch_workspace") {
      const name = key.replace(/^the /, "").replace(/ workspace$/, "");
      const workspace = (workspaces ?? []).find((candidate) => phraseKey(candidate.name) === name);

      args.workspace = clip(workspace?.name ?? segment.text, 200);
      state.resolved[index] = args.workspace;
      consumed.add(index);
    }

    if (segment.type === "instruction" && (action === "edit_template" || action === "create_template")) {
      const instruction = clip(segment.text, SEARCH_LIMITS.instructionCharacters);

      if (instruction) args.instruction = instruction;

      consumed.add(index);
    }
  }

  if (singleTemplate && ["edit_template", "upload", "run_evaluation", "go_to", "find_templates"].includes(action))
    args.template_id = singleTemplate;

  if (action === "go_to" && !args.page && subjects.kind)
    args.page = subjects.kind === "templates" || subjects.templateSegment ? "templates" : "documents";

  if (action === "switch_workspace" && !args.workspace) {
    const words = significantWords(plainText(segments)).filter((word) => !/^workspaces?$/i.test(word));

    if (words.length) {
      args.workspace = clip(words.join(" "), 200);
      markPlainConsumed(segments, consumed);
    }
  }

  if (action === "create_template" && !args.instruction) {
    const verbIndex = segments.findIndex((segment) => segment.type === "action");
    const after = verbIndex >= 0 ? segments.slice(verbIndex + 1) : segments;
    const words = significantWords(plainText(after));

    if (words.length) {
      const description = after
        .map((segment) => segment.text)
        .join("")
        .trim()
        .replace(/^(?:an?|the|new)\s+/i, "");

      args.instruction = clip(description, SEARCH_LIMITS.instructionCharacters);
      markPlainConsumed(segments, consumed);
    }
  }
}

/**
 * The number of documents a quantity asks for, or null when it sets no limit. "The latest" means one
 * only for a singular subject ("the latest invoice").
 * @param {string} key
 * @param {Subjects} subjects
 */
function quantityLimit(key, subjects) {
  const count = /\d+/.exec(key);

  if (count) return Math.min(Math.max(Number(count[0]), 1), SEARCH_LIMITS.idsPageSize);

  if (/\bone$|single$/.test(key)) return 1;

  if (/latest|newest|most recent/.test(key) && (subjects.singular || !subjects.kind)) return 1;

  return null;
}

/** @param {Segment[]} segments */
function plainText(segments) {
  return segments.flatMap((segment) => (segment.type === "plain" ? [segment.text] : [])).join(" ");
}

/**
 * @param {Segment[]} segments
 * @param {Set<number>} consumed
 */
function markPlainConsumed(segments, consumed) {
  for (const [index, segment] of segments.entries()) if (segment.type === "plain") consumed.add(index);
}
