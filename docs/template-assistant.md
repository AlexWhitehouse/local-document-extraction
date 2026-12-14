# Template assistant

Open any draft on **Templates** and click **Assistant** to get help refining your schema and field instructions.

You can ask a question (*"why is Total often empty?"*), ask for an edit (*"add VAT rate to each line item"*), or leave the box blank and click **Review draft** to let the assistant spot issues from the draft and any attached evidence.

Questions get answers (and only propose edits when a change would actually help). Proposed edits are always opt-in — nothing changes until you choose which groups to apply.

The assistant uses your Workspace's **Template assistant** model role, which inherits the Extraction model unless an owner or admin picks a different one under **Workspaces → Model gateway**.

## Suggestions & inline validation

Validation issues always appear right next to the offending template name, field, or table column (even without a model configured) — click a problem to focus that input.

After you pause editing a draft or changing evidence, the Assistant also runs one quick text-only call to suggest relevant prompts (typing in the request box doesn't re-trigger it):

- **Possible problems first** — Confirmed validation errors, plus fields with ambiguous instructions or unclear formats.
- **Evidence-driven issues** — With a completed document attached, fields that came back not found, invalid, unreadable, or under 60% confidence; with Evaluation results attached, fields that failed verified expected answers.
- **Useful additions** — Missing fields or table columns with proposed names, types, instructions, and reasons.

Click a suggestion to submit it right away, or click the edit icon beside it to tweak the wording first. (Note: suggestions only see an attached sample's filename, never its contents. Without a configured model, suggestions fall back to built-in validation.)

## Reviewing and applying edits

Edit requests return grouped before/after changes with reasons:

- Select the change groups you want (dependent changes must be selected together). **Apply** is disabled if groups conflict or would produce an invalid draft.
- Pay attention to rename, removal, and type-change warnings: field names determine output IDs and table headings determine column keys, which affects future extractions and Evaluation alignment. Existing results and verified expected answers aren't altered.
- Click **Apply and save** to update the draft and save the template in one step (field changes bump the template version; name/description edits don't). If saving fails, your applied changes stay in the draft so you can retry with **Save**.
- Any manual draft edit, JSON import, save, template switch, or navigation invalidates older proposals (even if you undo the text back) — just regenerate from the current draft. Closing the panel or refreshing cancels pending requests and clears temporary evidence.

## Attaching evidence

You can ground the assistant in real examples:

- **A sample file** — Upload one PDF, PNG, JPEG, or WebP.
- **A completed Workspace job** — Pick any completed Extraction job to send its stored results and the historical template version that produced them (works even if that template was later deleted). The job's retained original is only sent if you explicitly select it, or you can upload a separate sample instead (one binary file per request; result-only analysis works fine without an original). If attached evidence disappears or can't load, the request fails explicitly rather than silently dropping it.

Keep in mind that stored job results are **model output**, not verified ground truth — test changes against verified expected answers in [Evaluations](evaluations.md) before assuming accuracy went up.

### From a completed document

Click **Improve template** on any completed document (when its template still exists) to open that template with the Assistant already open, that document attached (including its retained original if kept), and weak fields pre-filled in the prompt. This handoff lives in the current tab only (not in the URL).

### Evaluation results

Inside **Evaluations**, open **Ask assistant** from a candidate's **⋯** menu or click the **Improve failing fields** magic-wand button. The wand attaches that candidate's failing and partly correct verified fields across documents (including mismatched table cells and missing/extra rows) as ground-truth evidence, capped at 128 KiB / 50 documents / 100 failing fields per document / 40 mismatched cells per table (with any trimmed count shown in the panel).

You can also optionally include one failing document's **Original** under **File sent to the model** (it can't be combined with a completed job). After applying edits, click **Test changes** to run them on a side-by-side copy of the candidate and measure accuracy before vs. after ([Evaluations](evaluations.md#improve-failing-fields)).

## What the assistant doesn't do

- It keeps no chat history and saves nothing you haven't applied.
- It doesn't run extractions on its own, create expected answers, migrate historical field IDs, or protect against concurrent edits.
- For generating a brand-new template from scratch, use the magic icon on **Create Template** (or [`POST /v1/templates/generate`](../mkdocs/docs/api/overview.md#generate-a-template-from-a-sample) from a script).
