# A/B benchmark

[中文](./README.md) | [English](./README.en.md)

Compares the deep-research pipeline against the native single-agent loop on the same question, the same model, and the same headless profile.

## Overlays are generated

The runner writes the overlays it uses into `bench/overlays/<arm>.patch.yml` on every run. They cannot be committed: each must name the absolute path of *this* checkout's built entry (`<plugin>/lib/index.js`), which differs per machine.

- `native`: credentials + model route only.
- `pipeline` / `pipeline-long`: the same route, plus one `deep_research` row with `reportTargetWords` 700 / 2600.

Model route overrides: `DSH_BENCH_PROVIDER` (default `deepseek-account`) and `DSH_BENCH_MODEL` (default `deepseek-flash`).

## Run

```powershell
node bench/run.mjs --modes native,pipeline --out bench/runs
node bench/run.mjs --modes pipeline-long
```

Options: `--question "<text>"`, `--timeout <ms>` per arm (default 30 min), `--out <dir>`.

The runner needs an adjacent `deepseek-harness` checkout (searched upward from this directory); override with `DSH_HARNESS=<checkout>`. It launches:

```text
node --import tsx/esm apps/cli/src/bin.ts --profile headless --patch <generated overlay> "<prompt>"
```

with inherited stdio (a confined host cannot create the pipes `stdio: 'pipe'` needs).

## How each number is obtained

| metric | source |
|---|---|
| wall time | measured around the child process |
| tokens | summed `data.usage.inputTokens` / `outputTokens` over every `assistant/message` in every session file created during that arm - the pipeline arm includes the planner, all workers, the writer and the reviewer |
| answer words / references | parsed from the last assistant message of the arm's parent session |
| reference validity | a real `HEAD` request per unique URL, falling back to `GET`; a status under 400 counts as reachable |

The pipeline arm's own transcript (the `logFile` config value, when set) carries per-phase and per-worker detail: outline, each worker's recorded `web_search` queries, aggregation, review verdicts, and final citation counts.

Outputs land in `bench/runs/ab-<timestamp>.json` (full answers included) and `bench/runs/ab-<timestamp>.md` (the summary table). Measured data is in [RESULTS.md](./RESULTS.md).

## License

MIT. See [LICENSE](../../LICENSE) in the repository root.
