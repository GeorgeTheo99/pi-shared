# Freeflow for native macOS desktop interaction and delegation

Freeflow (`Freeflow.app`, bundle ID `com.gtlabs.freeflow`, released from `GeorgeTheo99/freeflow`) is an independent macOS menu-bar desktop controller and optional delegated UI runner. Use `mcp__freeflow` exclusively when active and **never run Peekaboo or another desktop controller concurrently** (see [Peekaboo](peekaboo.md) for coexistence and switching). This is reference documentation, not a Pi skill, sandbox, or cross-session desktop lock.

The signed **Freeflow.app** holds macOS Screen Recording, Accessibility, and Input Monitoring grants and runs as a menu-bar resident (`LSUIElement`) listening on its private same-UID Unix domain socket (`/private/tmp/freeflow-<uid>/control.sock`, `0700` dir, `0600` socket, `getpeereid` verified) with **no per-session pairing key or re-login required on localhost**. Freeflow excludes its own windows, protected credential managers (`Passwords`, `Keychain Access`, `1Password`, `Keeper`, `Bitwarden`, `Dashlane`), `SecurityAgent`, `AXSecureTextField`, active `SecureEventInput`, and concealed/transient clipboard items (`org.nspasteboard.ConcealedType` / `TransientType`).

## Installation, updates, and ownership

- **Existing installations (0.1.85+):** choose **Manage features → Freeflow** in `pi-shared`, run `pi-shared features freeflow`, or use `/setup freeflow` inside Pi. An interactive update may offer it after verification. The installer does not switch controllers without approval. Grant the three permissions in macOS, restart Pi and run `pi-shared freeflow check`.
- **Default on fresh macOS `pi-shared setup`:** On Apple Silicon with macOS 15+, `pi-shared setup` installs verified `Freeflow.app` (`com.gtlabs.freeflow`, Team `UU7DA9UM9D`) into `/Applications/Freeflow.app`, configures `<agent-dir>/mcp.json`, and records `~/Library/Application Support/Freeflow/management.json` (`{"owner": "pi-shared"}`). Pass `--no-freeflow` to opt out; existing Peekaboo users are preserved automatically until they switch.
- **Dual updater lifecycle:** When `management.json` has `owner: "pi-shared"`, Freeflow suppresses its standalone updater and `pi-shared update` / `pi update` owns upgrades (checking `GeorgeTheo99/freeflow` stable releases, deferring while an active task is running, swapping `/Applications/Freeflow.app` atomically with automatic rollback, and preserving TCC grants). Standalone Freeflow installations keep their own updater until adopted (`pi-shared freeflow adopt --yes`); `pi-shared freeflow release --yes` or `pi-shared uninstall` removes `management.json` and restores Freeflow's standalone updater without deleting `/Applications/Freeflow.app`.
- **In-Pi setup & controller switching:** Use `/setup freeflow` to install, check, adopt, or release Freeflow. Use `pi-shared desktop use freeflow|peekaboo|none` to switch the active controller in `<agent-dir>/mcp.json` without deleting either app.

### MCP configuration

`Freeflow.app` bundles its own lazy stdio MCP server at `/Applications/Freeflow.app/Contents/MacOS/freeflow`:

```json
{
  "mcpServers": {
    "freeflow": {
      "command": "/Applications/Freeflow.app/Contents/MacOS/freeflow",
      "args": ["mcp"],
      "timeout": 630,
      "enabled": true,
      "exposure": "codemode"
    }
  }
}
```

Because `freeflow mcp` answers `initialize`, `ping`, and `tools/list` lazily without touching `control.sock` or launching the GUI, Pi and Antigravity (`pi-agy-sync`) start cleanly even when Freeflow is closed. The `630` second timeout covers delegated `run` / `wait` calls up to Freeflow's 600-second ceiling. Legacy `bin/pi-freeflow` remains available as a compatibility helper for older token-paired builds.

## Menu-bar resident, pause, and emergency stop

- Closing the floating bar keeps Freeflow resident in the menu bar; **Quit Freeflow** exits cleanly (MCP reports `not_running` rather than silently relaunching).
- **Pause Agent Access** persists across restarts and rejects screenshots, AX reads, input, and `run` (allowing only `status`, `permissions`, and `stop`). **MCP/IPC can never unpause Freeflow** — only an explicit UI click resumes access.
- **`⇧⌘.` (Emergency Stop)** immediately cancels active work and switches Freeflow to `Paused`. Sleep, screen lock, and inactive login sessions also fail closed automatically.

## Direct (account-free) vs. delegated usage

1. Discover `mcp__freeflow__*` tools via `codemode` (`api()` / `searchTools` / `describeTool`) or `tool_search`.
2. Call `status` or `permissions` first to confirm OS grants and active state (`ready`, `paused`, `permission_required`, `busy`, `locked`). Check `peer_sessions` before mutating the desktop.
3. **Account-free direct tools (no Freeflow cloud account required):**
   - **Diagnostics & control:** `status`, `permissions`, `stop`.
   - **Apps, displays & windows:** `apps`, `app` (`launch|activate|hide|quit`), `displays`, `window` (`list|focus|move|resize|minimize|close`).
   - **Observation:** `inspect`, `verify`, `screenshot` (`scope`: `display`, `window`, or `region`).
   - **AX, pointer & keyboard:** `press`, `set_text`, `click` (AX `snapshot`+`element` or display `x`/`y` + `button`/`count`), `move`, `drag`, `scroll`, `type` (inspected element or focused app), `key` (shortcut chords like `cmd+shift+t`), `raise`.
   - **Clipboard & sync:** `clipboard` (`read|write`; refuses concealed/password-manager items), `wait_for` (`appears|disappears|changed`, local polling up to 60s).
4. **Delegated multi-step flows (optional; requires a signed-in Freeflow account):**
   - `run`, `wait`, `status`, `steer`, `result`, `cancel`: hands a natural-language `task` (plus optional `timeout` 1–600s and optional `application` + `role` + `label` postcondition) to Freeflow's persistent 5 FPS display loop and pointer-preserving cursor. Direct tools never require a cloud account or escalate to `run`. Call `wait({ id, timeout })` to block locally inside `freeflow mcp` — **never poll `status` in repeated model turns**.

## Outcomes, privacy, and safety

- **Distinguish verification states:** For delegated tasks, `passed` means a fresh accessibility snapshot uniquely matched your `role` + `label` postcondition; `unverified` means no postcondition was supplied or evidence was ambiguous/incomplete (follow up with `verify` or `inspect` before claiming completion); `failed` means the postcondition was absent or an action was blocked.
- **High-impact boundary (`needs_approval`):** Any consequential `confirm=true` step inside a delegated run (permanent deletion, discarding unsaved work without instruction, sending/publishing external messages, payments, or account/security changes) stops the delegated job cleanly with `status: "needs_approval"`. Report that stop and confirm with the user rather than working around it.
- **Provider data disclosure:** Direct tools return results only to Pi's own model. Delegated `run` sends `1280px` full-desktop images, app/window names, control labels, task instructions, and tool outcomes to Freeflow's configured model route (OpenRouter or OpenAI Responses API with `store: false`). Screenshots and AX labels returned to Pi may leave the machine for cloud Pi models and persist in Pi transcripts.
- **Trust boundary & secrets:** Same-UID localhost IPC means any process running as the same macOS user can talk to Freeflow while unpaused (the same local boundary as Peekaboo Bridge). Protected password managers, `SecurityAgent`, `AXSecureTextField`, and concealed pasteboard types are refused, and `secret-guard` redacts known local secrets as a backstop, but screenshots are never redacted — never reveal raw keys on screen.
