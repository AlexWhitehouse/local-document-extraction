import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { validateTemplateJsonPayload } from "../templates/templateFields.js";
import { confirmDialog } from "../ui/confirm.jsx";
import { createLibraryClient, documentDirty, emptyReferenceSet, parseReferenceSet } from "./evaluationLibrary.js";
import { createResultCache } from "./resultCache.js";
import { createEvaluationRunCoordinator } from "./evaluationRunCoordinator.js";
import { markUnavailable, resultCacheError, SOURCE_FAILURES } from "./evaluationRunState.js";
import { describeError } from "../../lib/describeError";
import { insertAt } from "../../lib/lists";

const id = () => crypto.randomUUID();

export const MAX_CANDIDATES = 8;

export { candidateBusy, documentRunnable, pairBusy } from "./evaluationRunState.js";

const empty = () => ({
  id: id(),
  mode: "models",
  documents: [],
  setup: null,
  library: null,
  libraryEditor: null,
  candidates: [],
  pairs: {},
  alignments: {},
  columns: {},
  error: "",
  stale: false,
  cacheError: null,
  libraryVersion: 0,
});

const makeCandidate = (template, setup) => ({
  id: id(),
  revision: 0,
  template: structuredClone(template),
  model: setup.model,
  pdf: setup.pdf,
  structured: setup.structured,
});

const uploadDocument = (file) => ({
  key: id(),
  kind: "upload",
  file,
  name: file.name,
  reference: emptyReferenceSet(),
  save: "idle",
  availability: "ok",
});

const savedDocument = ({ document, reference }) => ({
  key: id(),
  kind: "saved",
  entry: document,
  name: document.name,
  loadedRevision: document.revision,
  reference: parseReferenceSet(reference),
  base: parseReferenceSet(reference),
  save: "idle",
  availability: "ok",
});

const SAVE_FAILURES = {
  operation_conflict:
    "An earlier save may have finished with different details. Check the library, or save it as a new entry.",
  document_deleted: "This document was saved earlier and then deleted from the library. Save it again as a new entry.",
};

async function readEvaluationError(response) {
  const body = await response.json().catch(() => null);
  const error = new Error(body?.error?.message || "Request failed. Try again.");
  error.code = body?.error?.code || response.headers.get("x-error-code") || undefined;
  error.status = response.status;
  error.body = body;

  return error;
}

// Retirement is best-effort and must never clear the new Workspace on an old access denial.
const deleteRetiredAction = (workspaceId, id) =>
  fetch(`/v1/evaluations/actions/${encodeURIComponent(id)}`, {
    method: "DELETE",
    credentials: "same-origin",
    headers: { "x-workspace-id": workspaceId },
  });

