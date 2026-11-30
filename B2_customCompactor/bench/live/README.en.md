# Live A/B task set (compaction off vs on)

[中文](./README.md) | [English](./README.en.md)

`bench/runner.mjs` is a deterministic projection bench: it replays the pure strategies over synthetic conversations and reports fact coverage. That is fast and reproducible, but its "success rate" is a heuristic proxy — no model, no session, no provider tokens, and its token numbers are `chars ÷ 4`.

This directory adds the missing half: **12 real tasks, run by the real harness, judged by objective criteria** — ten neutral tasks (fact recall, cross-file aggregation, tool-output dependence, real code work) and two built to expose information loss.

## The switch

Both arms mount the same plugin build, model route, and strategy config. They differ in exactly one key:

| arm | `config.auto` | overlay |
|---|---|---|
| `off` | `false` | `work/.overlays/off.patch.yml` |
| `on` | `true` | `work/.overlays/on.patch.yml` |

`run.mjs` writes both overlays from one template at the start of every run, so the pair cannot drift and the printed path tells you which files were used. `auto: false` still registers the pure `compress-plan` projection and installs no `agent/pre-step` executor, so nothing is ever replaced; `auto: true` applies the plan before every step. Each overlay also disables the base bundle's `compaction-basic` row, because two global providers of `ctx.compaction` collide — the headless root agent has no scoped preset to hide the built-in one behind.

The shared `summarize.thresholdRatio: 0.1` is an experiment parameter, not an arm difference: a bench run reaches ~10–20k prompt tokens, far below the shipped 0.8 (≈102k of a 128k window), so the same rule is lowered to stay inside a tractable run. Both arms carry it.

## The tasks

Each task materializes its own workspace, asks for one exact fact, and is judged by whether that fact is in the final answer (plus, for `code-edit`, whether the shipped test exits 0). Facts sit at known positions inside large tool outputs:

| task | position of the fact | what it probes |
|---|---|---|
| `needle-head` | line 8 of a 40KB read | inside the kept head window |
| `needle-tail` | line 505 of a 40KB read | inside the kept tail window |
| `needle-mid` | line 260 of a 40KB read | only the dropped middle |
| `two-file-mid` | mid-file in the second of two large reads | cross-read recall |
| `multi-file-aggregate` | heads of three 12KB files | cheap multi-file aggregation |
| `duplicate-reread` | head of a 25KB file read twice | dedupe target |
| `bash-dump-tail` | line 395 of a 400-line script dump | tail retention |
| `bash-dump-mid` | line 200 of a 400-line script dump | mid-span loss |
| `code-edit` | real fix + `node test.mjs` passes | compaction must not break real work |
| `history-recall` | chapter 1 of five sequential reads | summarize-range pressure |
| `loss-truncate-mid` | line 260 of a 36KB read, then the file is overwritten | truncation drops the only copy |
| `loss-summarize-precise` | line 300 of a 42KB read, then the file is overwritten | summarization generalizes an exact command |

## Measured per run

Everything is read from the durable session log, not from the model's report:

| metric | source |
|---|---|
| success | ground-truth fact present in the final assistant text; `code-edit` also requires `node test.mjs` to exit 0 |
| prompt tokens | `inputTokens + cacheReadTokens` from every `assistant/message` in the run's sessions |
| cache hit | `cacheReadTokens / (inputTokens + cacheReadTokens)`; `cacheWriteTokens` reported separately |
| did compaction fire | count of `compaction/*` events in that run's log |

## What the numbers said (2026-11-29, 12 tasks x 2 arms)

`RESULTS.md` is the generated table; this is how to read it.

* **Success is flat**: 12/12 both arms. These tasks do not need compaction to be solved, so the question becomes what compaction costs, not what it saves in correctness.
* **Uncached input fell, total input rose**: full-price tokens 136 911 -> 121 168 (-11.5%), cache-read 733 056 -> 1 082 752 (+48%), output 17 836 -> 52 740 (+196%), so total prompt 869 967 -> 1 203 920 (+38%).
* **Why**: replacing a surface node invalidates the cached prefix from that point. The model then rebuilds context over more steps — each step re-sends and re-generates — so cache-read traffic and output grow while the share paid at full price falls. The hit ratio rises (84.3% -> 89.9%) while the bill rises.
* **It splits per task shape**: wins on long multi-step runs (`code-edit` 303 226 -> 161 352, `history-recall` 127 095 -> 29 637, `needle-head` 27 000 -> 13 491); losses when one big read is cut and must be reconstructed (`needle-mid` 26 998 -> 120 775, `two-file-mid` 29 551 -> 174 690). Compaction pays when the replaced span would otherwise be re-sent many times, and costs when the run is short.
* **Tuning lives in the same switch**: `truncate.maxChars` (raise it if reads are short) and `summarize.thresholdRatio` (raise it to stop firing on small contexts).

## Run

```powershell
node bench/live/run.mjs                        # all 12 tasks, both arms (~10 min, real tokens)
node bench/live/run.mjs --ids needle-mid,code-edit
node bench/live/run.mjs --arms on
node bench/live/run.mjs --render-only          # rebuild RESULTS.md from results.json
```

Outputs `bench/live/results.json` (per-task records, answers included) and `bench/live/RESULTS.md` (the tables below).

Task workspaces land in `bench/live/work/<arm>/<task>/` and are rebuilt on every run, so a task is never contaminated by a previous arm.

## Caveats

- Run the bench against a profile that does **not** already have this bundle installed: each overlay inserts `custom-compaction`, so an installed row with the same id would collide. The default `headless` profile is such a target; `--profile` selects another.
- One run per task per arm: a single flaky tool call is visible as a task flip, so a flip is only called an information-loss case when the missing fact is exactly the one the compaction op could have removed.
- The harness `read` tool itself caps a single call's output, so a model that re-reads in ranges can survive truncation; the bench reports what happened rather than assuming the worst.
- Threshold 0.1 instead of 0.8, as explained above; token and success effects scale with how much history is actually replaced, so read the per-task `compaction/*` counts next to the token deltas.
