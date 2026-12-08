# Advanced and source-install reference

For the recommended Homebrew install, start with the [main README](../README.md).
This reference covers shared-resource internals, source-only installation,
and legacy generated shell launchers. Homebrew uses the unified `pi` CLI;
manual symlinks and sourcing `pi-launchers.zsh` are not required for that path.

**Source of truth rule:** any shared Pi extension, skill, prompt, or theme placed in this repo should be treated as the canonical source of truth. Do not maintain parallel copies under `~/.pi/agent/...` on individual machines, or the resources will drift.

## Contents

- `AGENTS.md` — shared global pi instructions; symlink to `~/.pi/agent/AGENTS.md`.
- `extensions/` — shared pi extensions, including oversized tool-result summarization (`tool_result_recall`, `/tool-summary`), project memory (`memory_read`, `memory_write`, `/memory`), native subagents (`subagent_run`, `subagent_parallel`, `subagent_chain`, `subagent_interactive`, `subagent_worktree`, `/subagents`), workflow orchestration (`workflow`, `/workflows`), same-process fresh-session handoff (`/self-handoff`), machine-local peer coordination (`peer_sessions`, `peer_send`, `peer_message_status`, `peer_acknowledge`), model-panel second opinions (`/panel`, `panel_models`, `panel_select`), local-search MCP-backed web search/fetch (`web_search`, `web_fetch`), `software-kb` tools (`kb_search`, `kb_read`, `kb_sources`), and commands (`/kb-search`, `/kb-sources`).
- `knowledge/software-engineering/` — shared source catalog/editorial cards plus optional private, page-cited PDF search. `kb_sources` distinguishes catalog availability from locally indexed content. Book originals/extracted text stay ignored and are not distributed; see [KB ingestion and verification](../knowledge/software-engineering/README.md).
- `skills/` — shared skills only; local-only skills should live outside this repo, preferably under `~/local_code/pi-databricks/skills`.
- `prompts/` — shared prompt templates.
- `workflows/` — saved JavaScript workflows for the `workflow` tool (`<name>.js` invocable as `workflow({ name })`). Shared, committed; project workflows live under `.pi/workflows/`.
- `themes/` — shared themes.
- [Development tooling roadmap](../docs/plans/development-tooling-roadmap.md) — proposed implementation sequence, tool contracts, acceptance criteria, and first delivery slice.
- `bin/pi-vanilla` — recovery launcher for a vanilla Pi session when shared/local harness resources break normal startup.
- `bin/pi-omlx-repair` — repair/wiring script for the dedicated `~/.pi-omlx/agent` Pi profile used by local oMLX/cloud model launchers.
- `bin/pi-catalog` — render Pi CLI artifacts (`models.json` + `pi-launchers.zsh`, and optionally the unified `pi-launch` CLI config via `--cli-out`) from a `model-aliases.json` catalog (the model-gateway public contract). The Pi-side of the model-gateway/Pi separation: the gateway owns the generic catalog, pi-catalog owns Pi-specific rendering. Install per-machine via a `~/.local/bin` symlink.
- `bin/pi-launch` — unified `pi` launcher. Packaging points `pi` at this script (passing ORDINARY Pi argv, no transport `--`) and supplies the absolute stock executable via `PI_UPSTREAM_BIN` plus a sibling `pi-upstream` real symlink. It routes exact aliases to the gateway, offers a `pi <alias> --default` save, direct OpenAI/Anthropic presets, `pi models` for offline alias listing (`pi list` remains package listing), and offline `--launcher-check|--launcher-list|--launcher-refresh|--launcher-help|--launcher-migrate` interfaces. Its data-only config lives at `~/.pi/launcher.json` (`PI_LAUNCHER_CONFIG`).
- `bin/pi-shared-install` / `install.sh` — portable installer that symlinks shared helper scripts into `~/.local/bin`, wires this repo into `~/.pi/agent/settings.json`, and optionally renders initial Pi catalog artifacts (add `--cli-out PATH` / `PI_SHARED_CLI_OUT` to select JSON routing instead of zsh generation).
- `lib/pi_catalog.py` — the importable module behind `bin/pi-catalog` (render functions + CLI).
- `lib/pi_cli.py` — the importable module behind `bin/pi-launch` (config schema, offline resolution, and the shared `--cli-out` schema source of truth).
- `tests/test_pi_catalog.py` — tests for the catalog renderer (`python3 -m pytest tests/`).

## Development tools

The [implementation guide](../docs/plans/development-tooling-implementation.md) covers setup,
verification, and activation prerequisites for the development-tooling roadmap.

| Tool | Purpose |
|---|---|
| `command_start`, `command_status`, `command_list`, `command_logs`, `command_cancel` | Bounded local commands, logs, and explicit process outcomes |
| `wait_for_condition`, `wait_for_jobs`, `wait_for_ready` | Shell predicates, job completion, and fixed command-readiness waits |
| `verify` | Reviewed project checks with TAP/JUnit/exit evidence and source freshness |
| `code_intel` | Read-only TypeScript/JavaScript navigation and diagnostics |
| `dev_doctor` / `bin/pi-doctor` | Static environment inspection with explicitly selected probes |
| `tool_result_recall` | Exact text recall and lossless JSON Pointer selection |
| `app_test` | Isolated local/private browser contexts, assertions and failure evidence |
| `subagent_worktree` | Retained, committed-base single-worker Git isolation |
| `enterprise_list_bundles` | Bounded discovery without overriding user tool exclusions |
| `safe_edit` | Exact single-file preview/apply with stale-input rejection |

Existing `bash`, `read`, `edit`, persistent `app_inspect`, and public browser-worker tools
remain available. Reload/restart is a user action; verification trust and language-
server configuration are not granted automatically. None of these tools is an OS
sandbox, and process completion is not the same as test success or service readiness.

### Job API migration

The old tool names are no longer registered or advertised. Old transcript evidence and exact recall are preserved; queued legacy calls are **not auto-replayed**. Migrate explicit configured allowlists/exclusions referencing old names to the intended new operations **before activating the new tools**. This split grants no additional permissions or ownership, and does not rename extension paths, state directories, or `/subagents`.

| Previous call | Replacement |
|---|---|
| `command_job` start/status/list/logs/cancel | `command_start`, `command_status`, `command_list`, `command_logs`, `command_cancel` |
| `wait_for` with `condition` | `wait_for_condition({condition,timeout,poll_interval?,progress?,failure_exit_codes?})` |
| `wait_for` with `jobs` | `wait_for_jobs({jobs,timeout,job_mode?,poll_interval?})` |
| Command readiness wait | `wait_for_ready({jobs,timeout,poll_interval?})`; `cmd_` IDs only, fixed readiness semantics |
| `spawn_subagent` single/tasks/chain | `subagent_run`, `subagent_parallel`, `subagent_chain` |
| `spawn_subagent` with `interactive:true` | `subagent_interactive`; no `outputSchema` or `isolation` |
| `spawn_subagent` with `isolation:"worktree"` | `subagent_worktree`; fixed foreground worker, no `agent`, `background`, or `isolation` flags |
| `spawn_subagent` with `jobAction` | `subagent_list`, `subagent_status`, `subagent_cancel`, `subagent_answer`, `subagent_steer`, `subagent_followup` |

`command_start` requires `command` and `timeout_seconds`, with optional `args`, `cwd`, `label`, and `readiness`. Command status/cancel take `{id}`, list takes `{}`, and logs takes `{id,stream?,cursor?,max_bytes?}`. Subagent status/cancel take `{jobId}`, list takes `{}`, answer takes `{jobId,questionId,answer,background?}`, and steer/followup take `{jobId,message}`. Launch schemas and examples are in [Spawn Subagent](../extensions/spawn-subagent/README.md).

All waits require explicit `timeout`. Do substantive independent parent work before waiting once when results become a dependency, then inspect status once. `wait_for_jobs` accepts command/subagent IDs and wakes on `awaiting_answer`; `wait_for_ready` accepts only command IDs with declared readiness. Neither readiness nor process completion proves test success.

