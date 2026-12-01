# Expand and contract migrations support rolling upgrades

Accepted for [rolling upgrades #126](https://github.com/AlexWhitehouse/local-document-extraction/issues/126).

The migration job publishes the newest schema release and, when eligible, its immediate predecessor in the same transaction as the schema changes. Stable release tags use numeric major, minor and patch ordering. The package records its predecessor's tag and Git revision. The predecessor enters the supported pair when the database was already migrated by that exact release with rolling support. Fresh installations, skipped releases and development builds start with one supported release. The first release implementing this decision establishes the baseline. Older binaries check for an exact release and drain when the schema release changes.

Starting with migration 25, each migration declares its phase.

- **Expand.** Add tables, non-unique indexes or columns the previous release can leave unset, or backfill data. New reads must tolerate writes in the old shape. Keep writing any fields the previous release still reads. Use one statement per entry. The check accepts a conservative subset of SQL and flags destructive operations such as dropping or renaming objects, changing column types and making existing columns required without a default. Review the behavior of defaults, backfills and constraints against existing readers and writers.
- **Retire usage.** Once both shapes have been populated, stop reading and writing the old shape in a release that leaves it available to its predecessor. Record that release tag against the shape in the retirement manifest. Apply the same sequence to Go bridge fields, live event payloads, lease fields and installation settings. The preceding release must be able to read data written by the new release.
- **Contract.** In a later release, declare a contract migration with the retired shape and the first release that can remove it. The migration check requires the retirement to precede the contract and the supported predecessor to be at or after the retirement. Before applying a pending contract, stop and remove registrations for machines outside the target pair. This also protects installations that skip the retirement release.

Both the local test suite and the migration runner check the declared statements and retirements. Prior migrations retain their existing behavior. A declared expansion still requires review for compatibility at the protocol and data levels.

An expansion may replace an auxiliary index in one transaction when the old release can still use the same columns, predicates and writes. Declare the replacement with `replaceIndex` and create the new index in the expansion. Before dropping the original, the runner checks that it enforces no uniqueness, exclusion or replica identity and that its replacement is valid and belongs to the same table. Data and schema interfaces still follow the release-based retirement and contract phases.

A migration that must remove a predecessor’s access to plaintext credentials requires an exclusive runtime rollout. It waits for older machine registrations to clear and publishes only the target release for that upgrade.
