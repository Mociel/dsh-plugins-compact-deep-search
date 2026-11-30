[中文](./README.md) | [English](./README.en.md)

# A1_webSearcher

Registers the `web_searcher` tool on `ctx.tools`: it searches through the web search
provider configured in the profile (via `ctx.web.search`) and returns up to three results
with title, link, and summary. When a turn ends, it also prints that turn's complete
event sequence to the terminal log.

## What it does

- **The `web_searcher` tool**: takes a single `query` argument and returns up to 3 results,
  each with `title`, `url`, and `summary`; the rendered text asks the model to cite the
  relevant URLs as Markdown links.
- **Turn event log**: whenever a turn ends, the turn's event sequence is printed to the host
  terminal and appended to a log file: `turn/start` → `agent/pre-step` → `step/start`
  → `tool/call` → `tools/execute` → `tool/result` → `turn/end`.
- **Graceful degradation**: if the profile has no active `ctx.web` (no web search provider
  configured), the tool does not throw; it returns a placeholder result titled
  `Web search provider not configured`, stating that a provider or API key is required.

## Install

This package is a DSH bundle: `package.json` declares `dsh.bundle.patch`, and
`cordis.patch.yml` inserts the `web-searcher` row (plugin name `@local/dsh-web-searcher`).

Install this directory from the GitHub repository:

```sh
dsh plugin --profile web add github:Mociel/dsh-plugins-compact-deep-search#path:/A1_webSearcher
```

You can also install the repository root bundle to get all three plugins at once (both
paths insert rows with the same ids, so pick one), as described in the
[root README](../README.en.md).

Alternatively, open **Plugins** > **Add plugin** in the Web UI and pick the local
directory, or install it through `plugin_manager`'s `install_bundle`. Reload the profile
as prompted after installing to activate the plugin.

## Usage

Ask the agent a time-sensitive question (for example, "which new LLM models were released
last week"); it calls `web_searcher` with a single `query`. The tool returns up to three
results and asks the model to cite their links.

## Turn event log

When a turn ends, the plugin prints the following log block and appends it to
`dsh-web-searcher-turns.log` in the system temporary directory:

```text
[web-searcher] ===== turn event sequence =====
[web-searcher] session <session id>  turn <turn>
[web-searcher]  1. turn/start
[web-searcher]  2. agent/pre-step (step 1)
[web-searcher]  3. step/start (step 1)
...
[web-searcher] ===== end of sequence =====
```

The log is diagnostic only; a failed write never breaks a turn.

## Configuration and defaults

The plugin reads no configuration at all: `cordis.patch.yml` only inserts the plugin row,
has no `config` section, and exposes no settings UI. The search provider and credentials
come from the profile's `ctx.web` configuration. These fixed values are hard-coded in
`src/index.ts`:

| Constant | Value | Meaning |
| --- | --- | --- |
| `RESULT_LIMIT` | `3` | Maximum number of results returned per search |
| `timeoutMs` | `30000` | Tool call timeout (milliseconds) |
| `MAX_OPEN_TURNS` | `32` | Maximum number of unfinished turns tracked in memory |
| `TURN_LOG_FILE` | `tmpdir()/dsh-web-searcher-turns.log` | Event log file under the system temp dir |
| `PREFIX` | `[web-searcher]` | Log line prefix |

## Known limits

- **No configuration surface**: the search provider, model, and credentials come only from
  the profile's `ctx.web`; the plugin itself cannot be tuned independently.
- **Diagnostics only**: the event sequence is written to the host terminal and to a log file
  in the temporary directory; it never reaches the browser UI.
- **Results are capped at 3**: there is no pagination and no automatic fetch of the linked
  pages for a follow-up pass.
- **Quality depends on the provider**: a missing summary falls back to `snippet`, and with
  neither the result shows `(no summary provided)`; a missing title falls back to `url`.

## License

Released under the MIT License. See [LICENSE](../LICENSE) at the repository root.