The shared operation boundary uses each tool's closed schema before both Pi execution and direct handler calls. Only optional `null` placeholders normalize to omission; required nulls and primitive coercions are rejected, and meaningful empty arrays/strings retain their documented meaning. Validation errors never echo commands, prompts, or answers. Strict sampling is preferred where supported; arbitrary `outputSchema` maps require provider fallback, so local validation remains authoritative. Object-union schemas are deliberately avoided for provider portability.

`npm run test:job-contracts` tests all operation contracts against the installed Pi SDK and offline OpenAI/Anthropic/Google serialization. It requires a discoverable SDK (or `PI_TEST_SDK_DIR` / `PI_INSTALL_DIR`) and fails rather than silently skipping when unavailable. Engine regression suites remain `npm run test:subagents` and `npm run test:command-jobs`.

Installer/profile repair defaults to `+codemode` on detected Pi 0.99+; opt out with `"defaultTools": ["-codemode"]`; explicit codemode selections and older/unknown runtimes are left unchanged.

`npm run test:native-mcp` runs pi-shared's extensions with Pi's built-in MCP and codemode extensions against a local stdio MCP fixture. It checks that MCP tools are callable from codemode scripts and loadable through integration bundles, and that `ask_user`/`ask_parent` stay out of scripts. It requires a Pi 0.99+ SDK (CI installs the `tools/typecheck` pin); set `PI_TEST_SDK_DIR` when the global npm SDK is older.

## Pi launcher profiles

Legacy/source launcher profiles (the unified CLI instead honors each route’s profile and saved `defaultProfile`):

| Launcher | Profile | `pi-shared` behavior |
|---|---|---|
| `pi` | `~/.pi/agent` | Loads `pi-shared` through `settings.json`; `~/.pi/agent/AGENTS.md` should symlink to `pi-shared/AGENTS.md`. |
| generated `pi-*` model functions | `~/.pi-omlx/agent` | Must call `bin/pi-omlx-repair` before launch/reload so the profile loads `pi-shared`, optional overlays, and shared `AGENTS.md`. Runtime code remains stock. |
| `pi-vanilla` | `~/.pi/vanilla-agent` | Intentionally bypasses packages, extensions, skills, prompts, themes, and context files for recovery. Do not wire `pi-shared` into it. |

Future Pi launchers should follow one of two rules:

1. If they are normal/enhanced Pi sessions, load `pi-shared` as a package and use the shared `AGENTS.md`.
2. If they are recovery/minimal launchers, explicitly bypass shared resources and document that exception.

## Source-only portable install

For an intentionally source-only installation, with Pi already installed separately:

```bash
cd ~/local_code/pi-shared
./install.sh
```

The installer is idempotent and safe to rerun. It:

- symlinks `pi-catalog`, `pi-gateway`, `pi-omlx-repair`, and `pi-vanilla` into `~/.local/bin`
- ensures `~/.pi/agent/settings.json` includes this repo in `packages`
- symlinks `~/.pi/agent/AGENTS.md` to this repo's shared `AGENTS.md` unless a real file already exists
- if `~/.pi/model-aliases.json` exists, renders `~/.pi-omlx/agent/models.json` and `~/.pi/generated/pi-launchers.zsh`

Useful options:

```bash
./install.sh --no-catalog
./install.sh --force
./install.sh --aliases ~/.pi/model-aliases.json \
  --models-out ~/.pi-omlx/agent/models.json \
  --launchers-out ~/.pi/generated/pi-launchers.zsh
```

After catalog generation, source the launcher from your shell, for example:

```bash
[ -f ~/.pi/generated/pi-launchers.zsh ] && source ~/.pi/generated/pi-launchers.zsh
```

## Vanilla recovery launcher

`bin/pi-vanilla` starts Pi with an isolated config/session directory and disables all packages, extensions, skills, prompt templates, themes, and context files. It is meant as a safe recovery path when the normal Pi harness is broken.

Local install:

```bash
mkdir -p ~/.local/bin
ln -sfn ~/local_code/pi-shared/bin/pi-vanilla ~/.local/bin/pi-vanilla
```

Requirements and behavior:

- `pi` must be installed separately and available on `PATH`, or set `PI_VANILLA_PI_BIN=/path/to/pi`.
- It uses `~/.pi/vanilla-agent` and `~/.pi/vanilla-sessions` by default.
- If `~/.pi/vanilla-agent/auth.json` does not exist, it symlinks `~/.pi/agent/auth.json` so existing Pi login/auth can be reused without copying secrets.
- `PI_VANILLA_MODEL` is unset by default, so the pi-shared launcher adds stock Pi's default model for the provider; set it when `PI_VANILLA_PI_BIN` points at stock Pi itself, which requires `--model` with `--provider`. `PI_VANILLA_THINKING` defaults to `high`. Without `PI_VANILLA_PROVIDER` it uses the ChatGPT plan: `openai` signed in with Sign in with ChatGPT, else the legacy `openai-codex` login, never an OpenAI API key (it clears `OPENAI_API_KEY`/`OPENAI_BASE_URL`); override those environment variables per machine if needed.
- Existing shell aliases/functions for `pi` do not affect `pi-vanilla`; if a machine already has a `pi-vanilla` alias/function, remove it or point it at this script.

## oMLX/cloud profile repair

`bin/pi-omlx-repair` repairs the dedicated `~/.pi-omlx/agent` profile used by generated `pi-*` model launchers. It resolves the pi-shared repo from its own script/symlink location, so it works outside `~/local_code`. It:

- updates `settings.json` (atomically, and only when something changed) so this `pi-shared` repo is loaded as a package; preferences such as `enableSkillCommands` are defaults that never override an explicit choice
- includes the optional sibling `pi-databricks` package when present and removes its obsolete standalone resource entries
- symlinks `~/.pi-omlx/agent/AGENTS.md` to this repo's `AGENTS.md`, unless a regular `AGENTS.md` file is already there (the installer's `--force` replaces one)
- leaves Pi/provider runtime files, models, and credentials untouched

Runtime patching is retired. The zero-usage context guard is upstream in modern
Pi; custom retry-UI and DSML patches are no longer applied. The old patcher targeted
unbundled SDK files, not the bundled CLI, so those patches were not a reliable CLI
behavior guarantee. Use the stock packaged runtime and report upstream behavior
as such. `PI_INSTALL_DIR` is no longer used by this profile-wiring command (it
remains a supported SDK-location override for `pi-profile-check`).

An already patched installation is not restored by this helper. Reinstall it
through its package manager, or migrate to a fresh public Homebrew installation;
do not copy old patched runtime files into the new installation.

Run manually if needed:

```bash
~/.local/bin/pi-omlx-repair
```

Current generated `pi-*` shell launchers call this automatically before writing models or launching Pi. Future launchers that set `PI_CODING_AGENT_DIR=~/.pi-omlx/agent` should do the same.

## Pi catalog rendering (model-gateway separation)

`bin/pi-catalog` renders Pi-specific artifacts from a `model-aliases.json` catalog — the public contract emitted by `model-gateway`. This keeps the gateway generic (no Pi config-schema knowledge) and Pi rendering in `pi-shared` (where the `models.json` schema lives). Either service can be installed without the other.

It reads the alias file and emits:

