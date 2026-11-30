# Retained Source Files

The current database and Source manifest design is recorded in [Shared PostgreSQL and object storage for multi-machine installations](../../../docs/adr/0005-shared-postgresql-and-object-storage.md).

An installation can keep each Document's original **Source file**. Authorized users can view it beside the Extraction results or download it. Retention is an installation capability. Each Workspace can disable retention. [Workspace-owned Source storage](0029-workspace-owned-source-storage.md) later let a Workspace use its own S3-compatible bucket.

## Retention and publication

- `SOURCE_ORIGINAL_RETENTION_ENABLED` defaults to `false` and applies to new installation originals. Workspace owners and admins can opt out of keeping new originals. An active Workspace bucket makes retention available independently of the installation setting.
- Admission records the retention decision and destination once. When the installation bucket holds the original, one object serves both processing and retention. The processing reference uses `source.retained` as a logical key, and `retained_object_key` identifies its bytes. A Workspace bucket holds its own retained copy while working Sources stay in the installation bucket.
- Original publication records a `preparing` entry in the control manifest, writes the object, commits the product row and object key, then links the manifest entry. The product transaction is the acceptance point. A failed write returns retryable `503 source_storage_unavailable`. Recovery links interrupted publications when the owner references the key and releases unreferenced objects.
- Admission records the working Source key before the PUT and waits for S3 to acknowledge it before accepting a job or packet. Acceptance consumes that intent in the same transaction that commits the exact key. Cleanup retries abandoned uploads after the late-write window.
- Materialization reserves a fresh key per child attempt and requires that key when publishing the child. A superseded key is queued for cleanup by the reservation transaction. A temporary storage outage defers processing for recovery, and a confirmed missing object has its own failure code.
- `GET|HEAD /v1/jobs/:jobId/source` streams the original after Workspace authorization with `private, no-store` and `nosniff`. The browser uses an object URL for viewing and releases it when it leaves the Document. Retrieval distinguishes a missing key from a temporary storage failure.

## Installation bucket keys

Physical keys begin with `<prefix><installation namespace>/workspaces/<workspaceId>/`. The prefix comes from `DOCUMENT_EXTRACTION_S3_PREFIX`. The namespace is stored in the control database and must travel with the installation. Working and staging metadata records bucket-relative keys beginning with `workspaces/`. Retained metadata records full object keys and resolves the destination through the manifest.

| Relative to the Workspace prefix | Contents |
| --- | --- |
| `working/jobs/<jobId>/<attemptUUID>/source.<ext>` | Working job or packet Source. New packet children have a standalone `source.pdf` containing their selected pages. Existing packed `source.pdfview` objects and `source.view` plus `source.backing` pairs remain readable. |
| `staging/<purpose>/<uuid>` | In-flight multipart, template sample, Evaluation and MCP upload bytes. |
| `jobs/<jobId>/<uuid>.<ext>` | Retained job or child original. |
| `packets/<packetId>/<uuid>.<ext>` | Retained packet original. |
| `evaluation-documents/<documentId>/<uuid>.<ext>` | Saved Evaluation document original. |

Each attempt uses a fresh UUID. The installation's signed PUT sends `If-None-Match: *` so an existing object key cannot be overwritten. The working `source.retained` reference has no corresponding object and is resolved through its retained-original key. [Moving originals](0030-moving-retained-originals.md) writes fresh destination keys and retires the old keys through the manifest.

`installationSourceFiles.ts` implements the working and staging interface, including `resolveProcessingSource`, `eraseWorkspace` and `sweepStaging`. `s3SourceObjectStore.ts` implements `put`, `bytes`, `open`, paginated `list` and `delete`. `s3Client.ts` owns S3 client creation and signing.

An installation export should follow working and staging references in its metadata snapshot and retained references in the manifest. A legacy `source.view` also needs its sibling backing object. A `source.retained` working reference is covered by the manifest entry. Originals in Workspace buckets can be exported by reference. A full bucket relocation can copy objects by key and reconcile additions and deletions at cutover because object contents are immutable.

## Scratch and deletion

- Each machine caches up to 512 MiB of reusable Source data under `scratch/source-cache`. Eviction and Workspace erasure use the on-disk inventory shared by local processes. Least-recently-used files are evicted first. Go and PDF workers use private active files or hard links under `scratch/active`. Removing the reusable cache preserves active links and the next cache miss fetches from the bucket. Evaluation and Template consumers can restore missing scratch files from their staging keys.
- Successful processing commits the result, then deletes the working Source before releasing its extraction permit. The retention sweep retries interrupted cleanup from durable terminal rows and cleanup intents. Failed work keeps its Source for the configured recovery window. Cleanup also removes a legacy PDF view's separate backing object.
- Staging objects are released when their request or MCP upload settles or expires. A sweep reclaims staging objects older than 24 hours, including interrupted requests.
- Document deletion persists a working-file cleanup intent and marks retained originals for asynchronous manifest cleanup. Workspace hard erase removes its working and staging prefixes and marks all of its retained originals for manifest cleanup, including originals in Workspace buckets. Background reconciliation retries interrupted erasures with backoff. Object deletion is idempotent.
- Setup verifies that the installation bucket has no versioning or Object Lock, rejects a duplicate conditional PUT, and preserves the original bytes. Runtime credentials need permission to list the bucket and read, write and delete objects. Operators can rotate credentials while keeping the bucket location fixed.
