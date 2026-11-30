# @local/dsh-custom-compaction

[中文](./README.md) | [English](./README.en.md)

Pluggable multi-strategy context compaction for DeepSeek Harness, built on the official `BasicCompactionEngine` seam. It adds three strategies — tool-output truncation, duplicate deduplication, and history summarization — while keeping the decision layer a pure, resume-consistent session projection and the execution layer the official `compactSurfaceRegion` transaction.

## Architecture

```
bench/            quantification: A/B runner, fact recall, loss attribution
   ↑
src/executor.ts   execution layer: read CompressPlan → compactRegion (compactSurfaceRegion)
   ↑
src/plan-*.ts     decision layer: sessionProjections fold CompressPlan (pure)
   ↑
src/strategies/   strategy layer: truncate / dedupe / summarize-range (pure, → CompressOp)
   ↑
official layer    compaction/* events + surfaceOp: { op: 'replace' }
```

* **The decision is pure** — the `compress-plan` session projection's fold, `applyCompressPlan(state, event, config)` in `src/plan-fold.ts`, reads only the event and the config captured at registration: no IO, no clock, no randomness, no LLM, no `ctx`. Irrelevant events return the same state reference. Replaying a log folds the byte-identical plan (see `test/plan-projection.test.mjs`).
* **Execution always goes through `compactSurfaceRegion`** — every op (model-free or LLM-backed) runs `engine.compactRegion(start, end, agent, signal)`, so the log stays isomorphic: `compaction/start → compaction/summary → compaction/end` plus a `user/message` carrying `surfaceOp: { op: 'replace', startSeq, endSeq }`. No new durable event types are introduced.
* **The LLM appears only in `summarize()`** — the subclass overrides the official hook. Model-free ops short-circuit with a deterministic replacement; `summarize-range` falls through to the base LLM summarizer.

## Configuration

```yaml
# strong switch: do not load at all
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
| `strategies` | all three | enabled strategy set |
| `truncate.maxChars` / `headChars` / `tailChars` | `4000` / `1200` / `800` | tool-output window |
| `dedupe.minDuplicateChars` | `400` | minimum normalized length to dedupe |
| `summarize.thresholdRatio` / `retainRatio` | `0.8` / `0.16` | context-window fractions |

`inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections']`. Because this plugin is a `BasicCompactionEngine` subclass, it also serves `ctx.compaction` in its own context, and `/compact` keeps working there via the inherited `compactNow`; what that means under presets is covered in "Install and activation" below.

### One-key A/B switch

The two overlays under `ab/` change only `config.auto` and are otherwise identical, which makes the pair a true A/B:

```bash
dsh web --patch ./B2_customCompactor/ab/compaction.off.patch.yml   # compaction off
dsh web --patch ./B2_customCompactor/ab/compaction.on.patch.yml    # compaction on
```

## Install and activation

```bash
# registered in the profile: package.json dependency + dsh.profile.bundles row
dsh plugin --profile web add F:/2_Prjs/ZSDSH/dsh_plugins/plugins/B2_customCompactor
```

Once installed this way the row is a normal profile bundle: Settings → Plugins lists it with the title and description from `locale/en.json` / `locale/zh.json`, shows its fiber phase, and can enable or disable it. A bare `--patch <path>/cordis.patch.yml` mount also loads the engine, but patch-mounted rows never enter the profile bundle list, so the Plugins page does not show them at all — an invisible-but-running plugin. Use the bundle for anything you want to inspect or A/B in the UI. Never do both: a patch row with the same `id` collides with the bundle row and marks it read-only.

`auto: false` (weak switch) and `disabled: true` (strong switch) are config/row overrides, so either belongs in the profile's own `cordis.patch.yml`, targeting `id: custom-compaction`.

Two properties of this composition are worth knowing before judging whether the engine is in use:

* the engine registers the root `ctx.compaction`; every shipped agent preset mounts its own isolated `compaction` group with `@deepseek-ai/dsh-compaction-basic`. The pre-step executor therefore runs for preset agents (verified: it replaced surface nodes and reported `saved`/`ratio`), while `/compact` inside a preset still reaches that preset's basic engine. Replacing the preset's own engine requires overriding the preset row's `config.plugins`, not this row.
* the loaded copy is `lib/`, not `src/`. After editing `src/`, run `node build.mjs` again, or the running host keeps the previous build.

## Build, test, bench

```bash
node build.mjs                       # lib/*.js from src/*.ts (TypeScript transpileModule)
node test/plan-projection.test.mjs   # resume-consistency unit test
node bench/runner.mjs                # deterministic A/B: 11 fixtures, fact recall, loss cases
node bench/live/run.mjs              # live A/B: 12 real tasks x 2 arms (~10 min, real tokens)
```

`build.mjs` loads the compiler from the adjacent `deepseek-harness` checkout (or `DSH_TYPESCRIPT_DIR`); the plugin has no `node_modules` of its own. The test and bench import the built `lib/`, so they run wherever Node runs — including from an installed `node_modules` copy, where Node refuses to strip TypeScript types — and they check the artifact that actually ships. Rebuild after editing `src/`.

