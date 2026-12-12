# Module interfaces are what other modules import

Round 3 of the architecture work found unused runtime exports in every area. They included forwarding components, statistics helpers, guards, error classes and configuration constants that only their own module used. An agent reading a module cannot tell a private helper from a contract other code depends on when both are exported. Widening the interface this way also makes harmless internal changes look risky and leaves dead code in place.

`bun run lint:architecture` now fails when a production value export has no importer outside its module. It reuses the import graph that already checks cycles and runtime layers. It counts named, default, namespace, re-export and dynamic imports, including those from tests and tooling. A test that pins a helper's behaviour therefore keeps that export legitimate. `bun scripts/generateDependencyGraph.ts --exports` reports exports that only tests or only tooling import, for review rather than as a failure. [Export report](../dependency-graph.md#export-report)

Types are exempt. An exported signature often names its parameter and result types. Making them private would force callers to recreate the type or use utility extraction, which is worse than a type the module does not use itself. Keeping the rule to runtime values catches dead code and accidental surface area without debating type visibility.

A framework could also load exports by convention, such as a route file or a plugin entry. This repository has no such production modules today. Add a narrow exemption in the checker with the convention that requires it, rather than exporting from the module "just in case".
