import { describeError } from "../../lib/describeError";
import { validateTemplateJsonPayload } from "../templates/templateFields.js";
import { documentRunnable, markUnavailable, pairBusy, resultCacheError, SOURCE_FAILURES } from "./evaluationRunState.js";

const emptyStaging = () => ({ queue: [], open: 0, paused: false });

export function createEvaluationRunCoordinator({ readState, updateState, request, deleteRetiredAction }) {
  // Reservations are synchronous so two Run clicks can't race a render.
  const owners = new Map();
  const requests = new Set();
  const liveActions = new Set();
  let staging = emptyStaging();

  const abortRequests = () => {
    for (const controller of requests) controller.abort();
  };

  const retire = () => {
    // Pending action IDs are released as soon as they arrive, using the Workspace that created them.
    for (const action of liveActions)
      action.ready.then((id) => id && deleteRetiredAction(action.workspaceId, id)).catch(() => {});

    liveActions.clear();
    abortRequests();
    requests.clear();
    owners.clear();
    staging = emptyStaging();
  };

  const patch = (update) => updateState((previous) => ({ ...previous, ...update }));

  const patchDocument = (key, update) =>
    updateState((previous) => ({
      ...previous,
      documents: previous.documents.map((document) => (document.key === key ? { ...document, ...update } : document)),
    }));

  const pause = (error) => {
    staging.paused = true;
    patch({ cacheError: resultCacheError(error) });
  };

  // Applies an update to pairs still owned by one staged operation, so late or foreign events are ignored.
  const updatePairs = (docKey, owner, update, only) =>
    updateState((previous) => {
      const pairs = previous.pairs[docKey];

      if (!pairs) return previous;
      let changed = false;

      const next = Object.fromEntries(
        Object.entries(pairs).map(([candidateId, pair]) => {
          if (pair.owner !== owner || (only && !only.includes(candidateId))) return [candidateId, pair];
          changed = true;

          return [candidateId, { ...pair, ...update(pair, candidateId) }];
        }),
      );

      return changed ? { ...previous, pairs: { ...previous.pairs, [docKey]: next } } : previous;
    });

  const release = (docKey, candidateId, owner) => {
    const key = `${docKey}|${candidateId}`;

    if (owners.get(key) === owner) owners.delete(key);
  };

  const createAction = async (evaluationId, revision) => {
    try {
      return (
        await (
          await request("/evaluations/actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ evaluation_id: evaluationId, revision }),
          })
        ).json()
      ).action_id;
    } catch (error) {
      if (error.code === "not_found") return null;
      throw error;
    }
  };

  const settleAction = (action) => {
    if (--action.remaining > 0) return;
    liveActions.delete(action);

    if (!action.id) return;
    request(`/evaluations/actions/${encodeURIComponent(action.id)}`, { method: "DELETE" }).catch(() => {});
  };

  const pump = () => {
    const work = staging;

    while (
      !work.paused &&
      work.queue.length &&
      work.open < Math.max(1, readState().setup?.staging?.document_concurrency || 1)
    ) {
      const operation = work.queue[0];
      const { cache, isCurrent } = operation;

      // Pending encrypted writes are bounded in bytes; wait for them before opening more documents.
      if (!cache.hasCapacity()) {
        cache.drained().then(() => {
          if (isCurrent()) pump();
        });

        return;
      }

      work.queue.shift();

      if (!isCurrent()) continue;
      work.open++;
      runOperation(operation).finally(() => {
        if (!isCurrent()) return;
        work.open--;
        settleAction(operation.action);
        pump();
      });
    }
  };

  const acceptResult = (operation, snapshot, event) => {
    const { raw, values, fields, ...meta } = event.result || {};

    const docKey = operation.document.key,
      recordId = crypto.randomUUID(),
      { cache, isCurrent } = operation;

    const result = {
      ...meta,
      fields: fields || snapshot.fields,
      recordId,
      submissionId: event.submissionId,
      revision: event.revision,
      templateName: snapshot.templateName,
      source: snapshot.source,
    };

    const detail = { raw: raw || [], values: values || null };
    const superseded = readState().pairs[docKey]?.[snapshot.id]?.previous?.recordId;
    updateState((previous) => {
      const pair = previous.pairs[docKey]?.[snapshot.id];

      if (!pair || pair.owner !== operation.owner) return previous;

      // A successful current attempt replaces the previous result: current plus one previous at most.
      return {
        ...previous,
        pairs: {
          ...previous.pairs,
          [docKey]: {
            ...previous.pairs[docKey],
            [snapshot.id]: {
              ...pair,
              status: "success",
              attempt: event.attempt,
              message: "",
              result,
              previous: null,
              detail: "pending",
              cleanup: "unconfirmed",
            },
          },
        },
      };
    });

    if (superseded) cache.remove(superseded);
    cache
      .put(recordId, detail)
      .then(() => {
        if (isCurrent())
          updateState((previous) => {
            const pair = previous.pairs[docKey]?.[snapshot.id];

            return pair?.result?.recordId === recordId
              ? {
                  ...previous,
                  pairs: {
                    ...previous.pairs,
                    [docKey]: { ...previous.pairs[docKey], [snapshot.id]: { ...pair, detail: "retained" } },
                  },
                }
              : previous;
          });
      })
      .catch((error) => {
        if (isCurrent() && error.code !== "invalidated") {
          updateState((previous) => markUnavailable(previous, docKey, snapshot.id, recordId, error));
          pause(error);
        }
      });
  };

  const send = async (operation, submissionId, actionId, signal) => {
    const { document, candidates, evaluation } = operation;

    const body = {
      id: submissionId,
      evaluationId: evaluation.id,
      revision: evaluation.revision,
      mode: evaluation.mode,
      document_instance_id: document.key,
      candidates: candidates.map(({ id: candidateId, revision, model, pdf, structured, fields }) => ({
        id: candidateId,
        revision,
        model,
        pdf,
        structured,
        fields,
      })),
    };

    if (actionId) body.action_id = actionId;

    const headers = { "x-evaluation-submission": submissionId };

    if (document.kind === "saved")
      return request("/evaluations/run", {
        method: "POST",
        signal,
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ ...body, document: { kind: "saved", id: document.entryId } }),
      });
    const form = new FormData();
    form.append("document", document.file);
    form.append("evaluation", JSON.stringify(body));

    return request("/evaluations/run", { method: "POST", signal, headers, body: form });
  };

  const runOperation = async (operation) => {
    const { document, candidates, owner, action, isCurrent } = operation;
    const docKey = document.key;

    const apply = (update, only) => {
      if (isCurrent()) updatePairs(docKey, owner, update, only);
    };

    const controller = new AbortController();
    requests.add(controller);
    let submissionId = crypto.randomUUID();

    try {
      let actionId = await action.ready;

      if (!isCurrent()) return;
      apply(() => ({ status: "submitting", submissionId }));
      let response;

      for (let attempt = 0; ; attempt++) {
        try {
          response = await send(operation, submissionId, actionId, controller.signal);
          break;
        } catch (error) {
          // A released or restarted action is replaced once; the new action captures current configuration.
          if (error.code !== "action_expired" || attempt > 0 || !isCurrent()) throw error;

          if (action.id === actionId) {
            action.ready = createAction(operation.evaluation.id, operation.evaluation.revision).then((next) => {
              action.id = next;

              return next;
            });
          }

          actionId = await action.ready;
          submissionId = crypto.randomUUID();
          apply(() => ({ submissionId }));
        }
      }

      const reader = response.body.getReader(),
        decoder = new TextDecoder();

      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();

        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        if (buffer.length > 5 * 1024 * 1024) throw new Error("This result is too large to show.");
        let newline;

        while ((newline = buffer.indexOf("\n")) >= 0) {
          const event = JSON.parse(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);

          if (
            event.submissionId !== submissionId ||
            !isCurrent() ||
            (event.document_instance_id && event.document_instance_id !== docKey)
          )
            continue;

          if (event.type === "cleanup")
            updateState((previous) => {
              const pairs = previous.pairs[docKey];

              if (!pairs) return previous;

              return {
                ...previous,
                pairs: {
                  ...previous.pairs,
                  [docKey]: Object.fromEntries(
                    Object.entries(pairs).map(([key, pair]) => [
                      key,
                      pair.result?.submissionId === submissionId ? { ...pair, cleanup: event.status } : pair,
                    ]),
                  ),
                },
              };
            });
          else if (event.type === "interrupted")
            apply((pair) => (pairBusy(pair) ? { status: "interrupted", message: event.message } : {}));
          else {
            const snapshot =
              event.candidateId && candidates.find((c) => c.id === event.candidateId && c.revision === event.revision);

            if (!snapshot || !["queued", "running", "retrying", "success", "failure"].includes(event.type)) continue;

            if (event.type === "success") acceptResult(operation, snapshot, event);
            else
              apply(
                () => ({ status: event.type, attempt: event.attempt, message: event.message || "" }),
                [snapshot.id],
              );

            if (event.type === "failure" && event.code === "document_deleted")
              patchDocument(docKey, { availability: "deleted" });

            if (["success", "failure"].includes(event.type)) release(docKey, snapshot.id, owner);
          }
        }
      }
    } catch (error) {
      if (isCurrent()) {
        const source = SOURCE_FAILURES[error.code];

        if (source) {
          patchDocument(docKey, { availability: source[0] });
          apply((pair) => (pairBusy(pair) ? { status: "failure", message: source[1] } : {}));
        } else {
          if (error.code === "configuration_changed") patch({
            stale: true,
            error: describeError(error, "Settings changed while this ran. Run again to use the current settings."),
          });
          apply((pair) =>
            pairBusy(pair)
              ? { status: "interrupted", message: describeError(error, "Connection lost. Run it again.") }
              : {},
          );
        }
      }
    } finally {
      if (isCurrent()) {
        apply((pair) =>
          pairBusy(pair)
            ? { status: "interrupted", message: "Connection ended before this run finished. Run it again." }
            : {},
        );

        for (const candidate of candidates) release(docKey, candidate.id, owner);
      }

      requests.delete(controller);
    }
  };

  // One Run click is one action: its targets, candidate snapshots and configuration are fixed now.
  const run = (candidateIds, docKeys, { cache, isCurrent, workspaceId }) => {
    const before = readState();

    if (before.stale || !before.setup?.configured) return;

    const snapshot = (c) => ({
      id: c.id,
      revision: c.revision,
      model: c.model,
      pdf: c.pdf,
      structured: c.structured,
      fields: validateTemplateJsonPayload(c.template).fields,
      templateName: c.template.name,
      source: c.template.source,
    });

    const candidates = before.candidates.filter((c) => candidateIds.includes(c.id) && c.model.trim());
    const operations = [];

    for (const document of before.documents) {
      if ((docKeys && !docKeys.includes(document.key)) || !documentRunnable(document)) continue;

      const idle = candidates.filter(
        (c) => !owners.has(`${document.key}|${c.id}`) && !pairBusy(before.pairs[document.key]?.[c.id]),
      );

      if (idle.length)
        operations.push({
          owner: crypto.randomUUID(),
          cache,
          isCurrent,
          evaluation: { id: before.id, revision: before.setup.revision, mode: before.mode },
          document: { key: document.key, kind: document.kind, file: document.file, entryId: document.entry?.id },
          candidates: idle.map(snapshot),
        });
    }

    if (!operations.length) return;

    for (const operation of operations)
      for (const c of operation.candidates) owners.set(`${operation.document.key}|${c.id}`, operation.owner);

    // The last successful output stays visible as Previous result while the new attempt runs.
    const staged = (pair) =>
      pair?.result ? (pair.detail !== "unavailable" ? pair.result : null) : pair?.previous || null;

    for (const { document, candidates: targets } of operations)
      for (const c of targets) {
        const pair = before.pairs[document.key]?.[c.id];

        for (const record of [pair?.result, pair?.previous])
          if (record && record !== staged(pair)) cache.remove(record.recordId);
      }

    updateState((previous) => {
      const pairs = { ...previous.pairs };

      for (const { document, candidates: targets, owner } of operations) {
        pairs[document.key] = { ...pairs[document.key] };

        for (const c of targets) {
          const pair = pairs[document.key][c.id];
          pairs[document.key][c.id] = {
            status: "staged",
            attempt: 0,
            message: "",
            owner,
            submissionId: null,
            result: null,
            previous: staged(pair),
            detail: null,
            cleanup: pair?.cleanup,
          };
        }
      }

      return { ...previous, error: "", pairs };
    });
    const action = { id: null, remaining: operations.length, workspaceId };
    action.ready = createAction(before.id, before.setup.revision).then((actionId) => {
      action.id = actionId;

      return actionId;
    });
    action.ready.catch(() => {});
    liveActions.add(action);

    for (const operation of operations) {
      operation.action = action;
      staging.queue.push(operation);
    }

    pump();
  };

  const anyBusy = (docKey, candidateId) =>
    Object.entries(readState().pairs).some(
      ([key, byCandidate]) =>
        (!docKey || key === docKey) &&
        Object.entries(byCandidate).some(([cid, pair]) => (!candidateId || cid === candidateId) && pairBusy(pair)),
    );

  const stopStaged = (docKeys, message) => {
    const work = staging;
    const stopped = work.queue.filter((operation) => docKeys.includes(operation.document.key));
    work.queue = work.queue.filter((operation) => !docKeys.includes(operation.document.key));

    for (const operation of stopped) {
      updatePairs(operation.document.key, operation.owner, (pair) =>
        pairBusy(pair) ? { status: "failure", message } : {},
      );

      for (const c of operation.candidates) release(operation.document.key, c.id, operation.owner);
      settleAction(operation.action);
    }
  };

  const resume = () => {
    staging.paused = false;
    patch({ cacheError: null });
    pump();
  };

  return { run, retire, abortRequests, anyBusy, stopStaged, pause, resume };
}
