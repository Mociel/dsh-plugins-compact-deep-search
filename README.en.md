# dsh-plugins-compact-deep-search

[中文](./README.md) | [English](./README.en.md)

Three [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugin bundles that
complement each other inside one profile: a web search tool, a replaceable context-compaction engine,
and a host-orchestrated deep-research pipeline. Each plugin is complete on its own; the repository
root is itself a bundle that installs all three at once.

## At a glance

| Directory | Package | Adds |
| --- | --- | --- |
| [`A1_webSearcher`](./A1_webSearcher/README.en.md) | `@local/dsh-web-searcher` | `web_searcher` tool: top 3 results, plus a per-turn event log in the terminal |
| [`B2_customCompactor`](./B2_customCompactor/README.en.md) | `@local/dsh-custom-compaction` | `ctx.compaction` multi-strategy engine (truncate, dedupe, summarize) and the `compress-plan` projection |
| [`B3_subagentDeepResearch`](./B3_subagentDeepResearch/README.en.md) | `@local/dsh-deep-research` | `deep_research` tool: planner → parallel isolated workers → writer → reviewer, with **code-level tool isolation** (`tools/execute` allow-list; no agent preset, no `$DSH_HOME` config) |

The `@local/` scope on the three sub-packages is a placeholder meaning "not published to npm";
`@local/` never reaches the public registry. The only public-facing name in the repository is the
root package `dsh-plugins-compact-deep-search`, which matches the repository.

## Requirements

DSH `>=0.2.2-rc.5 <0.3.0` (declared in every manifest) and an existing profile.

## Install

```powershell
# All three plugins as one bundle (3 rows: web-searcher, custom-compaction, deep-research)
dsh plugin --profile web add github:Mociel/dsh-plugins-compact-deep-search

# One plugin only, from its subdirectory
dsh plugin --profile web add github:Mociel/dsh-plugins-compact-deep-search#path:/A1_webSearcher
```

Install one mode or the other, not both: the root bundle and the subdirectory packages insert rows
with the same ids, so a second copy collides with the first.

`github:Mociel/dsh-plugins-compact-deep-search` installs the default branch at install time and pins
the resolved commit in the profile lockfile. To upgrade, tag a release and re-add the spec with the
tag (`github:Mociel/dsh-plugins-compact-deep-search#v0.2.0`), or remove the bundle and add it again.

## One-key deploy and CLI tests

```powershell
npm run deploy                       # install into `web`, then verify the 3 rows compose
npm run deploy -- --profile work     # another profile
npm run deploy -- --spec ./          # deploy this working tree instead of GitHub
npm run verify                       # verify an existing install only
npm test                             # model-free CLI suite: manifests, doc pairing, B2 projection, A/B fixtures, B3
npm run bench                        # deterministic compaction A/B on its own
npm run test:live                    # live compaction A/B against a real model (~10 min)
```

`npm run deploy` is a thin wrapper around the documented CLI: it runs
`dsh plugin --profile <p> add <spec>`, then reads the composed tree back with `--dump-config` and
asserts that `web-searcher`, `custom-compaction` and `deep-research` all resolved to real rows — not
merely that a dependency line was written.

## Structure

```
.
├── package.json            # whole-repository bundle; `files` lists what gets installed
├── cordis.patch.yml        # inserts the 3 plugin rows (no preset rows)
├── scripts/                # deploy.mjs (install + verify), test.mjs (CLI suite)
├── A1_webSearcher/         # standalone bundle package
├── B2_customCompactor/     # standalone bundle package
│   ├── ab/                 # one-key compaction off/on overlays
│   └── bench/live/         # fixed task set + measured A/B results
└── B3_subagentDeepResearch/ # standalone bundle package
```

Every plugin directory is a normal DSH bundle: `package.json` declares `dsh.bundle.patch`, its own
`cordis.patch.yml` inserts the row, `lib/` holds the built JavaScript, and `locale/` holds the display
metadata. The root `cordis.patch.yml` repeats those rows with `./<plugin>/lib/index.js` as the module
name, because a packed git dependency is one directory tree and relative paths are what exist inside it.

The catch: rows installed through the root bundle show a file URL as their module entry in the
plugins page, and per-row titles fall back to defaults. Install the subdirectory packages when you
want the tidy per-plugin rows and independent versioning.

## B2 in detail: the A/B switch and what it measured

`B2_customCompactor` replaces `ctx.compaction` with a multi-strategy engine: tool-output truncation,
duplicate dedupe, and range summarization. The decision layer is a pure `compress-plan` session
projection (no IO, clock, randomness, or model), so a resumed session folds the same plan; execution
reuses the official `compactSurfaceRegion` transaction, so the log keeps its
`compaction/start → summary → end` shape.

**One-key switch.** The overlays in `B2_customCompactor/ab/` target the installed row and change a
single key (`config.auto`), so switching never reinstalls anything:

```powershell
dsh web --patch ./B2_customCompactor/ab/compaction.off.patch.yml   # nothing is replaced
dsh web --patch ./B2_customCompactor/ab/compaction.on.patch.yml    # shipped default
```

**Fixed task set.** `B2_customCompactor/bench/live/` holds 12 tasks (10 neutral + 2 built to expose
information loss), each with an objective judge, run through the real harness once per arm. Latest
full run — `B2_customCompactor/bench/live/RESULTS.md`:

| arm | passed | prompt | full-price (miss) | cache-read | hit ratio | output | compaction events |
|---|---|---|---|---|---|---|---|
| off | 12/12 | 869 967 | 136 911 | 733 056 | 84.3% | 17 836 | 0 |
| on | 12/12 | 1 203 920 | 121 168 | 1 082 752 | 89.9% | 52 740 | 93 |

Reading it: success is flat, full-price input drops 11.5%, total prompt rises 38%. Replacing a node
invalidates the cached prefix, so the model rebuilds context over more steps — cache-read and output
grow while the uncached share falls. It pays on long multi-step runs (`code-edit` 303 226 → 161 352,
`history-recall` 127 095 → 29 637) and costs when one big read is cut and must be re-read
(`needle-mid` 26 998 → 120 775). The deterministic `bench/runner.mjs` reports 9/11 with 87.2% token
savings plus the two attributed information-loss cases in `bench/loss-cases.md`.

## B3 in detail: tool isolation, human gate, review

- **No agent preset.** Every child the pipeline starts is bound to a role policy and checked in the
  `tools/execute` waterfall before dispatch. `planner` / `writer` / `reviewer` may execute only the
  framework's `structured_output` channel (zero tools); `worker` may execute only
  `workerAllowedTools` (default `web_search`, `web_fetch`). Shell, file writes and `deep_research`
  itself (recursion) are denied. A cloned checkout therefore gets the same boundary as this one, with
  nothing in `$DSH_HOME`.
- **Human gate.** With `requirePlanApproval: true` the planner's outline is shown in a generic
  question card: approve, or pick "Revise" and type the changes. Revisions re-plan up to
  `maxPlanRevisions` (default 3) and the answer reports `outlineRevisions`. An empty revise re-asks
  instead of failing the call.
- **Self-reflection.** The reviewer checks citation coverage, dangling markers, fabricated sources and
  unsupported claims; findings go back to the writer for a full rewrite, bounded by `maxReviewRounds`.
- **Output language.** `reportLanguage` (`auto` | `zh` | `en`, default `auto`) appends one directive line to
  the planner, worker and writer prompts, chosen from the request's CJK/Latin balance. The role prompts are
  English, so without it a Chinese question comes back as an English report; `zh`/`en` pins the language.

Tests: `node B3_subagentDeepResearch/test/isolation.test.mjs` and
`node B3_subagentDeepResearch/test/pipeline.test.mjs`.

## Development

Build a plugin in its own directory:

```powershell
cd A1_webSearcher;           pnpm exec tsc
cd B2_customCompactor;       node build.mjs
cd B3_subagentDeepResearch;  node build.mjs
```

The `tsconfig.json` files resolve `@deepseek-ai/*` through `paths` into a local DSH checkout, so
building needs that checkout beside this repository; runtime imports need nothing but the harness
itself. Commit the regenerated `lib/` before pushing: a git install is a snapshot, and `lib/` is what
the harness executes.

When a sub-patch row or its `config` changes, update the matching row in the root `cordis.patch.yml`
in the same commit. `engines.dsh` and `files` are the two fields to adjust when the supported harness
range or the installed file set changes.

## Known limitations

- The root bundle's relative-path rows are a packaging workaround, not a plugin identity: toggling
  them works, but they do not resolve to a package name.
- Compaction is not free: the live A/B shows +38% total prompt tokens for equal success, because
  replacing a node invalidates the cached prefix. Raise `truncate.maxChars` or
  `summarize.thresholdRatio` for short sessions.
- The two live `loss-*` tasks lose nothing in practice: the model re-reads the file in chunks before
  it is overwritten. The information-loss evidence therefore comes from the deterministic fixtures in
  `bench/loss-cases.md`, not from the live run.
- `npm run test:live` launches the CLI from a source checkout (`--harness` or `DSH_HARNESS`) and spends
  real tokens; it is deliberately outside `npm test`.
- B3's isolation is enforced at execution, not in the catalog: a child's prompt may still list
  inherited tools, and calling one is rejected.
- The A1 turn log and B2/B3 logs are host-side diagnostics; they do not appear in the browser.
- `testedCommit` records the harness commit these plugins were last validated against.

## Documentation language

Simplified Chinese is the primary language of this repository; English is the paired localization.
The repository root ships `README.md` (Chinese) and `README.en.md` (English), and every plugin keeps
`<plugin>/README.md` and `<plugin>/README.en.md` as a pair. Keep both sides in sync when you edit
either one.

## Contributing

Issues and pull requests are welcome. Three conventions: keep `src/` and `lib/` in sync (rebuild before
committing), keep documentation bilingual, and write code comments in Chinese, limited to contracts
and reasons.

## License

[MIT](./LICENSE) © 2026 Yang Xia
