# Antigravity Chat (`antigravity-chat`)

Uses Google's unmodified Antigravity CLI (`agy acp`) as an interactive chat provider inside Pi (`antigravity/*` models), with Pi acting strictly as the chat UI and a per-session MCP bridge.

## Compliance and boundaries

- Pi spawns `agy acp` unmodified over stdio JSON-RPC 2.0 and lets Antigravity own its own authentication, system prompt, tools, permissions, compaction, and agent loop.
- Pi never sends Pi's system prompt, tool definitions, or conversation history to `agy`, and never executes tool calls on `agy`'s behalf. Each turn forwards only the latest user message (text and images).
- When an `antigravity/*` model is active, Pi hides its own active tools (`pi.setActiveTools([])`) and cancels Pi-side compaction (`session_before_compact`), restoring Pi tools when you switch to another provider.

## Features

- **Provider models**: Discovers models from `agy models` (collapsed to base slugs, preferring `gemini-4-neon` first, with a fallback entry if `agy models` is slow or unavailable at startup).
- **Approval modes**: Defaults to `bypass`, which spawns `agy acp --dangerously-skip-permissions` and auto-approves any residual permission requests without prompting. Switch with `/agy-mode [bypass|auto|default|accept-edits|plan]` (toggling `bypass` restarts `agy acp` with or without `--dangerously-skip-permissions` and resumes the session). In `auto`, Pi still auto-approves the pi-session MCP tools and plain `pi …` subagent commands (no shell operators, redirection or substitution) without prompting.
- **Context usage**: Pi's context % comes from `agy`'s `usage_update.used` (current context size); `agy`'s token counts are summed over every model call in a turn, so they are kept for stats only.
- **Live activity & history**: Shows `agy` step checklists and tool calls in an above-editor widget while streaming, then persists a compact `antigravity-activity` entry expandable with `Ctrl+O`.
- **Session resume**: Persists the ACP session ID in a custom `antigravity-session` entry so `/resume` calls `session/resume` and re-applies model, `thought_level`, and mode.
- **Session MCP server (`mcp-server.mjs`)**: Attached per session over stdio to give `agy` access to:
  - `memory_read` / `memory_write` — shared machine-local Pi project memory (`extensions/_shared/project-memory.ts`).
  - `ask_pi_model` — one-shot consultation of another Pi model or launcher alias (`pi -p --no-session --no-tools --no-context-files`), with `PI_ANTIGRAVITY_NO_NEST=1` and explicit rejection of `antigravity*` models to prevent recursion.

## Usage

- Launch directly with `pi antigravity` (when direct launchers are enabled and `agy` is installed; defaults to `antigravity/gemini-4-neon`), or with `pi --model antigravity/gemini-4-neon`, or pick an `antigravity/*` model via `/model`.

## Prerequisites

- Install `agy` and sign in once by running `agy` (or set `PI_ANTIGRAVITY_BIN`). If `agy` is missing or `PI_ANTIGRAVITY_NO_NEST=1` is set, the provider is not registered.