- `models.json` — a Pi provider/models config with capability-aware reasoning controls, protocol/tool/replay compatibility, api_type selection, vision heuristics, and anthropic baseUrl overrides. pi-catalog owns only the providers that point at its gateway endpoint and merges them into `~/.pi/agent/models.json` (preserving native `openai`/`openai-codex` overrides, other providers, other top-level keys, and the owner's `modelOverrides` inside the generated provider). Customize gateway models in the gateway, or with `modelOverrides`; other edits inside the generated provider are replaced on the next render. An unparseable file is refused, not replaced.
- `launcher.json` (`--cli-out`) — unified data-only JSON route/status config consumed by `bin/pi-launch` (legacy `pi-launchers.zsh` generation has been retired).

The model id in the launcher always matches the id in `models.json` (local = alias key / omlx_id, cloud = provider_model_id), so the two can never drift.

### Unified `pi` launcher (`bin/pi-launch` + `--cli-out`)

Instead of sourced zsh functions, `pi-catalog --cli-out PATH` renders a
data-only JSON config (`version`, `routes`, `defaultProfile`, and a `generation`
digest block) consumed by `bin/pi-launch`. The launcher and the generator share
one schema (`lib/pi_cli.py.make_config`), so the CLI and zsh paths never drift.

Contract:

- Packaging invokes `pi-launch <ordinary Pi argv>` (no extra transport `--`) and
  provides the absolute stock executable via `PI_UPSTREAM_BIN`, plus a sibling
  `pi-upstream` real symlink to the stock `cli.js` for SDK discovery. `pi-launch`
  execs that absolute path directly (never a PATH lookup), so a `pi` shim cannot
  recurse and no `PI_LAUNCH_ACTIVE` guard is exported into spawned subagents.
- `pi <exact-alias> [Pi options]` injects `--provider/--model` (and the route's
  profile) before the user's args; an explicit `--provider`/`--model` wins and
  suppresses the implicit profile switch. `pi <alias> --default` saves
  `defaultProvider`/`defaultModel` into the profile's `settings.json` and exits.
  `pi openai` is the ChatGPT-subscription preset (when direct routes are enabled):
  the `openai` provider signed in with Sign in with ChatGPT. It follows the native
  profile's saved OpenAI model default (a legacy `openai-codex` default carries
  over; otherwise stock Pi's built-in default) and clears `OPENAI_API_KEY`/`OPENAI_BASE_URL`. A
  profile with only the legacy `openai-codex` login keeps it, and a stored OpenAI
  API key is refused rather than billed (`pi-openai` and `pi-vanilla` apply the
  same rule; `pi-vanilla` falls back to `openai-codex` instead of refusing).
  `pi openai --set-context=standard|max` saves each model's default or max context
  for every subscription model (`openai` and legacy `openai-codex`) in that profile's
  `models.json` and exits without launching Pi; it preserves gateway providers in the same file.
  `pi claude` and `pi fable|opus|sonnet|haiku` launch through `pi-claude-bridge` in
  the unified `~/.pi/agent` profile with no `--models` scope restriction, so `/model` can
  switch mid-session across every configured provider. Env sanitization is profile-driven
  (clearing `OPENAI_API_KEY`/`OPENAI_BASE_URL` whenever `auth.json` has ChatGPT OAuth, and
  clearing `ANTHROPIC_*` whenever `--claude-bridge-only` is active or `pi-claude-bridge` is
  loaded without native Anthropic auth) so mid-session `/model` switching stays subscription-safe.
  `pi anthropic` selects native Anthropic and its saved model default (otherwise
  `claude-sonnet-4-6`); native `/login anthropic` OAuth credentials take priority
  over `ANTHROPIC_API_KEY`. Anthropic OAuth third-party usage is billed as extra
  usage per token, not against Claude Pro/Max plan limits. Unknown positional prompts and
  stock commands (`list`, `help`, `version`) pass through untouched, and
  `pi -- <literal>` bypasses alias resolution entirely. `models` is now reserved
  for alias listing; an old shortcut named `models` is omitted on refresh, but
  its model remains available through stock `--model` or the interactive picker.
- Config path is `~/.pi/launcher.json`, overridable with `PI_LAUNCHER_CONFIG`.
  Explicit `PI_CODING_AGENT_DIR` and upstream `--resume/--continue/--session/--fork`
  args are respected without an implicit default-profile switch. A saved
  `defaultProfile` selects the profile for plain `pi` and print/JSON/RPC runs.
- Management interfaces need no `PI_UPSTREAM_BIN` and run offline with no provider
  or service effects: `--launcher-check` (drift check; used by tooling directly),
  `pi models` (grouped human output; `--local|--cloud|--direct`, `--verbose`, `--json`),
  `--launcher-list` (legacy tab-separated aliases/routes), `--launcher-refresh` (explicit offline regen; merges
  into `models.json` without touching owner providers or `modelOverrides`), `--launcher-help`, and one-time
  `--launcher-migrate <legacy pi-launchers.zsh>` which reconstructs the config
  from the legacy launcher's recognized JSON metadata (source, provider, profile,
  endpoint, direct opt-out) without evaluating any shell and never clobbering an
  existing config. Missing configuration fails checks explicitly; `--launcher-help`
  remains available before configuration.
- Homebrew 0.1.9+ reads the trusted shared `lib/pi-launcher-capabilities.json`.
  `modelsCommand: 1` declares that `models` and its arguments belong to the shared
  launcher. Older/unmarked modules retain the package's legacy translation to
  `--launcher-list`/`--launcher-help`; new flags require updating the module.
  Homebrew 0.1.8 and older always pre-translate, so updating the module alone does
  not activate grouped `pi models` through those packages.
- `pi models` collapses catalog-declared alternate aliases under their primary alias;
  routing and the saved config schema are unchanged. Names come from `pi.name`,
  then catalog `name`, then the route model ID. `★` compares the selected profile's
  saved provider/model with each route and profile; it does not resolve project
  settings or sessions. Missing defaults are unmarked; unreadable settings warn
  without blocking the list. Local hosting can be on another machine. Canonical
  remote entries (`provider: model-gateway`) have unknown hosting and are neither
  `--local` nor `--cloud`; view them in the unfiltered list.
