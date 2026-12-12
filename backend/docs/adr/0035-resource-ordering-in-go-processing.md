# Resource ordering in Go processing

Status: implemented for issue #136, item 2. Replaces the artifact reservations taken at PDF admission and the whole-limit reservation for response bodies of unknown length, as measured in the [stage benchmarks](../../../backend-go/STAGE-BENCHMARKS.md). [ADR-0019](0019-go-document-processing-service.md) summarises the result.

Lazy reservations improved utilisation but allowed circular waits. A document holding a renderer could wait for artifact credit held by another document that was waiting for the renderer. Response readers of unknown length could each hold part of the budget while all of them waited to grow. Go now takes resources in one order, so a holder never waits for something only a waiter can release.

## Decision

- **Order.** A preparation takes artifact credit first, then a PDF pool slot, then a worker process (`preparation.go`, `pdf/pool.go`). Work holding a slot never waits for artifact credit, so every credit holder reaches a slot and finishes. Waiting for credit or a slot releases the local permit but keeps durable ownership, as in [ADR-0024](0024-cpu-work-removal-pdfium-subsets-and-deferred-permits.md).
- **Whole-document artifact reservation.** A subset reserves 32 MiB. Rendering reserves 64 MiB for all of a document's eight-page chunks together. Every chunk writes within one shared allowance, so chunks that each fit but overflow together fail before exceeding the reservation. The reservation stays held between chunks and through the retry at maximum compression. It shrinks to the measured size afterwards, and every exit path refunds it.
- **Known response lengths.** A non-negative `Content-Length` is taken whole before reading, so that reader waits while holding nothing. A length above the task's limit is rejected before any credit is taken.
- **Unknown response lengths.** The reader starts with 1 MiB and doubles as bytes arrive, up to the task's limit. Ordinary grants stop short of a reserve of half the response allowance, at most 32 MiB, the largest response Bun requests. One growing reader at a time owns the reserve. It can always grow to a whole response, finish and pass the reserve on.
- **Bounded waits.** The provider call's deadline also bounds waits for response credit. When it expires, the attempt fails as a retryable gateway timeout. Artifact and slot waits end with the run's context.
- **Holding credit.** Response credit stays held through validation and the durable adapter commit, then is released after each attempt.

`GO_RESPONSE_BUFFER_MIB` and `GO_PREPARED_ARTIFACT_MIB` keep their defaults ([processor controls](../../../backend-go/README.md)).

## Consequences

- Queued work holds its worst-case artifact reservation while it waits for a PDF slot. This trades some disk allowance for guaranteed progress.
- The reserve is 32 MiB at every default response allowance (64–512 MiB). At the 64 MiB minimum that is half the allowance, so other readers share the remaining 32 MiB.
- `progress_test.go` and `budget_test.go` in `backend-go/internal/pipeline` cover one renderer finishing two multi-chunk documents that share the budget, four chunked readers against a shared budget, exact limits, aggregate overflow, cancellation, refunds and the provider deadline.
