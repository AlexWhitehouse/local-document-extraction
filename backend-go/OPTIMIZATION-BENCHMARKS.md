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
