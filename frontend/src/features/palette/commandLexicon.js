import { matchAt, phraseKey } from "./commandText.js";
import { ACTION_BY_VERB, PAGE_BY_WORD, RESERVED_VALUES, STOP_WORDS } from "./commandVocabulary.js";

/**
 * The workspace catalogue as phrases the lexer can look up: Template names and their short forms, field
 * labels and known values, each mapped to the catalogue entities it names. Built once per catalogue
 * object, and once per workspace list for workspace names.
 *
 * @typedef {import("../../../../shared/documentSearch.ts").SearchCatalog} SearchCatalog
 * @typedef {import("../../../../shared/documentSearch.ts").SearchCatalogTemplate} SearchCatalogTemplate
 * @typedef {import("../../../../shared/documentSearch.ts").SearchCatalogField} SearchCatalogField
 * @typedef {{ id: string, name: string }} PaletteWorkspace
 */

/** Generic subject words. Template names (singular and plural) are added from the catalogue. */
const DOCUMENT_SUBJECTS = ["documents", "document", "docs", "files", "file"];

const TEMPLATE_SUBJECTS = ["templates", "template"];

/** Words that describe what a Template is rather than which one, e.g. "Prescription Template" → "prescription". */
const GENERIC_NAME_WORDS = new Set(["template", "templates", "form", "forms", "document", "documents", "type"]);

/** @param {string} word */
function pluralOf(word) {
  if (/[^aeiou]y$/i.test(word)) return `${word.slice(0, -1)}ies`;

  if (/(?:s|x|z|ch|sh)$/i.test(word)) return `${word}es`;

  return `${word}s`;
}

/** @param {string} phrase Pluralises the last word: "delivery note" → "delivery notes". */
function pluralPhrase(phrase) {
  const words = phrase.split(" ");

  return [...words.slice(0, -1), pluralOf(words[words.length - 1])].join(" ");
}

/**
 * The distinctive part of each Template name, without generic words such as "template" or "form",
 * so "prescriptions" finds "Prescription Template". A short name shared by several Templates, or one
 * that is itself a generic or filler word, is left out rather than guessed.
 * @param {SearchCatalogTemplate[]} templates
 * @returns {Map<SearchCatalogTemplate, string>}
 */
function shortTemplateNames(templates) {
  /** @type {Map<string, SearchCatalogTemplate[]>} */
  const owners = new Map();

  for (const template of templates) {
    const name = phraseKey(template.name);

    if (!name) continue;
    const words = name.split(" ");

    while (words.length && GENERIC_NAME_WORDS.has(words[words.length - 1])) words.pop();

    while (words.length && GENERIC_NAME_WORDS.has(words[0])) words.shift();
    const short = words.join(" ");

    if (!short || short === name || short.length < 3 || STOP_WORDS.has(short)) continue;
    owners.set(short, [...(owners.get(short) ?? []), template]);
  }

  const fullNames = new Set(templates.map((template) => phraseKey(template.name)));
  /** @type {Map<SearchCatalogTemplate, string>} */
  const short = new Map();

  for (const [name, list] of owners) if (list.length === 1 && !fullNames.has(name)) short.set(list[0], name);

  return short;
}

/**
 * Phrases grouped by their first word. Within a group, a lookup tries each distinct phrase length once
 * (longest first) against a Set, so the cost depends on phrase lengths, not on the size of the catalogue.
 * @typedef {{ lengths: number[], keys: Set<string>, phrases: string[] }} PhraseGroup
 * @typedef {Map<string, PhraseGroup>} PhraseIndex
 *
 * @typedef {{ template: SearchCatalogTemplate, field: SearchCatalogField }} FieldEntry
 * @typedef {{ template: SearchCatalogTemplate, field: SearchCatalogField, value: string }} ValueEntry
 * @typedef {{ kind: "documents"|"templates", template: SearchCatalogTemplate|null, plural: boolean }} SubjectEntry
 * @typedef {{
 *   templates: SearchCatalogTemplate[],
 *   subjects: Map<string, SubjectEntry>,
 *   templateNames: Map<string, SearchCatalogTemplate>,
 *   fields: Map<string, FieldEntry[]>,
 *   booleanLabels: Set<string>,
 *   values: Map<string, ValueEntry[]>,
 *   costAvailable: boolean,
 *   index: { subjects: PhraseIndex, templateNames: PhraseIndex, fields: PhraseIndex, booleanLabels: PhraseIndex, values: PhraseIndex },
 * }} Lexicon
 */

