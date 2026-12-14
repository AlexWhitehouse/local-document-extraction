# Document extraction

## Uploading files

1. Open **Documents** and click **Upload Document**.
2. Pick a template — or choose **Automatic — select by tags** and pick one or more tags.
3. Add one or more PDF, PNG, JPEG, or WebP files.

Each file is submitted as its own job (or packet). The upload modal shows your installation's file-size limit.

When you use **Automatic — select by tags**, any template matching **at least one** of your selected tags becomes a candidate. The model chooses using template names and descriptions only (not individual field definitions), so clear descriptions help a lot. Picking an explicit template always takes priority and applies to every document found in the file.

Uploads inherit your Workspace's document processing settings. Browser uploads always include every page; API clients can pass a PDF `pages` array to restrict pages. Individual uploads can't override Smart splitting or blank-page exclusion.

## Smart splitting

Workspace owners and admins can turn on **Smart splitting** (and optionally **Exclude blank pages**) under **Workspaces → Document processing**. Both default to off.

With Smart splitting enabled, the app inspects multi-page PDFs for document boundaries and creates a separate extraction job for each logical document (which can span multiple pages). Images always stay single documents, and 1-page PDF uploads skip splitting and blank-page checks.

A few helpful details:

- **Blank pages:** Requires Smart splitting. Every excluded page is independently verified as blank, and its original page number and exclusion reason stay visible. Non-blank cover pages are kept.
- **How results look:** A 1-page PDF or a PDF that cleanly resolves to one logical document opens directly like a normal document. Multi-document PDFs (and PDFs awaiting manual boundary review) open in a **packet overview** with per-child tabs, progress, and page groups. Deleting children never turns a multi-document packet back into a single-document view.
- **Templates with splitting:** An explicit template pins the same version to every split document. Tag-based selection classifies each child document on its own.

## Progress and review

Extraction runs in the background and updates live in the browser. Each logical document moves through these states:

| State | What it means |
| --- | --- |
| `queued` | Waiting for classification or extraction (temporary errors can return a job here for retry). |
| `processing` | The model is extracting fields. |
| `awaiting_template` | Automatic selection couldn't pick a template confidently. Pick one in the browser to continue. |
| `completed` | Done — results are saved. |
| `failed` | Processing failed; open the job to see the error code and message. |

For both splitting and auto-selection, the app runs one initial pass and up to two targeted reassessments. If it still can't be sure, it pauses the item for human review instead of guessing. You never need to re-upload the file — the app holds onto the source until you resolve it.

### Picking a template (`awaiting_template`)

Open the held document in **Documents**, pick any usable template under **Template for this document** (even one outside the original tags), and click **Use template and continue**. That pins the template's current version and resumes extraction.

### Confirming split boundaries (`Review needed`)

1. Open the held packet and look through the page previews.
2. Assign each page to one document group, or exclude it with a reason (you can also exclude non-blank pages like covers here). Groups can include non-adjacent pages and preserve original page order.
3. Click **Confirm plan and extract**.

If someone else updated the plan while you had it open, reload before confirming. Confirmed plans are locked in and won't duplicate children if clicked again.

If **Exclude blank pages** is on and every selected page is independently verified as blank, the packet finishes as **No documents to extract** with no child jobs.

## Results, originals, and deletion

Open any completed document to inspect extracted fields, confidence scores, and evidence snippets. When the original file is kept, click **Side by side** to view it next to the results, or **Download** to save it.

- **Model costs:** Completed documents show total model cost beside average confidence; completed packets show total cost beside the excluded-page count. Hover, focus, or tap the amount to break it down into **Smart split**, **Auto template**, and **Extraction** (in USD, as reported by your gateway, including retries). A `+` means some calls didn't report a cost; **Unavailable** means no cost was reported. Packet split cost is shared across child documents by page count (`split cost × document pages ÷ selected packet pages`), and deleting a child doesn't erase its cost from the packet total.
- **Originals:** A child document's download contains only its assigned pages; the packet's download contains the full uploaded PDF (including excluded pages). Whether completed originals stick around depends on your installation and Workspace retention settings (`docs/configuration.md` in the repository). Without retention, successful working files are removed right away, failed files stay for 7 days by default, and held files stay until resolved. Extracted results always remain until you delete the document.
- **Deleting:** Deleting one child keeps its siblings and the packet original. Deleting a packet removes the whole group. Deleting a single-document split removes its hidden parent packet and original too.

For API integrations, follow the `Location` header returned by `POST /v1/extract`, poll packets for children, and fetch each child job's results. Held items still need a signed-in user to resolve them in **Documents** before polling finishes. See the [packet request-chain example](../api/overview.md#follow-the-packet-and-child-request-chain).

## Export results

For **Excel**, select completed documents in **Documents** and click **Export** in the toolbar. The workbook (`.xlsx`) includes a row for each selected document. A packet's children have their own rows, with no extra row for the packet itself.

For **CSV or JSON**, open the command palette with **Ctrl+K** (**⌘K** on Mac). Type `export`, choose **Export documents…**, then pick the format and check the document count before you confirm. The palette uses its own search, so your selection in **Documents** doesn't carry over.

To narrow the results, enter a request like `Export completed documents as CSV` in the palette. You can export up to 500 matches at a time.
