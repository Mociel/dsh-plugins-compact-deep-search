[中文](./README.md) | [English](./README.en.md)

# @local/dsh-custom-compaction

Pluggable multi-strategy context compaction for DeepSeek Harness, built on the
official `BasicCompactionEngine` seam. It adds three strategies — tool-output
truncation, duplicate dedup, and history summarization — while keeping the
decision layer a pure, resume-consistent session projection and the execution
layer the official `compactSurfaceRegion` transaction.

## Architecture

```
bench/            quantification: A/B runner, fact-recall, loss attribution
   ↑
src/executor.ts   execution layer: one plan → compactRegion (compactSurfaceRegion)
   ↑
src/plan.ts       decision layer: pure planner over metadata + measurement
   ↑
src/metadata.ts   history fold: turns, node sizes, resource keys, compaction markers
   ↑
official layer    compaction/* events + surfaceOp: { op: 'replace' }
```

* **The fold is pure structure** — `src/metadata.ts` `applyFoldEvent(metadata, event)`
  reads only the event: no IO, no clock, no randomness, no LLM, no `ctx`, and it never
  stores message text. Irrelevant events return the same reference; replaying a log
  folds byte-identical metadata (see `test/plan-projection.test.mjs`).
* **The decision is a pure function** — `src/plan.ts`
  `projectCompactionPlan(metadata, measurement, config)` returns at most one
  `summarize-range` op. Tokens come from the measurement argument, which is why the
  decision cannot live inside the per-event fold.
* **Execution goes through `compactSurfaceRegion`** — the span runs
  `engine.compactRegion(start, end, agent, signal)`, so the log keeps its
  `compaction/start → compaction/summary → compaction/end` shape plus a `user/message`
  with `surfaceOp: { op: 'replace', startSeq, endSeq }`. No new durable event types.
* **Compaction spends no model call** — `summarize()` replaces the span with a
  deterministic digest (one bounded line per message), so a replayed session folds the
  same text.

### Decision pipeline

1. **Markers.** `lastCompactedSeq`, `cursorSeq` and `compactionCount` are recorded by the
   fold. The cursor is the furthest seq already *evaluated*; it advances even when nothing
   was folded.
2. **Circuit breakers.** A session that already spent `folding.maxCompactions` replacements
   (default 8) is No-Op from then on; a resource key folded `folding.maxFoldsPerResource`
   times (default 2) is excluded from every later span.
3. **Watermark gate.** Nothing happens below `watermark.highWatermarkTokens`, or until
   `watermark.stepDeltaTokens` of surface accrued since the last compaction.
4. **Immunity, measured in steps.** The tail is protected by *steps* — one assistant
   response plus the tool results it requested — not by user turns, and covers at least
   `folding.tailProtectTokens` tokens of tail. A resource key read at least twice is pinned
   **permanently**, so every later copy is immune. Step granularity is what keeps a
   single-user-turn task safe: a turn-based window protects nothing there.
5. **Contiguous prefix folding.** From the cursor forward, consecutive foldable nodes
   (non-pinned, >= `folding.minFoldChars`) form runs; runs are aligned to whole steps and
   emitted as one span when they remove at least `folding.minSavingsChars`.
   **Pinned and small nodes are skipped, not treated as a stop** — a hard stop at the
   first pinned node would freeze the cursor forever, which is the failure this
   pipeline replaces. Whole-turn alignment is what keeps a tool call and its result in
   the same span, so a span is never discarded as unbalanced.

## Configuration

```yaml
# strong A/B switch: do not load at all
- id: custom-compaction
  name: '@local/dsh-custom-compaction'
  disabled: true
```

```yaml
# weak switch: load, no automatic trigger, keep manual /compact
- id: custom-compaction
  name: '@local/dsh-custom-compaction'
  config:
    auto: false
    strategies: ['truncate', 'dedupe', 'summarize']
```

