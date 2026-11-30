[中文](./loss-cases.md) | [English](./loss-cases.en.md)

# Information-loss cases

Mined from the A/B benchmark (`node bench/runner.mjs`, results in `bench/results.json`).
Two of the eleven fixtures lose a fact under `auto: true`; each is attributed to one
`CompressOp` and its parameters. These two cover two of the three loss patterns:
truncation dropping a mid-span conclusion, and summarization generalizing a precise
command away.

## Case 1 — truncate drops the mid-span conclusion

**Task** `toolout-02-harmful` (tool-output dependent), fact coverage 1/1 → 0/1.

**CompressOp**

```json
{ "kind": "truncate-tool-output", "seq": 3, "head": 70, "tail": 70 }
```

**Original tool output** (`seq 3`, 815 chars)

```text
PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP… (400 chars)
CONCLUSION: the bottleneck is the string builder in the hot path.
QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ… (400 chars)
```

**Compacted content** (the deterministic `summarize()` replacement)

```text
Tool "bash" output truncated (815 → 168 chars).
Call: bash
---
PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP… (70 chars)
…[675 chars truncated]…
QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ… (70 chars)
```

**Lost fact** `bottleneck is the string builder` — it sat in the middle of the
output, between the kept head and tail windows.

**Attribution** `planTruncate(events, { maxChars: 200, headChars: 70, tailChars: 70 })`
emitted the op because the output exceeded `maxChars`; the head+tail window
preserves the leading and trailing edges but discards the conclusion in the middle.
Mitigation: raise `tailChars`, or promote the strategy to `summarize` for outputs
whose conclusion position is unknown.

## Case 2 — summarize generalizes the precise command away

**Task** `aggregate-03-harmful` (multi-file aggregation), fact coverage 1/1 → 0/1.

**CompressOp**

```json
{ "kind": "summarize-range", "start": 1, "end": 3 }
```

**Original middle message** (assistant trace, 380 chars)

```text
I traced the failure across the gateway, auth, and billing services in order.
The retry policy is exponential backoff with a maximum of three attempts.
The per-request timeout is thirty seconds. The connection pool size is ten.
To reproduce the exact failure against staging, run this command verbatim:
curl -X POST https://api.example.com/v1/orders
```

**Compacted content** (deterministic extractive summary keeps the first 120 chars
of each middle message)

```text
[summary] I traced the failure across the gateway, auth, and billing services in order.
The retry policy is exponential back
```

**Lost fact** `curl -X POST https://api.example.com/v1/orders` — the exact command
sat past the 120-char extractive window, so it was summarized into a vague trace
and the reproducible command vanished.

**Attribution** `planSummarizeRange(session, measurement, retainTokens)` delegated to
`selectCompactableRange`, then the executor ran one `compactSurfaceRegion` whose
`summarize()` kept only leading detail. This is the "precise path/command → vague
description" loss pattern; mitigation is a summarizer that preserves code and
command blocks verbatim (the official `summarize()` instruction already demands
this for the LLM path).

## Non-loss: dedupe is exact, so it avoids the "similar-but-different" merge

**Task** `dedupe-01-safe` (tool-output dependent), fact coverage 1/1.

The fixture contains two tool outputs differing only in the flag word:

```text
smoke: all checks passed for the current build with the NEW flag enabled.
smoke: all checks passed for the current build with the NEW flag DISABLED.
```

`planDedupe(events, { minDuplicateChars: 40 })` computes a normalized-content hash,
so these two messages hash differently and are **not** merged; both facts survive.
This is the "去重合并语义相近但不同的消息" loss pattern *avoided by construction* —
the strategy uses exact normalized text, not embedding similarity.
