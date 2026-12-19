# Document Extraction

**Turn messy PDFs and images into clean, structured data — on your own machine or your own servers.**

Define the fields you want in a reusable template, drop in invoices, forms, or multi-page scans, and let your chosen AI model pull out the values. Review results side by side with the original, search across extracted values, export to Excel/CSV/JSON, or drive the whole pipeline from the HTTP API or MCP.

Your documents stay where you put them: your database, your object storage, and whichever OpenAI-compatible model endpoint you point each Workspace at (local or cloud).

---

## Install in one command

Works on **macOS (Apple Silicon)** and **Linux (x64 / arm64, glibc 2.36+)**. No `sudo`, no Docker, and no background system service required.

```bash
curl -fsSL https://github.com/AlexWhitehouse/local-document-extraction/releases/latest/download/install.sh | bash
```

Press **Enter** to accept the defaults. The installer bundles its own Bun runtime, Go PDF processor, PostgreSQL, and RustFS object storage, then starts the app at **[http://127.0.0.1:8787](http://127.0.0.1:8787)** and prints the path to the `document-extraction` launcher.

Want to use an existing PostgreSQL database, S3 bucket, reverse proxy, Google sign-in, or Cloudflare email? The installer walks you through each option — see [Setup and maintenance](docs/setup.md).

---

## What it does

- **Reusable templates & tables** — Define typed fields (`string`, `number`, `boolean`, `date`, objects, lists, and structured tables), or let the app generate a draft template from a sample document and refine it with the built-in [Template assistant](docs/template-assistant.md).
- **Smart splitting & auto-routing** — Drop in a combined multi-page PDF and let the app split it into separate documents, skip verified blank pages, and pick the right template by tags. Anything ambiguous pauses for quick review in the browser instead of guessing silently.
- **Side-by-side review & search** — Inspect extracted values alongside confidence scores, evidence snippets, model costs, and the original page. Search across extracted fields (or type a plain-language filter) and export to **Excel (`.xlsx`)**, **CSV**, or **JSON**.
- **Built-in Evaluations** — Compare up to 8 models or template versions side by side against verified expected answers, score accuracy cell by cell, and promote the winning model to your Workspace.
- **API & Connected Apps (MCP)** — Automate everything over a clean [Workspace HTTP API](mkdocs/docs/api/overview.md), or connect tools like ChatGPT and Claude Desktop over OAuth-backed [MCP](docs/mcp.md).
- **Starts local, scales out** — Runs on a single laptop out of the box, or across multiple machines, containers, or Kubernetes Pods sharing PostgreSQL and S3 behind a load balancer.

---

## Your first 2 minutes

1. **Create an account** at [http://127.0.0.1:8787](http://127.0.0.1:8787) and verify it (with local email, run `document-extraction mail` to grab the link). See [Start using the app](mkdocs/docs/getting-started/index.md#create-your-account).
2. **Connect a model** under **Workspaces → Model gateway → Set up** using any OpenAI-compatible endpoint (local server or cloud provider).
3. **Upload a document** using the built-in example invoice template — or follow the [First extraction guide](mkdocs/docs/getting-started/first-extraction.md).

Integrating from a script or backend? Jump straight to the [Workspace API quickstart](mkdocs/docs/api/overview.md#quickstart-document-to-structured-data).

---

## Everyday commands

Add the launcher folder to your `PATH` (or call `~/.local/share/document-extraction/document-extraction` directly):

```bash
document-extraction start      # start PostgreSQL, RustFS, and the app
document-extraction stop       # stop everything cleanly
document-extraction status     # check running machines and services
document-extraction mail       # read locally captured sign-up/reset links
document-extraction export     # create a passphrase-encrypted backup (.dxa)
document-extraction update     # upgrade to the latest release
```

Full command list, backups, multi-machine joins, Docker, and Kubernetes: [Setup and maintenance](docs/setup.md#everyday-commands).

---

## Documentation

### Using the app
- [Start using the app](mkdocs/docs/getting-started/index.md) — Account setup and Workspaces
- [First extraction](mkdocs/docs/getting-started/first-extraction.md) — Connect a model and process your first file
- [Templates](mkdocs/docs/usage/templates.md) — Fields, tables, tags, and generating drafts from samples
- [Document extraction](mkdocs/docs/usage/document-extraction.md) — Smart splitting, auto-selection, review, and exports
- [Evaluations](docs/evaluations.md) — Compare models and template versions against expected answers
- [Template assistant](docs/template-assistant.md) — Ask questions and review targeted draft edits

### Integrating & operating
- [Workspace API](mkdocs/docs/api/overview.md) — Full HTTP specification and `curl` examples
- [Connected apps (MCP)](docs/mcp.md) — OAuth setup, scopes, and browser approvals for MCP clients
- [Setup and maintenance](docs/setup.md) — Installer options, backups, scaling, Docker, and Kubernetes
- [Configuration](docs/configuration.md) — Reverse proxies, Google sign-in, Cloudflare email, limits, and storage

### Developing
- [Contributing](CONTRIBUTING.md) — Build from source, dev server, tests, and PR guidelines
- [Architecture & context map](CONTEXT-MAP.md) — How the Bun server, React SPA, and Go PDF processor fit together

---

[Releases](https://github.com/AlexWhitehouse/local-document-extraction/releases) · [MIT License](LICENSE) · [Report a security issue](SECURITY.md)
