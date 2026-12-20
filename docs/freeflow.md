# Freeflow for paired full-desktop interaction and delegation

Freeflow (`Freeflow.app`, powered by `desktop-engine`) is an opt-in, session-paired macOS full-desktop controller and delegated UI runner. When an explicit Freeflow session is paired or requested, use `mcp__freeflow` exclusively and **never run Peekaboo or another desktop controller concurrently**. When no Freeflow session is paired, default to [Peekaboo](peekaboo.md). This is reference documentation, not a Pi skill, sandbox, or cross-session desktop lock.

The signed **Freeflow.app** holds macOS Screen Recording, Accessibility, and Input Monitoring grants and shares the **full main display** (excluding Freeflow itself, protected credential managers such as Passwords, Keychain Access, 1Password, Keeper, Bitwarden, and Dashlane, plus `SecurityAgent` and active `SecureEventInput`). The `freeflow` executable is a local socket client; `bin/pi-freeflow` bridges Freeflow's ephemeral 15-minute pairings to Pi and Antigravity's startup-connected MCP registries without modifying `desktop-engine`.

## One-time installation and MCP setup

1. Build the `freeflow` client from your `desktop-engine` checkout (`swift build -c release --product freeflow`) and install the binary at `~/.local/bin/freeflow` (or `/Applications/Freeflow.app/Contents/MacOS/freeflow`, or set `PI_FREEFLOW_BIN` to an absolute owner-only executable path).
2. Ensure `bin/pi-shared-install` has linked `~/.local/bin/pi-freeflow`.
3. Register `freeflow` in `<agent-dir>/mcp.json` (normally `~/.pi/agent/mcp.json`) using real absolute paths:

```json
{
  "mcpServers": {
    "freeflow": {
      "command": "/Users/you/.local/bin/pi-freeflow",
      "args": ["mcp"],
      "timeout": 630,
      "exposure": "codemode"
    }
  }
}
```

4. Run `pi-agy-sync` if you also use Antigravity (`agy`), and reload or restart Pi once so the `freeflow` MCP server connects.

Because `pi-freeflow mcp` answers `initialize` and `tools/list` immediately and resolves the pairing file lazily on each `tools/call`, Pi and Antigravity start cleanly when Freeflow is closed or unpaired, and subsequent 15-minute pairings take effect without restarting or `/reload`-ing Pi. The `630` second MCP timeout covers delegated `run` / `wait` calls up to Freeflow's 600-second task ceiling.

## Pair for a 15-minute session

Agent access in Freeflow is off by default and never restored automatically:

1. In the signed **Freeflow** app, open **Settings → Agent access**. Stop any other desktop controller and hide unrelated private content on the main display.
2. Select **Inspect** (read-only AX; screenshots separately opt-in via **Allow client screenshots**), **Review actions** (direct mutations prompt in Freeflow's floating bar for 30 seconds), or **Delegate** (enables direct mutations and full-desktop `run` tasks using Freeflow's configured GPT-6.1 Terra or GPT-6.2 Sol account).
3. Click **Allow client for 15 minutes**, then click **Copy pairing file path**.
4. Pair Pi and Antigravity with the copied file path:

```sh
# Reads the pairing file path from the macOS clipboard, validates lstat/0600,
# scrubs the clipboard, writes <agent-dir>/freeflow-pairing.json (0600), and checks permissions:
pi-freeflow pair

# Or pass the private file path explicitly (never the file contents):
pi-freeflow pair /private/tmp/freeflow-pair-<UUID>/client.token

# Inspect or clear local pairing state:
pi-freeflow status
pi-freeflow unpair
```

`pi-freeflow` stores **only the file path** in `<agent-dir>/freeflow-pairing.json` (`0600`) and checks paths with `lstat` (`O_NOFOLLOW_ANY` semantics: symlinks are rejected by both `pi-freeflow` and `freeflow`). Never read, print, or pass the contents of `client.token`. Clicking **Stop access** (or pressing `⇧⌘.`), hiding Freeflow, sleeping, logging out, or reaching the 15-minute limit immediately unlinks `client.token` and revokes access.

## Direct vs. delegated usage

1. Discover `mcp__freeflow__*` tools via `codemode` (`searchTools` / `describeTool`) or `tool_search`.
2. Call `permissions` first to confirm OS grants, active `mode` (`Inspect`, `Review actions`, or `Delegate`), and `pixels` (`true` / `false`). Check `peer_sessions` before mutating the desktop.
3. Choose the lightest mode that fits the step:
   - **Direct inspection and single AX actions** (`apps`, `inspect`, `verify`, `screenshot`, `press`, `set_text`, `click`, `type`, `raise`): `inspect` targets the frontmost or named `application` and returns `snapshot.id` (UUID) and `snapshot.elements`. Snapshots last at most 15 seconds and are invalidated by the next desktop call; `type` accepts at most 20 UTF-16 units with no control characters (`set_text` replaces up to 4,096 UTF-8 bytes). In **Review actions** mode, mutations return `{ id, status: "awaiting_approval" }` for up to 30 seconds — call `wait({ id, timeout: 35 })` once rather than retrying.
   - **Delegated multi-step flows** (`run`, `wait`, `status`, `steer`, `result`, `cancel`): in **Delegate** mode, `run` hands a natural-language `task` (plus optional `timeout` 1–600s and optional `application` + `role` + `label` UI postcondition) to Freeflow's persistent 5 FPS display loop and pointer-preserving cursor. Only one Freeflow job runs at a time. Call `wait({ id, timeout })` to block locally inside `pi-freeflow` until the task leaves `running` / `awaiting_approval` — **never poll `status` in repeated model turns**.

## Outcomes, privacy, and safety

- **Distinguish verification states:** For delegated tasks, `passed` means a fresh accessibility snapshot uniquely matched your `role` + `label` postcondition; `unverified` means no postcondition was supplied or evidence was ambiguous/incomplete (follow up with `verify` or `inspect` before claiming completion); `failed` means the postcondition was absent or an action was blocked.
- **High-impact boundary (`needs_approval`):** Any consequential `confirm=true` step inside a delegated run (permanent deletion, discarding unsaved work without instruction, sending/publishing external messages, payments, or account/security changes) stops the delegated job cleanly with `status: "needs_approval"`. Report that stop and confirm with the user rather than working around it.
- **Provider data disclosure:** In **Delegate** mode, Freeflow sends `1280px` full-desktop images, app/window names, control labels, task instructions, and tool outcomes to Freeflow's selected model route (OpenRouter or direct OpenAI Responses API with `store: false`) even when **Allow client screenshots** is off for the MCP client. Client `screenshot` results and AX labels returned to Pi may also leave the machine for cloud Pi models and persist in Pi transcripts.
- **Secrets:** Protected password managers and `SecurityAgent` are excluded by Freeflow, and `secret-guard` redacts Freeflow's 72-character pairing token format as a backstop, but screenshots are never redacted. Never reveal keys on screen during a shared session or pass raw secrets through `type`, `set_text`, `run`, or `steer`.
