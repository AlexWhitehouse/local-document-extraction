/**
 * The fixed words of the command language: action verbs, statuses, page names, operator phrases and
 * cost words. Template names, field labels and known values come from the workspace catalogue instead
 * (see commandLexicon.js).
 *
 * Some phrases appear in more than one table. The lexer settles each overlap the same way every time,
 * and the behaviour tests pin the outcome:
 * - "is", "equals" and "=" are text operators and comparisons. A comparable value (a number or a date)
 *   after them makes a comparison, unless the value is quoted.
 * - "cost", "costs", "spend" and "spending" name the processing cost only when an amount follows
 *   ("cost over $0.03"); otherwise they name the Costs page.
 * - "without" leaves out a value it is followed by ("without Acme") but tests a field it is followed by
 *   ("without a vendor").
 * - "change to" switches workspace, while "change" alone edits a Template.
 *
 * @typedef {import("../../../../shared/documentSearch.ts").CommandAction} CommandAction
 * @typedef {import("../../../../shared/documentSearch.ts").CommandPage} CommandPage
 * @typedef {import("../../../../shared/documentSearch.ts").SearchOperator} SearchOperator
 * @typedef {import("../../../../shared/documentStatuses.ts").JobStatus} JobStatus
 */

/** @type {Array<[CommandAction, string[]]>} */
const ACTION_VERBS = [
  [
    "find_documents",
    [
      "show me",
      "search for",
      "look up",
      "look for",
      "pull up",
      "bring up",
      "give me",
      "find",
      "show",
      "search",
      "list",
      "get",
      "return",
      "fetch",
      "display",
      "view",
    ],
  ],
  ["edit_template", ["edit", "update", "modify", "change", "improve"]],
  ["create_template", ["create", "make"]],
  ["upload", ["upload"]],
  ["retry", ["try again", "retry", "re-run", "rerun", "reprocess", "process again"]],
  ["export", ["export", "download"]],
  ["delete", ["delete", "remove"]],
  ["invite", ["invite"]],
  ["switch_workspace", ["switch to", "switch", "change to"]],
  ["go_to", ["go to", "take me to", "navigate to", "open"]],
  ["run_evaluation", ["run an evaluation", "run evaluation", "evaluate"]],
];

/** @type {Map<string, CommandAction>} */
export const ACTION_BY_VERB = new Map(ACTION_VERBS.flatMap(([action, verbs]) => verbs.map((verb) => [verb, action])));

/** Actions whose subject is a set of documents described by a filter. */
export const FILTER_ACTIONS = new Set(["find_documents", "retry", "export", "delete"]);

/** @type {Array<[JobStatus, string[]]>} */
const STATUS_WORDS = [
  ["failed", ["failed"]],
  ["completed", ["completed"]],
  ["processing", ["processing", "in progress"]],
  ["queued", ["queued"]],
  [
    "awaiting_template",
    ["needs a template", "needs template", "need a template", "awaiting template", "awaiting a template"],
  ],
];

/** @type {Map<string, JobStatus>} */
export const STATUS_BY_WORD = new Map(STATUS_WORDS.flatMap(([status, words]) => words.map((word) => [word, status])));

/** @type {Array<[CommandPage, string[]]>} */
const PAGE_WORDS = [
  ["documents", ["documents"]],
  ["templates", ["templates"]],
  ["evaluations", ["evaluations"]],
  ["costs", ["costs", "cost", "spend", "spending"]],
  ["workspace", ["workspace settings", "workspace", "settings", "members", "team"]],
  ["connected_apps", ["connected apps"]],
];

/** @type {Map<string, CommandPage>} */
export const PAGE_BY_WORD = new Map(PAGE_WORDS.flatMap(([page, words]) => words.map((word) => [word, page])));

export const PAGE_LABELS = {
  documents: "Documents",
  templates: "Templates",
  evaluations: "Evaluations",
  costs: "Costs",
  workspace: "Workspace",
  connected_apps: "Connected apps",
};

/** Words that carry no meaning on their own, so leaving them out never loses anything. */
export const STOP_WORDS = new Set(
  (
    "a an the and or of for from in into on at by to with where whose which that who is are was were be been has have had " +
    "me my our their i you we us can could would please want like need let lets let's show all any every some " +
    "those these them they ones only just it its this page pages tab screen section list " +
    "do does did get give"
  ).split(" "),
);

