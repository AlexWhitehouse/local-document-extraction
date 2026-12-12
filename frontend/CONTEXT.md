# Frontend context

Use the [backend glossary](../backend/CONTEXT.md) for durable terms, [frontend entry points](README.md) for modules, and [UI guidelines](../docs/agents/ui-guidelines.md) for copy and feedback.

## Navigation and session

- **Workspace selection view** presents an accepted Workspace or a pending invitation. An invited entry opens the **Locked invitation state** until it is accepted or declined. Only accepted access enables Workspace product actions. Loading and error states keep them disabled.
- The URL selects the **Active page** and any resource. Explicit Workspace and resource links take priority over **Stored workspace preference**. The preference holds an accepted Workspace ID and name. The root route picks it if accessible, otherwise the first accepted Workspace. Inaccessible explicit links keep their URL and show recovery. Back and Forward restore routed selection. Search, filters, sort and bulk selection stay local. [Route definitions](src/lib/appRoutes.js) · [Navigation](src/lib/useAppNavigation.js)
- **Delegated access pages** and **Connected apps** are account-level. Consent resumes the signed authorization request after authentication. Decisions and uploads apply to the session that opened them. [Delegation routes](src/features/delegation/) · [MCP user guide](../docs/mcp.md)
- **Application admin page** is account-level and uses the role in the resolved session. Starting or stopping impersonation clears session-scoped Workspace data and reloads the session. The layout shows a persistent stop action while impersonating. [Admin controller](src/features/admin/useApplicationAdminController.js)
- The **Account verification prompt** replaces signup when verification is required and preserves the email on return to sign-in. The reset link opens `/reset-password`. Public configuration determines available sign-in methods and upload limits. [Auth views](src/features/auth/)
- The **Getting started tour** acts on real data and keeps only its browser-local account preference. Restarting begins again. Users who cannot create Workspaces skip creation, and ordinary members without model setup access do not get that version of the tour. [Onboarding](src/features/onboarding/)
- An accepted Workspace or session change clears the previous scope's visible data. Requests use the originating scope, including a generation that invalidates earlier reads when switching away and back. A late result or error cannot repopulate the new scope or trigger recovery there.
- Dirty editors register with the **unsaved changes guard**. The router confirms navigation before discarding drafts. An app-issued save transition can leave cleanly. A canceled Back or Forward restores the previous history entry. Unload warns while a dirty editor is registered. [Unsaved changes](src/lib/unsavedChanges.js)

## Workspace controls

- **Workspace API key display** reveals the newly generated or rotated secret once, offers copying and clears on navigation, Workspace or session change. Rotation requires confirmation. Browser product requests continue using the session and accepted Workspace.
- Model settings show a read-only summary first. Owners and admins can edit, test the draft or clear the configuration. A field edit clears test feedback. Leaving the scope discards unsaved credentials. A stale ETag requires reloading before saving.
- Document processing toggles save immediately and restore the previous value on failure. The upload uses the Workspace policy. [Workspace settings](src/features/workspaces/) · [Configuration](../docs/configuration.md#workspace-document-processing)

## Documents

- **Document reconciliation** coordinates requests, list membership, counts and the **Completed document cache**. Overlapping reads preserve newer updates and coalesce revalidation. Counts are Workspace totals independent of filters and loaded rows. Detail reads follow the URL independent of list membership. [Controller](src/features/documents/useDocumentController.js) · [Reconciliation](src/features/documents/documentReconciliation.js)
- A **Document upload toast** reports how many files were queued and how many failed. A batch captures its original Workspace and adapter. A Workspace switch suppresses subsequent UI effects but leaves the batch destination intact. Sign-out or impersonation stops unsent files.
- The **Selected upload Template** is in memory. Automatic upload uses existing tag chips and matching Template previews. Browser uploads submit all original pages.
- Document listings group packets with their children. Child live updates carry parent identity. A one-document accepted plan renders as one ordinary Document. Deleting siblings never changes the original presentation decision. [Packet views and deletion](../mkdocs/docs/usage/document-extraction.md#results-originals-and-deletion)
- The **Completed document cache** stores up to 50 opened completed Document details per Workspace, within a total byte bound. It excludes original bytes and object URLs. Filtered lists cannot prove deletion. An authoritative not-found response evicts the entry. Workspace changes and sign-out clear its scope. [Cache](src/lib/completedDocumentCache.js)
- **Document viewing preference** is account-specific and writes are suppressed while impersonating. The retained Source preview loads when visible. It releases its object URL on replacement, layout changes or departure. Narrow layouts use Results and Document tabs. [Source preview](src/features/documents/SourceFilePreview.jsx)
- Live events refresh Document state or revalidate accepted Workspace context. Reconnect reloads both. Access invalidation takes priority over later product updates. The full Workspace list is used for startup, invitation resolution and access recovery. [Live transport](src/features/workspaces/useWorkspaceLiveUpdates.js)

## Templates and Evaluations

- The **Template assistant** applies validated change groups to the captured draft. Draft, target, request, page or session changes invalidate a proposal, even if text is restored. **Improve template** carries prepared job evidence in memory to the intended editor. [Assistant guide](../docs/template-assistant.md)
- An **Evaluation** lives in one tab and Workspace. In-Workspace navigation preserves it. The **Temporary Evaluation result cache** encrypts detailed results with a tab-lifetime key. Refresh, tab closure or lost scope discards the run. Only explicit Evaluation library saves persist.
- Candidate results retain the tested inputs until rerun. **Test changes** adds and runs a copy with the edited Template. **Use for extraction** conditionally promotes the tested name and input capabilities without replacing the gateway, credential or other role models.
- Library entries supply private working copies of Expected answers. A revision-checked update writes the shared answers. **Accept all answers** changes working copies only. Undo restores entries still holding the accepted value. Table schema changes require review before verification, while compatible field edits preserve answers. [Evaluation behavior](../docs/evaluations.md) · [Cache lifetime ADR](../backend/docs/adr/0015-temporary-evaluation-result-cache.md)
