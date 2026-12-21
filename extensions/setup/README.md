# Guided capability setup

In interactive Pi, run `/setup`, move with ↑/↓, press Enter to choose a feature or Esc to cancel. Each entry also has a direct subcommand and tab completion. Setup is user-invoked, never an LLM tool or a startup task.

Opening the menu reads `pi-shared features --json --agent-dir <absolute-profile-path>` once. The CLI supplies supported features, their current states and `[New]` markers. These are inventory, not live readiness checks. The other capability wizards stay in the same menu. Direct subcommands skip discovery.

If the CLI is missing, predates `features`, times out (5 seconds), or returns an invalid catalog, the original menu remains available without states. Selecting a wizard still requires a trusted CLI. Canceling discovery closes setup rather than opening the fallback menu.

## Capabilities

| Command | Guided flow | What can change here |
| --- | --- | --- |
| `/setup freeflow` | macOS desktop control, permissions check and updater ownership | Install/configure after exact-plan approval, or separately confirm adoption or release of updates. See [Freeflow](#freeflow-flow). |
| `/setup pi-jobs` | Pi Jobs | Displays `pi-shared features pi-jobs` for a separate terminal |
| `/setup model-gateway` | Model Gateway | Displays `pi-shared features model-gateway` for a separate terminal |
| `/setup omlx` | Local oMLX | Displays `pi-shared features omlx` for a separate terminal |
| `/setup search` | Local Brave search (private key-file path, plus an optional Decodo token-file path; needs pi-shared setup 0.1.31+), existing compatible endpoint, or owning guided setup | Prepares a terminal command; the owning installer displays its full plan and asks for approval |
| `/setup browser` | Optional public browser-worker readiness check **or** separate private-app browser dependencies | Terminal handoff, never browser actions or automatic service restarts |
| `/setup mcp` | Official MCP inventory or explicit migration of a legacy adapter profile | Exact-plan approval creates a missing native config and narrowly updates profile selection with private backups; `/mcp` handoff is never auto-submitted |
| `/setup documents` | LibreOffice and Poppler prerequisites for PowerPoint/document previews | Dependency checks and explicit installation commands, not a renderer smoke test |
| `/setup apple` | Full Xcode, selected developer directory and simulator prerequisites | Explicit prerequisite probes only; no builds, simulator boots, signing, uploads or license acceptance |
| `/setup knowledge` | Initialize a private metadata layout or prepare local-book indexing | Approval creates a new external layout; indexing is a separate terminal handoff, with no downloads or uploads |
| `/setup models` | Native `/login` and `/model`, guided connections, local gateway or oMLX guidance | Existing provider/setup flows; never reads credentials, calls inference or downloads model weights |
| `/setup diagnostics` | Static-first environment diagnostics using the existing doctor | Explicit read-only check; no imports, installs or automatic repairs |
| `/setup peekaboo` | Download, verify and install the pinned Peekaboo CLI and Peekaboo.app, configure MCP, and check CLI/permissions | Exact-plan approval installs into `/Applications` and `~/.local/share/peekaboo`, launches the app and writes MCP config; OS permissions remain manual |

Each report distinguishes **not installed**, **needs configuration**, **configured but untested**, **verified for a specific check**, or **unknown**. File/dependency presence does not establish working authentication, current-session activation, or end-to-end readiness. A registered MCP tool is reported separately from installed package declarations and tested connections.

## Ownership and prerequisites

- `pi-setup` owns provisioning, configuration writes, and the versioned JSON backend. Capability wizards call `pi-shared capability <id> plan|apply|check`; Peekaboo keeps `pi-shared peekaboo plan|status|apply|check`. Capability entries require owning CLI/Homebrew **0.1.22+**. The route-aware Peekaboo flow requires **Peekaboo report schema v2 (Homebrew 0.1.23+)**, not the schema-v1 backend shipped in 0.1.21/0.1.22; the recommended download-and-install route needs `--install-app` (**Homebrew 0.1.38+**), and older backends reject it with an error rather than a partial setup. An old CLI returns an upgrade instruction; the extension never silently updates or guesses a fallback command. See the [capability backend contract](https://github.com/GeorgeTheo99/pi-setup/blob/main/docs/capabilities.md).
- Search/browser/model service changes remain owned by the existing `pi-shared setup` flow. These can affect **all saved selections**, profiles and shared services. The hub shows a command to run in a separate terminal rather than hiding those effects inside a narrow approval. No `--yes` is added.
- The three `pi-shared features <id>` shortcuts use fixed local IDs and require a CLI that supports `features`. Catalog command strings are never used. Terminal handoffs are displayed, not executed or submitted through Pi's captured `!` shell: interactive setup needs a real terminal. Dependency-install and indexing commands may mutate immediately when the user runs them. Review their displayed scope first.
- Pi-command handoffs ask before replacing an editor draft and never submit it. Existing commands such as `/login`, `/model`, and `/mcp` retain their own interaction/approval behavior. Legacy `/mcp setup` reports remain accepted for older backends.
- Official MCP inventory/migration and profile-aware native Peekaboo setup require **Homebrew 0.1.30+** and Pi **0.99+**. Explicit migration covers any profile; from 0.1.33 `pi-shared update` also migrates its saved profile (0.1.34+ without manual conflict resolution). See [native MCP](../../docs/native-mcp.md).
- Installer discovery uses `/opt/homebrew/bin/pi-shared`, then `/usr/local/bin/pi-shared`. A trusted source/test installation can explicitly set an absolute `PI_SHARED_SETUP_BIN`. The extension resolves package symlinks and checks file/ancestor ownership and writability; it never searches cwd or PATH. On macOS, an `admin`-group-writable Homebrew prefix/Cellar, or a `staff`-group-writable one owned by the caller, is accepted only for this exact package layout and a caller in that group. Non-sticky world-writable directories, arbitrary group-writable checkouts, and writable executables remain refused. This follows Homebrew's trust in other local members of that group who can replace content in its shared directories.
- Headless/RPC callers receive CLI guidance without execution. `pi-shared setup --plan` is an offline general preview; `pi-shared capability --help` describes explicit context arguments for individual previews.

## Configuration and privacy

Knowledge setup keeps the complete layout outside managed installations. It copies public catalog/mapping/source-card metadata into a new private root, never bundled PDFs or extracted texts. Existing layouts are not overwritten. Users can place their own books in the local corpus and run the separately displayed ingestion command. A custom root requires matching `PI_SOFTWARE_KB_ROOT` configuration and reload. Metadata presence is not a successfully indexed collection. See [private storage and ingestion](../../knowledge/software-engineering/README.md).

MCP migration uses an offline exact-plan preview; it refuses unsafe policy translations and existing native targets, retains the legacy source, and creates private backups before narrowly changing the profile's selection. It is not an atomic multi-file transaction. Inspect reported partial failures rather than replaying blindly. Native connection/catalog checks start servers and remain explicit terminal handoffs; check itself is static. Restart the profile after migration and verify read-only calls before desktop mutations.

Search prompts request a **private file path**, never an API-key value. Credentialed/query-token URLs are rejected. Reports and diagnostics do not dump credential files. Setup UI text and terminal history still merit normal privacy care; do not paste secrets into path fields.

## Freeflow flow

`/setup freeflow` starts with an offline plan. Before installing or adopting, review the desktop controller change: Freeflow becomes the controller for this profile and an active Peekaboo MCP entry is disabled, not uninstalled. Only you can grant Freeflow Accessibility, Screen Recording and Input Monitoring in macOS. Reload or restart Pi after switching, then choose the read-only check to inspect the running app and permissions. No desktop actions are tested.

Adoption moves standalone updates to pi-shared and configures MCP. Releasing updater ownership leaves the app installed and restores its standalone updater. See [Freeflow](../../docs/freeflow.md) for access, privacy and switching details.

## Peekaboo flow

1. Read a static plan: selected binary, permission host (direct CLI or desktop-app Bridge), socket presence, configuration status, proposed actions, warnings and manual next steps. The first menu shows it only when it blocks progress; Advanced and the confirmation always show it. Output is compact: unknown permissions and untested states are omitted. Planning does not launch Peekaboo, install software, capture the desktop or request OS permissions.
2. The first menu is opinionated: **Set up Peekaboo (recommended)** (offered when no entry exists or the existing one conflicts), **Check CLI and permissions**, **Advanced…** and **Done**. The recommended route plans the desktop-app Bridge at Peekaboo.app's standard socket (`~/Library/Application Support/Peekaboo/bridge.sock`, expanded to an absolute path and verified by the backend, never connected to) with `--install-app`, which installs the signed Peekaboo.app into `/Applications` when missing and launches it, and adds the CLI install when no usable executable was found. A Homebrew Peekaboo other than the pinned release is not adopted (it cannot pass the exact-version check), so the recommended route installs the pinned CLI instead. For a conflicting entry, the backend replaces an older setup-managed install's entry and refuses custom commands. **Advanced…** keeps every individual choice: an existing executable, a custom Bridge socket, direct CLI mode, a CLI installation preview, installing/launching the app, and configuring MCP. Omitted route options preserve a recognized existing configuration. OS permission approval remains manual; the wizard says exactly where to grant it.
3. Installation/configuration requires confirmation of that exact plan. The backend receives `--yes --expected-plan <digest>` and rejects stale configuration. Canceling any choice ends the workflow. The recommended route is a choice the user makes, not an automatic default, and it uses the same single plan confirmation.
4. Show installation/configuration separately from executable, MCP and permission evidence. Desktop interaction is never tested by this wizard, and the wizard never claims it is.
5. After configuration, reload/restart Pi to load the changed MCP registry, then verify permissions from the actual Pi MCP process. Setup-process permission evidence does not establish the later Pi process's TCC identity.

New Peekaboo configurations use official MCP in the selected profile. Detected legacy installations are preserved with a warning; `/setup mcp` offers an explicit migration preview. Direct and desktop-Bridge modes both expose the full Peekaboo catalog; there is no tool filter or new per-tool approval policy. Conflicting custom configurations remain protected from overwrite. Tool availability is not authorization for sensitive/external actions; existing user/global policies still apply.

Installs are pinned to official release 4.9.5 (SHA-256 and Developer ID verified; an existing app at 4.9.5 or newer is verified, never replaced). See the [Peekaboo setup reference](../../docs/peekaboo-setup.md) for release history, the `/Applications` requirement and permission boundaries. No silent downgrade, app-Bridge fallback, TCC modification, provider credential copying, or system-library patching is performed.

## Lifecycle and limits

Only one wizard can run in a Pi session. It refuses to start while the agent is busy. Each backend command has a bounded lifetime/output and uses the shared managed-process runner; Esc and session shutdown request cancellation, and the progress dialog waits for bounded process-group cleanup. Cancellation may leave completed installation/configuration changes; it is not rollback and does not trigger an automatic retry. Escaped descendants and hard runtime crashes are outside the original process-group cleanup guarantee.

Reports are capped at 64 KiB. The menu accepts schema v1, bounded feature IDs and single-line labels and states. Features without a dedicated wizard point to the fixed `pi-shared features` command; no catalog text becomes a command. Wizard reports are validated for exact component/action/schema identity, bounded fields, known evidence states, and matching process exit status. Backend text is treated as evidence, not agent instructions or terminal controls. Plans do not automatically run checks. Check results are scoped to named probes, not a blanket readiness verdict.

The backend owns configuration locking and stale-plan checks. The wizard is not a cross-session desktop lock, sandbox, semantic permission engine or artifact-retention service. It does not execute screenshots, clicks, typing, browser rendering or provider inference as a setup test.

## Tests

`npm run test:setup` covers all menu entries, completions, input/cancellation/trust gates, exact approval, safe handoffs, protocol validation, installer resolution, bounded subprocess output and shutdown cleanup. `tests/fixtures/setup_sdk_smoke.mjs` accepts an installed Pi SDK bundle path and verifies the real extension loader/SDK with a disposable offline backend. Backend behavior has separate tests in `pi-setup`. `tests/fixtures/peekaboo_backend_contract.mjs` accepts an explicit trusted source-backend launcher and checks actual offline failure responses through the frontend parser using private fixture config; it does not probe the desktop or change live configuration. Use the installer's pinned Python for a source launcher rather than an unrelated system `python3`. Passing setup checks does not certify end-to-end capabilities.
