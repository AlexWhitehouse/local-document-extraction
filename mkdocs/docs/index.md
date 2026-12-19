# Document Extraction

Turn PDFs and images into structured data using reusable templates and your own AI model.

Define the fields you want to extract, upload your files, and review the results in the browser, export them to Excel/CSV/JSON, or pull them over the HTTP API.

By default the app runs locally at `http://127.0.0.1:8787`. Accounts, templates, and results live in your PostgreSQL database, and document files live in your S3-compatible bucket. Documents are sent only to the model gateway you configure for each Workspace — point it at a local model and local storage if nothing should leave your machine.

## What you can do

- **Organize by Workspace** — Invite teammates, set roles, and configure a model gateway and API key per Workspace.
- **Build reusable templates** — Define typed fields and structured tables, organize templates with tags, or generate a draft from a sample file.
- **Split and route automatically** — Split multi-page PDFs into separate logical documents, skip verified blank pages, and auto-select the right template by tag.
- **Extract, search, and export** — Upload PDFs, PNGs, JPEGs, or WebPs, watch progress live, review results side by side with originals, search across extracted values, and export to Excel, CSV, or JSON.
- **Evaluate models and prompts** — Compare up to 8 models or template versions against verified expected answers using a shared Evaluation library.
- **Automate everything** — Manage templates, submit files, and retrieve results with a Workspace API key, or connect MCP clients.

## Where to start

- **Using the browser app:** [Start using the app](getting-started/index.md), then run [your first extraction](getting-started/first-extraction.md).
- **Writing a script or integration:** Jump to the [Workspace API specification](api/overview.md).
