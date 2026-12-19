# Accounts and Workspaces

## Accounts

Sign up with email and password, or with Google if your operator enabled it. (Google is the only external sign-in provider; OIDC and SAML aren't supported.)

Your operator controls whether open sign-up is enabled, whether email/password login is allowed, and whether new accounts must verify their email. By default, verification and password-reset emails aren't actually sent — they're captured locally in PostgreSQL and read via `document-extraction mail` unless Cloudflare email is configured.

## Workspaces

Everything happens inside a **Workspace**: templates, documents, jobs, API keys, members, and model settings are all scoped to one. You have to be a member to see or use it.

| Role | What they can do |
| --- | --- |
| **Member** | Create and edit templates, upload documents, run Evaluations, check whether a model is configured, and leave the Workspace. |
| **Admin** | Everything a Member can do, plus invite/remove members, manage invitations, rename the Workspace, rotate its API key, configure the model gateway, and configure original storage. |
| **Owner** | Everything an Admin can do, plus promote/demote/remove admins, transfer ownership, and delete the Workspace. Owners can't leave without transferring ownership first. |

Anyone in the Workspace can view the members list; the actions shown next to each person depend on your role. When an owner transfers ownership with **Make owner**, they automatically become an admin. Role changes take effect in open browser tabs without a page reload.

Invitations show up in the app when the invited user signs in, and the app also attempts to email them (captured locally or sent via Cloudflare). In invite-only mode, new invitees without installation admin rights join their invited Workspace directly, don't get a personal Workspace, and can't leave their last Workspace.

## Model settings

Each Workspace has its own model gateway URL, encrypted API key, and model roles. An owner or admin needs to set this up before anyone can upload documents. Regular members can see whether a model is configured, but not the settings or credentials.

- **Extraction** — Runs document extraction jobs and Evaluations.
- **Document classification & splitting** — Auto-selects templates by tag and splits multi-page PDFs.
- **Template assistant** — Powers draft reviews, suggestions, and generating templates from sample files.

Classification and Template assistant inherit the Extraction model unless you pick **Different model**. Separate models share the same gateway URL and key, while keeping their own **Direct PDF input** and **Structured output** flags.

**Test connection** sends a short text prompt to each distinct model to check connectivity — it doesn't test vision, PDF support, or provider image limits.

Owners and admins can also promote a winning model straight from an Evaluation using **Use for extraction…**. That updates the Extraction model and its input flags while leaving the gateway, key, and any custom Classification or Assistant models alone.

## Document processing

Right below **Model gateway** is **Document processing**, where owners and admins can toggle **Enable smart splitting** and **Exclude blank pages**. Both default to off, blank exclusion requires splitting, and toggles save immediately.

Changes only affect future browser and API uploads — work already queued keeps the settings it was submitted with.

Automatic template selection doesn't need a Workspace toggle; just pick tags instead of a specific template when uploading. See [Document extraction](document-extraction.md).

## API keys

A **Workspace API key** lets scripts and services work with a Workspace's templates, documents, and jobs without signing in through the browser. The key is shown once when you generate or rotate it.

Account management, Workspace membership, invitations, and live WebSocket updates stay in the browser. See [API keys](../api/authentication.md).
