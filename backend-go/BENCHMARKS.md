# Go migration throughput

Historical measurements. Run settings, profiles and full comparison tables are archived in `git show 14abab4:backend-go/BENCHMARKS.md`.

## Method

The host has six reported CPUs (Intel Haswell virtual CPU), 11.4 GiB RAM and an
ext4 filesystem on `/dev/sda1`. The physical disk medium is not identified.
Bun is 1.4.2 and Go is 1.27.1. Each comparison runs sequentially on the same host,
without test/build workloads running alongside it.

The main comparison uses 60 seconds of load per scenario, excluding the first
10 seconds from throughput, 24 active Document permits, 24 submitters and a backlog
of 24 uploads. Both versions receive identical fixture bytes: a two-page PDF with
1 MiB of deterministic incompressible attachment data in inline mode, and a
two-page text/vector PDF in rendered mode. Split workloads produce two extracted
Documents per upload. Templates and model replies are deterministic.

The shared Bun preparation memory setting is 512 MiB. The Go processor instead
bounds preparation through separate worker pools and artifact limits; its memory
budget is not identical. Reported RSS sums the complete application process tree,
including PDF workers, and can double-count shared pages. Higher throughput must
be assessed alongside this memory tradeoff. The six-renderer setting was selected
for this host, not asserted as an optimal setting for every machine.

Completed Documents/second is calculated from persisted completion timestamps
inside the measurement window. A `202` alone never counts as completed work. All
accepted work must drain, and model-stage counts must match the workload. Expected
`503` capacity responses are counted separately; they are not lost accepted work.
Successful admission response times cover upload transfer through reading the
`202` response body, exclude rejected requests, and are separate from lifecycle
latency. Backlog-limited acceptance rate is not an admission-only capacity claim.

## Main comparison

| PDF mode / scenario | Bun Documents/s | Go Documents/s | Speedup | p95 ms, Bun → Go | Peak tree MiB, Bun → Go |
| --- | ---: | ---: | ---: | ---: | ---: |
| inline-pdf / explicit | 45.42 | 66.13 | 1.46× | 172 → 519 | 798 → 770 |
| inline-pdf / automatic | 31.31 | 45.45 | 1.45× | 285 → 792 | 803 → 791 |
| inline-pdf / split-explicit | 38.86 | 45.74 | 1.18× | 1,731 → 1,759 | 949 → 1005 |
| inline-pdf / split-automatic | 23.05 | 35.24 | 1.53× | 6,543 → 2,229 | 944 → 1045 |
| rendered-pages / explicit | 4.40 | 8.30 | 1.89× | 8,964 → 5,262 | 723 → 1603 |
| rendered-pages / automatic | 2.08 | 7.88 | 3.79× | 20,966 → 5,416 | 700 → 1610 |
| rendered-pages / split-explicit | 4.00 | 7.12 | 1.78× | 22,041 → 12,723 | 802 → 1781 |
| rendered-pages / split-automatic | 2.64 | 7.18 | 2.72× | 32,626 → 12,162 | 799 → 1793 |

All 22,521 accepted Documents across these two runs completed successfully.
There were no missing Documents, unexpected model-stage counts, invalid gateway
requests, network errors or drain failures.

The archived reports include the full run settings and aggregate evidence.
[Bun](https://github.com/AlexWhitehouse/local-document-extraction/blob/14abab4/backend-go/benchmarks/results/bun-saturation.json) ·
[Go](https://github.com/AlexWhitehouse/local-document-extraction/blob/14abab4/backend-go/benchmarks/results/go-saturation.json)

Throughput improves in every scenario, but latency does not uniformly improve:
explicit and automatic inline Documents have higher lifecycle p95 in the Go run.
This is a saturation/queueing tradeoff, not evidence of lower latency at all loads.
Rendered workloads benefit most from parallel preparation and reuse, while also
using more memory. The figures are single long passes, supported by shorter tuning
runs; they are not confidence intervals or universal capacity guarantees.

Run the current end-to-end workload from the repository root. [Performance checks](../docs/performance.md#benchmarks)
