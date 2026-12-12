import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import tseslint from "typescript-eslint";

const nativeDialogGlobals = [
  { name: "confirm", message: "Use confirmDialog from features/ui/confirm.jsx." },
  { name: "alert", message: "Use a toast or an inline message." },
  { name: "prompt", message: "Use a form in a ModalDialog." },
];

// Browser network access goes through the transports that own session, recovery and caching rules.
const frontendTransports = [
  "frontend/src/lib/appRuntime.js",
  "frontend/src/lib/runtimeConfiguration.js",
  "frontend/src/features/evaluations/useEvaluations.js",
  "frontend/src/features/workspaces/useWorkspaceLiveUpdates.js",
];

const networkGlobals = ["fetch", "WebSocket", "XMLHttpRequest", "EventSource"].map((name) => ({
  name,
  message: "Use the request function from the Workspace or app transport (lib/appRuntime.js).",
}));

const productErrorEnvelope = {
  selector:
    "CallExpression[callee.object.name='Response'][callee.property.name='json'] > ObjectExpression > Property[key.name='error']",
  message: "Render product API errors with errorResponse or httpErrorResponse from lib/http.ts.",
};

const workbookDynamicImport = {
  selector: "ImportExpression[source.value=/(^exceljs$|jobExportWorkbook)/]",
  message: "Run workbook builds through localJobExportWorker so the API process does not load ExcelJS.",
};

const errorProtocolOwners = ["backend/src/lib/http.ts", "backend/src/mcp/server.ts", "backend/src/mcp/authorization.ts"];

const rawErrorMessages = ["", "ChainExpression > "].map((chain) => ({
  selector: `JSXExpressionContainer > ${chain}MemberExpression[property.name='message'][object.name=/^(error|err|e|failure|reason)$/]`,
  message: "Don't render raw error messages; use describeError from lib/describeError.js.",
}));

// Copying gives the same feedback everywhere through one helper.
const clipboardWrite = {
  selector: "CallExpression[callee.object.property.name='clipboard'][callee.property.name=/^write(Text)?$/]",
  message: "Copy through copyWithFeedback from lib/copyWithFeedback.js.",
};

const postgresImport = {
  name: "pg",
  allowTypeImports: true,
  message: "Open PostgreSQL connections through postgresConnection.ts.",
};

const postgresDriverImports = [
  postgresImport,
  { name: "postgres", message: "Open PostgreSQL connections through postgresConnection.ts." },
  { name: "bun", importNames: ["SQL", "sql", "postgres"], allowTypeImports: true, message: "Open PostgreSQL connections through postgresConnection.ts." },
];

const postgresConnectionSyntax = [
  "ImportExpression[source.value=/^(pg($|\\/)|postgres($|\\/)|bun$)/]",
  "CallExpression[callee.name='require'][arguments.0.value=/^(pg($|\\/)|postgres($|\\/)|bun$)/]",
  "MemberExpression[object.name='Bun'][property.name=/^(SQL|sql|postgres)$/]",
].map((selector) => ({ selector, message: "Open PostgreSQL connections through postgresConnection.ts." }));

const postgresConnectionModule = ["**/postgresConnection", "**/postgresConnection.ts", "**/postgresConnection.js"];

const rawPostgresPool = {
  group: postgresConnectionModule,
  importNames: ["createPostgresPool"],
  message: "Use a restricted application pool or a specific PostgreSQL maintenance operation.",
};

// Owner-role sessions bypass row-level security, so only the PostgreSQL infrastructure modules open them.
const postgresInfrastructureModules = [
  "backend/src/postgresCapturedMail.ts",
  "backend/src/postgresInstallationRecovery.ts",
  "backend/src/postgresMigrationRunner.ts",
  "backend/src/postgresProvisioning.ts",
  "backend/src/postgresWorkspaceErasure.ts",
];

const postgresMaintenanceSessions = {
  group: postgresConnectionModule,
  importNames: ["withPostgresMaintenanceSession", "withPostgresMaintenanceTransaction", "withPostgresMaintenanceDatabase"],
  message: "Call a specific maintenance operation from a PostgreSQL infrastructure module.",
};