/** @type {WeakMap<SearchCatalog, Lexicon>} */
const lexiconCache = new WeakMap();

/** @type {SearchCatalog} */
const EMPTY_CATALOG = {
  templates: [],
  models: [],
  interpretation: { available: false, reason: "model_not_configured" },
  capabilities: { cost: false },
};

/**
 * @param {SearchCatalog|null|undefined} catalog
 * @returns {Lexicon}
 */
export function lexiconFor(catalog) {
  const source = catalog ?? EMPTY_CATALOG;
  const cached = lexiconCache.get(source);

  if (cached) return cached;
  const lexicon = buildLexicon(source);

  lexiconCache.set(source, lexicon);

  return lexicon;
}

/**
 * @param {Map<string, T[]>} map
 * @param {string} key
 * @param {T} entry
 * @template T
 */
function addTo(map, key, entry) {
  const list = map.get(key);

  if (list) list.push(entry);
  else map.set(key, [entry]);
}

/** Verb forms for date fields: "Issue date" can be written "issued". */
function dateFieldAliases(label) {
  const match = /^([a-z]+) date$/.exec(label);

  if (!match) return [];
  const word = match[1];

  return [word.endsWith("e") ? `${word}d` : `${word}ed`];
}

const TOKEN = /[\p{L}\p{N}]+/uy;

/**
 * The lowercased word starting at `index`, or the single character there when it isn't a word.
 * @param {string} text
 * @param {number} index
 */
function firstToken(text, index) {
  TOKEN.lastIndex = index;
  const match = TOKEN.exec(text);

  return (match ? match[0] : text.charAt(index)).toLowerCase();
}

/** @param {string} char */
function isWordChar(char) {
  return /^[\p{L}\p{N}_]$/u.test(char);
}

/**
 * @param {Iterable<string>} keys phrase keys from `phraseKey`
 * @returns {PhraseIndex}
 */
function phraseIndex(keys) {
  /** @type {PhraseIndex} */
  const index = new Map();

  for (const key of keys) {
    if (!key) continue;
    const token = firstToken(key, 0);
    const group = index.get(token) ?? { lengths: [], keys: new Set(), phrases: [] };

    if (!group.keys.has(key)) {
      group.keys.add(key);
      group.phrases.push(key);

      if (!group.lengths.includes(key.length)) group.lengths.push(key.length);
    }

    index.set(token, group);
  }

  for (const group of index.values()) {
    group.lengths.sort((a, b) => b - a);
    group.phrases.sort((a, b) => b.length - a.length);
  }

  return index;
}

/**
 * Where `phrase` ends if the text at `start` spells it, ignoring case and the amount of whitespace; else -1.
 * @param {string} text
 * @param {number} start
 * @param {string} phrase
 */
function phraseEnd(text, start, phrase) {
  let position = start;

  for (const expected of phrase) {
    if (expected === " ") {
      if (!/\s/.test(text.charAt(position))) return -1;

      while (/\s/.test(text.charAt(position))) position += 1;
      continue;
    }

    const actual = text.slice(position, position + expected.length);

    if (actual.toLowerCase() !== expected) return -1;
    position += expected.length;
  }

  if (isWordChar(phrase.slice(-1)) && isWordChar(text.charAt(position))) return -1;

  return position;
}

/**
 * The longest phrase from the index at `start`.
 * @param {PhraseIndex} index
 * @param {string} text
 * @param {number} start
 * @returns {{ key: string, end: number } | null}
 */
export function lookupPhrase(index, text, start) {
  const group = index.get(firstToken(text, start));

  if (!group) return null;
  const window = text.slice(start, start + group.lengths[0]);

  // Runs of whitespace change the length, so compare phrase by phrase. Typed text rarely has them.
  if (/\s\s/.test(window)) {
    for (const key of group.phrases) {
      const end = phraseEnd(text, start, key);

      if (end > start) return { key, end };
    }

    return null;
  }

  for (const length of group.lengths) {
    if (window.length < length) continue;
    const key = window.slice(0, length).toLowerCase().replace(/\s/g, " ");
    const end = start + length;

    if (group.keys.has(key) && !(isWordChar(key.slice(-1)) && isWordChar(text.charAt(end)))) return { key, end };
  }

  return null;
}

/**
 * Like lookupPhrase, also trying after an optional prefix such as "the ".
 * @param {PhraseIndex} index
 * @param {string} text
 * @param {number} start
 * @param {RegExp} prefix
 */
