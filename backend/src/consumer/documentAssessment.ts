import {
  type ModelRequest,
  type ModelContentPart,
  buildModelResponseFormat,
  ExtractionCancelledError,
  getExtractionModelName,
  readRunResultContent,
  runViaModelGateway,
  withPreparedModelSource,
  withPreparedModelSourceFactory,
  type ModelGatewayConfiguration,
} from "./modelGateway";
import {
  candidateMetadata,
  classificationSchema,
  CLASSIFICATION_RULES,
  DOCUMENT_ASSESSMENT_LIMITS,
  DocumentAssessmentLimitError,
  DocumentAssessmentValidationError,
  evidence,
  explanation,
  feedback,
  keys,
  record,
  splitSchema,
  SPLIT_RULES,
  validateDocumentClassification,
  validateSplitPlan,
  type AssessmentCandidate,
  type AssessmentFeedback,
  type DocumentClassification,
  type DocumentSplitAssessment,
} from "./documentAssessmentContract";
import { parseJson, type JsonValue, type JsonObject } from "../../../shared/json";
import {
  withPdfOperationCapacity,
  materializePdfPages,
  PDF_PAGE_OPERATION_LIMITS,
  validatePdfPageSelection,
  verifyPdfBlankPages,
} from "../lib/pdfPageOperations";

type AssessmentSource = Blob | { size: number; prepare: () => Promise<Blob> };

async function assessmentCall(
  configuration: ModelGatewayConfiguration,
  source: AssessmentSource,
  mimeType: string,
  rules: string,
  context: JsonValue | undefined,
  schema: JsonObject,
  name: string,
  signal: AbortSignal,
): Promise<JsonValue> {
  const contextText = JSON.stringify(context);
  signal.throwIfAborted();

  const assess = async (parts: ModelContentPart[], onPrepared: (characters: number) => void) => {
    const model = getExtractionModelName(configuration);

    const request: ModelRequest = {
      model,
      messages: [
        { role: "system", content: `${rules}\nOutput contract:\n${JSON.stringify(schema)}` },
        { role: "user", content: [{ type: "text", text: contextText }, ...parts] },
      ],
    };

    if (configuration.supports_structured_output)
      request.response_format = buildModelResponseFormat(model, name, schema);
    const body = JSON.stringify(request);
    onPrepared(body.length + DOCUMENT_ASSESSMENT_LIMITS.outputBytes);
    const response = await runViaModelGateway(configuration, body, signal, DOCUMENT_ASSESSMENT_LIMITS.outputBytes * 3);

    if (signal.aborted) throw new ExtractionCancelledError("Document assessment cancelled");
    const content = readRunResultContent(response);

    if (Buffer.byteLength(content) > DOCUMENT_ASSESSMENT_LIMITS.outputBytes)
      throw new DocumentAssessmentValidationError("Assessment exceeds the response limit");

    try {
      return parseJson(content);
    } catch {
      throw new DocumentAssessmentValidationError("Assessment must be valid JSON without markdown fences");
    }
  };

  const contextSize = contextText.length + DOCUMENT_ASSESSMENT_LIMITS.outputBytes;

  return source instanceof Blob
    ? withPreparedModelSource(configuration, source, mimeType, signal, assess, contextSize)
    : withPreparedModelSourceFactory(configuration, source.size, mimeType, signal, source.prepare, assess, contextSize);
}

/** One decision round. The durable caller, not this function, owns reassessment/retry budgets. */
export async function classifyDocument(
  configuration: ModelGatewayConfiguration,
  input: { source: Blob; mimeType: string; candidates: AssessmentCandidate[]; previous?: AssessmentFeedback },
  signal: AbortSignal,
): Promise<DocumentClassification> {
  const candidates = candidateMetadata(input.candidates);

  if (!candidates.length)
    return {
      status: "no_match",
      template_id: null,
      reason: "No eligible templates match the supplied tags",
      evidence: [],
    };
  const previous = feedback(input.previous);

  try {
    return validateDocumentClassification(
      await assessmentCall(
        configuration,
        input.source,
        input.mimeType,
        CLASSIFICATION_RULES,
        {
          candidates,
          previous,
          task: previous
            ? "Resolve the prior uncertainty using the attached source evidence"
            : "Choose the best fitting candidate for this document",
        },
        classificationSchema(candidates.map((candidate) => candidate.id)),
        "document_classification",
        signal,
      ),
      candidates,
    );
  } catch (error) {
    if (error instanceof DocumentAssessmentValidationError)
      return { status: "uncertain", template_id: null, reason: error.message, evidence: [] };
    throw error;
  }
}

/** Only selected pages are sent, with a physical-page mapping. Child routing happens afterward. */
export async function assessDocumentSplit(
  configuration: ModelGatewayConfiguration,
  input: { source: Blob; selectedPages: number[]; excludeBlankPages: boolean; previous?: AssessmentFeedback },
  signal: AbortSignal,
): Promise<DocumentSplitAssessment> {
  const selected = validatePdfPageSelection(input.selectedPages, PDF_PAGE_OPERATION_LIMITS.pages);

  if (selected.length > DOCUMENT_ASSESSMENT_LIMITS.pages)
    throw new DocumentAssessmentLimitError(
      "PDF selection exceeds the automatic split assessment page limit; select a smaller page range",
    );
  const previous = feedback(input.previous);

  const source: AssessmentSource = {
    size: PDF_PAGE_OPERATION_LIMITS.artifactBytes,
    prepare: async () =>
      new Blob(
        [
          Uint8Array.from(
            await withPdfOperationCapacity(() => materializePdfPages(input.source, selected, signal), signal),
          ),
        ],
        { type: "application/pdf" },
      ),
  };

  try {
    const result = record(
      await assessmentCall(
        configuration,
        source,
        "application/pdf",
        SPLIT_RULES,
        {
          pages: selected.map((page, index) => ({ attachment_page: index + 1, original_page: page })),
          excludeBlankPages: input.excludeBlankPages,
          previous,
        },
        splitSchema,
        "document_split",
        signal,
      ),
    );

    keys(result, ["status", "groups", "exclusions", "reason", "evidence"]);

    if (result.status !== "resolved" && result.status !== "uncertain")
      throw new DocumentAssessmentValidationError("Unknown split assessment status");
    const plan = validateSplitPlan(result.groups, result.exclusions, selected, input.excludeBlankPages);
    const reason = explanation(result.reason, "Split assessment reason");
    const observations = evidence(result.evidence);

    if (result.status === "resolved" && !observations.length)
      throw new DocumentAssessmentValidationError("A resolved split plan requires document evidence");

    if (plan.exclusions.length) {
      // Verify model-proposed exclusions against their original physical pages. Failure to
      // establish blankness is uncertainty, never permission to discard a page.
      const originalPages = plan.exclusions.map((exclusion) => exclusion.page);

      const blank = new Set(
        await withPdfOperationCapacity(() => verifyPdfBlankPages(input.source, originalPages, signal), signal),
      );

      if (originalPages.some((page) => !blank.has(page)))
        throw new DocumentAssessmentValidationError(
          "Proposed blank exclusions contain visible content, text, or annotations; retain those pages and reassess their placement",
        );
    }

    return { status: result.status, ...plan, reason, evidence: observations };
  } catch (error) {
    if (
      error instanceof DocumentAssessmentValidationError ||
      (error instanceof Error && "code" in error && error.code === "invalid_page_selection")
    )
      return { status: "uncertain", groups: [], exclusions: [], reason: error.message, evidence: [] };
    throw error;
  }
}