export function useEvaluations({
  workspaceId,
  sessionId,
  enabled,
  active,
  onForbidden,
  createCache = createResultCache,
}) {
  const [state, setState] = useState(empty);
  const [, setDetailVersion] = useState(0);
  const stateRef = useRef(state);
  stateRef.current = state;

  const generation = useRef(0);
  const setupRequest = useRef(null);
  const cacheFactory = useRef(createCache);
  cacheFactory.current = createCache;
  const cacheRef = useRef(null);

  if (!cacheRef.current) cacheRef.current = createCache();

  const apiRef = useRef(null);
  const runsRef = useRef(null);

  if (!runsRef.current)
    runsRef.current = createEvaluationRunCoordinator({
      readState: () => stateRef.current,
      updateState: setState,
      request: (...args) => apiRef.current(...args),
      deleteRetiredAction,
    });

  const runs = runsRef.current;

  // Ends the live Evaluation: late events, staged work and decrypted details all belong to the old lifetime.
  const retire = useCallback(() => {
    generation.current++;
    setupRequest.current?.abort();
    setupRequest.current = null;
    runs.retire();
    cacheRef.current.invalidate();
    cacheRef.current = cacheFactory.current();
  }, [runs]);

  const scope = `${workspaceId}:${sessionId}:${enabled}`;
  const scopeRef = useRef({ key: scope, workspaceId });

  if (scopeRef.current.key !== scope) {
    scopeRef.current = { key: scope, workspaceId };
    retire();
  }

  const clear = useCallback(() => {
    retire();
    setState(empty());
  }, [retire]);

  useEffect(() => {
    clear();
  }, [scope, clear]);
  useEffect(() => {
    // Leaving the document (including into the back/forward cache) discards; a restored page starts empty.
    const hide = () => flushSync(() => clear());

    const show = (event) => {
      if (event.persisted) clear();
    };

    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);

    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);

      setupRequest.current?.abort();
      // Open runs still go through normal action settlement during unmount.
      runs.abortRequests();
      cacheRef.current.invalidate();
    };
  }, [clear, runs]);

  const api = useCallback(
    async (path, options = {}) => {
      const ownerGeneration = generation.current;

      const response = await fetch(`/v1${path}`, {
        credentials: "same-origin",
        ...options,
        headers: { "x-workspace-id": workspaceId, ...options.headers },
      });

      if (!response.ok) {
        const error = await readEvaluationError(response);

        if (
          (error.status === 401 || (error.status === 403 && error.code !== "save_unavailable")) &&
          ownerGeneration === generation.current
        ) {
          clear();
          onForbidden?.();
        }

        throw error;
      }

      return response;
    },
    [workspaceId, clear, onForbidden],
  );

  apiRef.current = api;
  const library = useMemo(() => createLibraryClient((...args) => apiRef.current(...args)), []);
  useEffect(() => {
    if (!active || !enabled || state.setup) return;
    const current = generation.current;
    const controller = new AbortController();
    setupRequest.current = controller;
    apiRef
      .current("/evaluations/setup", { signal: controller.signal })
      .then((r) => r.json())
      .then((setup) => {
        if (current === generation.current)
          setState((previous) => ({
            ...previous,
            setup,
            // A missing Model gateway is shown by EvaluationSetup's callout, not as an error.
            error: setup.configured ? "" : previous.error,
          }));
      })
      .catch((error) => {
        if (current === generation.current && error.name !== "AbortError")
          setState((previous) => ({ ...previous, error: describeError(error, "Evaluations couldn’t be loaded. Try again.") }));
      })
      .finally(() => {
        if (setupRequest.current === controller) setupRequest.current = null;
      });
    library
      .status()
      .then((status) => {
        if (current === generation.current) setState((previous) => ({ ...previous, library: status }));
      })
      .catch(() => {
        if (current === generation.current)
          setState((previous) => ({ ...previous, library: { save_available: false, reason: null } }));
      });

    return () => controller.abort();
  }, [active, enabled, scope, state.setup, library]);

  const patch = (update) => setState((previous) => ({ ...previous, ...update }));

  const updateDocument = (key, update) =>
    setState((previous) => ({
      ...previous,
      documents: previous.documents.map((d) => (d.key === key ? { ...d, ...update(d) } : d)),
    }));

  const patchDocument = (key, update) => updateDocument(key, () => update);

  const run = (candidateIds, docKeys) => {
    if (!enabled) return;
    const current = generation.current;

    runs.run(candidateIds, docKeys, {
      workspaceId: scopeRef.current.workspaceId,
      cache: cacheRef.current,
      isCurrent: () => current === generation.current,
    });
  };

  // ---------- Documents, working copies and the shared library ----------
  const dropPairs = (previous, keep) => {
    for (const [docKey, byCandidate] of Object.entries(previous.pairs))
      for (const [candidateId, pair] of Object.entries(byCandidate)) {
        if (keep(docKey, candidateId)) continue;

        for (const record of [pair.result, pair.previous]) if (record) cacheRef.current.remove(record.recordId);
      }
  };

  // Reads one result's details without displacing the open document's decrypted details.
  const readDetail = (recordId) => cacheRef.current.load(recordId, { keep: false });

  // Reads the cached details of the given pairs before dropPairs deletes them, so an undo can write them back.
  // A record that can't be read is left out; it stays unavailable, as any cold record does.
  const snapshotDetails = (pairList) =>
    Promise.all(
      pairList
        .flatMap((pair) => [pair.result, pair.previous])
        .filter(Boolean)
        .map((record) =>
          readDetail(record.recordId).then(
            (detail) => [record.recordId, detail],
            () => null,
          ),
        ),
    ).then((details) => details.filter(Boolean));

  const restoreDetails = (details) => {
    for (const [recordId, detail] of details) {
      if (detail) cacheRef.current.put(recordId, detail).catch(() => {});
    }
  };

  const entryDeleted = (entryId) => {
    const keys = stateRef.current.documents.flatMap((document) =>
      document.entry?.id === entryId ? [document.key] : [],
    );

    // Staged work stops; calls already sent may settle. Results already shown stay visible.
    runs.stopStaged(keys, "Deleted from the library.");
    setState((previous) => ({
      ...previous,
      libraryVersion: previous.libraryVersion + 1,
      documents: previous.documents.map((d) => (keys.includes(d.key) ? { ...d, availability: "deleted" } : d)),
    }));
  };

  const applyEntry = (key, { document, reference }) => {
    patchDocument(key, {
      entry: document,
      name: document.name,
      loadedRevision: document.revision,
      newerRevision: undefined,
      reference: parseReferenceSet(reference),
      base: parseReferenceSet(reference),
    });
  };

  return {
    state,
    patch,
    run,
    clear,
    api,
    library,
    detail: (recordId) => cacheRef.current.peek(recordId),
    // Loads only the requested (visible) details, keeping them pinned while they are on screen.
    hydrate(recordIds) {
      const cache = cacheRef.current,
        current = generation.current;

      cache.pin(recordIds);

      for (const recordId of recordIds) {
        if (cache.peek(recordId)) continue;
        cache
          .load(recordId)
          .then(() => {
            if (current === generation.current) setDetailVersion((v) => v + 1);
          })
          .catch((error) => {
            if (current !== generation.current || error.code === "invalidated") return;

            const owner = Object.entries(stateRef.current.pairs)
              .flatMap(([docKey, byCandidate]) =>
                Object.entries(byCandidate).map(([candidateId, pair]) => [docKey, candidateId, pair]),
              )
              .find(([, , pair]) => pair.result?.recordId === recordId || pair.previous?.recordId === recordId);

            if (owner) setState((previous) => markUnavailable(previous, owner[0], owner[1], recordId, error));
            runs.pause(error);
          });
      }
    },
    async retryCache() {
      const current = generation.current;

      try {
        await cacheRef.current.probe();
      } catch (error) {
        if (current === generation.current) patch({ cacheError: resultCacheError(error) });

        return false;
      }

      if (current !== generation.current) return false;
      runs.resume();

      return true;
    },
    edit(candidateId, update) {
      setState((previous) => ({
        ...previous,
        candidates: previous.candidates.map((candidate) =>
          candidate.id === candidateId ? { ...candidate, ...update, revision: candidate.revision + 1 } : candidate,
        ),
      }));
    },
    // Edits the current candidates: `update` returns the changes for a candidate, or null to leave it.
    editCandidates(update) {
      setState((previous) => ({
        ...previous,
        candidates: previous.candidates.map((candidate) => {
          const changes = update(candidate);

          return changes ? { ...candidate, ...changes, revision: candidate.revision + 1 } : candidate;
        }),
      }));
    },
    // Each entry is one candidate: a loaded Template, plus a model name when comparing models.
    start(mode, entries) {
      if (!state.setup?.configured) throw new Error("Set up the Model gateway first.");

      const candidates = entries
        .slice(0, MAX_CANDIDATES)
        .map(({ template, model }) =>
          makeCandidate(
            { ...validateTemplateJsonPayload(template), source: template.source },
            { ...state.setup, model: model ?? state.setup.model },
          ),
        );

      dropPairs(stateRef.current, () => false);
      patch({ mode, candidates, pairs: {}, alignments: {}, columns: {}, error: "" });

      return candidates.map((candidate) => candidate.id);
    },
    duplicate(candidateId) {
      const candidate = state.candidates.find((c) => c.id === candidateId);

      if (candidate && state.candidates.length < MAX_CANDIDATES) {
        const copy = makeCandidate(candidate.template, candidate);
        patch({ candidates: [...state.candidates, copy] });

        return copy.id;
      }
    },
    // A new candidate right after the original, with its settings and another template; the original is unchanged.
    // Returns null when the original is gone or the candidate limit is reached.
    branch(candidateId, template) {
      const current = stateRef.current,
        index = current.candidates.findIndex((c) => c.id === candidateId);

      if (index < 0 || current.candidates.length >= MAX_CANDIDATES) return null;
      const copy = makeCandidate(template, current.candidates[index]);
      setState((previous) =>
        previous.candidates.length >= MAX_CANDIDATES
          ? previous
          : { ...previous, candidates: insertAt(previous.candidates, index + 1, copy) },
      );

      return copy.id;
    },
    readDetail,
    // Removes the candidate and its results at once. Resolves to an undo function, or null when nothing was removed.
    // The result details are read before their cache records are deleted, so undo can write them back.
    async remove(candidateId) {
      const current = stateRef.current,
        index = current.candidates.findIndex((c) => c.id === candidateId),
        generationAtStart = generation.current,
        modeAtStart = current.mode;

      if (index < 0 || runs.anyBusy(null, candidateId) || current.candidates.length <= 1) return null;

      const removedPairs = Object.entries(current.pairs).flatMap(([docKey, byCandidate]) =>
        byCandidate[candidateId] ? [[docKey, byCandidate[candidateId]]] : [],
      );

      const details = await snapshotDetails(removedPairs.map(([, pair]) => pair));

      // Results can change while the details load; leave the candidate alone if anything moved.
      if (generation.current !== generationAtStart || runs.anyBusy(null, candidateId)) return null;

      const latest = stateRef.current,
        candidate = latest.candidates[index];

      if (candidate?.id !== candidateId) return null;
      dropPairs(latest, (_, cid) => cid !== candidateId);
      setState((previous) => ({
        ...previous,
        candidates: previous.candidates.filter((c) => c.id !== candidateId),
        pairs: Object.fromEntries(
          Object.entries(previous.pairs).map(([key, byCandidate]) => [
            key,
            Object.fromEntries(Object.entries(byCandidate).filter(([cid]) => cid !== candidateId)),
          ]),
        ),
      }));

      return () => {
        // Undo does nothing once the evaluation was cleared or its mode changed since the removal.
        if (generation.current !== generationAtStart || stateRef.current.mode !== modeAtStart) return;

        restoreDetails(details);

        setState((previous) => {
          if (previous.candidates.some((c) => c.id === candidate.id)) return previous;

          const candidates = insertAt(previous.candidates, index, candidate);
          const pairs = { ...previous.pairs };

          for (const [docKey, pair] of removedPairs) {
            if (!previous.documents.some((d) => d.key === docKey)) continue;
            pairs[docKey] = { ...pairs[docKey], [candidate.id]: pair };
          }

          return { ...previous, candidates, pairs };
        });
      };
    },
    setColumns(candidateId, columns) {
      setState((previous) => ({ ...previous, columns: { ...previous.columns, [candidateId]: columns } }));
    },
    // Mode changes discard candidates, results and unsaved answer edits; the selected documents stay,
    // with saved documents back at the answers they were loaded with.
    async changeMode(mode) {
      const requested = stateRef.current;

      if (runs.anyBusy() || mode === requested.mode) return;

      if (
        requested.candidates.length &&
        !(await confirmDialog({
          title: "Change mode?",
          body: "Candidates, results and unsaved answer changes are discarded. Documents are kept.",
          confirmLabel: "Change mode",
          tone: "default",
        }))
      )
        return;
      // Re-read after the prompt so edits made before it answered are not lost.
      const current = stateRef.current;

      dropPairs(current, () => false);
      patch({
        mode,
        candidates: [],
        pairs: {},
        alignments: {},
        columns: {},
        documents: current.documents.map((d) => ({
          ...d,
          links: {},
          reference: d.kind === "saved" && d.base ? structuredClone(d.base) : emptyReferenceSet(),
        })),
      });
    },
    confirmDiscard() {
      const current = stateRef.current;

      if (!current.documents.length && !current.candidates.length) return true;
      const unsaved = current.documents.filter((d) => d.kind === "upload" || documentDirty(d)).length;

      return confirmDialog({
        title: "Discard this evaluation?",
        body: unsaved
          ? `${unsaved} ${unsaved === 1 ? "document has" : "documents have"} unsaved uploads or answer changes. This can't be undone.`
          : "Its documents, candidates and results are discarded. This can't be undone.",
        confirmLabel: "Discard",
        cancelLabel: "Keep evaluation",
        tone: "default",
      });
    },
    addUploads(files) {
      const added = files.map(uploadDocument);
      setState((previous) => ({ ...previous, documents: [...previous.documents, ...added] }));

      return added.map((d) => d.key);
    },
    async editSaved(entry, signal) {
      const current = generation.current;
      const existing = stateRef.current.documents.find((d) => d.entry?.id === entry.id);
      const loaded = existing || savedDocument(await library.read(entry.id));

      if (current !== generation.current || signal?.aborted) return false;
      setState((previous) => {
        const document = previous.documents.find((d) => d.entry?.id === entry.id) || loaded;

        const editingTemplate = document.editingTemplate || {
          name: document.name,
          description: "",
          fields: structuredClone(Object.values(document.reference.definitions)),
        };

        const edited = { ...document, editingTemplate };

        return {
          ...previous,
          libraryEditor: document.key,
          documents: previous.documents.some((d) => d.key === document.key)
            ? previous.documents.map((d) => (d.key === document.key ? edited : d))
            : [...previous.documents, edited],
        };
      });

      return true;
    },
    editLibraryTemplate(template, documentKey = stateRef.current.libraryEditor) {
      patchDocument(documentKey, { editingTemplate: structuredClone(template) });
    },
    // Bounded per-entry reads: each selected entry brings a private working copy of its answers.
    async addSaved(entries, onProgress) {
      const current = generation.current,
        failed = [];

      const pending = entries.filter((entry) => !stateRef.current.documents.some((d) => d.entry?.id === entry.id));

      let next = 0,
        done = 0;

      const worker = async () => {
        while (next < pending.length) {
          const entry = pending[next++];

          try {
            const loaded = await library.read(entry.id);

            if (current !== generation.current) return;
            setState((previous) =>
              previous.documents.some((d) => d.entry?.id === entry.id)
                ? previous
                : { ...previous, documents: [...previous.documents, savedDocument(loaded)] },
            );
          } catch (error) {
            failed.push({ entry, message: describeError(error, "This document couldn’t be added. Try again.") });
          }

          onProgress?.(++done, pending.length);
        }
      };

      await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));

      return { failed };
    },
    // Removes the document and its results at once. Resolves to an undo function, or null when nothing was removed.
    async removeDocument(key) {
      const current = stateRef.current,
        index = current.documents.findIndex((d) => d.key === key),
        generationAtStart = generation.current,
        modeAtStart = current.mode;

      if (index < 0 || runs.anyBusy(key)) return null;

      const removedDocument = current.documents[index],
        removedPairs = { ...current.pairs[key] };

      const details = await snapshotDetails(Object.values(removedPairs));

      // Results can change while the details load; leave the document alone if anything moved.
      if (generation.current !== generationAtStart || runs.anyBusy(key)) return null;

      if (!stateRef.current.documents.some((d) => d.key === key)) return null;

      dropPairs(stateRef.current, (docKey) => docKey !== key);
      setState((previous) => {
        const pairs = { ...previous.pairs };
        delete pairs[key];

        return { ...previous, pairs, documents: previous.documents.filter((d) => d.key !== key) };
      });

      return () => {
        // Undo does nothing once the evaluation was cleared or its mode changed since the removal.
        if (generation.current !== generationAtStart || stateRef.current.mode !== modeAtStart) return;

        restoreDetails(details);
        setState((previous) => {
          if (previous.documents.some((d) => d.key === key)) return previous;

          // Candidates removed since then took their pairs with them, so only current candidates come back.
          const candidateIds = new Set(previous.candidates.map((c) => c.id));

          const restoredPairs = Object.fromEntries(
            Object.entries(removedPairs).filter(([candidateId]) => candidateIds.has(candidateId)),
          );

          return {
            ...previous,
            documents: insertAt(previous.documents, index, removedDocument),
            pairs: Object.keys(restoredPairs).length ? { ...previous.pairs, [key]: restoredPairs } : previous.pairs,
          };
        });
      };
    },
    setReference(docKey, identity, value, definition) {
      updateDocument(docKey, (d) => ({
        reference: {
          references: { ...d.reference.references, [identity]: value },
          definitions: { ...d.reference.definitions, [identity]: definition },
        },
      }));
    },
    removeReference(docKey, identity) {
      updateDocument(docKey, (d) => {
        const references = { ...d.reference.references },
          definitions = { ...d.reference.definitions };

        delete references[identity];
        delete definitions[identity];

        return { reference: { references, definitions } };
      });
    },
    // Replaces a saved answer of an older field type with one reviewed for the current type.
    reviewReference(docKey, fromIdentity, identity, value, definition) {
      updateDocument(docKey, (d) => {
        const references = { ...d.reference.references },
          definitions = { ...d.reference.definitions };

        if (fromIdentity !== identity) {
          delete references[fromIdentity];
          delete definitions[fromIdentity];
        }

        return {
          reference: {
            references: { ...references, [identity]: value },
            definitions: { ...definitions, [identity]: definition },
          },
        };
      });
    },
    // Writes many accepted answers, across one or more documents, in one update of the working copies.
    // `changes` are { docKey, identity, from?, value, definition }; `from` is an answer saved for an earlier
    // field type that the new answer replaces. Returns an undo that puts back each answer still holding the
    // accepted value, so undo never overwrites newer work; null when there was nothing to write.
    acceptReferences(changes) {
      const documents = new Map(stateRef.current.documents.map((d) => [d.key, d]));
      const applied = changes.filter((change) => documents.has(change.docKey));

      if (!applied.length) return null;

      const entry = (set, identity) => ({
        reference: set.references[identity],
        definition: set.definitions[identity],
        present: identity in set.references,
      });

      const previous = applied.map((change) => {
        const set = documents.get(change.docKey).reference;

        return { change, own: entry(set, change.identity), from: change.from ? entry(set, change.from) : null };
      });

      const write = (update) =>
        setState((prior) => ({
          ...prior,
          documents: prior.documents.map((d) => {
            const mine = previous.filter(({ change }) => change.docKey === d.key);

            if (!mine.length) return d;

            const references = { ...d.reference.references },
              definitions = { ...d.reference.definitions };

            for (const item of mine) update(item, references, definitions);

            return { ...d, reference: { references, definitions } };
          }),
        }));

      const restore = (references, definitions, identity, saved) => {
        if (saved.present) {
          references[identity] = saved.reference;
          definitions[identity] = saved.definition;
        } else {
          delete references[identity];
          delete definitions[identity];
        }
      };

      write(({ change }, references, definitions) => {
        if (change.from && change.from !== change.identity) {
          delete references[change.from];
          delete definitions[change.from];
        }

        references[change.identity] = change.value;
        definitions[change.identity] = change.definition;
      });

      return () =>
        write(({ change, own, from }, references, definitions) => {
          if (
            JSON.stringify(references[change.identity]) !== JSON.stringify(change.value) ||
            JSON.stringify(definitions[change.identity]) !== JSON.stringify(change.definition)
          )
            return;

          restore(references, definitions, change.identity, own);

          if (from && change.from !== change.identity && !(change.from in references))
            restore(references, definitions, change.from, from);
        });
    },
    // Links a renamed Template field to one of this document's saved answers of the same type, or unlinks it.
    // Links are temporary comparison settings: they are never saved with the answer set.
    linkField(docKey, fieldIdentityValue, savedIdentity) {
      const document = stateRef.current.documents.find((d) => d.key === docKey);

      if (!document) return;
      const definition = savedIdentity && document.reference.definitions[savedIdentity];

      if (
        savedIdentity &&
        (!definition ||
          !document.reference.references[savedIdentity]?.verified ||
          fieldIdentityValue.slice(fieldIdentityValue.lastIndexOf(":") + 1) !== definition.data_type)
      )
        return;
      updateDocument(docKey, (d) => {
        const links = { ...d.links };

        if (savedIdentity) links[fieldIdentityValue] = savedIdentity;
        else delete links[fieldIdentityValue];

        return { links };
      });
    },
    // Returns an undo for the discard, or null when there was nothing to discard.
    discardChanges(docKey) {
      const document = stateRef.current.documents.find((d) => d.key === docKey);

      if (!document?.base) return null;

      const previous = structuredClone(document.reference),
        base = document.base;

      updateDocument(docKey, () => ({ reference: structuredClone(base) }));

      // Puts back each answer that still matches the discarded base. An answer edited since the discard
      // keeps the edit, so undo never overwrites newer work.
      return () =>
        updateDocument(docKey, (d) => {
          const references = { ...d.reference.references },
            definitions = { ...d.reference.definitions };

          for (const identity of new Set([...Object.keys(previous.references), ...Object.keys(previous.definitions)])) {
            const unchanged =
              JSON.stringify(references[identity]) === JSON.stringify(base.references[identity]) &&
              JSON.stringify(definitions[identity]) === JSON.stringify(base.definitions[identity]);

            if (!unchanged) continue;

            if (identity in previous.references) references[identity] = structuredClone(previous.references[identity]);
            else delete references[identity];

            if (identity in previous.definitions) definitions[identity] = structuredClone(previous.definitions[identity]);
            else delete definitions[identity];
          }

          return { reference: { references, definitions } };
        });
    },
    useSavedVersion: applyEntry,
    async loadLatest(docKey) {
      const document = stateRef.current.documents.find((d) => d.key === docKey),
        current = generation.current;

      if (!document?.entry) return;

      try {
        const loaded = await library.read(document.entry.id);

        if (current === generation.current) applyEntry(docKey, loaded);
      } catch (error) {
        if (current === generation.current && error.code === "document_not_found") entryDeleted(document.entry.id);
        throw error;
      }
    },
    // Explicit save. One operation id per save, reused on retry so a lost response can't duplicate the entry.
    async saveDocument(docKey, name, { fresh = false } = {}) {
      const document = stateRef.current.documents.find((d) => d.key === docKey),
        current = generation.current;

      if (!document || document.kind !== "upload" || document.save === "saving") return false;
      const operationId = (!fresh && document.saveOperationId) || id();
      patchDocument(docKey, { save: "saving", saveOperationId: operationId, saveError: "", saveConflict: false });

      try {
        const saved = await library.save({ file: document.file, name, reference: document.reference, operationId });

        if (current !== generation.current) return false;
        patchDocument(docKey, {
          kind: "saved",
          entry: saved.document,
          name: saved.document.name,
          loadedRevision: saved.document.revision,
          base: parseReferenceSet(saved.reference),
          save: "saved",
          saveOperationId: undefined,
          saveError: "",
        });
        setState((previous) => ({ ...previous, libraryVersion: previous.libraryVersion + 1 }));

        return true;
      } catch (error) {
        if (current !== generation.current) return false;

        if (error.code === "save_unavailable")
          setState((previous) => ({
            ...previous,
            library: { save_available: false, reason: error.body?.error?.reason ?? error.body?.reason ?? null },
          }));
        patchDocument(docKey, {
          save: "failed",
          saveConflict: !!SAVE_FAILURES[error.code],
          saveError:
            SAVE_FAILURES[error.code] ||
            (error.code === "save_unavailable"
              ? "Saving to the library isn’t available right now."
              : "Couldn’t save. Nothing was added to the library; your document and answers are still in this tab. Try again."),
        });

        return false;
      }
    },
    // Conditional update of the shared set. A stale revision returns the current saved set for review.
    async updateSaved(docKey, expectedRevision) {
      const document = stateRef.current.documents.find((d) => d.key === docKey),
        current = generation.current;

      if (!document?.entry) return { error: "This document isn’t saved in the library." };

      try {
        const updated = await library.update(document.entry.id, {
          expectedRevision: expectedRevision ?? document.loadedRevision,
          reference: document.reference,
        });

        if (current !== generation.current) return {};
        patchDocument(docKey, {
          entry: updated.document,
          loadedRevision: updated.document.revision,
          newerRevision: undefined,
          base: parseReferenceSet(updated.reference),
        });

        return { ok: true };
      } catch (error) {
        if (current !== generation.current) return {};

        if (error.code === "revision_conflict" && error.body?.current) {
          patchDocument(docKey, { newerRevision: error.body.current.document.revision });

          return { conflict: error.body.current };
        }

        if (error.code === "document_not_found") entryDeleted(document.entry.id);

        return { error: describeError(error, "The saved answers couldn’t be updated. Try again.") };
      }
    },
    // A rename never touches answers, so a working copy loaded at the renamed revision stays current.
    entryChanged(document, expectedRevision) {
      setState((previous) => ({
        ...previous,
        libraryVersion: previous.libraryVersion + 1,
        documents: previous.documents.map((current) => {
          if (current.entry?.id !== document.id) return current;
          const next = { ...current, entry: document, name: document.name };

          if (current.loadedRevision === expectedRevision) next.loadedRevision = document.revision;

          return next;
        }),
      }));
    },
    entryDeleted,
    revalidateLibrary() {
      setState((previous) => ({ ...previous, libraryVersion: previous.libraryVersion + 1 }));
    },
    // Live library changes are only a freshness hint; a working copy is never replaced automatically.
    documentChanged(event) {
      if (!event?.document_id) return;

      if (event.deleted) {
        if (stateRef.current.documents.some((d) => d.entry?.id === event.document_id)) entryDeleted(event.document_id);
        else patch({ libraryVersion: stateRef.current.libraryVersion + 1 });

        return;
      }

      setState((previous) => ({
        ...previous,
        libraryVersion: previous.libraryVersion + 1,
        documents: previous.documents.map((d) =>
          d.entry?.id === event.document_id && Number(event.revision) > (d.loadedRevision ?? 0)
            ? { ...d, newerRevision: Number(event.revision) }
            : d,
        ),
      }));
    },
    async retrySource(docKey) {
      const document = stateRef.current.documents.find((d) => d.key === docKey),
        current = generation.current;

      if (!document?.entry) return;

      try {
        await library.checkSource(document.entry.id);

        if (current === generation.current) patchDocument(docKey, { availability: "ok" });
      } catch (error) {
        if (current === generation.current && SOURCE_FAILURES[error.code])
          patchDocument(docKey, { availability: SOURCE_FAILURES[error.code][0] });
        throw error;
      }
    },
  };
}
