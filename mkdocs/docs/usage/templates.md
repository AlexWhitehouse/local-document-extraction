# Templates

A template tells the AI model what to pull out of a document. It has a name, an optional description, optional tags, and **1 to 50 fields** — each with a name, data type, and short extraction instructions.

## Field types

| Type | Best for |
| --- | --- |
| `string` | Names, IDs, addresses, free text |
| `number` | Totals, quantities, rates |
| `boolean` | Yes/no checks |
| `date` | Dates (returned as `DD/MM/YYYY`) |
| `object` | A group of related values |
| `array` | A simple list of values |
| `array<object>` | A table, such as invoice line items |

Field names must be unique within a template, and the app automatically derives each field's ID from its name. Both `object` and `array<object>` can define structured columns, with up to **20 columns** and at most **one** table/object field per template.

## Organizing templates with tags

Tags are shared across everyone who can edit templates in a Workspace:

1. Click **Tags** next to the template description.
2. Pick an existing tag, or type a new name and click **Create**. Click a selected tag again to remove it from the draft.
3. Save the template. (Leaving an unsaved draft doesn't create tags.)

Tag names are normalized automatically: lowercased, trimmed, and collapsed to single spaces (` INVOICE ` → `invoice`), up to 64 characters per tag and 50 tags per template. Control characters aren't allowed.

Use **Manage tags** to rename or delete tags across the whole Workspace — those changes save immediately outside your current draft. Renaming updates every template using that tag (you can't rename onto an existing tag), and deleting removes all associations. Deselecting a tag or deleting a template leaves unused tags in the list until you delete them. Tag edits never bump template field versions or change past extraction results.

To auto-select templates on upload, choose **Automatic — select by tags** (or pass `template_tags` in the API without `template_id`). Every template matching **any** supplied tag enters the candidate pool, and the model picks based on template names and descriptions — so write descriptions that clearly tell similar templates apart.

## Generating a template from a sample

If your Workspace has a model configured, you can bootstrap a template from an example file:

1. Click the magic-wand icon on **Create Template** (clicking the rest of the button opens a blank draft).
2. Upload one PDF, PNG, JPEG, or WebP sample and optionally add instructions.
3. Review the **unsaved draft**, tweak any fields, and save.

If the model returns an invalid proposal, the app automatically feeds back validation errors up to three times. If the model is unreachable or you cancel/navigate away, your editor stays untouched. Sample files are deleted right after generation and never create a Document job.

## Using the Template assistant

Validation errors always appear right beside the offending field or column (even without a model configured); click an error to jump straight to that input.

For AI-powered help, click **Assistant** on **Templates**:

- Ask a question (*"why is Total often empty?"*), describe an edit (*"add VAT rate to each line item"*), or leave the box empty and click **Review draft** for a general review.
- Attach a sample file or pick a completed Workspace job as evidence (retained originals are only sent if you opt in; one binary file per request).
- Pick one of the suggested prompts the panel generates — possible problems come first, followed by useful additions. Click a suggestion to run it, or its edit icon to tweak the wording first.
- On any completed document, click **Improve template** to jump straight into its template with the Assistant open, that document attached, and weak fields pre-filled in the prompt.
- Inside **Evaluations**, use **Ask assistant** or the **Improve failing fields** wand on a candidate to attach verified failing answers and test the proposed edits on a copy before saving.

The Assistant returns grouped before/after changes with reasons and rename warnings. Pick the groups you want, click **Apply** (or **Apply and save**), and note that editing or leaving the draft invalidates earlier proposals.

The Assistant doesn't keep chat history, run extractions on its own, or change past results — and closing it clears its temporary evidence. For full details, see `docs/template-assistant.md` in the repository.