`zod` is one of those host packages: a linked plugin has no `node_modules` to resolve a bare `zod` from, so `src/plan-projection.ts` requires it from the installed compaction backend's location (`createRequire(import.meta.resolve(...))`), which also keeps the projection schema on the host's single zod instance.

## Quantification

`src/metrics.ts` reports `before` / `after` / `saved` / `savedRatio` using `ctx.tokenMeter.measure(session).totalTokens` (the route-priced `tokens` dimension; A/B fixes this one dimension). Each `surfaceOp: replace` records the unchanged-prefix length and the required cache tradeoff: invalidation ≈ unchanged prefix × write price, saving ≈ per-round reduction × remaining rounds, break-even = rebuild cost / per-round saving.

`bench/` ships 11 deterministic fixtures (4 long-context recall, 3 multi-file aggregation including a "should not have touched it" short-context case, 4 tool-output dependent). Two are crafted so a strategy loses a fact; `bench/loss-cases.md` reports both with the offending `CompressOp` and its parameters.

## Measured A/B results

`bench/live/` is the fixed task set for the A/B requirement: 12 real tasks run by the real harness, one objective judge per task, one-key switch (`ab/compaction.off.patch.yml` vs `ab/compaction.on.patch.yml`, differing only in `config.auto`). Latest full run (2026-11-29, 12 tasks × 2 arms; raw records in `bench/live/RESULTS.md`):

| arm | passed | prompt | full-price miss | cache-read | hit ratio | output | compaction events |
|---|---|---|---|---|---|---|---|
| off | 12/12 | 869 967 | 136 911 | 733 056 | 84.3% | 17 836 | 0 |
| on | 12/12 | 1 203 920 | 121 168 | 1 082 752 | 89.9% | 52 740 | 93 |

Success is flat; full-price input drops 11.5% while total prompt rises 38%, because replacing a node invalidates the cached prefix and the model rebuilds context over more steps. It wins on long multi-step runs (`code-edit` 303 226 → 161 352, `history-recall` 127 095 → 29 637) and loses when one big read is cut and must be re-read (`needle-mid` 26 998 → 120 775). The deterministic bench still reports 9/11 success with 87.2% token savings and the two attributed loss cases.

## Limitations and tuning

* **Replacing a node invalidates the cache prefix.** The prefix before the replaced surface node stays warm, but everything from that node on must be rebuilt; long multi-step sessions therefore benefit, while a one-shot large read that gets truncated and must be re-read gets slower. The cost of each replacement is quantified in the `cache` observations from `metrics.ts`.
* **Automatic triggering is not recommended for short sessions.** On a short session the compaction gain is limited and the rebuild cost dominates: lower `truncate.maxChars` (truncate less), raise `summarize.thresholdRatio` (summarize later), or simply set `config.auto: false` and let only the projection record the plan.
* Information loss is observable rather than eliminable: `bench/loss-cases.md` and `bench/live/RESULTS.md` record the constructed cases and the losses seen in real runs.

## Acceptance checklist

* [x] `apply` has no IO/clock/LLM; irrelevant events return the same reference (`test/`).
* [x] Three strategy files are pure `(events, measurement, config) → CompressOp[]`.
* [x] `summarize-range` delegates range selection; pairing checks use the official `toolPairingBalancedBefore`/`After` exports.
* [x] Execution runs through `compactSurfaceRegion` (`compaction/start`/`end` pairs).
* [x] Resume replays fold the byte-identical plan (unit test).
* [x] `metrics.ts` reports 4 metrics + the cache tradeoff explanation.
* [x] ≥10 bench tasks including 2 harmful scenarios.
* [x] ≥2 information-loss cases with attribution.
* [x] `auto:false` / `auto:true` two-pass script (`bench/runner.mjs`).
* [x] No new durable event types; `system/message` @ node 0 is never in range.

## Notes on the installed API (verified against dsh 0.2.2-rc.5)

`@deepseek-ai/dsh-compaction-basic` exports only `BasicCompactionEngine` from its runtime entry; `selectCompactableRange`, `validateSurfaceRegion`, and `compactSurfaceRegion` exist only in its unshipped `.ts` source. Therefore:

* range selection (`src/range.ts`) mirrors the documented `selectCompactableRange` algorithm and delegates the tool-call/result pairing check to the official `toolPairingBalancedBefore` / `toolPairingBalancedAfter` exports — the boundary check is never reimplemented;
* the official `compactSurfaceRegion` is reused through the inherited `BasicCompactionEngine.compactRegion`, never reimplemented.

The projection state is richer than the public `{ ops }` plan: it carries a fold-private `dedupeSeen` table (the incremental dedupe bookkeeping). The executor reads only `state.ops`.

## License

MIT. See [LICENSE](../LICENSE) at the repository root.