export function lookupWithPrefix(index, text, start, prefix) {
  const plain = lookupPhrase(index, text, start);
  const prefixText = matchAt(prefix, text, start);
  const prefixed = prefixText ? lookupPhrase(index, text, start + prefixText.length) : null;

  return prefixed && (!plain || prefixed.end > plain.end) ? prefixed : plain;
}

/**
 * @param {SearchCatalog} catalog
 * @returns {Lexicon}
 */
function buildLexicon(catalog) {
  /** @type {Map<string, SubjectEntry>} */
  const subjects = new Map();
  /** @type {Map<string, SearchCatalogTemplate>} */
  const templateNames = new Map();
  /** @type {Map<string, FieldEntry[]>} */
  const fields = new Map();
  /** @type {Set<string>} */
  const booleanLabels = new Set();
  /** @type {Map<string, ValueEntry[]>} */
  const values = new Map();

  for (const word of DOCUMENT_SUBJECTS)
    subjects.set(word, { kind: "documents", template: null, plural: word.endsWith("s") });

  for (const word of TEMPLATE_SUBJECTS)
    subjects.set(word, { kind: "templates", template: null, plural: word.endsWith("s") });

  const shortNames = shortTemplateNames(catalog.templates);

  for (const template of catalog.templates) {
    const name = phraseKey(template.name);

    if (!name) continue;
    const short = shortNames.get(template);

    for (const base of short ? [name, short] : [name]) {
      for (const [form, isPlural] of [
        [base, false],
        [pluralPhrase(base), true],
      ]) {
        if (!templateNames.has(form)) templateNames.set(form, template);

        if (!subjects.has(form)) subjects.set(form, { kind: "documents", template, plural: isPlural });
      }
    }

    for (const field of template.fields) {
      if (!field.type) continue;
      const label = phraseKey(field.name);

      if (!label) continue;
      addTo(fields, label, { template, field });

      if (field.type === "date") for (const alias of dateFieldAliases(label)) addTo(fields, alias, { template, field });

      if (field.type === "boolean") booleanLabels.add(label);

      if (field.type !== "text") continue;

      for (const value of field.known_values ?? []) {
        const key = phraseKey(value);

        if (!usableKnownValue(key)) continue;
        addTo(values, key, { template, field, value: value.trim() });
      }
    }
  }

  // Field labels and template names keep their own meaning when a value has the same text.
  for (const key of [...values.keys()]) if (fields.has(key) || subjects.has(key)) values.delete(key);

  return {
    templates: catalog.templates,
    subjects,
    templateNames,
    fields,
    booleanLabels,
    values,
    // Only callers who may read costs can search by them; without capabilities, nobody can.
    costAvailable: catalog.capabilities?.cost === true,
    index: {
      subjects: phraseIndex(subjects.keys()),
      templateNames: phraseIndex(templateNames.keys()),
      fields: phraseIndex(fields.keys()),
      booleanLabels: phraseIndex(booleanLabels),
      values: phraseIndex(values.keys()),
    },
  };
}

/** Known values that are too short or too common would turn ordinary words into filters. */
function usableKnownValue(key) {
  if (key.length < 3 || key.length > 60 || /^[\d\s.,/-]+$/.test(key)) return false;

  return !STOP_WORDS.has(key) && !RESERVED_VALUES.has(key) && !ACTION_BY_VERB.has(key) && !PAGE_BY_WORD.has(key);
}

/** @type {WeakMap<PaletteWorkspace[], PhraseIndex>} */
const workspaceIndexCache = new WeakMap();

/** @param {PaletteWorkspace[]|undefined} workspaces */
export function workspaceIndex(workspaces) {
  if (!workspaces) return phraseIndex([]);
  const cached = workspaceIndexCache.get(workspaces);

  if (cached) return cached;
  const index = phraseIndex(workspaces.map((workspace) => phraseKey(workspace.name)));

  workspaceIndexCache.set(workspaces, index);

  return index;
}

/** @param {string} key a phrase key such as "the invoice template" */
export function templateNameKey(key) {
  return key.replace(/^the /, "").replace(/ templates?$/, "");
}

/**
 * The ID of the Template a subject or Template phrase names, if any.
 * @param {{ type: string, text: string }} segment
 * @param {Lexicon} lexicon
 * @returns {string|null}
 */
export function segmentTemplate(segment, lexicon) {
  const key = phraseKey(segment.text);

  if (segment.type === "subject") return lexicon.subjects.get(key)?.template?.id ?? null;

  if (segment.type === "template") return lexicon.templateNames.get(templateNameKey(key))?.id ?? null;

  return null;
}
