# Security

## Reporting a vulnerability

Report vulnerabilities through the private [vulnerability reporting form](https://github.com/AlexWhitehouse/local-document-extraction/security/advisories/new). In GitHub, select **Security → Report a vulnerability**.

Do not put exploit details, credentials, account links, or real documents in a public issue. If private reporting is unavailable, open an issue to request a private contact. Do not describe the vulnerability in that issue.

Include this information in a private report:

- The version or commit, operating system, and processor type.
- Steps to reproduce the problem with synthetic data.
- The expected result, actual result, and impact.

Before sending the report, remove configuration values, tokens, cookies, database contents, and document data.

There is no fixed support period or guaranteed response time. Use the latest release. Before an upgrade, read its release notes.

## Running the app safely

- Configure HTTPS and explicitly trusted proxy headers for remote access. [Network configuration](docs/configuration.md#access-from-other-machines)
- Limit access to server logs and captured account links. [Transactional email](docs/configuration.md#transactional-email)
- Treat Workspace owners and admins as trusted operators. They can direct documents to a model gateway on the local network or an external provider. [Model settings](docs/configuration.md#model-settings-are-per-workspace)
- Keep data, backup archives and the matching installation secrets private. [Backup and recovery](docs/setup.md#backing-up-and-restoring)

## Before publishing a fork

Before making a repository public, scan its complete Git history for secrets. File deletion and `.gitignore` do not remove content from earlier commits. If a secret was committed, revoke it first. Then decide whether to rewrite the history.

The [release checklist](docs/releasing.md) lists the checks for each public release.
