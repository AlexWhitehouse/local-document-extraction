# Connected apps through MCP

Connected apps (such as ChatGPT or Claude Desktop) act as a signed-in user inside **one explicitly chosen Workspace** via OAuth-backed MCP. They never get a Workspace API key or Application admin rights.

This feature is **off by default**.

## Enabling MCP on your installation

1. Put the app behind an **HTTPS reverse proxy** (hosted MCP clients can't reach `127.0.0.1`; there is no built-in tunnel or relay).
2. Set `BETTER_AUTH_URL` to your canonical public HTTPS origin (e.g. `https://documents.example.com`).
3. Set `MCP_ENABLED=true`. Keep `MCP_SENSITIVE_ACTIONS_ENABLED=false` until you've tested normal reads and uploads.
4. Configure your proxy to forward `/mcp`, `/.well-known/*`, `/api/auth/*`, `/v1/*`, frontend assets, and WebSockets:
   - Preserve `Host` and `Authorization` headers; disable caching on authenticated responses.
   - Allow JSON and request-scoped SSE, uploads up to your file limit, and request timeouts up to **6 minutes**.
5. Restart the app and connect your client to `https://documents.example.com/mcp`. Clients register dynamically — no manual callback allowlist required.

### OAuth & registration details

- **Discovery:** `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server/api/auth` (must return JSON, not the SPA). Issuer is `<BETTER_AUTH_URL>/api/auth`, with OAuth endpoints under `/api/auth/oauth2/`.
- **Flow:** Authorization Code + PKCE (and refresh tokens) only. No client-credentials grants and no remote client metadata fetches (CIMD).
- **Dynamic Client Registration (DCR):** Public and rate-limited (max 1,000 clients per installation; idle registrations >24h old are pruned automatically). Accepts 1–8 exact HTTPS callback URIs per client (`http://localhost`, `127.0.0.1`, or `[::1]` allowed for `application_type: "native"`). No wildcards, fragments, credentials, or whitespace.
- **Unverified client metadata:** Client names and websites supplied during DCR are **unverified** — even if they claim to be Claude or ChatGPT. Always verify the callback URL shown on the consent screen.

## Connecting, approving, and disconnecting

When a client connects, you sign in (password or Google) and pick **one Workspace** and the requested scopes (`workspace:read` is always required; signed requests expire after 10 minutes). Each authorization creates its own independent grant — reconnecting never expands an existing grant, and switching Workspaces in the browser doesn't affect connected apps.

- **Token lifetimes:** Access tokens last **5 minutes**; grants have a hard **30-day** ceiling (token refresh rotates tokens without extending the 30-day cap, and replay is rejected).
- **Stay connected (`offline_access`):** Unchecked by default. Left unchecked, no refresh token is issued and access ends after 5 minutes (or earlier if your browser session ends). Checking it allows token refresh and survives ordinary browser logout for up to 30 days.
- **Revocation:** Disconnect any app under **Profile settings → Manage connected apps → Disconnect** (still works even if `MCP_ENABLED=false`). Revoking a grant immediately rejects further requests without cancelling already-queued extraction jobs. Password resets revoke all of your MCP grants. Removed membership, bans, and Workspace deletion take effect on every call. Impersonated sessions can't grant access, upload files, disconnect apps, or approve actions.

### Browser approval for sensitive actions

When `MCP_SENSITIVE_ACTIONS_ENABLED=true`, destructive or administrative actions (Workspace edits, invites, member/role changes, ownership transfer, API-key rotation, model gateway edits/tests, and deletions) never execute directly from MCP. Instead, the tool returns an expiring **10-minute approval link** that you open and confirm in your signed-in browser.

The approval screen shows the exact app, Workspace, target, parameters, and impact (if the target changes before you confirm, a fresh request is needed). Model gateway secrets are entered only on the approval page, and rotated Workspace API keys are shown once in the browser — never returned to the MCP client or written to logs.

## Scopes & tools

An account can have up to **100 active grants**. Every call checks the live token, grant, scopes, and current Workspace role (scopes never elevate your Workspace role; missing scopes return `403 insufficient_scope`).

| Scope | Tools & capabilities |
| --- | --- |
| `workspace:read` | `workspace_context`, `get_operation`, `request_action_approval` (the target action also needs its own scope) |
| `documents:read` | `list_documents`, `get_document`, `get_packet`, `export_results` |
| `sources:read` | `get_original_download` (authenticated original download; packet children return only their assigned pages) |
| `documents:submit` | `request_document_upload`, `submit_document` |
| `documents:review` | `select_document_template`, `confirm_split_plan` |
| `documents:delete` | Browser-approved document or packet deletion (`document.delete`, `packet.delete`) |
| `templates:read` | `list_templates`, `get_template`, `list_template_tags` |
| `templates:write` | `create_template`, `update_template`, `rename_template_tag`, `request_template_sample_upload`, `generate_template_draft`, `assist_template` |
| `templates:delete` | Browser-approved template or tag deletion (`template.delete`, `tag.delete`) |
| `workspace:settings` | Read settings; approve `workspace.rename`, `workspace.retention`, `workspace.processing` |
| `workspace:costs` | `get_workspace_costs`, `list_document_costs`, `get_document_costs` (owner/admin only) |
| `workspace:members` | List members; approve `workspace.member` changes (admins can remove members; owners can manage admins too; no self-actions) |
| `workspace:invitations` | List invitations; approve `workspace.invite`, `workspace.cancel_invitation` |
| `workspace:ownership`, `workspace:delete`, `workspace:api-key` | Owner-only approvals: `workspace.transfer_ownership`, `workspace.delete`, `workspace.rotate_api_key` |
| `workspace:model-gateway` | `get_model_gateway`; owner/admin approvals for `gateway.save`, `gateway.clear`, `gateway.test` |
| `offline_access` | Refresh tokens and stay connected across browser logout (within the 30-day cap) |

*Notes:* Template updates require `expected_version` and `expected_updated_at` from `get_template`. Drafts from `generate_template_draft` / `assist_template` are proposals until explicitly saved (`assist_template` with job results also needs `documents:read`, and with originals needs `sources:read`). Account management, Application admin actions, Evaluations, and remote URL imports are intentionally excluded.

## Uploading files & running extractions

Files attached to an LLM chat aren't automatically uploaded to your server:

1. The client calls `request_document_upload` and gives you a one-time app URL (expires in **15 minutes**, tied to your user/client/grant/Workspace).
2. You open the link in your signed-in browser and upload one PDF, PNG, JPEG, or WebP.
3. The client passes the returned `source_ref` and a stable `operation_id` to `submit_document` (using the same validation, admission budgets, retention, and processing as the web app) and polls the returned Document or packet ID (no faster than every 2 seconds, backing off on `429`/`503`).

Sample uploads use `request_template_sample_upload` (separate from document uploads; max 10 open upload requests per grant and 500 globally). Original download URLs require the live MCP bearer token — they are not public signed links.

## Reliability, limits & security logs

- **Idempotency:** Pass the same `operation_id` and identical arguments when retrying after a dropped connection (changing arguments fails). Submission IDs are deterministic per operation, and `get_operation` can recover missing commit receipts (`recovered_commit`). If a server restart leaves an operation as `mcp_outcome_unknown`, check app state before issuing a new operation (gateway tests are never auto-retried).
- **Limits:** 4 concurrent responses and 120 req/min per user/client/Workspace; 256 KiB max request/response; max 20 document IDs per export; max 50 items per list page; 6-minute max transport timeout.
- **Security activity:** Logged in PostgreSQL separately from analytics (stores actor/client/grant/Workspace IDs, action, outcome, timestamp — never tokens, credentials, filenames, or document text). Cleaned up after **90 days**.
- **Backups:** Restoring an old backup restores its old grants and signing keys — start with `MCP_ENABLED=false` and revoke restored grants before re-enabling.

## Client qualification checklist

Before enabling sensitive actions for a specific client (e.g. Claude Desktop or ChatGPT), verify end to end and record the client version/date, proxy origin, callback URI, and protocol version:

- Login → consent → read → token refresh → disconnect (and verify revoked tokens fail).
- Denied and expired consent, plus reconnect.
- Upload → real extraction → read result; exact-action approval and secret exclusion.
- JSON discovery metadata, JSON/SSE responses, and Google sign-in continuation (if Google auth is enabled).

*(Automated protocol & browser tests live in `backend/src/mcp/authorization.bun.test.ts` and `e2e/delegatedMcpAccessJourney.spec.ts`, but don't replace testing with your actual MCP client.)*

## Troubleshooting

- **Connection request expired:** Restart the connection from your MCP client (login/consent links expire after 10 minutes).
- **Registration rejected:** Callback URIs must be 1–8 exact HTTPS URLs (HTTP allowed on loopback only) with no wildcards, fragments, or credentials. If the installation hit its 1,000-client cap, prune unused clients.
- **`401`:** Send a valid MCP OAuth bearer token (Workspace API keys and browser cookies don't work on `/mcp`).
- **`403` / `insufficient_scope`:** Reconnect with the required scope and check your Workspace role (scopes can't override roles).
- **Approval changed or expired:** Re-read the target and request a fresh approval with a new `operation_id`.
- **`mcp_outcome_unknown`:** Check the app UI first and retry `get_operation` with the same `operation_id` — never blindly retry a sensitive action under a new key.
- **`429` / `503`:** Respect `Retry-After` and slow down polling.