| field | default | meaning |
|---|---|---|
| `auto` | `true` | strong A/B switch; `false` disables the pre-step executor |
| `strategies` | all three | `summarize` must be present for the planner to emit a span |
| `truncate.maxChars` / `headChars` / `tailChars` | `4000` / `1200` / `800` | digest budget / kept window |
| `watermark.highWatermarkTokens` | `32000` | total pressure required before folding |
| `watermark.stepDeltaTokens` | `24000` | new surface required since the last compaction |
| `watermark.targetPostCompactTokens` | `16000` | post-fold pressure the span choice aims for |
| `folding.protectedTailSteps` | `4` | tail **steps** kept verbatim (one assistant response plus its tool results); independent of user turns |
| `folding.tailProtectTokens` | `16000` | minimum tail tokens kept verbatim, unioned with the step window |
| `folding.minFoldChars` | `4000` | minimum characters for a foldable node |
| `folding.minSavingsChars` | `2000` | minimum characters a span must remove |
| `folding.pinRereads` | `true` | a resource key read >= 2 times is pinned **permanently** |
| `folding.maxCompactions` | `8` | hard cap on surface replacements per session |
| `folding.maxFoldsPerResource` | `2` | a resource folded this many times is excluded from later spans |
| `dedupe.minDuplicateChars` / `summarize.*` | `400` / `0.8` / `0.16` | accepted for compatibility; the span pipeline decides folding, and duplicate content inside a span is folded with it |

`inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']` (the plugin is a
`BasicCompactionEngine` subclass, so it also serves `ctx.compaction` in its own
context and `/compact` keeps working there via the inherited `compactNow`; see
[Install and activation](#install-and-activation) for what that means under presets).

## Install and activation

```bash
# registered in the profile: package.json dependency + dsh.profile.bundles row
dsh plugin --profile web add F:/2_Prjs/ZSDSH/dsh_plugins/plugins/B2_customCompactor
```

Once installed this way the row is a normal profile bundle: Settings → Plugins lists
it with the title and description from `locale/en.json` / `locale/zh.json`, shows its
fiber phase, and can enable or disable it. A bare `--patch <path>/cordis.patch.yml` mount also
loads the engine, but patch-mounted rows never enter the profile bundle list, so the
Plugins page does not show them at all — an invisible-but-running plugin. Use the
bundle for anything you want to inspect or A/B in the UI. Never do both: a
patch row with the same `id` collides with the bundle row and marks it read-only.

`auto: false` (weak switch) and `disabled: true` (strong switch) are config/row
overrides, so either belongs in the profile's own `cordis.patch.yml`, targeting
`id: custom-compaction`.

Two properties of this composition are worth knowing before judging whether the
engine is in use:

* the engine registers the root `ctx.compaction`; every shipped agent preset mounts
  its own isolated `compaction` group with `@deepseek-ai/dsh-compaction-basic`.
  The pre-step executor therefore runs for preset agents (verified: it replaced
  surface nodes and reported `saved`/`ratio`), while `/compact` inside a preset
  still reaches that preset's basic engine. Replacing the preset's own engine
  requires overriding the preset row's `config.plugins`, not this row.
* loaded copy is `lib/`, not `src/`. After editing `src/`, run `node build.mjs`
  again, or the running host keeps the previous build.

## Build, test, bench

```bash
node build.mjs                       # lib/*.js from src/*.ts (TypeScript transpileModule)
node test/plan-projection.test.mjs   # resume-consistency unit test
node bench/runner.mjs                # deterministic A/B: 11 fixtures, fact recall, loss cases
node bench/live/run.mjs              # live A/B: 12 real tasks x 2 arms (~10 min, real tokens)
```

`build.mjs` loads the compiler from the adjacent `deepseek-harness` checkout (or
`DSH_TYPESCRIPT_DIR`); the plugin has no `node_modules` of its own. The test and bench
import the built `lib/`, so they run wherever Node runs — including from an installed
`node_modules` copy, where Node refuses to strip TypeScript types — and they check the
artifact that actually ships. Rebuild after editing `src/`.

`zod` is one of those host packages: a linked plugin has no `node_modules` to resolve
a bare `zod` from, so `src/plan-projection.ts` requires it from the installed
compaction backend's location (`createRequire(import.meta.resolve(...))`), which also
keeps the projection schema on the host's single zod instance.

## Quantification

`src/metrics.ts` reports `before` / `after` / `saved` / `savedRatio` using
`ctx.tokenMeter.measure(session).totalTokens` (route-priced `tokens`; A/B fixes one
dimension). Each `surfaceOp: replace` records the unchanged-prefix length and the
required cache tradeoff: invalidation ≈ unchanged prefix × write price, saving ≈
per-round reduction × remaining rounds, break-even = rebuild / per-round saving.

`bench/` ships 11 deterministic fixtures (4 long-context recall, 3 multi-file
aggregation including a "本不该动手" short-context case, 4 tool-output dependent).
Two are crafted so a strategy loses a fact; `bench/loss-cases.md` reports both with
the offending `CompressOp` and its parameters.

`bench/live/` is the fixed task set for the A/B requirement: 12 real tasks run by the
real harness, one objective judge per task, one-key switch (`b2.compaction.off.patch.yml`
vs `b2.compaction.on.patch.yml`, differing only in `config.auto`). Latest full run
(2026-11-29, 12 tasks × 2 arms, `bench/live/RESULTS.md`):

| arm | passed | prompt | full-price miss | cache-read | hit ratio | output | compaction events |
|---|---|---|---|---|---|---|---|
| off | 12/12 | 869 967 | 136 911 | 733 056 | 84.3% | 17 836 | 0 |
| on | 12/12 | 1 203 920 | 121 168 | 1 082 752 | 89.9% | 52 740 | 93 |

Success is flat; full-price input drops 11.5% while total prompt rises 38%, because
replacing a node invalidates the cached prefix and the model rebuilds context over
more steps. It wins on long multi-step runs (`code-edit` 303 226 → 161 352,
`history-recall` 127 095 → 29 637) and loses when one big read is cut and must be
re-read (`needle-mid` 26 998 → 120 775). The deterministic bench still reports
9/11 success with 87.2% token savings and the two attributed loss cases.

## Acceptance checklist

* [x] `apply` has no IO/clock/LLM; irrelevant events return the same reference (`test/`).
* [x] Three strategy files are pure `(events, measurement, config) → CompressOp[]`.
* [x] `summarize-range` delegates range selection; pairing checks use the official
      `toolPairingBalancedBefore`/`After` exports.
* [x] Execution runs through `compactSurfaceRegion` (`compaction/start`/`end` pairs).
* [x] Resume replays fold the byte-identical plan (unit test).
* [x] `metrics.ts` reports 4 metrics + the cache tradeoff explanation.
* [x] ≥10 bench tasks including 2 harmful scenarios.
* [x] ≥2 information-loss cases with attribution.
* [x] `auto:false` / `auto:true` two-pass script (`bench/runner.mjs`).
* [x] No new durable event types; `system/message` @ node 0 is never in range.

## Notes on the installed API (verified against dsh 0.2.2-rc.5)

`@deepseek-ai/dsh-compaction-basic` exports only `BasicCompactionEngine` from its
runtime entry; `selectCompactableRange`, `validateSurfaceRegion`, and
`compactSurfaceRegion` exist only in its unshipped `.ts` source. Therefore:

* range selection (`src/range.ts`) mirrors the documented `selectCompactableRange`
  algorithm and delegates the tool-call/result pairing check to the official
  `toolPairingBalancedBefore` / `toolPairingBalancedAfter` exports — the boundary
  check is never reimplemented;
* the official `compactSurfaceRegion` is reused through the inherited
  `BasicCompactionEngine.compactRegion`, never reimplemented.

The projection state is richer than the public `{ ops }` plan: it carries a fold-private
`dedupeSeen` table (the incremental dedupe bookkeeping). The executor reads only
`state.ops`.
