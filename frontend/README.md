# Frontend

Follow [source development](../CONTRIBUTING.md#run-the-app-for-development) to start Bun and Vite. See the [frontend context](CONTEXT.md) for route, editor and request lifetimes.

| Path | Responsibility |
| --- | --- |
| [src/main.jsx](src/main.jsx) | React entry point |
| [src/ApplicationBootstrap.jsx](src/ApplicationBootstrap.jsx) | Loads public runtime settings from `/v1/config` before showing the app |
| [src/App.jsx](src/App.jsx) | Composes the session, Workspace selection, route and feature controllers |
| [src/lib/appRoutes.js](src/lib/appRoutes.js) | Parses and formats app routes |
| [src/lib/appRuntime.js](src/lib/appRuntime.js) and [src/lib/authClient.js](src/lib/authClient.js) | Browser network boundary |
| [src/features](src/features/) | Feature UI and state |
| [src/features/ui](src/features/ui/) and [src/features/layout](src/features/layout/) | Shared UI, accessibility and layout primitives |

Use [UI guidelines](../docs/agents/ui-guidelines.md) for feedback, components, tokens and copy. See [test commands](../docs/testing-strategy.md#commands) for Vitest and browser verification.