const s3Imports = [
  { name: "bun", importNames: ["S3Client"], allowTypeImports: true, message: "Create object storage clients through s3Client.ts." },
  { name: "aws4fetch", message: "Sign S3 bucket requests through s3Client.ts." },
];

const bunS3Globals = {
  selector: "MemberExpression[object.name='Bun']:matches([property.name=/^(S3Client|s3)$/], [property.value=/^(S3Client|s3)$/])",
  message: "Create and use S3 clients through s3Client.ts.",
};

function backendLibraryImports(paths, workbooks = false, postgresDriverOwner = false, postgresInfrastructure = false) {
  const patterns = postgresDriverOwner ? [] : [rawPostgresPool, ...postgresInfrastructure ? [] : [postgresMaintenanceSessions], {
    group: ["pg/**", "postgres/**"],
    message: "Open PostgreSQL connections through postgresConnection.ts.",
  }];

  return ["error", {
    paths: workbooks ? [...paths, { name: "exceljs", message: "Build workbooks in jobExportWorkbook.ts." }] : paths,
    patterns: workbooks ? [
        ...patterns,
        {
          group: ["**/jobExportWorkbook", "**/jobExportWorkbook.*"],
          allowTypeImports: true,
          message: "Run workbook builds through localJobExportWorker so the API process does not load ExcelJS.",
        },
      ] : patterns,
  }];
}

