# Your first extraction

## 1. Connect a model

As a Workspace owner or admin, open **Workspaces → Model gateway → Set up**. Enter these values:

- **Gateway URL:** The address of an OpenAI-compatible service or local model server.
- **Model name:** The model to use.
- **Gateway API key:** The service credential. This differs from the Workspace API key that scripts use to access this app.

Select a model that accepts images. Without **Direct PDF input**, the app sends PDF pages as images. Enable **Direct PDF input** or **Structured output** only if the model supports them.

Select **Test connection** to verify that the model replies to a short text message. This test does not verify PDF or image support.

## 2. Choose or create a template

Use the example invoice template or create one on **Templates**. Give each field a name, extraction instructions, and a data type.

## 3. Upload a document

1. Open **Documents**.
2. Select the template.
3. Upload a PNG, JPEG, WebP, or PDF file.

The default file limit is 10 MiB. The app shows the current limit.

## 4. Review the results

By default, each upload creates a job. Its state changes from `queued` to `processing`, then to `completed` or `failed`. Open a completed document to inspect extracted fields and evidence. Select multiple documents to export an Excel workbook.

See [Document extraction](../usage/document-extraction.md) for automatic template selection, Smart splitting, and held-document review.

## Good to know

- Verify important values. AI models can make errors.
- The app sends documents and field instructions to the configured model gateway. Select a local model if the data must remain on your machine. For remote processing, select a provider with a suitable data policy.
- [Original retention](../usage/document-extraction.md#results-originals-and-deletion) determines whether a completed document keeps its source.
- You can edit templates as documents change. Existing jobs retain their original template version.
