# Security

## Reporting a vulnerability

Please report security issues privately through GitHub's [vulnerability reporting form](https://github.com/AlexWhitehouse/local-document-extraction/security/advisories/new) (**Security → Report a vulnerability**).

Never post exploit details, credentials, captured mail links, or real documents in a public issue. If private reporting isn't available, open a minimal public issue asking for a private contact without describing the bug.

Helpful details to include:

- App version or commit SHA, OS, and CPU architecture.
- Steps to reproduce using synthetic data.
- Expected behavior, actual behavior, and impact.

Strip out config files, tokens, cookies, database dumps, and real documents before sending. There is no formal SLA or guaranteed response window; stay on the latest release and check release notes before upgrading.

## Running safely

- Put the app behind HTTPS and explicitly trusted proxy IP headers for remote access ([Access from other machines](docs/configuration.md#access-from-other-machines)).
- Restrict access to server logs and captured email links ([Transactional email](docs/configuration.md#transactional-email)).
- Only grant Workspace owner/admin roles to people you trust — they can point a Workspace's model gateway or S3 bucket at external or internal network addresses ([Model settings](docs/configuration.md#model-settings-are-per-workspace)).
- Keep data folders, `.dxa` backups, and matching installation secrets private ([Backing up and restoring](docs/setup.md#backing-up-and-restoring)).

## Publishing a fork

Before making a fork public, scan its full Git history for secrets (deleting a file or adding it to `.gitignore` doesn't remove it from earlier commits). If a secret leaked, revoke it first.

See the [release checklist](docs/releasing.md) for what gets checked before each public release.