- `pi models --json` emits `{version: 1, models: [...], savedDefault: ...}` with one
  row per primary alias: `alias`, alternate `aliases`, `name`, `group`
  (`local|cloud|gateway|direct`), `provider`, `model`, configured `profile`, `gateway`,
  and boolean `default` (`model` is null for the direct `openai` row when no default is
  saved; stock Pi's built-in default then applies). `savedDefault` is null or the selected profile's saved
  `{provider, model, profile}`. Filters apply only to `models`; `--verbose` does not
  change JSON. No credentials, gateway URLs, or authentication state are included.

Homebrew setup 0.1.5+ selects CLI mode automatically. The standalone shared
installer retains its legacy default for older orchestrators during upgrades.
Pass `--cli-out PATH` to `pi-catalog`/`pi-shared-install`, or set
`PI_SHARED_CLI_OUT`, to render JSON routing without shell generation. Existing
recognized legacy metadata is migrated without executing it; subsequent installer
runs preserve routing choices and saved defaults. Use `pi-catalog` explicitly
when deliberately changing generation inputs.

Prompt caching uses Pi's default short retention. The generated launchers do not
select provider-specific long retention or send session-affinity identifiers for
gateway analytics.

When a catalog entry includes `thinking_levels`, it is the authoritative ordered subset of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. `pi-catalog` nulls every unsupported Pi level, sends supported levels canonically to the gateway (`off` becomes `none` only where Pi's API encoding requires it), preserves strict `thinking: always` and optional-Off behavior, and renders an empty list as `reasoning: false`. Provider-specific effort translation remains in `model-gateway`. An explicit `pi.thinkingLevelMap` is the machine override; catalogs that omit `thinking_levels` retain the legacy generated maps.

Image support comes from `vision: true`. For a text-only model Pi replaces each image with a note before sending, as `model-gateway` does for other clients. `pi-catalog` ignores the `pi.image_input` hint older gateways exported for their removed image helpers.

Install per-machine:

```bash
mkdir -p ~/.local/bin
ln -sfn ~/local_code/pi-shared/bin/pi-catalog ~/.local/bin/pi-catalog
```

Generate for a dedicated gateway profile on any machine:

```bash
pi-catalog --aliases ~/.pi/model-aliases.json \
  --models-out ~/.pi-omlx/agent/models.json \
  --launchers-out ~/.pi/generated/pi-launchers.zsh \
  --pi-agent-dir ~/.pi-omlx/agent --direct-launchers
```

`--direct-launchers` adds `pi-default`, `pi-openai`, and `pi-anthropic`
independently of the machine name or gateway catalog. `pi-openai` uses the
**current machine's** default Pi profile and ChatGPT subscription login
(`/login openai` → Sign in with ChatGPT), not the gateway or an OpenAI API key. `pi-anthropic`
uses native Anthropic with `claude-sonnet-4-6` as its fallback model; sign in
with `/login anthropic` for OAuth (extra usage billing) or configure an API key.
Neither helper signs in or copies credentials.

- Enable on an existing installation: `pi-regen --direct-launchers`.
- Disable: `pi-regen --no-direct-launchers`. New generated `pi-regen` functions
  validate and reload their launcher in the current shell after success.
- Both flags work with `pi-catalog` and `./install.sh`. When neither is given,
  generation preserves the selection in the existing recognized launcher;
  a fresh installation defaults to off. The installer also accepts
  `PI_SHARED_DIRECT_LAUNCHERS=1` or `0`; explicit CLI flags take precedence.

`--claude-bridge-only` (JSON `--cli-out` routing only) keeps Claude on the Claude
subscription through claude-bridge: it omits the direct `anthropic` route and every
catalog model that is Anthropic-hosted or Claude-family (`claude-*` model ids, as
subagent routing uses) from both the launcher routes and the generated `models.json`
provider. Invoking a removed Claude model alias (such as `pi fable52`) auto-routes
through `claude-bridge/<model>` when the unified profile (`~/.pi/agent` or explicit
`PI_CODING_AGENT_DIR`) loads `pi-claude-bridge`, stripping `ANTHROPIC_*` API env vars so Claude Code uses the
subscription), and never falls back to Pi's native `anthropic` provider. When
`pi-claude-bridge` is not loaded — or for the removed `pi anthropic` preset — it fails
with a pointer to `pi --model claude-bridge/<model>` instead of starting Pi with the
word as a prompt (`pi -- <word>` still sends it literally). The flag is stored in the launcher's generation args, so
`--launcher-refresh` and `pi-shared update` keep it. Enable it on an existing
installation by re-rendering with the saved arguments (`--no-claude-bridge-only`
turns it off):

```bash
jq -c .generation.args ~/.pi/launcher.json | pi-catalog --args-stdin --claude-bridge-only --cli-out ~/.pi/launcher.json
```

It covers only generated routes and models: Pi's built-in `anthropic` provider stays
reachable through `/model`, `--provider anthropic`, or a saved default while that
profile holds an Anthropic login or key. Direct-only launchers do not support the flag.
- `--ls99-extras` and `PI_SHARED_LS99_EXTRAS` remain deprecated compatibility
  aliases. The canonical environment variable takes precedence over the old
  one. Regenerated `pi-regen` commands always use the portable spelling.
- New model configs use the provider label `model-gateway`. An existing model
  output keeps the label of the provider that already points at the gateway
  (including `ls99-models`; `localhost`, `127.0.0.1` and `[::1]` count as the
  same host) unless `--provider-name` explicitly overrides it. Providers that
  point anywhere else are the owner's: they are never adopted or rewritten, and
  the generated provider is added alongside them. If several providers point at
  the gateway, pass `--provider-name`. Launcher-only generation without
  `--models-out` cannot infer an existing model provider; pass `--provider-name`
  in that case.
- Gateway routes authenticate with a key file, never a stored token. The
  generated `apiKey` is a `!pi-gateway key --key-file PATH` reference that Pi
  resolves per request, and later refreshes keep it. The file is, in order:
  the installer's `--gateway-key-file PATH` (a mode-0600 consumer key; requires
  JSON routing with `--cli-out`, and is refused for remote gateway launchers,
  which keep their own key through `pi-gateway connect`); otherwise the
  `pi-runtime` consumer key file that the local gateway publishes in its
  discovery file, when the routes point at that gateway and the file is a
  usable credential. An unusable `--gateway-key-file` is rejected before the
  installer changes anything.
- Only when neither exists does generation fall back to the legacy shared key
  `cloud`, with a warning: current model-gateway releases reject it (HTTP 401).
  A saved `cloud` is replaced by the discovered reference on the next launcher
  refresh; any other saved key is kept.

### Commands before model configuration

```bash
./install.sh --bootstrap-launchers --direct-launchers
source ~/.pi/generated/pi-launchers.zsh
pi-list
```

`--bootstrap-launchers` (`PI_SHARED_BOOTSTRAP_LAUNCHERS=1`) opts into management-only
launchers when the alias catalog is missing or `{}`. It provides `pi-list`,
`pi-regen`, `pi-shared-update`, and `pi-restart`, plus the two direct launchers
when enabled. No placeholder alias file or models.json is created, and existing
models.json files/symlinks are preserved. A missing catalog cannot replace an
existing configured/custom launcher. Invalid catalogs still fail closed.
`--no-catalog` remains an explicit generation opt-out; older installer clients
keep their original missing-catalog behavior unless they request bootstrap.

The renderer flag is `pi-catalog --allow-empty-catalog`. Generated `pi-regen`
preserves that option, but refuses to erase configured launchers if a catalog
later disappears. Once a real gateway alias export is configured at the shown
path, `pi-regen` writes the models and reloads the model shortcuts. The installer
prepares their profile in advance. Direct `/login` configuration alone does not
create a gateway alias export. `pi-list` reports this unconfigured state without
claiming gateway models are ready.

Generated launchers append `~/.local/bin` to PATH once, preserving existing
precedence, so module-owned operator commands are available. `pi-restart omlx`
uses server-ci on managed hosts, otherwise the installed oMLX app/Homebrew CLI;
it does not install or adopt a service.

Keep each machine's alias input, gateway URL, profile/output paths, and login
local. Generate independently on each host; do not copy generated launchers or
credentials between machines. Provider labels are just Pi identifiers, not
hostnames: a legacy `ls99-models` label can still point at this machine's local
gateway. There is no automatic renaming of saved Pi sessions or settings.

The generated launcher bakes in a `pi-regen()` function so it can refresh itself + `models.json` after a catalog change. In a managed pi-setup installation, `pi-shared-update` delegates to `pi-shared update`, which uses the saved selection and updates the owning CLI/runtime, selected modules and dependencies before checking and refreshing commands. Without that coordinator/receipt, it explicitly reports a resource-only update and retains the legacy fast-forward/regenerate/reload behavior. `pi-restart model-gw` auto-calls `pi-regen` — it delegates to the portable `model-gateway restart` command when available, falls back to `server-ci restart --model-gw` on ls99/dev-server installs, then refreshes the Pi artifacts. No Git or launchd watcher is needed.

### Automatic prompt refresh

Interactive generated launchers register one idempotent zsh `precmd` hook. The
trusted `bin/pi-launchers-refresh` helper fingerprints bounded local inputs;
unchanged inputs do not regenerate. The first prompt establishes the baseline.
Changed catalog/launcher data regenerates and reloads commands, retiring only
previously registered generated model functions. `pi-shared` is a reserved alias
so a model shortcut cannot shadow the updater.

The helper parses generated JSON argument metadata rather than evaluating old
shell text. Only recognized options, matching installation/output identities and
owned, non-shared-writable files/directories are accepted. It sends arguments to
`pi-catalog --args-stdin` to avoid exposing stored gateway keys in process argv.
Generated outputs are mode 0600. Automatic refresh is offline; minimal cached
previously observed context/output/thinking hints are retained, not re-probed.
The one exception is a saved remote gateway connection: `pi` launches start a
detached, throttled `pi-gateway auto-sync` (see `docs/existing-gateway.md`).
`pi-catalog --offline` is also available explicitly.

