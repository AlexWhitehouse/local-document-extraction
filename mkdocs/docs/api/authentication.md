# API keys

Scripts and external services authenticate with a **Workspace API key**.

1. As a Workspace owner or admin, open **Workspaces**.
2. Generate (or rotate) the API key and copy it right away — it's only shown once.
3. Send it in the `Authorization` header on every request:

```http
Authorization: Bearer <workspace_api_key>
```

Each key is scoped to one Workspace, so you don't pass a separate Workspace ID. Rotating a key immediately invalidates the old one.

With an API key you can manage templates and tags, generate template drafts from samples, submit documents, read processing settings, poll jobs and packets, search and retry jobs, delete jobs or packets, and export results.

Browser-only features stay in the web app: managing accounts, members, invitations, and [model settings](../usage/accounts-and-workspaces.md), using the [Template assistant](../usage/templates.md#using-the-template-assistant), and [reviewing held documents](../usage/document-extraction.md#progress-and-review).

Note that your **model gateway key** is separate — the server uses that key to call your AI provider.

See [Authentication and setup](overview.md#authentication-and-setup) in the full specification.
