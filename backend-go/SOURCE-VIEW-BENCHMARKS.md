# Logical PDF Sources and shared pages

Historical measurements. Run settings, profiles and full comparison tables are archived in `git show 14abab4:backend-go/SOURCE-VIEW-BENCHMARKS.md`.

## Matched split comparison

Both runs use the identical two-page colored PDF, fast lossless PNG, six renderers,
96 local permits, 96 model slots, 24 submitters, a 192-upload backlog, zero provider
delay and a 40-second load window with ten seconds excluded for warm-up. Each
packet produces two one-page Documents with five model calls total.

| Metric | Previous implementation, fresh baseline | Final implementation |
| --- | ---: | ---: |
| Completed Documents/s | 9.37 | **20.86** |
| Completed packets/s | 4.43 | **10.37** |
| Complete packet p95 | 46.17 s | **24.12 s** |
| Child lifecycle p95 | 20.39 s | **8.24 s** |
| All completed Documents | 706 | 1,128 |
| Peak app process-tree RSS | 2.23 GiB | 2.09 GiB |

The [Source views ADR](../backend/docs/adr/0020-logical-pdf-sources-and-shared-pages.md) describes page ownership and reuse.
