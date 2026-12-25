# Agent Usage Dashboard

A local dashboard of everything measurable about your coding agent Sessions: API-Equivalent Cost, tokens, Tool Calls and failures, Subagent Runs, context use, and output across every Project on your machine. Every summary leads down to the individual Session behind it, with its timeline and full transcript.

It reads the records your agents already keep on disk, stores metadata and statistics in its own SQLite database so your history outlasts source pruning, and reads full transcripts on demand from the original files without copying them. Nothing leaves your machine: the server listens on `127.0.0.1` only, rejects unknown `Host` headers, masks credentials in truncated error snippets, and opens source files read-only. The API has no login, so any user or program on the same computer can read it, transcripts included: run it only on a computer you don't share.

![The Cost & Tokens tab over 30 days, with project names blurred](assets/screenshot-cost-tokens.webp)

## What's inside

Nine tabs share a single filter bar (date range, Source, Project, model, Origin, and Effort):

- **Overview** — headline totals, daily API-Equivalent Cost by Source, top Projects, Sessions by Origin, and activity heatmap.
- **Cost & Tokens** — daily and cumulative API-Equivalent Cost, Session cost distribution, token breakdown (Uncached Input, cache read/write, output, thinking), cache hit rate, per-model table, and costliest Sessions.
- **Tools** — Tool Calls by Tool Category, shell programs (command name only, never arguments), durations, and per-tool failure and denial rates.
- **Failures** — Tool Failures, Denials, Interruptions, Provider Errors, and Turn Failures, with an option to hide Non-Zero Exits.
- **Delegation** — Subagent Runs, agent types and outcomes, T3 Code subagent and Orca worker status, skills, MCP servers, and Claude Code stop hooks.
- **Context** — compactions, thinking time and Effort breakdown, peak context per Session, active hours, stop reasons, and CLI versions.
- **Output** — lines added and removed, git/PR commands, linked and merged pull requests, and API-Equivalent Cost per merged PR and per 1K lines added.
- **Sessions** — sortable, paginated table of every Session; click any row to open its timeline and on-demand transcript.
- **Data Health** — per-Source coverage, pruned originals, unpriced models, import issues, and recent import runs.

Every chart has a **Table** toggle, and the UI includes both **Cyberpunk** and **Classic** themes.

## Supported tools

| Source | What it contributes | Default path |
| --- | --- | --- |
| Claude Code | Sessions, Turns, tokens, Tool Calls, Subagent Runs, linked pull requests | `~/.claude/projects` |
| Codex | Sessions, Turns, tokens, Tool Calls, Subagent Runs | `~/.codex` |
| Antigravity CLI (`agy`) | Sessions, Turns, tokens, Tool Calls, Subagent Runs | `~/.gemini/antigravity-cli`, and `~/.config/orca/antigravity-chat` for chats run in Orca |
| T3 Code | Threads, subagent status, pull request state, Claude Code Turn Failures | `~/.t3/userdata/statev2.sqlite` |
| Orca | Threads, worker lineage, opened pull requests | `~/.config/orca` |

You don't need all of them. Any Source that isn't installed is skipped automatically. If a tool stores its data somewhere else, see [Configuration](#configuration).

Costs are always **API-Equivalent Cost**: what the tokens would have cost at public API list prices, not what you paid on a subscription. Where a Source does not record a cost, the dashboard calculates an **Estimated Cost** from token counts and labels it accordingly.

## Requirements

- [Bun](https://bun.sh) 1.4 or later
- `git` on your `PATH`, used to resolve which repository a Session belongs to
- Linux with `systemd` for the optional background import timer and server service (the dashboard itself runs anywhere Bun does, though it has so far only been tested on Linux)

## Quick start

```sh
git clone https://github.com/mnigbur/agent-usage-dashboard.git
cd agent-usage-dashboard
bun install
bun run import           # first import; can take a while with a long history
bun start                # http://127.0.0.1:4317
scripts/install-timer.sh # optional: import new data every 15 minutes (systemd user timer)
scripts/install-server.sh # optional: keep the dashboard running from login on (systemd user service)
```

Without the timer, run `bun run import` or click **Refresh now** in the top bar whenever you want fresh data.

The database lives at `$XDG_DATA_HOME/agent-usage-dashboard/dashboard.sqlite` (by default `~/.local/share/agent-usage-dashboard/dashboard.sqlite`). Deleting it and re-importing rebuilds it only from what your agents still have on disk, so records whose originals were pruned would be lost.

### Model prices

`data/model-prices.json` is a dated snapshot of first-party Anthropic, OpenAI, and Gemini API list prices (USD per 1M tokens) from [LiteLLM](https://github.com/BerriAI/litellm)'s public price table (MIT License, Copyright (c) 2023 Berri AI).

- Run `bun run snapshot-prices` (or pass a local JSON path or URL) to refresh the snapshot. This is the only command in the project that makes an outbound network request.
- To add a missing model or override a rate by hand, edit `data/model-prices-manual.json`. Manual entries win over the snapshot and are never overwritten by `snapshot-prices`.
- Updating prices fills in previously unpriced models on the next import without rewriting already-priced history.

## Configuration

`config.json` holds the defaults: where each Source keeps its records (`sources`; Antigravity's `conversations` can be one folder or a list), where tools put managed checkouts (`checkoutLayouts`), `projectAliases`, and `projectFolders`. Don't edit `config.json` for machine-specific settings—put overrides in `config.local.json` next to it (git-ignored), which is merged over the defaults key by key.

```json
{
  "sources": {
    "t3": { "state": "~/somewhere-else/statev2.sqlite" }
  },
  "checkoutLayouts": {
    "orca-workspaces": { "path": "~/code/orca/{project}", "worktree": true },
    "conductor": { "path": "~/conductor/workspaces/{project}", "worktree": true },
    "t3-projects": null
  },
  "projectAliases": {
    "NewName": ["OldName"]
  }
}
```

- **`checkoutLayouts`** lets a Session in a managed checkout count toward its repository even after the folder is deleted. In `path`, `{root}` is the repository folder a worktree sits inside (for example `{root}/.claude/worktrees`), `{project}` is a folder named after the repository (for example `~/.t3/worktrees/{project}`), and `*` matches any single folder. Override a default layout, add one for another tool, or set a layout to `null` to disable it.
- **`projectAliases`** counts a renamed repository as one Project: list earlier names under the current name. Names that differ only in case are merged automatically. Both rules apply to Sessions and pull request repositories from the next import on.
- **`projectFolders`** counts every Session below a folder as one Project, such as a tool's scratch folders. A repository inside still counts as its own Project; to take those in too, for example for evaluation runs that each clone a repository, write the folder as an object: `"projectFolders": { "my-evals": [{ "path": "~/evals", "includeRepositories": true }] }`. This also regroups Sessions already imported.
- **Environment variables**:
  - `AGENT_USAGE_DASHBOARD_CONFIG` — path to a local config file instead of `config.local.json`
  - `AGENT_USAGE_DASHBOARD_HOME` — home directory that `~` expands to in source paths
  - `AGENT_USAGE_DASHBOARD_DB` — path to the SQLite database file
  - `AGENT_USAGE_DASHBOARD_PORT` — port to listen on (default `4317`)

## Development

```sh
bun test
bun run typecheck
```

Domain terms are defined in [GLOSSARY.md](GLOSSARY.md) and used as written across the code and UI. Key architectural decisions are recorded in [docs/adr](docs/adr), and the product brief is in [PRODUCT.md](PRODUCT.md).

## License

[MIT](LICENSE). The price data in `data/model-prices.json` is derived from LiteLLM, also under the MIT License.