/** Condition phrases that test the stored state rather than a value. */
const STATE_PHRASES = {
  not_found: [
    "is missing",
    "are missing",
    "was missing",
    "missing",
    "is not found",
    "isn't found",
    "not found",
    "was not found",
    "wasn't found",
    "is unknown",
    "is not set",
    "isn't set",
    "has no value",
    "without a",
    "without an",
    "without the",
    "without",
    "with no",
  ],
  empty: ["is empty", "is blank", "was empty", "empty", "blank"],
  invalid: ["is invalid", "was invalid", "invalid"],
  has_value: [
    "has a value",
    "has value",
    "is present",
    "is set",
    "exists",
    "is not missing",
    "isn't missing",
    "is not empty",
    "isn't empty",
    "with a value",
  ],
  is_true: ["is yes", "is true", "= yes", "= true"],
  is_false: ["is no", "is false", "= no", "= false"],
};

/** @type {Map<string, SearchOperator>} */
export const STATE_BY_PHRASE = new Map(
  Object.entries(STATE_PHRASES).flatMap(([op, phrases]) => phrases.map((phrase) => [phrase, op])),
);

/** Text operators. "is" on a number or date field becomes "eq". */
const TEXT_PHRASES = {
  starts_with: ["starts with", "start with", "begins with", "begin with", "starting with"],
  ends_with: ["ends with", "end with", "ending with"],
  contains: [
    "contains",
    "contain",
    "containing",
    "includes",
    "include",
    "mentions",
    "mentioning",
    "matches",
    "matching",
    "named",
    "called",
    "titled",
  ],
  is_not: ["is not", "isn't", "!="],
  is: ["is", "equals", "equal to", "==", "="],
};

/** @type {Map<string, SearchOperator>} */
export const TEXT_BY_PHRASE = new Map(
  Object.entries(TEXT_PHRASES).flatMap(([op, phrases]) => phrases.map((phrase) => [phrase, op])),
);

/** Words before a value that leave it out: "excluding Acme", "not from Acme", "without Acme". */
export const NEGATION_LEAD =
  "excluding|except\\s+for|except|other\\s+than|(?:(?:is|are|was|were)\\s+)?not\\s+(?:from|by)" +
  "|(?:isn|aren|wasn|weren)['’]t\\s+(?:from|by)|without";

const COMPARE_PHRASES = {
  gt: ["over", "above", "more than", "greater than", "higher than", "after", ">"],
  gte: ["at least", "no less than", "since", "on or after", ">="],
  lt: ["under", "below", "less than", "lower than", "before", "<"],
  lte: ["at most", "no more than", "until", "up to", "on or before", "<="],
  eq: ["on", "is", "equals", "="],
};

/** @type {Map<string, SearchOperator>} */
export const COMPARE_BY_PHRASE = new Map(
  Object.entries(COMPARE_PHRASES).flatMap(([op, phrases]) => phrases.map((phrase) => [phrase, op])),
);

/**
 * Words for what a document cost to process. They mean the processing cost only when an amount
 * follows ("cost over $0.03"); otherwise "costs" and "spend" name the Costs page.
 */
export const COST_PHRASES = [
  "total processing cost",
  "total processing costs",
  "processing cost",
  "processing costs",
  "total cost",
  "total costs",
  "cost to process",
  "price to process",
  "cost",
  "costs",
  "costing",
  "costed",
  "spend",
  "spent",
  "spending",
];


/** Comparisons for an amount. Date words such as "after" or "since" don't apply to money. */
const COST_COMPARE_PHRASES = {
  gt: ["over", "above", "more than", "greater than", "higher than", "in excess of", ">"],
  gte: ["at least", "no less than", ">="],
  lt: ["under", "below", "less than", "lower than", "cheaper than", "<"],
  lte: ["at most", "no more than", "up to", "<="],
  eq: ["exactly", "equal to", "equals", "="],
};

/** @type {Map<string, SearchOperator>} */
export const COST_COMPARE_BY_PHRASE = new Map(
  Object.entries(COST_COMPARE_PHRASES).flatMap(([op, phrases]) => phrases.map((phrase) => [phrase, op])),
);

export const PROCESSING_COST_LABEL = "Processing cost";

/** Bare words that should keep their own meaning instead of becoming the value of "is". */
export const RESERVED_VALUES = new Set([
  ...STATUS_BY_WORD.keys(),
  "missing",
  "empty",
  "blank",
  "invalid",
  "unknown",
  "set",
  "present",
  "not",
  "over",
  "under",
  "above",
  "below",
  "between",
  "before",
  "after",
  "a",
  "an",
  "the",
]);
