# Your first extraction

## 1. Connect a model

As a Workspace owner or admin, open **Workspaces → Model gateway → Set up** and fill in:

- **Gateway URL:** Any OpenAI-compatible API endpoint (cloud provider or local server).
- **Model name:** The model ID your gateway expects.
- **Gateway API key:** Your provider's key. (This is separate from the Workspace API key that scripts use to call this app.)

Pick a vision-capable model. Unless you turn on **Direct PDF input**, the app renders PDF pages as images before sending them. Only enable **Direct PDF input** or **Structured output** if your model actually supports them.

Hit **Test connection** to confirm the gateway responds to a short text message. Note that this checks connectivity only — it doesn't test image or PDF handling.

## 2. Pick or create a template

Start with the built-in example invoice template, or create your own on **Templates** by giving each field a name, data type, and short instructions for what to pull out.

## 3. Upload a document

1. Open **Documents** and click **Upload Document**.
2. Choose your template.
3. Drop in a PDF, PNG, JPEG, or WebP file (the default limit is 10 MiB; the modal shows your installation's current limit).

## 4. Review and export

Each upload starts a background job (`queued` → `processing` → `completed` or `failed`). Open a completed document to inspect each value, its confidence score, and the evidence snippet.

In **Documents**, select the results you want and click **Export** to download an Excel workbook. For [CSV or JSON](../usage/document-extraction.md#export-results), open the command palette with **Ctrl+K** (**⌘K** on Mac) and choose **Export documents…**.

Ready for multi-page PDF splitting, tag-based routing, and manual review? See [Document extraction](../usage/document-extraction.md).

## Worth keeping in mind

- **Double-check critical numbers.** AI models make mistakes.
- **Know where files go.** Documents and field instructions are sent to your Workspace's configured model gateway. Use a local model if sensitive files must stay on your machine, or pick a cloud provider whose data policy fits your needs.
- **Originals are temporary by default.** Unless [original retention](../usage/document-extraction.md#results-originals-and-deletion) is turned on, uploaded files are deleted after a successful extraction.
- **Template edits don't rewrite history.** Existing jobs stay pinned to the template version they ran with.