A generated model-output digest prevents automatic overwriting of manual model
edits. Inspect/reconcile configuration before explicit regeneration in that case.
Unchanged failures warn once, not at every prompt, and do not exit an errexit
shell. Prompt refresh skips while a managed setup/update holds its lock. There
are no background upgrades, Git fetches, service restarts, model downloads or
provider/model calls. Source the new launcher or open a new shell once to load
the hook into an older session. See pi-setup's `docs/updates.md` for the complete
update and migration contract.

For a machine that does NOT use the local model-gateway (e.g. Pi hitting Databricks directly), point `--gateway-url` at the endpoint and `--provider-name` at the Pi provider, and feed a catalog alias file from whatever source is appropriate.

## Included shared extensions

- `extensions/tool-summary` — raw-first oversized tool-result summaries:
  - leaves exact originals intact in session JSONL/history and substitutes only through Pi's ephemeral `context` hook after one raw provider exposure
  - stages summary and image-aging substitutions so they never re-bill a long cached prefix one edit at a time: applied edits stay applied; new ones apply together once their savings reach half of the re-billed suffix, after 5 idle minutes, or near half the context window
  - skips model summaries in subagent children (`PI_SUBAGENT_DEPTH` > 0); deterministic reductions still apply
  - runs active-session-model summaries in the background through `@earendil-works/pi-ai/compat` with low summarizer reasoning where supported; unfinished or cooling-down work leaves provider context raw and never changes the main session thinking level
  - freezes the first valid model/deterministic summary by tool-call ID, raw SHA-256, and policy version; model failures leave raw context and persist exponential retry cooldowns instead of terminal deterministic fallbacks; stale branch/session completions are rejected
  - defaults to 16K standard and 24K high-fidelity thresholds; exempts `memory_read`; deterministic reductions reserve every recognized non-2xx HTTP status and diff file header or keep the result raw when they cannot fit; retains a 3K target, 4K hard cap, and 40% minimum savings requirement
  - provides exact bounded `tool_result_recall` search/head/tail/line-range retrieval plus live `/tool-summary on|pause|off|status|threshold|reset` controls; see `extensions/tool-summary/README.md`
- `extensions/memory` — machine-local, project-only memory:
  - stores one curated Markdown file per repository in `~/.pi/memory/projects/`, limited to 12,000 characters (growth past the limit is refused)
  - injects the file once per session (refreshed after compaction) as untrusted project context, together with the memory policy
  - provides `memory_read` and `memory_write` (`set_section`, `replace`, optional `path` to target another repository) plus `/memory [path|help]`
  - global memory is intentionally not implemented; store only durable facts that are costly to rediscover and not derivable from the repository, never secrets, task progress, logs, or guesses
- `extensions/websearch` — local-search MCP-backed web tools:
  - `web_search` calls the MCP broker tool `web_search(query, num_results)`, plus an optional plain-language `objective` (`deep_research` sends its question); brokers that reject `objective` are retried without it
  - `web_fetch` calls the MCP broker tool `web_fetch(url, max_chars)`
  - the broker is the stable entry point and owns provider policy. The standalone `local_web_search` service uses Brave Search or Parallel and its own bounded fetch fallbacks; Pi does not bypass the broker. See `extensions/websearch/README.md`.
- `extensions/goal` — durable `/goal` loop for long-running work:
  - `/goal <objective> [--max-turns N]` starts a user-requested goal
  - `/goal status`, `/goal pause`, `/goal resume`, `/goal reclaim`, `/goal clear` control it
  - pressing Escape while an active goal's agent turn is running pauses autopilot without consuming the interrupted turn; run `/goal resume` to continue
  - `start_goal` lets the agent create a durable goal from a normal session when the user explicitly requests or strongly implies multi-turn/autonomous tracking
  - `update_goal` lets the agent log progress, mark completion after evidence audit, or stop when blocked
- `extensions/self-handoff` — user-invoked stock-Pi fresh-session continuation:
  - `/self-handoff [focus]` in interactive TUI mode with an existing persisted session file waits for idle, generates a best-effort-redacted continuation for user review, then creates a fresh session in the same Pi process
  - the fresh child uses an orientation-only first turn to show a concise handoff summary and numbered proposed next steps, then waits for the user's next explicit message before beginning work
  - transfers the latest active goal while preserving its identity and remaining turn budget without charging the orientation turn, and copies the latest non-empty work plan into the child; exact parent/child IDs and paths, session-wide audit checks, and an exclusive ownership lock gate goal finalization/reclaim
  - intentionally is not an LLM tool: stock Pi exposes session replacement only to user command contexts
  - see `extensions/self-handoff/README.md` for cancellation, `/goal reclaim`, and stock Pi's non-transactional replacement limits
- `extensions/session-coordinator` — machine-local presence and asynchronous peer coordination:
  - `peer_sessions` lists live sessions machine-wide or project-scoped with advisory branch/worktree/activity metadata and bounded Git workspace changes
  - `peer_send` defaults to notifications; opt-in `requestResponse: true` asks for one reply, steered in after a busy recipient's current tool step or answered in an automatic turn when idle, with pending/answered status and durable duplicate-reply protection. Notifications never wake a peer; no message aborts work (`PI_SESSION_COORDINATOR_STEER=0` restores wait-for-idle)
  - `peer_message_status` exposes truthful `pending`, `queued`, `delivered`, `surfaced`, `acknowledged`, `replied`, `expired`, and `unread_session_ended` checkpoints; `surfaced` never claims read
  - exact same-session successors can safely adopt unread dead-runtime inboxes; ambiguous, different-session, and legacy ownership fails closed
  - see `extensions/session-coordinator/README.md` for storage, compatibility, lifecycle, and trust semantics
