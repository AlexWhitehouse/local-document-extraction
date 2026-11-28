export function requestTemplateAssistance(request, payload, { sample, signal }) {
  const body = new FormData();
  body.append("payload", JSON.stringify(payload));

  if (sample) body.append("document", sample);

  return request("/templates/assist", { method: "POST", body, signal });
}

export function readTemplateAssistantProposal(answer, base) {
  if (!answer || JSON.stringify(answer.base) !== JSON.stringify(base)) return null;

  return {
    output: { explanation: answer.explanation, observations: answer.observations, groups: answer.groups },
    evidence: answer.evidence,
  };
}

export function requestTemplateAssistantSuggestions(request, payload, signal) {
  return request("/templates/assist/suggestions", {
    method: "POST",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function getTemplateAssistantEvidence(request, jobId, signal) {
  return request(`/templates/assist/evidence/${encodeURIComponent(jobId)}`, { method: "GET", signal });
}
