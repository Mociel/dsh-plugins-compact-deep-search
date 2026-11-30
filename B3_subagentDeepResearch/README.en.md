# deep-research — a plan → parallel subagents → aggregate deep-research pipeline

[中文](./README.md) | [English](./README.en.md)

A host-orchestrated deep-research plugin: one `deep_research` tool call runs "outline planning → 3-5 isolated workers searching in parallel → a tool-less writer assembling the report → citation validation and self-review" inside a single call, returning a Markdown research report with real source links plus objective measurements of wall time, tokens, and citation count and validity.

It is a selective upgrade of `B3.1_dsh-plugin-insight-mode-main` (insight-mode, a master/worker design): it keeps "isolated workers + structured output + a human confirmation gate" and replaces "the top-level model schedules everything itself" with a pipeline the host enforces inside one tool call. See the appendix for the migration comparison.

- Directory in the repo: `B3_subagentDeepResearch/` (a subdirectory of the multi-plugin repo `dsh-plugins-compact-deep-search`, installable on its own: `github:Mociel/dsh-plugins-compact-deep-search#path:B3_subagentDeepResearch`)
- Package export / bundle row id: `dsh-plugins-compact-deep-search/deep-research` / `deep-research`
- Tool name: `deep_research`

---

## 1. The pipeline: four phases

In a native single-agent setup, searching, reading and writing all happen sequentially in one session thread: every tool output piles into the same context, "what was read" cannot be separated from "what is written", and the model may skip searching entirely and answer from memory.

This plugin splits the work into four phases, all executed by the host inside one tool call; the calling agent does not drive the fan-out:

| Phase | Role | Agent | Tools | Sees | Output (structured schema) |
|---|---|---|---|---|---|
| ① Plan | planner | dedicated `spawn` child | none | the user's request (+ rejection feedback) | `Outline{thesis, subtopics[3-5]{id,title,focus,keyQuestions,searchSeeds}}` |
| ② Search | worker × N | one fresh `spawn` child per section, all in parallel | `workerAllowedTools` (defaults `web_search`, `web_fetch`) | the request + its own section + retry guidance | `Digest{summary(≤220 words), findings[], citations[], searchQueries[], gaps[]}` |
| ③ Write | writer | dedicated `spawn` child | none | only the N digests + the fixed numbered source table | `Draft{markdown, referenceUrls}` |
| ④ Review | reviewer | dedicated `spawn` child | none | the draft + the same digests + the source table | `Verdict{passed, issues[], unsupportedClaims[], missingCitations[]}` |

No role uses an Agent Preset: the plugin starts each child with `provider: 'spawn'` and binds a code-level role policy before any tool is dispatched (see §2).

### 1.1 Structural differences from the native single-agent loop

The following four properties are guarantees of the structure, not of prompt discipline:

| Difference | How it is enforced | Where to verify |
|---|---|---|
| **Forced fan-out** | Branching is not in the model's hands: inside the tool call the host runs planner → `runFanout` (concurrency pool + `Promise.all`) → writer → reviewer. Once inside the pipeline the model cannot serialize 3-5 sections, nor "search once then write" | `src/executor.ts:runFanout`, `src/pipeline.ts:runPipeline` |
| **Subagent context isolation** | Every worker is a **fresh** child of the `spawn` provider: no parent-conversation seed, no visibility into sibling workers' conclusions, `delivery: 'caller'` (the result returns to the pipeline only, never as a parent-session message) | `src/subagents.ts:runChild` |
| **The aggregator only reads summaries** | The writer role has **no tools**; its input is only the workers' structured digests (summary / findings / gaps / citation metadata). Raw page bodies, search response bodies and a worker's final free text (`SubagentResult.output`) never enter the writer's prompt; citation numbers are fixed by the host in advance, and References is **rebuilt** from the `[n]` markers the body actually used | `src/writer.ts:writerPrompt`, `withReferences`; the `RAW-PAGE-ONLY` assertion in `test/pipeline.test.mjs` |
| **Tool restriction is code-level** | No Agent Preset is involved. The plugin installs a guard on the `tools/execute` waterfall and binds a role policy as soon as a child starts: planner / writer / reviewer may only use the framework's structured-output channel `structured_output` (equivalent to zero tools); a worker may only use `workerAllowedTools` (defaults `web_search` / `web_fetch`). Every other call is denied before dispatch, including shell, file writes, `web_searcher` and this plugin's own `deep_research` (recursion guard) | `src/isolation.ts`, `src/subagents.ts:runChild` |

