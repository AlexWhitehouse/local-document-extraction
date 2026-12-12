# Rendering overlap

Historical measurements. Run settings, profiles and full comparison tables are archived in `git show 14abab4:backend-go/OPTIMIZATION-BENCHMARKS.md`.

## Matched rendering result

Both sides use the same two-page colored PDF, six workers, 96 local permits and
96 model slots, 24 submitters, backlog 192, a 40-second load window and ten-second
warm-up. Every packet produces two one-page Documents and makes the same five
model calls. **Both sides include the new Source flush barriers.** The baseline
uses serial encoding and 32-operation worker recycling; the final configuration
overlaps encoding and allows 128 operations.

| Metric | Serial baseline | Final | Final repeat |
| --- | ---: | ---: | ---: |
| Completed Documents/s | 22.03 | **30.54** | **31.03** |
| Full-packet p95 | 22.91 s | 19.94 s | 19.96 s |
| Child lifecycle p95 | 8.12 s | 5.94 s | 6.36 s |
| Peak app process-tree RSS | 2.11 GiB | 2.29 GiB | 2.23 GiB |
| Renderer process starts | 19 | 6 | 6 |
| All completed Documents | 1,128 | 1,338 | 1,318 |

Both runs use the earlier PDF.js renderer.

See [the processor guide](README.md) for current rendering and artifact ownership.

## PDFium rendering verification

Matched runs on one six-vCPU, 11.4 GiB host compare `main` (PDF.js with the fast
encoder and overlap) with PDFium rendering and the reduced adapter round trips.
Both use the same harness, `rendered-pages` mode, 96 local/model permits, six
renderers, 24 submitters, backlog 192, a 40-second window with a ten-second warm-up
and a zero-delay simulated provider. `LOOPBACK_BENCH_FIXTURE=scan` replaces each
vector page with a 200 DPI grayscale JPEG, as a scanner produces.

| Fixture and scenario | PDF.js Documents/s | PDFium Documents/s | Change |
| --- | ---: | ---: | ---: |
| Vector, explicit Template | 17.60 | 44.90 | 2.6× |
| Vector, split + automatic Template | 27.93 | 56.43 | 2.0× |
| Scanned, explicit Template | 2.42 | 16.88 | 7.0× |
| Scanned, split + automatic Template | 2.13 | 26.46 | 12.4× |

Every accepted Document completed. Peak process-tree RSS fell from 2.3 GiB to 1.4–1.6 GiB. See the [PDFium ADR](../backend/docs/adr/0023-pdfium-rendering-and-fewer-adapter-round-trips.md) for the decision and qualification context.
