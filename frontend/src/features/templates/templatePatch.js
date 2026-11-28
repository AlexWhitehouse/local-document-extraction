import { normalizeTemplateTags } from "../../../../shared/templateTags.ts";
import { validateTemplateJsonPayload } from "./templateFields.js";

// Compare validated payloads. Omitting unchanged fields preserves the version,
// and omitting unchanged tags preserves concurrent workspace tag edits.
export function diffTemplatePayload(saved, payload) {
  return Object.fromEntries(
    Object.entries(payload).filter(([key, value]) => JSON.stringify(saved[key]) !== JSON.stringify(value)),
  );
}

// Assistant drafts edit the name, description and fields. Use the saved tags
// on both sides so the patch leaves tag assignments alone.
export function buildTemplateAssistantPatch(template, draft) {
  const tags = normalizeTemplateTags(template.tags ?? []);
  const payload = validateTemplateJsonPayload({ ...draft, tags });
  const saved = validateTemplateJsonPayload({ ...template, tags });

  return diffTemplatePayload(saved, payload);
}
