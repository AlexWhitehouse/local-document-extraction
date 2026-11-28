# Runtime dependency direction

The browser, the Bun HTTP server and MCP each have composition entry points. Importing one of those entry points from a feature made basic operations depend on the code that installs them. In the backend this connected packet, search, Template assistance and MCP routes in a single runtime import cycle. In the browser the confirmation renderer imported a modal that could itself request confirmation.

Product HTTP operations and Workspace authorization now sit below both protocol entry points. MCP tool registration depends on its own tool context. Modal focus, inert state and dismissal live together in the surface used by both the public modal and the imperative confirmation dialog. Their independent mounting lifetimes matter when a session ends or a parent unmounts.

Use a shared pure contract when multiple hosts implement the same product rule. Keep transport errors, persistence, component lifetime and feature-specific presentation with the callers that own them. For example, the cost stage order governs search totals, export columns and charts. A split child's share of a packet receipt still requires packet lineage, and its column header describes that allocation.

Passing the server or a growing handler collection through every caller would keep the same coupling behind another interface. Deferred imports would change loading order while retaining the dependency. Direct imports from the module that owns the operation allow either protocol to use it independently.

The root lint job checks the same module graph that developers can inspect. It follows literal static imports, re-exports, dynamic imports and CommonJS require calls. It checks for cycles, direct dependencies between the two production runtime trees, and host-specific imports from shared contracts. Integration tests can exercise the real browser adapter against the local server. Production cycles through type imports also fail lint. They make otherwise independent changes depend on private details in both directions. Go enforces acyclic package imports during its build. Cross-process dependencies use the contracts in the context map and integration suites.

Production source imports stay within the owning runtime or shared production contracts. This closes indirect dependencies through tool and test modules, which can legitimately depend on either runtime. A fixture exercises both allowed and forbidden edges through the same CLI used for release archives. Root tests and CI also run the CSS policy and Source storage setup suites.