- `extensions/antigravity-chat` — interactive Pi chat front end over Google's unmodified Antigravity CLI (`agy acp`):
  - registers the `antigravity` provider (`antigravity/gemini-4-neon` default, plus other `agy models` base slugs) and pairs with the `pi antigravity` launcher shortcut when direct launchers are enabled and `agy` is installed
  - forwards only the latest user message (text and images) to `agy acp`; hides Pi active tools while active, cancels Pi-side compaction, and never sends Pi's system prompt, tool schemas, or history
  - defaults to `bypass` mode (`agy acp --dangerously-skip-permissions`, switchable via `/agy-mode` to `auto`, `default`, `accept-edits`, or `plan`), renders live steps/tools in an above-editor widget, persists expandable `antigravity-activity` entries after `turn_end`, maps `session/request_permission` to Pi dialogs outside `bypass`, and restores sessions via `session/resume`
  - attaches a per-session stdio MCP server (`tools/pi-shared-mcp/server.mjs --profile=session`, with `mcp-server.mjs` fallback) exposing `memory_read` / `memory_write` (shared `extensions/_shared/project-memory.ts`), `ask_pi_model` (shared `extensions/_shared/ask-pi-model.ts`: routes `antigravity/*` and Gemini models listed in `agy models` to read-only headless `agy` by default with `viaApi: true` API opt-in and quota-aware failure reporting, and other models to `pi -p --no-session --no-tools --no-context-files`, always setting `PI_ANTIGRAVITY_NO_NEST=1`), and `pi_peers`, plus project-enabled `.pi/mcp.json` servers (stdio and HTTP, fail-closed on untrusted repo-defined servers)
  - pairs with `bin/pi-agy-sync` (`lib/pi_agy_sync.py`, invoked automatically by `bin/pi-shared-install` when `agy` is installed) to sync `~/.gemini/config/plugins/pi-shared/` (`plugin.json`, `rules/pi-shared-preferences.md` extracted from `AGENTS.md` under `agy`'s 24 KB rule limit with `trigger: always_on`, and `mcp_config.json` registering `tools/pi-shared-mcp/server.mjs --profile=global` plus enabled global MCPs from `~/.pi/agent/mcp.json`) and `~/.gemini/config/skills.json`
- `extensions/pi-browser-capture` — standalone public-browser wrappers plus local app testing:
  - exactly two public browser tools backed by browser-worker: `browser_fetch` for one-shot rendered retrieval and `browser_inspect` for short-lived sessions/actions
  - in-process local/private app testing: `app_inspect` (one action-based tool over the persistent authenticated app browser, mirroring `browser_inspect`) and `app_test` (fresh, reproducible step runs)
  - browser-worker enforces authenticated public-network-only egress; the retired granular public `browser_*` family must never be loaded with the two worker tools
- `extensions/spawn-subagent` — native subagent delegation:
  - `subagent_run`, `subagent_parallel`, and `subagent_chain` keep existing isolated `pi --mode json -p --no-session` behavior for non-interactive single, parallel, or chained specialist work
  - `subagent_worktree` runs a fixed foreground worker in a retained, committed-base Git worktree; it accepts `task`, optional `baseRevision` / `cwd` / shared launch options / `outputSchema`, not `agent`, `background`, or `isolation` flags
  - `subagent_interactive` uses one persistent RPC child for 10 correlated `ask_parent` exchanges by default (20 maximum); resume with `subagent_answer({jobId,questionId,answer})` and the exact current question
  - live owner-session interactive jobs without a pending question accept acknowledged `subagent_steer({jobId,message})` and `subagent_followup({jobId,message})` controls; coordination messages are bounded and explicitly untrusted
  - questions/answers are bounded and explicitly untrusted tool-result data; parked children release the scheduler lease and reacquire it before an answer resumes work
  - optional bounded `outputSchema` contracts validate exact JSON for one-shot single, parallel, and chain runs; chain handoffs isolate prior output in an untrusted JSON envelope
  - parallel tasks and chain steps may specify task-level `model`, `thinking`, `agentDir`, and `outputSchema` overrides; child thinking defaults explicitly to `high`
  - bundled shared agents: `scout`, `planner`, `reviewer`, `worker`, `panelist`, `skill-runner`, `antigravity`
  - model `antigravity` or `antigravity/<agy slug>` runs the unmodified Antigravity CLI (`agy`) headless on the user's Antigravity plan instead of a Pi child, for any one-shot agent; read-only roles get agy's file-write tool denied, and `subagent_interactive` refuses it
  - default fan-out is 16 tasks with a host-wide 8-child concurrency lease shared by the subagent tools, `workflow`, background jobs, and independent Pi processes; foreground priority, starvation aging, and optional provider pools keep the queue responsive
  - background job completion is a UI notification in interactive/RPC sessions, never an injected LLM-context message; fetch/list/cancel jobs with `subagent_status({jobId})` / `subagent_list({})` / `subagent_cancel({jobId})`
  - `wait_for_jobs({jobs:["sub_…"],timeout:3600})` wakes on `awaiting_answer` as well as terminal completion, preventing parent/child wait deadlocks
  - background records use locked, atomic, owner-leased persistence so one Pi process cannot falsely fail or overwrite another process's live jobs
  - `/subagents [shared|user|project|all]` lists available agents
  - project-local `.pi/agents` are not read unless the project is trusted or the user grants explicit interactive approval
- `extensions/panel` — user-invoked alternate-model second opinions:
  - `/panel` asks a runtime-selected alternate model for a second opinion on the current conversation or an explicit task
  - `/panel --compare` runs multiple model families through `subagent_parallel` and asks the main session to synthesize
  - `/panel --list [search]`, `panel_models`, and `panel_select` use Pi model registries for portable runtime model discovery, including the alternate `~/.pi-omlx/agent` profile by default; lists disclose `vision`/`text-only` capability and `panel_select({requiresImages:true})` fails closed to vision-capable choices
  - when a text-only model omits an image, the agent can delegate the accessible local path to a vision-capable panelist and consume bounded textual observations without putting image bytes in the parent request history
  - when `agy` is installed and signed in, its models are listed as `antigravity/<slug>` (text-only); Gemini panel choices prefer them over API-billed Gemini
  - optional model preferences/exclusions live in `~/.pi/panel-config.json` or project `.pi/panel-config.json`; trusted `modelProfileDirs` overrides are honored only from `~/.pi/panel-config.json`
- `extensions/workflow` — trusted JS workflow runner on top of Pi subagents:
  - `workflow` runs a JavaScript workflow body (inline `script`, saved `name`, or `scriptPath`) whose primitives are Pi subagent calls
  - workflow globals: `agent(prompt, opts?)`, `parallel(thunks)`, `phase(title)`, `log(message)`, `args`, `cwd`; workflow-level and per-agent `thinking` overrides default to `high`
  - shared agents only in v1 (`scout`, `planner`, `reviewer`, `worker`, `panelist`); each `agent()` call uses the same scheduler, managed process lifecycle, model/profile routing, and bounds as `subagent_run`
  - saved workflows: `pi-shared/workflows/<name>.js` (shared, committed) or `.pi/workflows/<name>.js` (project, requires trust); `/workflows` lists them
  - inline JavaScript always requires explicit interactive approval; noninteractive workflow use must resolve to a trusted or allowlisted file
  - use for repeatable, multi-phase, scriptable orchestration; use `subagent_run`, `subagent_parallel`, or `subagent_chain` for ordinary one-off single/parallel/chain delegation
  - resume-by-replay journals are context-bound, exact, locked, and atomic; stale, corrupt, colliding, or oversized replay data fails closed
  - v1 scope: Pi-backed subagents only and no workflow-level structured-output schema validation
- `extensions/integration-bundles` — conservative schema selection driven by a profile-local `master_integration_list.yaml`:
  - keeps essential/non-bundle tools selected and loads optional capabilities on demand; does not import extensions or start services
  - injects an `<available_bundles>` block so the model can discover configured bundles
  - optional regex triggers and per-model caps come only from user configuration; no hardcoded provider limits or eager-load policy
  - exposes `enterprise_load_bundle`, `enterprise_unload_bundle`, `enterprise_list_bundles` and `/bundles` when activation is configured
  - explicit tool exclusions remain authoritative; loading does not grant permission
  - configuration resolves from `$PI_INTEGRATION_LIST` or `<agent-dir>/master_integration_list.yaml`; missing configuration leaves discovery only
  - ships an opt-in [conservative preset](../extensions/integration-bundles/presets/conservative.yaml); existing machine/enterprise policies are never overwritten. See [activation and rollback](../extensions/integration-bundles/README.md).

## Included shared skills

- `skills/frontend-design` — high-quality frontend/UI design skill for building polished, distinctive web interfaces
- `skills/handoff` — writes a structured continuation handoff for a fresh Pi session
- `skills/panel` — orchestrates `/panel` second-opinion, image-capable delegation, and multi-model compare workflows using `panel_select` plus `subagent_run` / `subagent_parallel` with the `panelist` agent
- `skills/resume-handoff` — resumes from the most recent handoff file and verifies current repo state before continuing
- `skills/website-copy` — workshops and edits marketing-page copy (positioning, headlines, ledes, CTAs, metadata) from the project's `PRODUCT.md`, keeps repeated surfaces in sync, and checks for AI-sounding phrasing

## Shared vs local-only setup

Use this simple mental model:

```text
~/local_code/pi-shared/  = shared by git across machines
~/local_code/pi-databricks/   = private to this machine
```

### What goes in `pi-shared`

Put resources here only when they should travel to every machine that installs this repo:

```text
~/local_code/pi-shared/AGENTS.md      # shared Pi instructions
~/local_code/pi-shared/skills/        # shared skills
~/local_code/pi-shared/extensions/    # shared tools/extensions
~/local_code/pi-shared/prompts/       # shared prompt templates
~/local_code/pi-shared/themes/        # shared themes
~/local_code/pi-shared/bin/           # shared helper launchers/scripts, including pi-vanilla and pi-omlx-repair
```

When you `git add`, `git commit`, and `git push` from `pi-shared`, those resources become available to other machines after they `git pull` and run `/reload` in Pi. Helper launchers in `bin/` also need a local symlink or PATH entry on each machine.

### Maintainer Git topology

On the maintainer server, the local bare repository is the authoritative Git remote for day-to-day work:

```text
~/local_code/pi-shared   --push origin-->   ~/repos/pi-shared.git
                                      \
                                       --github-sync hook--> GitHub
```

The checkout keeps two remotes:

- `origin` — `~/repos/pi-shared.git`, the authoritative local bare repository
- `github` — the public GitHub mirror used for distribution to other machines

Publishing `main` to GitHub is automatic. The bare repository's github-sync hooks (`infra/local-ci` `github-sync/`) reject a push that is missing commits already on GitHub, then publish the accepted tip:

```bash
git fetch github && git merge github/main   # only if the push was rejected
git push origin main                        # update the bare repository and publish to GitHub
```

GitHub outages only warn; if publishing failed, run `git push github main` once GitHub is reachable. Other branches and tags are published manually. Confirm both refs match with `git rev-parse origin/main github/main`. Consumer machines may clone or pull the GitHub repository normally; this maintainer-only topology does not apply to them.

Secret scanning is enforced in three layers: tracked pre-commit/pre-push hooks,
the local bare repository's pre-receive hook, and the pinned GitHub Gitleaks
workflow. Install Gitleaks and activate the tracked worktree hooks once per
clone:

```bash
brew install gitleaks
git config core.hooksPath .githooks
```

Do not bypass a failed scan. `.gitleaksignore` contains only exact fingerprints
for synthetic test credentials; never allowlist an entire file or credential
pattern.

### What goes in `pi-databricks`

Put machine-specific resources here. Do not commit this directory to `pi-shared`.

```text
~/local_code/pi-databricks/AGENTS.md       # local-only project instructions
~/local_code/pi-databricks/skills/         # local-only skill source
~/local_code/pi-databricks/extensions/     # local-only tools/extensions
~/local_code/pi-databricks/prompts/        # local-only prompt templates, if needed
~/local_code/pi-databricks/themes/         # local-only themes, if needed
```

Recommended local-only skill pattern:

```bash
mkdir -p ~/local_code/pi-databricks/skills/my-private-skill
cat > ~/local_code/pi-databricks/skills/my-private-skill/SKILL.md <<'MD'
---
name: my-private-skill
description: What this private machine-local skill does and when to use it.
---

# My Private Skill

Instructions go here.
MD

mkdir -p ~/.pi/agent/skills
ln -sfn ~/local_code/pi-databricks/skills/my-private-skill ~/.pi/agent/skills/my-private-skill
```

Recommended local-only extension pattern:

```bash
mkdir -p ~/local_code/pi-databricks/extensions
# Add local extension files here, then include this path in local Pi settings if needed.
```

Recommended shared-skill pattern:

```bash
mkdir -p ~/local_code/pi-shared/skills/my-shared-skill
$EDITOR ~/local_code/pi-shared/skills/my-shared-skill/SKILL.md
cd ~/local_code/pi-shared
git add skills/my-shared-skill/SKILL.md README.md
git commit -m "Add shared my-shared-skill skill"
git push
```

After adding or changing skills/extensions, run `/reload` in Pi.

Avoid using the same skill `name` in both local-only and shared locations. Pi warns on duplicate skill names and keeps the first discovered copy, which can be confusing.

## This machine setup

This repo is loaded by Pi through the `packages` setting. On this machine it is configured globally in `~/.pi/agent/settings.json` as:

```json
{
  "packages": ["../../local_code/pi-shared"]
}
```

Project-local setups can instead use `../pi-shared` from `~/local_code/.pi/settings.json`: Pi resolves package paths against the settings file's directory, not the shell's working directory. The installer already registers the package globally, so a second project entry is normally unnecessary. After editing shared Pi resources in the repo, run `/reload` in Pi.

## MCP discovery

There are two intentional connection paths; `/mcp` is not a complete inventory of all MCP-backed capabilities:

| Capability | Connection owner | Discovery |
|---|---|---|
| Configured servers such as Blender/FreeCAD/Peekaboo | Official Pi MCP (legacy adapter only during migration) | `/mcp`, codemode, `tool_search` |
| `browser_fetch`, `browser_inspect` | Native `pi-browser-capture` wrapper → independent browser-worker MCP | `dev_doctor` |
| `web_search`, `web_fetch`, `deep_research` | Native wrappers → independent search MCP broker | `dev_doctor` |
| `app_inspect`, `app_test` | In-process private-app browser runtime, not MCP | Pi tool inventory |

The `dev_doctor` tool (from `extensions/dev-doctor`) includes a read-only MCP inventory that combines source-checked official MCP registrations, optional legacy adapter metadata, and current-runtime wrapper tool registration, without opening connections, reading credentials, or launching servers. Cached metadata, registered tools and active tools are **not service-readiness checks**. If the adapter is absent or has not published a snapshot, its status remains unknown. The standalone `bin/pi-doctor` cannot observe the active Pi runtime.

Keep the wrappers and servers separate. Do not also register the browser/search servers in official MCP or the adapter merely to make them appear in `/mcp`; that can create duplicate tool routes and bypass wrapper-specific behavior. Repository folders under `local_code` are not scanned to discover servers.

## Installation verification

`bin/pi-shared-install --aliases PATH --overlay /path/to/overlay` wires the
shared and overlay packages into both the default profile and the generated
model profile. This does not depend on `~/.local/bin` being in a later shell's
`PATH`. Generated launchers call the repair helper by absolute path only when
launching Pi; sourcing the launcher no longer runs repair or patches Pi.

```bash
bin/pi-profile-check --agent-dir ~/.pi-omlx/agent --require-models \
  --expect-package "$PWD"
python3 bin/pi-browser-check
```

The profile check loads extensions through the installed Pi SDK, inspects its
error list, and fails on process errors, missing reports, or timeouts. It does
not call a model or source shell startup files. Optional browser readiness has
separate `READY`/`WARN` results, or `DISABLED` when a distribution explicitly
sets `browserWorkerEnabled=false`; see the browser extension README. The doctor's
static `web_search` row reports `selected`, `disabled` (`webSearchEnabled=false`, the
distribution brings its own search tools; see the websearch README), or
`invalid_config`. Successful
local checks are not proof that remote credentials, model calls, or browser
execution work.

## Optional Omnigent compatibility

Use Omnigent's native Pi terminal with the normal `~/.pi/agent` profile:
`omnigent pi --provider <pi-provider> --model <pi-model-id>`.
`pi-shared` loads as an ordinary Pi package; no Omnigent-specific extension,
profile rewrite, runtime patch, or change to normal `pi-*` launchers is required
for this narrow path. Providers must already be configured and reachable on the
harness host. When `pi-databricks` is installed, keep it before `pi-shared` in
`packages`.

The compatibility scope covers native launch and package/model selection;
basic agent-operation claims require a separate inference test. Browser/mobile
parity and advanced `/self-handoff`, goal, or delegation workflows are not
initially certified. See pi-setup's
[compatibility contract](https://github.com/GeorgeTheo99/pi-setup/blob/main/docs/omnigent-compatibility.md)
for opt-in prerequisite checks and the isolated, non-inference launch smoke.
The public Homebrew path exposes this through
`pi-shared setup --mode cloud --with-omnigent` (0.1.4+; inspect `--plan` first).
Omnigent remains optional and is not added to plain module installation.
Normal Pi use is unchanged when Omnigent is absent.

## Linux and Omnigent sandboxes

`./install.sh --no-catalog` works on Linux (it warns that it targets macOS; no
launchd changes are made). The Homebrew `pi-shared setup` flow is macOS-only.

The installer always configures `PI_SHARED_AGENT_DIR` (default `~/.pi/agent`),
not the calling shell's `PI_CODING_AGENT_DIR`, and warns when the two differ.
Omnigent's native Pi harness sets `PI_CODING_AGENT_DIR` to a per-session
directory under `~/.omnigent/pi-native/` and copies `~/.pi/agent/settings.json`
into it when the session starts. Writing the per-session copy would not survive
the next session, so:

1. Install normally, into `~/.pi/agent`. The package is registered with an
   absolute path so it still resolves from the copied settings.
2. Start a **new** Omnigent Pi session; a running session keeps its old copy.
3. Check from that session's terminal: `pi list` should show this checkout.

Omnigent copies only `settings.json` (plus `npm/` and `git/` package trees), not
the `AGENTS.md` symlink. If your Omnigent version does not seed settings, fall
back to a project-level registration in the workspace:

```bash
cd ~/workspace && pi install -l ~/local_code/pi-shared   # writes .pi/settings.json
```

Project packages load only after project trust. Run `/trust` in the Pi
**terminal** view (slash commands typed into Omnigent's web chat are not run as
Pi commands), or pass `-a` for one process. Trust is stored in the active agent
directory, so a per-session profile may ask again in each new session.

## Source-only setup on another machine

1. Install Pi separately, plus Python 3 and Node/npm. Clone this repo anywhere; use a reviewed release/revision for reproducibility. `~/local_code` is only a suggested location.
2. Run `./install.sh --no-catalog` for shared tools without a model-gateway catalog. The installer preserves existing settings, registers this checkout globally, wires helper/context symlinks, and runs locked `npm ci --ignore-scripts` in extensions with lockfiles. Use the catalog options above when needed. Plain `pi install git:…` alone does not install these nested extension dependencies.
3. For search/research, separately install/configure `local_web_search` (Brave Search). Provision its private Brave key **before** starting its installer, following that repository's README. Override the default `http://127.0.0.1:8889/mcp` with `PI_WEBSEARCH_MCP_URL`, `SEARCH_MCP_URL`, `WEBSEARCH_MCP_URL`, or the research config. Missing search affects search/research calls, not unrelated Pi tools.
4. For public browser tools, use pi-setup's recommended `browser-worker` module (automatic local service/token provisioning), or install it independently as documented in [Pi Browser Capture](../extensions/pi-browser-capture/README.md). Its persisted client URL/token path are honored by the native wrapper and checker; environment overrides still take precedence. If not using it, merge `"browserWorkerEnabled": false` into `~/.pi/research/config.json`; this suppresses optional-worker warnings, not search or `app_*`.
5. For private `app_inspect`/`app_test` use, install Chromium explicitly (see below) and set `BROWSER_MCP_APP_BASE_URL` / `BROWSER_MCP_APP_ALLOWED_HOSTS` for the intended app. These tools do not use browser-worker.
6. Run the static doctor, then explicitly chosen dependency/import/service checks. Restart Pi or run `/reload`, then use `/mcp` and `dev_doctor` to see both MCP integration paths. Failed optional services must remain clearly reported as unavailable, not mistaken for successful full setup.

Example:

```bash
git clone https://github.com/GeorgeTheo99/pi-shared.git ~/local_code/pi-shared
~/local_code/pi-shared/install.sh --no-catalog   # safe settings/context wiring + locked extension deps
python3 ~/local_code/pi-shared/bin/pi-doctor     # static evidence; not service readiness
~/local_code/pi-shared/bin/pi-shared-check-deps   # verify: yaml, patchright, playwright resolve

# Optional recovery launcher that bypasses shared/local Pi resources
mkdir -p ~/.local/bin
ln -sfn ~/local_code/pi-shared/bin/pi-vanilla ~/.local/bin/pi-vanilla
# Ensure ~/.local/bin is in PATH, then verify:
pi-vanilla --list-models gpt-5.5

# Optional endpoint selection: merge websearchMcpUrl into ~/.pi/research/config.json
# rather than overwriting existing research/browser settings.

# Optional app_inspect/app_test target config if the app is not on 127.0.0.1:8100
export BROWSER_MCP_APP_BASE_URL='http://127.0.0.1:8100'

# If the optional services were installed, run their explicit checks:
local-search verify
python3 ~/local_code/pi-shared/bin/pi-browser-check  # inventory only, not browser execution
```

Then restart Pi from any working directory, or run in an existing session:

```text
/reload
/mcp
```

## Updating on either machine

### Public managed installation

Keep development checkouts separate from the installed resources. With the
public [Homebrew pi-shared package](https://github.com/GeorgeTheo99/homebrew-tap),
production resources normally live under `~/.local/share/pi-shared/modules`,
while `~/local_code/pi-shared` remains a development checkout.

1. Develop and test in the source checkout, using feature branches or a separate
   worktree/profile for staging. Do not point production profiles at that worktree.
2. Review and push approved changes to the **public GitHub remote**. Pushing only
   to a machine-local bare repository does not publish an update.
3. Run `pi-shared update --plan`, then `pi-shared update` on the consuming machine.
   This installs published changes, refreshes dependencies/launchers and verifies
   the saved selection. Do not edit the installed module checkout or Homebrew keg.
4. Start a new shell and restart Pi after runtime/Node upgrades. `/reload` can
   refresh resources but cannot replace a running process's Node/Pi runtime.

The current setup manifest follows public `main` for shared resources; a staging
branch is not consumed until approved changes reach that ref. Changing the pinned
Pi runtime or orchestrator requires a new pi-setup release and tap pin, not merely
a shared-resource commit. See the [managed update contract](https://github.com/GeorgeTheo99/pi-setup/blob/main/docs/updates.md).

Existing independently managed services can remain outside this installation's
saved selection. They retain their own release/deployment workflows; a shared-only
setup does not take ownership of them. Migration must replace old profile package
paths and helper/skill symlinks rather than load both development and installed
copies. Review command conflicts before linking Homebrew; never blindly overwrite
an existing `pi` binary.

### Source-only installation

If shared skills/extensions change on either machine, make the change in this repo, commit it here, push it, pull it on the other machine, and then run `/reload`.

Use the generated updater on a source-only installation:

```bash
pi-shared-update
```

It requires a clean checkout on a branch with an upstream, runs `git pull --ff-only`, regenerates the configured Pi artifacts with that machine's existing catalog settings, validates the launcher with `zsh -n`, and sources it into the current shell. Run `/reload` in any Pi sessions that were already open.

After first pulling the release that introduces `pi-shared-update`, bootstrap the current shell once:

```bash
cd ~/local_code/pi-shared
git pull --ff-only
pi-regen
source ~/.pi/generated/pi-launchers.zsh
```

If `package.json` dependencies changed for an extension, re-run `./install.sh` (or `npm ci --ignore-scripts` in that extension directory), then run `/reload` in Pi.

The browser extension's JavaScript packages are installed by `./install.sh`; the Chromium binary is a separate, explicit step (hundreds of MB) for the in-process `app_inspect`/`app_test` tools. Public browser binaries are managed separately by browser-worker:

```bash
cd ~/local_code/pi-shared/extensions/pi-browser-capture
npx playwright install chromium
```

After pulling updates, restart Pi or run `/reload`.

## Troubleshooting

### Literal key sequences and repeated aborts in tmux

If a busy or long-running Pi session prints fragments such as `[27;5;106~`, reports repeated `Operation aborted`, and then continues working, check tmux's extended-key format. The fragment is the tail of an xterm `modifyOtherKeys` sequence. Under load, a delayed or split leading Escape byte can be interpreted by Pi as `app.interrupt`, while the remaining bytes are inserted literally.

Configure tmux to use CSI-u instead:

```tmux
# ~/.config/tmux/tmux.conf (or ~/.tmux.conf)
set -g extended-keys on
set -g extended-keys-format csi-u
```

Apply and verify the setting:

```bash
tmux source-file ~/.config/tmux/tmux.conf
tmux show-options -g extended-keys
tmux show-options -g extended-keys-format
```

The expected format is `extended-keys-format csi-u`. This is a terminal/tmux input-encoding quirk, not a `pi-shared` extension failure.
