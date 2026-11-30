# Retained Source Files

An installation stores every **Source file** in its S3-compatible installation bucket. It can also keep the original after processing so authorized users can view it beside the extraction results or download it. [Workspace-owned storage](0029-workspace-owned-source-storage.md) can hold a Workspace's retained originals.

## Retention and publication

- `SOURCE_ORIGINAL_RETENTION_ENABLED` defaults to `false` and applies to new installation originals. Workspace owners and admins can opt out of keeping new originals. An active Workspace bucket makes retention available independently of the installation setting.
- Admission records the retention decision and destination once. When the installation bucket holds the original, one object serves both processing and retention. The processing reference uses `source.retained` as a logical key, and `retained_object_key` identifies its bytes. A Workspace bucket holds its own retained copy while working Sources stay in the installation bucket.
- Original publication records a `preparing` entry in the control manifest, writes the object, commits the product row and object key, then links the manifest entry. The product transaction is the acceptance point. A failed write returns retryable `503 source_storage_unavailable`. Recovery links interrupted publications when the owner references the key and releases unreferenced objects.
- Admission waits for S3 to acknowledge the Source PUT before committing a claimable job or packet. Materialization applies the same ordering to each child. If the admitting machine exits and its lease expires, another machine can recover the job and read its Source from the bucket.
- `GET|HEAD /v1/jobs/:jobId/source` streams the original after Workspace authorization with `private, no-store` and `nosniff`. The browser uses an object URL for viewing and releases it when it leaves the Document. Retrieval distinguishes a missing key from a temporary storage failure.

## Installation bucket keys

Physical keys begin with `<prefix><installation namespace>/workspaces/<workspaceId>/`. The prefix comes from `DOCUMENT_EXTRACTION_S3_PREFIX`. The namespace is stored in the control database and must travel with the installation. Working and staging metadata records bucket-relative keys beginning with `workspaces/`. Retained metadata records full object keys and resolves the destination through the manifest.

| Relative to the Workspace prefix | Contents |
| --- | --- |
| `working/jobs/<jobId>/<attemptUUID>/source.<ext>` | Working job or packet Source. A PDF view uses `source.pdfview`, which holds a JSON page list followed by a newline and the child-owned PDF bytes. The earlier `source.view` and `source.backing` pair remains readable. |
| `staging/<purpose>/<uuid>` | In-flight multipart, template sample, Evaluation and MCP upload bytes. |
| `jobs/<jobId>/<uuid>.<ext>` | Retained job or child original. |
| `packets/<packetId>/<uuid>.<ext>` | Retained packet original. |
| `evaluation-documents/<documentId>/<uuid>.<ext>` | Saved Evaluation document original. |

Each attempt uses a fresh UUID. The installation's signed PUT sends `If-None-Match: *` so an existing object key cannot be overwritten. A PDF view's backing is independent of the parent packet. The working `source.retained` reference has no corresponding object and is resolved through its retained-original key. [Moving originals](0030-moving-retained-originals.md) writes fresh destination keys and retires the old keys through the manifest.

`installationSourceFiles.ts` implements the working and staging interface, including `resolveProcessingSource`, `createPdfView`, `deleteBatch`, `eraseWorkspace` and `sweepStaging`. `s3SourceObjectStore.ts` implements `put`, `bytes`, `open`, paginated `list`, `delete` and `deleteMany`. `s3Client.ts` owns S3 client creation and signing.

An installation export should follow working and staging references in its metadata snapshot and retained references in the manifest. A legacy `source.view` also needs its sibling backing object. A `source.retained` working reference is covered by the manifest entry. Originals in Workspace buckets can be exported by reference. A full bucket relocation can copy objects by key and reconcile additions and deletions at cutover because object contents are immutable.

## Scratch and deletion

- Each machine caches up to 512 MiB of reusable Source data under `scratch/source-cache`. Least-recently-used files are evicted first. Go and PDF workers use private active files or hard links under `scratch/active`. Removing the reusable cache preserves active links and the next cache miss fetches from the bucket.
- Successful processing wakes the background retention sweep after committing the result. The sweep claims cleanup durably and uses S3 multi-object delete for groups of up to 16 Sources. Single-key retries handle failed or partial batches. Shutdown stops taking new batches. Terminal rows and cleanup intents let a later sweep resume after interruption. Failed work keeps its Source for the configured recovery window. Cleanup also removes a legacy PDF view's separate backing object.
- Staging objects are released when their request or MCP upload settles or expires. A sweep reclaims staging objects older than 24 hours, including interrupted requests.
- Document deletion persists a working-file cleanup intent and marks retained originals for asynchronous manifest cleanup. Workspace hard erase removes its working and staging prefixes and marks all of its retained originals for manifest cleanup, including originals in Workspace buckets. Object deletion is idempotent.
- Setup verifies that the installation bucket has no versioning or Object Lock. Runtime credentials need permission to list the bucket and read, write and delete objects. Operators can rotate credentials while keeping the bucket location fixed.
