# pi-shared MCP server

A zero-dependency stdio JSON-RPC 2.0 [MCP](https://modelcontextprotocol.io) server that gives any MCP client (Antigravity `agy`, standalone Codex or Claude, …) pi-shared's tools without loading Pi.

```sh
node tools/pi-shared-mcp/server.mjs [--profile=global|session|all]   # default: all
```

Each tool runs the **unmodified** pi-shared extension code through a small headless host (`host.mjs`): Pi's own argument validation, safety checks and output formatting apply, and nothing is reimplemented. The host has no UI, so every interactive confirmation an extension asks for is declined.

## Profiles

| Profile | Tools | Intended registration |
|---|---|---|
| `session` | `memory_read`, `memory_write`, `ask_pi_model`, `pi_peers` | Per Pi session, for one project (set `PI_SHARED_MCP_CWD` or `PI_ANTIGRAVITY_CWD`) |
| `global` | `web_search`, `web_fetch`, `deep_research`, `browser_fetch`, `browser_inspect`, `pi_kb`, `pi_jobs`, `pi_code_intel`, `pi_verify`, `pi_app`, `pi_pptx`, `pi_dev_doctor`, `pi_panel` | Once per client (for example the Antigravity `pi-shared` plugin `mcp_config.json`), so it also works in standalone `agy` and its subagents |
| `all` | both | Single-registration clients |

`--profile` can also come from `PI_SHARED_MCP_PROFILE`. Tools that take `cwd` default to the server's project directory.

## Tools

| Tool | Backed by | Notes |
|---|---|---|
| `memory_read` / `memory_write` | `extensions/_shared/project-memory.ts` | Same behavior as `antigravity-chat`'s session server, including secret rejection |
| `ask_pi_model` | `extensions/_shared/ask-pi-model.ts` (read-only headless `agy` or `pi -p --no-session --no-tools --no-context-files`) | Routes `antigravity/*` and Gemini models listed in `agy models` directly to read-only headless `agy` by default (fails loudly with `agy usage` quota info on error; pass `viaApi: true` only for explicit API opt-in); sets `PI_ANTIGRAVITY_NO_NEST=1`, routes `anthropic/claude-*` to `claude-bridge/*`, fails closed on unknown launcher aliases |
| `pi_peers` | `_shared/coordinator-state.ts`, `session-coordinator` formatting | `sessions`, `send` (notification, optional acknowledgment receipt), `status`. The server is a short-lived sender with no inbox, so `requestResponse`, `inReplyTo` and `ack` are refused: they need the receiving Pi session. Same 5-per-minute send limit |
| `web_search`, `web_fetch` | `websearch` extension → local-search MCP broker | Respects `webSearchEnabled: false` |
| `deep_research` | `deep-research` extension | Saves a bundle and returns evidence |
| `browser_fetch`, `browser_inspect` | `pi-browser-capture` browser-worker client | Probes browser-worker (`:8890`) first; signed-out and public-only |
| `pi_kb` | `software-kb` (`kb_search`, `kb_read`, `kb_sources`) | `search` / `read` / `sources` |
| `pi_jobs` | `pi-jobs` (`jobs_list`, `jobs_runs`) | **Read-only.** `create`, `update`, `run`, `approve` and `ship` are refused before any request: they need interactive confirmation in Pi or the pi-jobs UI |
| `pi_code_intel` | `code-intel/service.ts` | Requires the project to be trusted in Pi's trust store and `.pi/code-intel.json` |
| `pi_verify` | `verification` extension | `list` and `result` are read-only. `run` needs the project trusted in Pi's trust store **and** the exact `.pi/verification.json` SHA256 approved by the user in `PI_SHARED_MCP_VERIFICATION_TRUST` (the MCP counterpart of `pi --verification-trust <sha256>`). Tool arguments never grant trust |
| `pi_app` | `app_inspect` / `app_test` | `params` are that tool's own arguments |
| `pi_pptx` | `pptx-preview` | `preview` (`path`, `slideNumber`, `dpi`) or `cleanup` (`olderThanHours`) |
| `pi_dev_doctor` | `dev-doctor` (`bin/pi-doctor`) | `probeImports` is refused because it runs profile extension code |
| `pi_panel` | `panel` (`panel_models`, `panel_select`) | Discovers models from Pi profiles and `agy`; there is no current session model |

A tool whose service is not configured or not running (pi-jobs, local-search, browser-worker, …) returns `isError: true` with the reason and how to fix it. The server itself keeps running.

## Environment

| Variable | Purpose |
|---|---|
| `PI_SHARED_MCP_CWD` (or `PI_ANTIGRAVITY_CWD`) | Project directory; defaults to the process cwd |
| `PI_SHARED_MCP_SDK_DIR` | Installed `@earendil-works/pi-coding-agent` package directory, when not auto-detected |
| `PI_SHARED_MCP_PI_BIN` (or `PI_ANTIGRAVITY_PI_BIN`) | `pi` binary for `ask_pi_model` |
| `PI_SHARED_MCP_ASK_TIMEOUT_MS` (or `PI_ANTIGRAVITY_ASK_TIMEOUT_MS`) | `ask_pi_model` timeout, default 600 s |
| `PI_SHARED_MCP_VERIFICATION_TRUST` | User-approved SHA256 of the project's `.pi/verification.json` for `pi_verify run` |
| `PI_SHARED_MCP_SESSION_NAME` | Sender name shown to peers by `pi_peers send` |

Each extension's own configuration (`~/.pi/research/config.json`, `PI_JOBS_URL`, `BROWSER_WORKER_MCP_URL`, …) applies unchanged.

## Requirements

- Node.js ≥ 22.18 (native TypeScript type stripping and `module.registerHooks`).
- Pi installed. Extensions import the Pi SDK and `typebox`; the server resolves them from the Pi runtime: `PI_SHARED_MCP_SDK_DIR`, the Homebrew `pi-shared` keg, the global npm root, then this checkout's `tools/typecheck` toolchain. `memory_*` and `ask_pi_model` work without the SDK.

## Protocol

Handles `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call` and `notifications/cancelled`. Any other method, such as `agy`'s `server/discover` probe, returns JSON-RPC `-32601`. Tool failures are returned as `{ isError: true, content: [...] }` results. Text output is capped at 100,000 characters. When stdin closes, in-flight calls finish, then browsers, language servers and verification jobs are released.

## Tests

```sh
node --test tests/pi_shared_mcp.test.mts
```