const unusedVariables = {
  argsIgnorePattern: "^_",
  caughtErrors: "none",
  caughtErrorsIgnorePattern: "^_",
  varsIgnorePattern: "^_",
};

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/build/**",
      "**/coverage/**",
      "**/*.tsbuildinfo",
      ".claude/worktrees/**",
      ".scratch/**",
      "tools/oxlint/anti-slop/**",
    ],
  },
  {
    files: ["backend/**/*.ts", "shared/**/*.ts", "scripts/**/*.ts"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: "latest",
      parserOptions: { tsconfigRootDir: import.meta.dirname },
      globals: {
        ...globals.node,
        ...globals.browser,
        Bun: "readonly",
      },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": ["error", unusedVariables],
    },
  },
  {
    files: ["e2e/**/*.ts", "playwright.config.ts"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: "latest",
      parserOptions: { tsconfigRootDir: import.meta.dirname },
      globals: {
        ...globals.node,
        Bun: "readonly",
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", unusedVariables],
    },
  },
  {
    files: ["backend/src/**/*.ts"],
    ignores: ["backend/src/**/*.test.ts", "backend/src/testing/**", "backend/src/testSupport/**"],
    rules: {
      "@typescript-eslint/no-restricted-imports": backendLibraryImports([...postgresDriverImports, ...s3Imports], true),
    },
  },
  {
    files: ["backend/src/jobExportWorker.ts", "backend/src/jobExportWorkbook.ts"],
    rules: { "@typescript-eslint/no-restricted-imports": backendLibraryImports([...postgresDriverImports, ...s3Imports]) },
  },
  {
    files: ["backend/src/postgresConnection.ts"],
    rules: { "@typescript-eslint/no-restricted-imports": backendLibraryImports(s3Imports, true, true) },
  },
  {
    files: postgresInfrastructureModules,
    rules: { "@typescript-eslint/no-restricted-imports": backendLibraryImports([...postgresDriverImports, ...s3Imports], true, false, true) },
  },
  {
    files: ["backend/src/s3Client.ts"],
    rules: { "@typescript-eslint/no-restricted-imports": backendLibraryImports(postgresDriverImports, true) },
  },
  {
    files: ["scripts/**/*.ts", "backend/benchmarks/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": backendLibraryImports(postgresDriverImports),
      "no-restricted-syntax": ["error", ...postgresConnectionSyntax],
    },
  },
  {
    // Installation configuration owns operator settings. The exceptions launch child processes
    // with their own environment contracts.
    files: ["backend/src/**/*.ts", "shared/**/*.ts"],
    ignores: [
      "**/*.test.ts",
      "backend/src/localConfiguration.ts",
      "backend/src/testing/**",
      "backend/src/goProcessor.ts",
      "backend/src/lib/pdfProcessPool.ts",
    ],
    rules: {
      "no-restricted-properties": [
        "error",
        { object: "process", property: "env", message: "Read settings through localConfiguration.ts." },
        { object: "Bun", property: "env", message: "Read settings through localConfiguration.ts." },
      ],
    },
  },
  {
    // Shared contracts run in both the browser and Bun, so they use neither host's globals.
    files: ["shared/**/*.ts"],
    ignores: ["shared/**/*.test.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        ...["Bun", "process", "window", "document", "navigator", "localStorage", "sessionStorage"].map((name) => ({
          name,
          message: "Shared contracts are runtime-neutral; pass host values in from the caller.",
        })),
      ],
    },
  },
  {
    // Product API errors share one envelope; protocol owners render their own.
    files: ["backend/src/**/*.ts"],
    ignores: ["backend/src/**/*.test.ts", "backend/src/testing/**", "backend/src/testSupport/**", "backend/src/s3Client.ts"],
    rules: {
      "no-restricted-syntax": ["error", productErrorEnvelope, workbookDynamicImport, bunS3Globals, ...postgresConnectionSyntax],
    },
  },
  {
    files: ["backend/src/s3Client.ts"],
    rules: { "no-restricted-syntax": ["error", productErrorEnvelope, workbookDynamicImport, ...postgresConnectionSyntax] },
  },
  {
    // The error envelope's owner and the JSON-RPC and OAuth protocol owners keep the other backend rules.
    files: errorProtocolOwners,
    rules: { "no-restricted-syntax": ["error", workbookDynamicImport, bunS3Globals, ...postgresConnectionSyntax] },
  },
  {
    files: ["backend/src/postgresConnection.ts"],
    rules: { "no-restricted-syntax": ["error", productErrorEnvelope, workbookDynamicImport, bunS3Globals] },
  },
  {
    files: ["backend/**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-non-null-asserted-optional-chain": "off",
    },
  },
  {
    files: ["frontend/**/*.{js,jsx}"],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      parserOptions: {
        ecmaFeatures: {
          jsx: true,
        },
      },
      globals: {
        ...globals.browser,
      },
    },
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          caughtErrors: "none",
          varsIgnorePattern: "^React$|^_",
        },
      ],
      "react-hooks/exhaustive-deps": "error",
      "react-hooks/rules-of-hooks": "error",
      "react-refresh/only-export-components": [
        "warn",
        {
          allowConstantExport: true,
        },
      ],
    },
  },
  {
    // Native dialogs can't be labelled or styled; use confirmDialog from features/ui/confirm.jsx.
    files: ["frontend/src/**/*.{js,jsx}"],
    ignores: ["frontend/src/**/*.test.{js,jsx}", "frontend/src/test/**"],
    rules: {
      "no-restricted-globals": ["error", ...nativeDialogGlobals, ...networkGlobals],
      "no-restricted-properties": [
        "error",
        { object: "window", property: "confirm", message: "Use confirmDialog from features/ui/confirm.jsx." },
        { object: "window", property: "alert", message: "Use a toast or an inline message." },
        { object: "window", property: "prompt", message: "Use a form in a ModalDialog." },
        ...["window", "globalThis", "self"].flatMap((object) =>
          networkGlobals.map(({ name, message }) => ({ object, property: name, message })),
        ),
      ],
      "no-restricted-imports": [
        "error",
        { name: "sonner", message: "Report outcomes through lib/notify.js so every toast uses the shared messages." },
      ],
      "no-restricted-syntax": ["error", ...rawErrorMessages, clipboardWrite],
    },
  },
  {
    files: ["frontend/src/lib/copyWithFeedback.js"],
    rules: { "no-restricted-syntax": ["error", ...rawErrorMessages] },
  },
  {
    files: frontendTransports,
    rules: { "no-restricted-globals": ["error", ...nativeDialogGlobals] },
  },
  {
    // The toast library is wired up in exactly two places: the notifier and the root Toaster.
    files: ["frontend/src/lib/notify.js"],
    rules: { "no-restricted-imports": "off" },
  },
  {
    files: ["frontend/src/App.jsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        { name: "sonner", allowImportNames: ["Toaster"], message: "App mounts only the Toaster; toasts go through lib/notify.js." },
      ],
    },
  },
);
