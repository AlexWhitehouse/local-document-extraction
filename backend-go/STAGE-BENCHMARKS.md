# Stage capacity and PDF encoding

Historical measurements. Run settings, profiles and full comparison tables are archived in `git show 14abab4:backend-go/STAGE-BENCHMARKS.md`.

## Seven-second provider responses

The example allowance of 1,500 simultaneous model requests implies an ideal
**214.3 calls/s** at seven seconds/request. That means 214.3 Documents/s for
explicit extraction, 107.1 for automatic classification plus extraction, and
85.7 extracted Documents/s for this two-child split-plus-classification fixture
(five calls produce two Documents). These are arithmetic ceilings, not measured
provider utilization. Real provider token limits and latency distributions can
lower them.

Every run below uses the same 1,052,228-byte, two-page PDF through the authenticated
public API, durable persistence and result handling. All accepted work drains.

| Implementation/tuning | Completed Documents/s | Peak provider calls | Completion p95 | Peak app process-tree RSS |
| --- | ---: | ---: | ---: | ---: |
| First Go implementation: 24 permits held during provider waits | 3.78 | 24 | 62.9 s | 839 MiB |
| Release provider waits; small 192-upload backlog | 26.39 | 232 | 8.23 s | 836 MiB |
| Dedicated control connections; 2,000-upload backlog, 24 local permits | 40.80 | 1,336 | 30.14 s | 939 MiB |
| Same, 96 local permits | 66.15 | 544 | 8.02 s | 938 MiB |
| Warm inspectors and batch remaining cleanup writes | 75.87 | 582 | 7.99 s | 1,071 MiB |

The final three runs used matching 60-second load windows with a 20-second warm-up. Earlier runs also varied backlog and permit counts.

See the [resource ordering ADR](../backend/docs/adr/0035-resource-ordering-in-go-processing.md) for current permit and credit order.
