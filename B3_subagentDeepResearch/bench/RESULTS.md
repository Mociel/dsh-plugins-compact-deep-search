# Deep-research A/B results

All three runs used the same question, the same model route
(`deepseek-account / deepseek-flash`), the same `headless` profile, and the same
machine; only the mounted overlay differed (see `bench/README.md`).

Question:

> Current state of open-source LLM inference engines in 2026: vLLM vs SGLang vs
> TensorRT-LLM — how they differ, how mature each is, and when to choose which.

| arm | overlay | report target | wall time | input tokens | output tokens | total tokens | assistant messages | report words | unique refs | refs reachable at measurement |
|---|---|---|---|---|---|---|---|---|---|---|
| `native` | `deepresearch.native.patch.yml` | unbounded | 329.9s | 269,110 | 39,043 | 308,153 | 18 | 3,447 | 30 | 30 / 30 (100%) |
| `pipeline` | `deepresearch.bench.patch.yml` | ~700 words | 433.5s | 491,112 | 116,518 | 607,630 | 65 | 1,557 | 47 | 44 / 47 (94%) |
| `pipeline-long` | `deepresearch.bench2600.patch.yml` | ~2600 words | 821.0s | 612,270 | 191,351 | 803,621 | 86 | 4,236 | 61 | 52 / 61 (85%) |

Derived:

| arm | refs per second | tokens per reference | refs per 1,000 words |
|---|---|---|---|
| `native` | 0.09 | 10,272 | 8.7 |
| `pipeline` | 0.11 | 12,929 | 30.2 |
| `pipeline-long` | 0.07 | 13,175 | 14.4 |

Raw records (full answers included): `bench/runs/ab-*.json`, summary tables
`bench/runs/ab-*.md`.

## Reading the numbers

- At comparable length (`pipeline-long` 4,236 words vs `native` 3,447), the
  pipeline costs about **2.5x wall time** and **2.6x tokens**, and returns about
  **2x the references**, all of them provenanced (every URL came from a worker's
  recorded citations).
- Per reference the pipeline is only about 28% more expensive
  (13,175 vs 10,272 tokens/reference); the fan-out cost is mostly paid back by
  the larger source count.
- The pipeline's reachability shortfall is environmental, not fabrication:
  `node bench/probe.mjs bench/runs/ab-*.json` shows the failures are
  `docs.sglang.io` connect timeouts and `api.github.com` 403 responses to
  unauthenticated clients. The same run's own immediate probe recorded
  `provenanced=61 reachable=61`.
- The native arm cited 7 `api.github.com/repos/...` endpoints, which return 403 to
  unauthenticated clients as well; they were counted reachable at measurement
  time but are not durable references for a reader.

## Pipeline run internals (from `logs/dsh-deep-research.log`)

`pipeline-long`:

```text
planner: outline accepted with 4 sections in 27.1s (tokens 12193)
fanout: launching 4 isolated workers, up to 4 at a time
worker 2/4 [s2] done in 117.3s | searches=0 | citations=17 | tokens=132789
worker 1/4 [s1] done in 142.4s | searches=0 | citations=16 | tokens=150826
worker 4/4 [s4] done in 180.0s | searches=0 | citations=17 | tokens=128951
worker 3/4 [s3] done in 272.0s | searches=0 | citations=15 | tokens=167695
aggregate: 62 distinct numbered sources from 4 digests
writer: write done in 175.9s | words=3563 | citations used=59 | tokens=62165
reviewer: rejected in 110.4s | issues=13 | unsupported=8 | missing=0 | tokens=49569
writer: rewrite done in 56.2s | words=4236 | citations used=61 | tokens=30040
reviewer: passed in 135.9s | issues=8 | unsupported=0 | missing=0 | tokens=47109
citations: total=61 unique=61 provenanced=61 reachable=61 inlineMarkers=175
pipeline: done in 786.5s — words=4236 tokens=781337 citations=61
```

The `searches=` counters in that run predate the multi-query fix in
`src/usage.ts` (the framework's `web_search` takes a `queries` array, not a
single `query`), so they read 0; the query list itself is visible in the
`demo3` run in the same log:

```text
worker 1/3 [s1] done in 110.3s | searches=7 | citations=14 | tokens=102821
    web_search#1 "WASI 0.3 release async 2026"
    web_search#2 "WebAssembly component model standardization phase 2026"
    web_search#3 "WASI 0.2 vs 0.3 streams futures differences"
    ...
```

## Reproduce

```powershell
node bench/run.mjs --modes native,pipeline --out bench/runs
node bench/run.mjs --modes pipeline-long --out bench/runs
node bench/probe.mjs bench/runs/ab-<ts>.json
```
