import { useEffect, useRef, useState } from "react";
import { planAcceptAnswers } from "./acceptAnswers.js";

export function useAcceptAnswers({ evaluation, document, viewCandidates, shown, labelFor, notify }) {
  const { state } = evaluation;
  const [accepting, setAccepting] = useState(null);
  const lifetime = useRef(0);
  useEffect(() => {
    lifetime.current++;
    setAccepting(null);
  }, [state.id]);

  // Plans "Accept all answers" for the open document, or for every document with a result from the candidate.
  async function open(candidate, everyDocument) {
    const owner = lifetime.current;

    if (!everyDocument) {
      const plan = planAcceptAnswers({ document, candidate, candidates: viewCandidates, alignments: state.alignments });

      setAccepting({ candidate, everyDocument, plans: [{ document, plan }] });

      return;
    }

    const plans = [];

    for (const current of state.documents) {
      const pairs = state.pairs[current.key] || {};
      const pair = pairs[candidate.id];
      const record = shown(pair);

      if (!record || (record === pair.result && pair.detail === "unavailable")) continue;
      let detail;

      try {
        detail = await evaluation.readDetail(record.recordId);
      } catch {
        continue;
      }

      if (!detail) continue;
      const candidates = state.candidates.map((c) => ({ ...c, result: shown(pairs[c.id]) }));

      plans.push({
        document: current,
        plan: planAcceptAnswers({
          document: current,
          candidate: { ...candidate, result: { ...record, raw: detail.raw } },
          candidates,
          alignments: state.alignments,
        }),
      });
    }

    if (owner === lifetime.current) setAccepting({ candidate, everyDocument, plans });
  }

  function accept(changes) {
    const undo = evaluation.acceptReferences(changes);

    if (undo) {
      notify("evaluation.acceptAnswers", "success", {
        count: changes.length,
        targetName: labelFor(accepting.candidate),
        undo,
      });
    }
  }

  return {
    open,
    dialog: accepting && {
      candidateLabel: labelFor(accepting.candidate),
      plans: accepting.plans,
      everyDocument: accepting.everyDocument,
      onAccept: accept,
      onClose: () => setAccepting(null),
    },
  };
}
