# Extraction jobs API

## Submit a document

```http
POST /v1/extract
Authorization: Bearer <workspace_api_key>
```

Send a multipart `document` along with either `template_id` or a non-empty `template_tags` array. For PDFs, you can also pass `pages` to pick specific original page numbers. See the [submission contract](overview.md#document-submission) for validation rules and when a upload creates a job vs. a packet.

## Poll for results and handle holds

Follow the `Location` header returned in the `202 Accepted` response:

- **Jobs** poll `GET /v1/jobs/{job_id}` and return extracted `results` once `completed`.
- **Packets** (multi-page PDFs submitted with Smart splitting enabled) poll `GET /v1/packets/{packet_id}` and return child job summaries. Fetch each child's `GET /v1/jobs/{job_id}` for its actual extracted fields. Even if a packet fails overall, individual children may still be running or completed — track each child independently.
- **All-blank PDFs** (with blank exclusion enabled) finish as `completed` with `outcome: "no_documents"` and no children.
- **Accepted 1-document splits** from multi-page PDFs stay packets in the API, even though the browser displays them like ordinary documents.

If Smart splitting or automatic template selection still can't decide after its initial pass and up to two targeted reassessments, the item pauses as `awaiting_review` (packet) or `awaiting_template` (job). Stop polling, have a Workspace member [resolve it in the browser](../usage/document-extraction.md#progress-and-review), and then resume polling with the same IDs — no re-upload needed.

Use `GET /v1/jobs` to list extraction jobs (including packet children), `GET /v1/packets` to list packets, `GET|HEAD /v1/jobs/{job_id}/source` for a job's source (only its assigned pages for packet children), and `GET|HEAD /v1/packets/{packet_id}/source` for the full uploaded PDF. Deleting a child leaves the packet original intact; `DELETE /v1/packets/{packet_id}` removes the whole group.

See the [quickstart](overview.md#quickstart-document-to-structured-data), [packet request-chain example](overview.md#follow-the-packet-and-child-request-chain), and [full jobs reference](overview.md#jobs-and-results).

## Model costs

Job and packet responses include a `costs` object (`currency: "USD"`) broken down into `total`, `split`, `auto_template`, and `extraction`. Each entry has `amount`, `complete`, `reported_calls`, and `unreported_calls`:

- `amount` is the known subtotal, `0` when no calls ran, or `null` if calls ran without reporting a cost.
- `complete: false` flags missing call costs (and doesn't imply the job is still running; in-progress jobs report costs accrued so far).
- Cost capture reads `usage.cost`, `cost_breakdown.total_cost`, or the `x-litellm-response-cost` response header (in that order) when reported in USD. Token counts alone are never converted into estimates, and interrupted calls remain unknown.
- Child jobs include `split_allocation` (`document_pages` / `packet_pages`) showing their proportional share of the packet's split cost. Packet costs also expose `excluded_pages_cost` (already included in `split`, not extra) and keep the cost of deleted children. Job ETags update whenever costs change.
