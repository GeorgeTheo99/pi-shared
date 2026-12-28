# Antigravity Chat (`antigravity-chat`)

Uses Google's unmodified Antigravity CLI (`agy acp`) as an interactive chat provider inside Pi (`antigravity/*` models), with Pi acting strictly as the chat UI and a per-session MCP bridge.

## Compliance and boundaries

- Pi spawns `agy acp` unmodified over stdio JSON-RPC 2.0 and lets Antigravity own its own authentication, system prompt, tools, permissions, compaction, and agent loop.
- Pi never sends Pi's system prompt or tool definitions to `agy`, and never executes tool calls on `agy`'s behalf. Consecutive Antigravity turns forward only the latest user message (text and images); when switching into `antigravity/*` from another provider (or returning after turns on another provider, branch navigation, compaction, or a non-resumable ACP session), unsynced non-system conversation turns are prepended inside `<prior_conversation_context>` so `agy` retains the conversation history. `session/new` adds only a short note naming the `pi-session` tools.
- When an `antigravity/*` model is active, Pi hides its own active tools (`pi.setActiveTools([])`) and cancels Pi-side compaction (`session_before_compact`), restoring Pi tools when you switch to another provider.

## Features

- **Provider models**: Discovers models from `agy models` (collapsed to base slugs, preferring `gemini-4-neon` first, with a fallback entry if `agy models` is slow or unavailable at startup).
- **Approval modes**: Defaults to `bypass`, which spawns `agy acp --dangerously-skip-permissions` and auto-approves any residual permission requests without prompting. Switch with `/agy-mode [bypass|auto|default|accept-edits|plan]` (toggling `bypass` restarts `agy acp` with or without `--dangerously-skip-permissions` and resumes the session). In `auto`, Pi still auto-approves its own `pi-session`/`pi-shared` MCP tools (`memory_read`, `memory_write`, `ask_pi_model`, `pi_peers`, `web_fetch`, `browser_fetch`, `pi_kb`, `pi_jobs`) and plain `pi …` subagent commands (no shell operators, redirection or substitution) without prompting.
- **Context usage**: Pi's context % comes from `agy`'s `usage_update.used` (current context size); `agy`'s token counts are summed over every model call in a turn, so they are kept for stats only.
- **Live activity & history**: Shows `agy` step checklists and tool calls in an above-editor widget while streaming, then persists a compact `antigravity-activity` entry expandable with `Ctrl+O`.
- **Session resume**: Persists the ACP session ID in a custom `antigravity-session` entry so `/resume` calls `session/resume` and re-applies model, `thought_level`, and mode.

## MCP integration layers

| Layer | Scope | Source |
|---|---|---|
| `pi-shared` Antigravity plugin | Every `agy` session (also outside Pi) | `pi-agy-sync` writes `~/.gemini/config/plugins/pi-shared/` (`--profile=antigravity` tools, preferences and globally enabled MCP servers) |
| `pi-session` MCP server | Each ACP session Pi starts | `tools/pi-shared-mcp/server.mjs --profile=session`, falling back to `mcp-server.mjs` when that is absent |
| Project servers | ACP sessions in that repository | The nearest `.pi/mcp.json` (`project-mcp.ts`) |

- **`pi-session`** is attached over stdio to every `session/new` and `session/resume` with `PI_ANTIGRAVITY_CWD`/`PI_SHARED_MCP_CWD` set to the session cwd and `PI_SESSION_ID`/`PI_SESSION_FILE` naming the host Pi session. It provides:
  - `memory_read` / `memory_write` — shared machine-local Pi project memory (`extensions/_shared/project-memory.ts`).
  - `ask_pi_model` — one-shot consultation of another model (`extensions/_shared/ask-pi-model.ts`). `antigravity/*` and Gemini models listed in `agy models` default to direct read-only headless `agy` (`write_file(*)` denied, `--disable-slash-commands`, `PI_ANTIGRAVITY_NO_NEST=1`, no `pi-session` MCP attached); failures surface quota info from `agy usage --json` without falling back to API. If discovery returns no Gemini models, Gemini IDs and launcher aliases targeting them fail rather than falling back to a gateway. Pass `viaApi: true` only when the user explicitly asks for the API/gateway route. ChatGPT shortcuts (`openai`, `astra`, etc.) require `/login openai` → Sign in with ChatGPT. Pi consultations run headless `pi -p --no-session --no-tools --no-context-files` with `PI_ANTIGRAVITY_NO_NEST=1`.
  - `pi_peers` — other live Pi sessions (shared server only). For a requested answer use `action: "send"`, the original `inReplyTo` ID and `message`. The host coordinator publishes one linked reply under the receiving Pi identity. Use `priority: true` only for time-sensitive one-way handoffs. See [delivery rules](../session-coordinator/README.md#hosted-antigravity-answers).
- **Project servers** follow Pi's `mcp.json` rules ([toolchain](../../docs/toolchain.md#provider-mcp-servers)). Pi searches from the session cwd up to the repository root (never above `$HOME`, and only the cwd outside a repository) and forwards each server the project enables, as stdio or streamable HTTP (`{ type: "http", name, url, headers }`):
  - `{ "enabled": true }` enables a server defined in `~/.pi/agent/mcp.json`; its command or URL comes from the user's file, so no project trust is needed.
  - Entries with their own `command`/`url`/`type` are forwarded only when Pi trusts the project (`/trust`, or `~/.pi/agent/trust.json`); otherwise they are skipped with a warning.
  - `$VAR`/`${VAR}` in `env` and `headers` are resolved from Pi's environment (note: resolved values are sent in the `session/new` / `session/resume` ACP payload to the `agy` process); `!command` values and custom stdio `cwd` are not forwarded.
  - Names the `pi-shared` plugin already provides are skipped, and `pi-session`/`pi-shared` are reserved.

## Usage

- Launch directly with `pi agy` (when direct launchers are enabled and `agy` is installed; defaults to your saved Antigravity model or the first model from `agy models`), or pass a model selector from opening: `pi agy carbon`, `pi agy neon`, `pi agy hydrogen`, `pi agy opus`, `pi agy carbon:high`, or `pi agy carbon --default`. You can also pass `pi --model antigravity/gemini-4-neon`, run `pi agy --list-models`, or pick an `antigravity/*` model via `/model`.

## Prerequisites

- Install `agy` and sign in once by running `agy` (or set `PI_ANTIGRAVITY_BIN`). If `agy` is missing or `PI_ANTIGRAVITY_NO_NEST=1` is set, the provider is not registered.