> Honest boundary: the plugin can guarantee "once the pipeline runs, those four properties hold", but it cannot force a model to call the tool at all (that would require changing the runtime agent-loop routing). To compensate, the plugin registers a deployment-level prompt section (`deep-research:policy`, order 400) and a tool description stating that multi-part questions needing current external evidence must use `deep_research`, and must not be reproduced with sequential `web_search` calls.

---

## 2. Code-level tool isolation

An earlier version used Agent Presets for isolation (a worker preset mounted web tools, an analyst preset mounted none). That is wrong for **repository distribution**: a preset is profile configuration and is never committed, so on another machine the preset does not exist and the child falls back to inheriting every tool (shell, file writes, even `deep_research` itself).

The current implementation is fully self-contained and needs no `$DSH_HOME`-level configuration at all:

```text
apply()
 └─ installToolGuard(ctx)                       src/isolation.ts
      ctx.on('tools/execute', (exec, next) => …)    // deny before dispatch by throwing

runChild(spec)                                  src/subagents.ts
 ├─ startActivation({ provider:'spawn', delivery:'caller', parent, prompt })
 │    ↑ no agentPreset
 └─ bindRolePolicy(childId, spec.role, spec.allowed)   // locked before the child can dispatch
      … await result / dispose …
      finally release()                                 // unlocked after settlement
```

| Role | Executable tools | Notes |
|---|---|---|
| planner | `structured_output` | zero tools: any tool call is denied before dispatch |
| writer | `structured_output` | same; guarantees aggregation reads only summaries and never searches on its own |
| reviewer | `structured_output` | same |
| worker | `structured_output` + `workerAllowedTools` | read-only search; `bash` / `write` / `edit` / `read` / `web_searcher` / `deep_research` are all denied (the last one is also the recursion guard) |

Denial happens in the `tools/execute` waterfall: the thrown error becomes that call's tool result, so the model sees "this role may only use X" and can continue; the pipeline does not crash.

Why not these two alternatives:

- `startActivation({ tools: [] })`: in 0.2.2-rc.5 neither `SubagentActivationSpec` nor `AgentOptions` has a `tools` field, and `toolFilter` has been removed - the API does not exist.
- `ctx.isolate(...)`: it isolates only **service resolution** (one scope tag per service) and does not change the visibility of `ctx.tools`; it is useless for tool isolation and this plugin does not use it.

Must-read boundary: the guard constrains **execution**, not the **catalog**. A child's prompt may still list tools inherited from the parent session, hence the role prompts also state that other tools will be rejected by the host. Verified in practice: a worker only ever shows `web_search` / `web_fetch` / `structured_output`; one planner attempt to call `send_message` was blocked and logged as `isolation: denied …`.

Unit test: `node B3_subagentDeepResearch/test/isolation.test.mjs` (zero-tool roles, the allow-list, out-of-policy denial, unrelated agents are unaffected, restoration after release).

---

## 3. Human plan approval

With `requirePlanApproval: true` (the bundle default), the planner's outline pauses the pipeline: the host renders the outline into a card and passes it to `ctx.userQuestions.ask()`:

- "Approve outline" → the fan-out starts immediately;
- "Revise outline" + custom feedback → the outline is **re-planned** with that feedback (`maxPlanRevisions` caps revisions, default 3) and only runs after confirmation;
- if the user dismisses the question → the tool raises an explicit error so the top-level model stops and waits, instead of continuing silently;
- a one-shot headless run has no responder, so the benchmark overlay sets it to `false`; the tool argument `skipOutlineApproval: true` disables it for a single call.

