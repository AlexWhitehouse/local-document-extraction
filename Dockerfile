# syntax=docker/dockerfile:1
ARG BUN_VERSION=1.4.5
ARG GO_VERSION=1.27.1
FROM golang:${GO_VERSION}-bookworm AS go
FROM oven/bun:${BUN_VERSION}-debian AS dependencies
WORKDIR /app
ENV BUN_INSTALL_GLOBAL_STORE=0
COPY package.json bun.lock bunfig.toml ./
COPY backend/package.json backend/package.json
COPY frontend/package.json frontend/package.json
RUN test "bun@$(bun --version)" = "$(bun -p 'require("./package.json").packageManager')"

FROM dependencies AS build
COPY --from=go /usr/local/go /usr/local/go
ENV PATH="/usr/local/go/bin:${PATH}"
RUN bun install --frozen-lockfile
COPY backend-go/ backend-go/
COPY frontend/ frontend/
COPY scripts/buildGo.ts scripts/goBinaries.ts scripts/pdfium.ts scripts/
COPY shared/ shared/
RUN bun run build

FROM dependencies AS production
RUN bun install --frozen-lockfile --production

FROM oven/bun:${BUN_VERSION}-debian
ARG RELEASE_METADATA_BASE64=
WORKDIR /app
ENV PATH="/app/scripts:${PATH}" \
    DOCUMENT_EXTRACTION_STATE_DIR=/scratch/state \
    TMPDIR=/scratch
COPY --from=production /app/node_modules/ node_modules/
COPY --from=production /app/backend/node_modules/ backend/node_modules/
COPY --from=build /app/backend-go/bin/document-extraction /app/backend-go/bin/document-extraction-pdf /app/backend-go/bin/libpdfium.so backend-go/bin/
COPY --from=build /app/backend-go/bin/pdfium-licenses/ backend-go/bin/pdfium-licenses/
COPY backend-go/internal/pdfwire/contract.json backend-go/internal/pdfwire/contract.json
COPY backend-go/internal/pipeline/usage_receipt.json backend-go/internal/pipeline/usage_receipt.json
COPY --from=build /app/frontend/dist/ frontend/dist/
COPY backend/package.json backend/package.json
COPY backend/src/ backend/src/
COPY shared/ shared/
COPY LICENSE ./
COPY scripts/machineRegistry.ts scripts/machineJoinTransport.ts scripts/machineJoinBundle.ts scripts/installationArchive.ts scripts/nativeSmoke.ts scripts/
COPY scripts/scheduledInstallationExport.ts scripts/runScheduledInstallationExport.ts scripts/installationExport.ts scripts/installationObjects.ts scripts/installationPostgres.ts scripts/
COPY --chmod=755 scripts/document-extraction scripts/document-extraction
RUN if [ -n "$RELEASE_METADATA_BASE64" ]; then printf '%s' "$RELEASE_METADATA_BASE64" | base64 -d > release.json; fi \
    && install -d -m 0700 -o 1000 -g 1000 /scratch
USER 1000:1000
EXPOSE 8787
ENTRYPOINT ["/app/scripts/document-extraction"]
CMD ["run"]
