# Concepts

- **Workspace** — A shared space holding templates, documents, jobs, members, API keys, and model settings. Everything lives inside a Workspace.
- **Template** — A reusable schema for a type of document, made of 1–50 named fields with data types and extraction instructions (plus optional table columns).
- **Template tag** — A shared lowercase label inside a Workspace. Tags group templates and define the candidate pool for automatic template selection without bumping template versions.
- **Document** — One logical document to extract: either a standalone PDF/image upload or a group of pages split out of a multi-page PDF.
- **Document packet** — A multi-page PDF uploaded while Smart splitting is turned on. It tracks the original PDF, the split plan, and all child extraction jobs. If a packet splits into a single document, the browser shows it like a normal Document, while the API keeps it as a packet.
- **Smart splitting** — A Workspace setting that detects logical document boundaries inside a multi-page PDF before extracting fields, and can optionally drop verified blank pages.
- **Automatic template selection** — Picking the right template from all Workspace templates matching any supplied tag, based on template names and descriptions. Specifying a template ID skips this step.
- **Extraction job** — The processing record for one logical document: its status, attempts, cost, and extracted field results.
- **Model gateway** — The local or cloud OpenAI-compatible AI endpoint a Workspace uses for Extraction, Document classification & splitting, and Template assistant.
- **Workspace API key** — A bearer token that gives scripts programmatic access to one Workspace's templates, documents, and jobs.
