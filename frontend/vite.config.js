import { defineConfig, loadEnv } from "vite";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { availableParallelism } from "node:os";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

export default defineConfig(({ mode }) => {
  const environment = { ...loadEnv(mode, repositoryRoot, ""), ...process.env };
  const target = environment.DEV_API_ORIGIN || `http://127.0.0.1:${environment.PORT || 8787}`;
  const origin = new URL(target);

  if (
    !["http:", "https:"].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  ) {
    throw new Error("DEV_API_ORIGIN must be an HTTP(S) origin without credentials or a path.");
  }

  return {
    test: {
      environment: "jsdom",
      environmentOptions: {
        jsdom: {
          url: "http://localhost:5173",
        },
      },
      setupFiles: ["./src/test/setup.js"],
      // Reuse one jsdom per worker instead of building one per file, which took a
      // third of the run. src/test/setup.js resets the DOM, storage and globals.
      isolate: false,
      // Workers past eight add CPU time and memory but no speed: on 24 cores, 12 workers
      // finish no sooner than 8, and 23 take longer while using about twice the CPU and memory.
      maxWorkers: Math.min(8, Math.max(1, availableParallelism() - 1)),
    },
    build: {
      rolldownOptions: {
        // sonner ships a React Server Components "use client" directive, which
        // means nothing in this client-only SPA.
        onwarn(warning, warn) {
          if (warning.code === "MODULE_LEVEL_DIRECTIVE" && warning.message.includes('"use client"')) return;
          warn(warning);
        },
      },
    },
    server: {
      port: 5173,
      proxy: {
        "/api/auth": {
          target: origin.origin,
          changeOrigin: true,
        },
        "/v1": {
          target: origin.origin,
          changeOrigin: true,
          ws: true,
        },
        // MCP protocol endpoint and OAuth discovery. Only the exact /mcp path is the
        // protocol; /mcp/connect, /mcp/approvals/* and /mcp/uploads/* are SPA pages.
        "^/mcp(?:[?#].*)?$": {
          target: origin.origin,
          changeOrigin: true,
        },
        "/.well-known": {
          target: origin.origin,
          changeOrigin: true,
        },
      },
    },
  };
});