Every approval round is written to the event log (`outlineRevisions` is returned with the result). `test/pipeline.test.mjs` covers all three paths: fan-out only after approval, rejection feedback reaching the next planner prompt, and zero workers starting when the question is dismissed.

---

## 4. Review and rewrite

With `enableReview: true` (default), the reviewer checks the draft after the writer finishes: citation coverage, whether every `[n]` exists, whether the report introduces a URL / number / conclusion absent from the source table, whether claims exceed what the digests support, and whether gaps are acknowledged honestly. On failure the **concrete list of issues** is fed back and the writer rewrites in full, capped by `maxReviewRounds`; if it still fails, the report is delivered with its findings attached and the failure is noted in the log.

A real run (the matching round's log under `bench/runs`):

```text
writer: write done in 175.9s | words=3563 | citations used=59
reviewer: rejected in 110.4s | issues=13 | unsupported=8 | missing=0
writer: rewrite done in 56.2s  | words=4236 | citations used=61
reviewer: passed in 135.9s     | issues=8  | unsupported=0 | missing=0
```

That review caught genuine hallucination-type problems (for example, an access pattern or internal workflow asserted as fact even though no digest mentioned it), not just formatting.

---

## 5. Observability: transcript and measurements

The plugin writes every phase to the host logger (stderr in a headless run) and, when `logFile` is set, appends it to a file. Below is an excerpt of a real run (`dsh_plugins/logs/dsh-deep-research.log`), unedited:

```text
[deep-research] pipeline: settings — sections 3-3, worker tools [web_search, web_fetch], concurrency 3, attempts 1, approval false, review up to 1
[deep-research] planner: attempt 1, asking for 3 sections
[deep-research] planner: outline accepted with 3 sections in 19.0s (tokens 10136):
[deep-research]   1. [s1] Standardization and release status of the component model and WASI — ...
[deep-research]   2. [s2] Authoring toolchain and language binding maturity — ...
[deep-research]   3. [s3] Runtime support, distribution, and production adoption — ...
[deep-research] fanout: launching 3 isolated workers, up to 3 at a time
[deep-research] worker 1/3 [s1] "Standardization and release status of the component model and WASI": attempt 1 dispatched (allowed: web_search, web_fetch)
[deep-research] isolation: denied "send_message" for planner child (allowed: no tools at all)
[deep-research] worker 1/3 [s1] done in 110.3s | searches=7 | citations=14 | tokens=102821
[deep-research]     web_search#1 "WASI 0.3 release async 2026"
[deep-research]     web_search#2 "WebAssembly component model standardization phase 2026"
[deep-research] aggregate: 43 distinct numbered sources from 3 digests (the writer receives summaries and citation metadata only, never raw tool output)
[deep-research] writer: write done in 53.1s | words=1069 | citations used=39 | tokens=26561
[deep-research] reviewer: rejected in 55.2s | issues=8 | unsupported=4 | missing=0 | tokens=26898
[deep-research] citations: total=39 unique=39 provenanced=39 reachable=35 inlineMarkers=56
[deep-research] pipeline: done in 301.0s — words=1069 tokens=395412 citations=39
```

Two points are worth stressing:

- `searches=7` and each `web_search#n "query"` line are **not** self-reported by the worker; the host reads them from the child session's `tool/call` events. `tokens` likewise comes from the provider usage on the child's `assistant/message` events.
- `provenanced=39` (all 39 references came from sources a worker actually returned) together with 4 URLs that failed the probe shows the split: a citation can be traceable while a link is unreachable. The plugin reports both separately and does not paper over the difference.

---

## 6. Install and configure

### 6.1 Install as a bundle

```powershell
# install just this plugin (using this directory's cordis.patch.yml)
dsh plugin --profile <profile> add github:Mociel/dsh-plugins-compact-deep-search#path:B3_subagentDeepResearch

# or from a local checkout
dsh plugin --profile <profile> add F:\2_Prjs\ZSDSH\dsh_plugins\dsh-plugins-compact-deep-search\B3_subagentDeepResearch
```

The bundle patch inserts exactly one `deep-research` tool row: no Agent Preset and no `@deepseek-ai/dsh-agent-preset-registry` are needed, because isolation is entirely plugin code (§2) and works the same on any machine after cloning.

> Installing the whole repo: `dsh plugin --profile web add github:Mociel/dsh-plugins-compact-deep-search` (the root `cordis.patch.yml` already includes this row). Install one or the other, not both, or the same row id collides.

### 6.2 Mount during development (without changing the profile)

```powershell
# first generate an overlay with only this plugin plus the credential route, then mount it with --patch
node --import tsx/esm apps/cli/src/bin.ts --profile headless --patch <overlay.yml> "<task>"
```

The overlay needs at least: an account / model route (the headless profile disables account login by default), plus one
`- insert: [{ id: deep-research, name: '<absolute path to this plugin's lib/index.js>', config: {…} }]` row.
`bench/run.mjs` generates such overlays automatically as needed (see `bench/README.md`).

### 6.3 Configuration

| Key | Default | Meaning |
|---|---|---|
| `minSubtopics` / `maxSubtopics` | 3 / 5 | Outline section-count bounds (also a hard constraint on the planner; too few sections triggers one retry) |
| `maxConcurrent` | 5 | Fan-out concurrency limit |
| `maxWorkerRetries` | 2 | Maximum attempts per section (zero citations, no structured output, or a failed run all trigger a guided retry) |
| `requirePlanApproval` | true | Human approval gate over the outline |
| `maxPlanRevisions` | 3 | Re-plans allowed after a rejected outline |
| `enableReview` / `maxReviewRounds` | true / 2 | Self-review switch and round cap |
| `verifyCitations` / `citationTimeoutMs` | true / 8000 | Reference reachability probe (HEAD→GET) and timeout; when disabled, `reachable` stays 0 and only provenance is reported |
| `reportTargetWords` | 1200 | Target report length in words |
| `workerAllowedTools` | `['web_search','web_fetch']` | Allow-list of tools a worker child may execute; everything else is denied before `tools/execute` |
| `searchTool` | `web_search` | Tool name attributed to search calls in the transcript and statistics |
| `plannerModel` / `workerModel` / `writerModel` / `reviewerModel` | unset | Per-role fixed model route; unset means inherit the parent session's model |
| `logFile` | empty | Path for a durable structured run log (empty means host logger only) |
| `outputDir` | empty | When non-empty, every run also saves its report as an md file in this directory |

---

## 7. Tests and benchmark

```powershell
# unit tests from the repo root (fake subagents; covers concurrent fan-out, aggregation input
# boundary, reference rebuild, review rollback, token summation, planner retry, and the three
# human-approval paths)
node B3_subagentDeepResearch/test/isolation.test.mjs
node B3_subagentDeepResearch/test/pipeline.test.mjs   # 9 cases, no network or model needed

# A/B benchmark (real API; writes bench/runs/ab-<ts>.json|md)
node B3_subagentDeepResearch/bench/run.mjs --modes native,pipeline --out B3_subagentDeepResearch/bench/runs
node B3_subagentDeepResearch/bench/run.mjs --modes pipeline-long         # equal-length control (target 2600)
node B3_subagentDeepResearch/bench/probe.mjs B3_subagentDeepResearch/bench/runs/ab-<ts>.json  # re-probe reference reachability and print failure reasons
```

`test/pipeline.test.mjs` asserts the pipeline structure itself (for example, "all four workers started before any completed", verified with a barrier), not the wording of any particular model output.

### 7.1 A/B comparison (measured)

Same question, same model (`deepseek-account / deepseek-flash`), same headless profile; the only difference is which overlay is mounted:

```powershell
# treatment arm
node --import tsx/esm apps/cli/src/bin.ts --profile headless --patch <bench overlay> "<prompt>"
# native control arm (same credentials and model route, no plugin, no preset, no policy section)
node --import tsx/esm apps/cli/src/bin.ts --profile headless --patch deepresearch.native.patch.yml "<prompt>"
```

The question (identical for all three runs):

> Current state of open-source LLM inference engines in 2026: vLLM vs SGLang vs TensorRT-LLM — how they differ, how mature each is, and when to choose which.

| Arm | Target length | Wall time | Input tokens | Output tokens | Total tokens | Assistant messages | Report words | Unique refs | Refs reachable (measured) |
|---|---|---|---|---|---|---|---|---|---|
| native single agent | unbounded | 329.9s | 269,110 | 39,043 | **308,153** | 18 | 3,447 | 30 | 30 / 30 (100%) |
| pipeline (target 700) | ~700 words | 433.5s | 491,112 | 116,518 | **607,630** | 65 | 1,557 | 47 | 44 / 47 (94%) |
| pipeline (target 2600, comparable length) | ~2600 words | 821.0s | 612,270 | 191,351 | **803,621** | 86 | 4,236 | 61 | 52 / 61 (85%) |

Derived metrics:

| Arm | refs per second | tokens per reference | refs per 1,000 words |
|---|---|---|---|
| native single agent | 0.09 | 10,272 | 8.7 |
| pipeline (700) | 0.11 | 12,929 | 30.2 |
| pipeline (2600) | 0.07 | 13,175 | 14.4 |

How to read these numbers:

- **Wall time**: at comparable length the pipeline takes about 2.5x longer (821s vs 330s). About two minutes of that is the planner; the rest is mostly the workers running in parallel (the slowest worker sets the fan-out phase), plus the writer and one or two reviewer rounds. Parallelism does compress the search phase's wall time, but serial phases plus multiple write/review rounds still make the total longer.
- **Tokens**: at comparable length about 2.6x the tokens (804k vs 308k). That is the inherent cost of fan-out: each worker carries its own context, the writer rewrites the summaries, and the reviewer reads them again. Measured as citation efficiency it is only about 28% more expensive (13,175 vs 10,272 tokens per reference).
- **Reference count**: roughly twice as many references (61 vs 30), and **all provenanced** - every URL really came from some worker's citations, and no link can be invented after the host rebuilds References.
- **Reference validity**: measured reachability is 100% for native and 85% for the pipeline. Three failure causes must be separated; a re-probe (`node bench/probe.mjs <ab.json>`) shows the pipeline's failures are concentrated in `docs.sglang.io` connection timeouts and unauthenticated 403s from `api.github.com` - probe-environment issues, not fabricated links; the plugin's own immediate probe in that same run recorded `provenanced=61 reachable=61`. The native arm cited 7 `api.github.com/repos/...` endpoints, which also return 403 to unauthenticated clients, i.e. "legitimate but not ideal" citations.
- **Report length**: the native arm wrote 3,447 words unbounded; the pipeline wrote 4,236 words at target 2600, so it did not drift.

**Conclusion**: the pipeline trades about 2.5x the wall time and tokens for about 2x the references, traceable sources, and a "review before delivery" quality gate. Report length is not its advantage (a native model writes 3,400 words easily); **citation density and traceability are**. For a question that one sentence can answer, it is pure waste.

Measurement definitions:

- **Wall time**: the wall clock around the child process, including every model and tool call.
- **Tokens**: summed `data.usage` over every `assistant/message` in **every** session file created during that arm; the treatment arm counts the planner, all workers, the writer and the reviewer (fan-out cost is not hidden).
- **Reference count**: unique http(s) URLs in the final answer.
- **Reference validity**: a real HTTP probe per URL (HEAD→GET, a status under 400 counts as reachable); the treatment arm also reports the stronger provenance measure (a URL must appear in some worker's citations).

Raw data and reproduction steps are in [bench/RESULTS.md](./bench/RESULTS.md) and [bench/README.md](./bench/README.md).

---

## 8. Known limitations

- Report quality is still bounded by worker search quality; `gaps` are declarative only - the host does not automatically search again just because "a section's evidence is thin" (it retries zero citations, not weak evidence).
- The reviewer and writer have no tools, so they can only compare "digests vs draft": they catch overreach and fabrication, but not "the worker itself missed something".
- Reference reachability probing depends on the network environment (403 / timeouts): read `provenanced` first, then `reachable`.
- One failed section does not abort the pipeline (the remaining sections still produce a report); the failure is reported in `workers[].error`.
- A full run usually takes minutes; do not use it for questions one sentence can answer.
- The plugin cannot force a model to call the tool (see the honest boundary in §1); it can only pin the route through the deployment-level prompt section and the tool description.

---

## Appendix: does this need changes deep in the runtime? (No)

The public extension points in DSH 0.2.2-rc.5 are sufficient, so **no code in `deepseek-harness/` was modified**:

- "run several subagents in parallel inside one tool call" → `ctx.subagents.startActivation({ provider:'spawn', delivery:'caller' })`;
- "restrict a subagent's tool set" → that version has deprecated `toolFilter`, and `AgentOptions` has no `tools` field, so "pass an empty tool set to the child" has no API. The actual extension point is the `tools/execute` waterfall: it receives the calling agent and tool name before dispatch, and a thrown error is a denial. The plugin builds its code-level allow-list (§2) on that, with no deployment configuration;
- `ctx.isolate` isolates only service resolution and does not change tool visibility, so it does not apply to tool isolation;
- "get objective token and search records" → the child's durable event log carries provider usage and `tool/call` events.

The only adaptation was following public API changes (0.2.2-rc.5 removed `toolFilter`, and this plugin switched to the `tools/execute` guard); that is migration, not intrusion.

## Appendix: migration comparison from B3.1 insight-mode

| Dimension | B3.1 insight-mode | This plugin | Why |
|---|---|---|---|
| Driving mode | The top-level model (master) decides per persona when to plan and dispatch | The host forces all phases inside one tool call | The requirement is "clearly different from a native single agent"; leaving orchestration to the model gives it back the freedom to search sequentially |
| Planning | `submit_insight_plan`; master hand-splits task packs (with budgets) | A dedicated planner child produces a 3-5 section structured outline | The outline is verifiable: schema + section-count bounds + automatic retry |
| Human gate | Approve/Revise in `submit_insight_plan` | Outline approval gate with matching semantics plus re-planning | The most worthwhile part of 3.1 |
| Parallel dispatch | First state the master may call `dispatch_insight_worker` several times in one step | `Promise.all` + concurrency pool; worker count = section count | "Forced fan-out" requires the host to guarantee exactly one worker per section |
| Tool restriction | `request.toolFilter.allow` allow-list | Code-level `tools/execute` allow-list: workers get read-only search tools only, analyst roles get zero tools (including the recursion guard) | 0.2.2-rc.5 removed `toolFilter`, and presets are not distributed with the repo; pre-dispatch interception is the only deterministic boundary |
| Context isolation | `spawn` + no seed | Same | The design is right; kept as-is |
| Aggregation | The master reads worker results and writes the report itself | A dedicated writer child reads summaries only; the host rebuilds References | "The aggregator reads only summaries" + references cannot be fabricated |
| Quality gate | None | Reviewer self-check + rewrite loop | Optional: catches hallucinations and missing citations |
| Budget | Soft budget (USD, worker self-reported spend) | No budget; instead observable token / time / citation measurements | Soft budgets are untrustworthy; objective measurements can be reproduced |
| Logging | The master's conversation stream | Structured phase log (planning, each search, aggregation, review, conclusion) | The requirement is that the terminal shows "planning and multiple searches really happened" |

## License

MIT. See [LICENSE](../LICENSE) in the repository root.
