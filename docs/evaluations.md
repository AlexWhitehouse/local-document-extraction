# Evaluations

Use **Evaluations** in the browser to test and compare extraction setups before rolling them out. Each **candidate** is a model + template pair, and a **Batch Evaluation** runs multiple documents across the same candidates so you can review them one document at a time.

You can compare either:

- **Models** — One template across different models to compare accuracy, cost, and speed.
- **Template versions** — One model across different templates or prompt tweaks to see if field edits actually help.

Any Workspace member can compare up to **8 candidates** across any number of documents.

> **Heads up: runs are temporary.** Closing or refreshing the tab, clicking **Clear Evaluation**, or switching Workspaces discards candidates, run results, and any unsaved uploads or answers. Moving between pages inside the same Workspace keeps them. To keep documents and verified answers long-term, save them to the [Evaluation library](#the-evaluation-library).

## Setting up an Evaluation

Open **Evaluations** and walk through the four steps:

1. **Documents** — Pick saved files from **Library**, upload new PDFs/images (or drop them in), or mix both. Each item flags unsaved uploads or missing originals.
2. **What to compare** — Pick **Models** or **Template versions**.
3. **Template** — Choose a saved template (or an older version of one).
4. **Candidates** — Pick the models or template versions to test. (Model comparisons pre-select your Workspace model first and suggest recently used models. If you pick a single template version for a template comparison, the app duplicates it so you can edit one copy.)

Click **Start and run** to run every candidate across every document.

## Reading results

Each candidate gets a column in the results matrix and fills in as it finishes. For multi-document batches, step through files with **Previous** / **Next** (`Document 1 of X`) and use the left-hand filters to narrow down to **disagreements**, **incorrect answers**, or **unverified fields**.

Each candidate column shows:

- **Accuracy** — Share of verified fields answered correctly ([Check accuracy](#check-accuracy)).
- **Table cells** — Matching table cell count.
- **Status & rerun** — Current state and a button to rerun just that candidate.

The top candidate is badged **Best** (ties break by table-cell matches, then reported cost when both runs report full cost, then speed; true ties stay unbadged). Click any extracted answer to open the inspector with the full value, scoring details, table-column alignment, and every other candidate's answer.

## Editing candidates and iterating with the Assistant

Open a candidate's **⋯** menu to edit its settings or template, inspect run details, duplicate or remove it, or **Save as new Template** (which creates a fresh library template without touching the original or copying answers/results). You can tweak candidates mid-run — in-flight runs keep their starting settings and the column will prompt you to rerun.

- **Ask assistant** (in **⋯**) opens the [Template assistant](template-assistant.md) right beside the evaluation on a copy of that candidate's template.
- **Apply and save** writes accepted edits back to the library template (field changes bump its version; name/description edits don't). In a model comparison, all candidates share that one template.

## Improve failing fields

When a candidate gets verified fields wrong on the current document, a magic-wand button (**Improve failing fields**) appears next to **⋯**. Clicking it opens the Template assistant with those failing fields named and the candidate's verified evaluation results attached as evidence ([what gets sent](template-assistant.md#evaluation-results)).

After applying edits in the Assistant, click **Test changes** (available in template comparisons when you have a free candidate slot under the 8-candidate cap):

1. A copy of the candidate with your edited template is added right next to the original and automatically runs on the same documents.
2. A **Test changes** banner above the matrix compares overall and per-field accuracy before vs. after (**Improved**, **Regressed**, or **Unchanged**) across all documents both candidates completed.
3. Choose **Keep copy** to keep both, or **Remove copy** (with undo) to discard the experiment.

## Check accuracy

Accuracy scoring is optional and only runs against **expected answers** you've explicitly verified:

1. Type an answer in the **Expected** column, or click **Use as expected answer** on a candidate's output.
2. Open **More options** or **Review as expected answer** for the full editor (including **Exact match** for text).

Scoring rules by type:

| Type | Rule |
| --- | --- |
| **Text** | Ignores case, punctuation, and extra whitespace unless **Exact match** is checked. |
| **Number** | Exact numeric equality (no rounding tolerance). |
| **Yes/No** | `yes`/`no` and `true`/`false` are equivalent. |
| **Date** | Same calendar day. |

Dates in the Expected editor default to `DD/MM/YYYY` (switchable to `MM/DD/YYYY` via **Date format**), also accept ISO (`YYYY-MM-DD`) and written months, preview the interpreted day before saving, and store as ISO dates. Ambiguous numeric dates from candidates are parsed day-first (`08/09/1871` → `1871-09-08`). Marking a field *absent from the document* is distinct from leaving it unverified, and never matches an error or unreadable value.

### Accept all answers from a candidate

To quickly bootstrap ground truth, open a candidate's **⋯** menu and choose **Accept all answers…** (or **Accept answers for every document…** in a batch). The confirmation dialog previews how many answers will be set, already match, or be skipped:

- Accepted answers become verified expected answers (`Not found` becomes `Not in document`).
- Existing differing verified answers are kept unless you tick **Overwrite**.
- Errors, unreadable values, non-scorable fields, and tables with rows are skipped (tables need a row-matching choice in the table editor; an empty `Not found` table is accepted as `Not in document`).
- Changes apply to your working copy only (with **Undo** in the toast). Click **Update saved answers…** to persist them to a library document.

### Tables

The table editor works one row at a time with your template's columns and types (reviewing a candidate table pre-fills all its rows). Every cell has one of three scoring states:

- **Expected value** — Must match the verified value.
- **Not present in document** — Extracted row must leave this cell empty (counts toward accuracy).
- **Ignore for scoring** — Excluded from accuracy and diff highlights.

Before verifying a table, choose how to match rows: by a unique identifier column (like line number) or by row position. Missing or duplicate identifiers block scoring until fixed, and missing/extra rows are reported separately.

Use **Compare all tables** to view expected rows and every candidate's rows together (grouped, stacked, or side-by-side) and filter to rows with differences. Free-form lists and nested objects render side by side for visual inspection, without automatic scoring.

## The Evaluation library

The **Evaluation library** stores shared benchmark documents and verified expected answers for everyone in the Workspace (candidates, run results, scores, and run history are not stored).

- **Saving uploads:** Click **Save to library…** and give the document a name (you can save before verifying every answer). Saving requires original-document retention for the Workspace; without it, you can still evaluate temporary uploads in the tab.
- **Working copies & conflicts:** Editing answers on a library document updates your local working copy and flags **answer changes not saved**. Click **Update saved answers…** to save. If someone else saved changes in the meantime, the app shows the saved, yours, and original versions and lets you pick **Use saved version** or **Replace with mine** (no silent auto-merges).
- **Template changes & renamed fields:** Saved answers match fields by name and type. Instruction-only edits keep saved answers verified automatically. If a field's type changes or table columns shift, it shows **Needs review** — use **Review template changes** (or the **Template changes** filter) to inspect added, removed, renamed, or retyped fields and columns. In the table editor, compatible conversions are pre-filled and **Renamed column? Reuse previous answers** copies values/states across rows. For renamed top-level fields, use **Renamed? Link it to** for the current Evaluation (links are never guessed automatically and don't mutate saved answers).
- **Managing the library:** Click **Manage library** to rename, delete, or edit saved documents without needing a model configured. Inside **Edit**, you can load any template or historical field version via **Choose Template/version**, verify affected answers, and save back to the library. Deleting a library document removes it for everyone (open Evaluations keep already-displayed results but can't rerun it). To replace a file, save the new file as a new library document.

## Use a model for extraction

In a model comparison, Workspace owners and admins can promote a tested model straight to production by clicking **Use for extraction…** on the **Best** candidate or in any candidate's **⋯** menu.

This updates the Workspace's Extraction model along with that candidate's **Direct PDF input** and **Structured output** settings, while keeping the gateway URL, API key, sequential-call setting, and any separate Classification or Template assistant models untouched. (Roles inheriting the Extraction model follow automatically.) Changing Workspace model settings ends any currently running Evaluations.

## How runs behave

- **Run all** runs every candidate on every document (sharing capacity with normal extractions, without cluttering the **Documents** list). Click **▶** on a column to run just that candidate on the current document.
- If the server is busy or a connection drops, rerun the affected candidates manually. A failed rerun keeps the last good output as **Previous result**.
- Running candidates can't be cancelled and call your configured model provider (which may incur charges).
- Large batch details are cached in encrypted browser storage to keep tab memory bounded. If browser storage fills up, new documents pause until you click **Retry storage** or clear the Evaluation.
