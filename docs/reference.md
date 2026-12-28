# Advanced and source-install reference

For the recommended Homebrew install, start with the [main README](../README.md).
This reference covers shared-resource internals, source-only installation,
and the unified `pi` launcher. No shell functions need to be sourced.

**Source of truth rule:** any shared Pi extension, skill, prompt, or theme placed in this repo should be treated as the canonical source of truth. Do not maintain parallel copies under `~/.pi/agent/...` on individual machines, or the resources will drift.

## Contents

- `AGENTS.md` — shared global pi instructions; symlink to `~/.pi/agent/AGENTS.md`.
- `extensions/` — shared pi extensions, including oversized tool-result summarization (`tool_result_recall`, `/tool-summary`), project memory (`memory_read`, `memory_write`, `/memory`), native subagents (`subagent_run`, `subagent_parallel`, `subagent_chain`, `subagent_interactive`, `subagent_worktree`, `/subagents`), same-process fresh-session handoff (`/self-handoff`), machine-local peer coordination (`peer_sessions`, `peer_send`, `peer_message_status`, `peer_acknowledge`), model-panel second opinions (`/panel`, `panel_models`, `panel_select`), local-search MCP-backed web search/fetch (`web_search`, `web_fetch`), `software-kb` tools (`kb_search`, `kb_read`, `kb_sources`), and commands (`/kb-search`, `/kb-sources`).
- `knowledge/software-engineering/` — shared source catalog/editorial cards plus optional private, page-cited PDF search. `kb_sources` distinguishes catalog availability from locally indexed content. Book originals/extracted text stay ignored and are not distributed; see [KB ingestion and verification](../knowledge/software-engineering/README.md).
- `skills/` — shared skills only; keep private skills in a separate package or the user's skills directory.
- `prompts/` — shared prompt templates.
- `themes/` — shared themes.
- [Development tooling roadmap](../docs/plans/development-tooling-roadmap.md) — proposed implementation sequence, tool contracts, acceptance criteria, and first delivery slice.
- `bin/pi-vanilla` — recovery launcher for a vanilla Pi session when shared/local harness resources break normal startup.
- `bin/pi-omlx-repair` — optional wiring helper for installations retaining a dedicated gateway profile.
- `bin/pi-catalog` — render `models.json` and `launcher.json` from the model-gateway alias catalog.
- `bin/pi-launch` — unified `pi` launcher. Packaging points `pi` at this script (passing ORDINARY Pi argv, no transport `--`) and supplies the absolute stock executable via `PI_UPSTREAM_BIN` plus a sibling `pi-upstream` real symlink. It routes exact aliases to the gateway, offers a `pi <alias> --default` save, direct OpenAI/Anthropic presets, `pi models` for offline alias listing (`pi list` remains package listing), and offline `--launcher-check|--launcher-list|--launcher-refresh|--launcher-help|--launcher-migrate` interfaces. Its data-only config lives at `~/.pi/launcher.json` (`PI_LAUNCHER_CONFIG`).
- `bin/pi-shared-install` / `install.sh` — portable installer that symlinks shared helper scripts into `~/.local/bin`, wires this repo into `~/.pi/agent/settings.json`, and optionally renders initial Pi catalog artifacts (add `--cli-out PATH` / `PI_SHARED_CLI_OUT` to override the JSON routing path).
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
| `dev_doctor` / `bin/pi-doctor` | Static environment inspection with explicitly selected probes |
| `tool_result_recall` | Exact text recall and lossless JSON Pointer selection |
| `app_test` | Isolated local/private browser contexts, assertions and failure evidence |
| `subagent_worktree` | Retained, committed-base single-worker Git isolation |

Existing `bash`, `read`, `edit`, `codemode`, persistent `app_inspect`, and public browser-worker tools
remain available. Reload/restart is a user action. None of these tools is an OS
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

`npm run test:native-mcp` runs pi-shared's extensions with Pi's built-in MCP and codemode extensions against a local stdio MCP fixture. It checks that MCP tools are callable from codemode scripts through the deferred tool catalog, and that `ask_user`/`ask_parent` stay out of scripts. It requires a Pi 0.99+ SDK (CI installs the `tools/typecheck` pin); set `PI_TEST_SDK_DIR` when the global npm SDK is older.

## Pi launcher profiles

Direct and gateway routes share the native profile by default. Explicit profiles and saved `defaultProfile` settings are honored.

| Launcher | Profile | `pi-shared` behavior |
|---|---|---|
| `pi` | `~/.pi/agent` | Loads `pi-shared` through `settings.json`; `~/.pi/agent/AGENTS.md` should symlink to `pi-shared/AGENTS.md`. |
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
- if `~/.pi/model-aliases.json` exists, merges gateway models into `~/.pi/agent/models.json` and writes routes to `~/.pi/launcher.json`

Useful options:

```bash
./install.sh --no-catalog
./install.sh --aliases ~/.pi/model-aliases.json \
  --models-out ~/.pi/agent/models.json --cli-out ~/.pi/launcher.json
```

A separate stock Pi installation does not automatically read launcher JSON.
For source-only routing, point `PI_UPSTREAM_BIN` at the absolute stock executable
and invoke `bin/pi-launch` instead of stock `pi`.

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
- `PI_VANILLA_MODEL` is unset by default, so the pi-shared launcher adds stock Pi's default model for the provider; set it when `PI_VANILLA_PI_BIN` points at stock Pi itself, which requires `--model` with `--provider`. `PI_VANILLA_THINKING` defaults to `high`. Without `PI_VANILLA_PROVIDER` it uses the ChatGPT plan: `openai` signed in with Sign in with ChatGPT, never an OpenAI API key (it clears `OPENAI_API_KEY`/`OPENAI_BASE_URL`); override those environment variables per machine if needed.
- Existing shell aliases/functions for `pi` do not affect `pi-vanilla`; if a machine already has a `pi-vanilla` alias/function, remove it or point it at this script.

## oMLX/cloud profile repair

`bin/pi-omlx-repair` repairs a separate gateway profile (default `~/.pi-omlx/agent`) for installations that still use one. It resolves the pi-shared repo from its own script/symlink location, so it works outside `~/local_code`. It:

- updates `settings.json` (atomically, and only when something changed) so this `pi-shared` repo is loaded as a package; preferences such as `enableSkillCommands` are defaults that never override an explicit choice
- preserves existing package entries, order and filters; never auto-loads a sibling directory
- optionally appends local packages from `PI_OMLX_PACKAGE_DIRS` (colon-separated absolute paths to trusted directories; empty entries are ignored). Invalid paths stop repair before settings are written. These packages persist in the target profile until removed from its settings.
- symlinks `~/.pi-omlx/agent/AGENTS.md` to this repo's `AGENTS.md`, unless a regular `AGENTS.md` file is already there (the installer's `--force` replaces one)
- leaves Pi/provider runtime files, models, and credentials untouched

If you relied on automatic sibling discovery, explicitly install the package
in the intended profile or run, for example:

```sh
PI_OMLX_PACKAGE_DIRS="$HOME/code/team-tools:$HOME/code/personal-tools" pi-omlx-repair
```

Use only directories you trust to execute code. Check for duplicate standalone
extension entries when migrating. Do not export this variable across profiles:
gateway launchers can also run repair against the default profile.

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

The unified profile does not require a separate `~/.pi-omlx/agent` installation.

## Pi catalog rendering (model-gateway separation)

`bin/pi-catalog` renders Pi-specific artifacts from a `model-aliases.json` catalog — the public contract emitted by `model-gateway`. This keeps the gateway generic (no Pi config-schema knowledge) and Pi rendering in `pi-shared` (where the `models.json` schema lives). Either service can be installed without the other.

It reads the alias file and emits:

- `models.json` — a Pi provider/models config with capability-aware reasoning controls, protocol/tool/replay compatibility, api_type selection, vision heuristics, and anthropic baseUrl overrides. pi-catalog owns only the providers that point at its gateway endpoint and merges them into `~/.pi/agent/models.json` (preserving native `openai` overrides, other providers, other top-level keys, and the owner's `modelOverrides` inside the generated provider). Customize gateway models in the gateway, or with `modelOverrides`; other edits inside the generated provider are replaced on the next render. An unparseable file is refused, not replaced.
- `launcher.json` (`--cli-out`) — unified data-only JSON route/status config consumed by `bin/pi-launch` (legacy `pi-launchers.zsh` generation has been retired).

The model id in the launcher always matches the id in `models.json` (local = alias key / omlx_id, cloud = provider_model_id), so the two can never drift.

### Unified `pi` launcher (`bin/pi-launch` + `--cli-out`)

Instead of sourced zsh functions, `pi-catalog --cli-out PATH` renders a
data-only JSON config (`version`, `routes`, `defaultProfile`, and a `generation`
digest block) consumed by `bin/pi-launch`. The launcher and the generator share
one schema (`lib/pi_cli.py.make_config`).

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
  profile with only the retired `openai-codex` login can bypass the saved default
  with `pi --provider openai`, then use `/login openai` inside Pi.
  Stock `pi auth` and `pi mcp` commands bypass model routing and sign-in checks.
  Both `pi openai` and the default `pi-vanilla` refuse stored OpenAI API keys.
  Named ChatGPT subscription models in the profile's `models-store.json` (`openai-codex`
  catalog) also generate standardized family and versioned shortcuts using the same
  rule as `claude-bridge`: `<family>` resolves to the highest-versioned model in that
  family (e.g. `pi astra`, `pi sol`, `pi luna`, `pi terra`), and `<family><major>[<minor>]`
  targets a specific version (e.g. `pi astra62`, `pi astra6`, `pi sol61`); all follow
  the same ChatGPT-plan-only auth and env sanitization rules.
  `pi openai --set-context=standard|max` saves each model's default or max context
  for every subscription model under `openai` in that profile's
  `models.json` and exits without launching Pi; it preserves gateway providers in the same file.
  `pi claude` and standardized Claude family/version shortcuts (`pi fable`, `pi fable52`,
  `pi opus`, `pi opus55`, `pi sonnet`, `pi haiku`, etc.) launch through `pi-claude-bridge` in
  the unified `~/.pi/agent` profile with no `--models` scope restriction, so `/model` can
  switch mid-session across every configured provider. When Claude isn't set up yet, these
  shortcuts offer to do it and then launch; without a terminal they stop and point to
  `pi claude setup`. Setup installs a pinned bridge, signs in to your Claude plan, turns on
  `--claude-bridge-only` for managed gateway launchers and fetches the current Claude models.
  It is safe to re-run, and `--keep-gateway-claude` leaves gateway and API Claude models listed.
  Use `pi -- fable52` to send the word as a prompt. Env sanitization is profile-driven
  (clearing `OPENAI_API_KEY`/`OPENAI_BASE_URL` whenever `auth.json` has ChatGPT OAuth, and
  clearing `ANTHROPIC_*` whenever `--claude-bridge-only` is active or `pi-claude-bridge` is
  loaded without native Anthropic auth) so mid-session `/model` switching stays subscription-safe.
  `pi anthropic` selects native Anthropic and its saved model default (otherwise
  `claude-sonnet-4-6`); native `/login anthropic` OAuth credentials take priority
  over `ANTHROPIC_API_KEY`. Anthropic OAuth third-party usage is billed as extra
  usage per token, not against Claude Pro/Max plan limits. Unknown positional prompts and
  stock commands (`list`, `help`, `version`) pass through untouched, and
  `pi -- <literal>` bypasses alias resolution entirely. The launcher reserves
  `models` for alias listing and `mcp` for stock Pi. Old shortcuts with these
  names are omitted on refresh, but their models remain available through
  `--model` or the interactive picker. With ChatGPT presets enabled, a missing
  family such as `astra` reports an error instead of submitting a prompt.
- Config path is `~/.pi/launcher.json`, overridable with `PI_LAUNCHER_CONFIG`.
  Explicit `PI_CODING_AGENT_DIR` and upstream `--resume/--continue/--session/--fork`
  args are respected without an implicit default-profile switch. A saved
  `defaultProfile` selects the profile for plain `pi` and print/JSON/RPC runs.
- Launcher management needs no inference. Listings can query installed model CLIs.
  Use `--launcher-check` (drift check; used by tooling directly),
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

The installer writes JSON routing by default. Use `--cli-out PATH` or `PI_SHARED_CLI_OUT`
to change the destination. Existing recognized legacy metadata is migrated without
executing it; subsequent installer runs preserve routing choices and saved defaults.

Prompt caching uses Pi's default short retention. The launcher does not
select provider-specific long retention or send session-affinity identifiers for
gateway analytics.

When a catalog entry includes `thinking_levels`, it is the authoritative ordered subset of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. `pi-catalog` nulls every unsupported Pi level, sends supported levels canonically to the gateway (`off` becomes `none` only where Pi's API encoding requires it), preserves strict `thinking: always` and optional-Off behavior, and renders an empty list as `reasoning: false`. Provider-specific effort translation remains in `model-gateway`. An explicit `pi.thinkingLevelMap` is the machine override; catalogs that omit `thinking_levels` retain the legacy generated maps.

Image support comes from `vision: true`. For a text-only model Pi replaces each image with a note before sending, as `model-gateway` does for other clients. `pi-catalog` ignores the `pi.image_input` hint older gateways exported for their removed image helpers.

Install per-machine:

```bash
mkdir -p ~/.local/bin
ln -sfn ~/local_code/pi-shared/bin/pi-catalog ~/.local/bin/pi-catalog
```

Generate for the unified profile:

```bash
pi-catalog --aliases ~/.pi/model-aliases.json \
  --models-out ~/.pi/agent/models.json \
  --cli-out ~/.pi/launcher.json --direct-launchers
```

Use `--direct-launchers` or `--no-direct-launchers` with `pi-catalog` or `./install.sh`
to enable or disable direct shortcuts such as `pi openai` and `pi anthropic`.
Neither flag signs you in or copies credentials. The installer also accepts
`PI_SHARED_DIRECT_LAUNCHERS=1` or `0`; an explicit flag takes precedence.

`--claude-bridge-only` (JSON `--cli-out` routing only) keeps Claude on the Claude
subscription through claude-bridge: it omits the direct `anthropic` route and every
catalog model that is Anthropic-hosted or Claude-family (`claude-*` model ids, as
subagent routing uses) from both the launcher routes and the generated `models.json`
provider. Invoking a removed Claude model alias (such as `pi fable52`) auto-routes
through `claude-bridge/<model>` when the unified profile (`~/.pi/agent` or explicit
`PI_CODING_AGENT_DIR`) loads `pi-claude-bridge`, stripping `ANTHROPIC_*` API env vars so Claude Code uses the
subscription, and never falls back to Pi's native `anthropic` provider. When
`pi-claude-bridge` is not loaded — or for the removed `pi anthropic` preset — it fails
with a bridge setup or routing hint instead of starting Pi with the
word as a prompt (`pi -- <word>` still sends it literally). The flag is stored in the launcher's generation args, so
`--launcher-refresh` and `pi-shared update` keep it. `pi claude setup` turns it on, and
`pi claude setup --keep-gateway-claude` turns it off.

It covers only generated routes and models: Pi's built-in `anthropic` provider stays
reachable through `/model`, `--provider anthropic`, or a saved default while that
profile holds an Anthropic login or key. Direct-only launchers do not support the flag.
- `--ls99-extras` and `PI_SHARED_LS99_EXTRAS` remain deprecated compatibility
  aliases. The canonical environment variable takes precedence over the old
  one.
- New model configs use the provider label `model-gateway`. An existing model
  output keeps the label of the provider that already points at the gateway
  (`localhost`, `127.0.0.1` and `[::1]` count as the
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

### Bootstrap and refresh

```bash
./install.sh --bootstrap-launchers --direct-launchers
bin/pi-launch models
bin/pi-launch --launcher-check
```

`--bootstrap-launchers` allows an empty or missing alias catalog on initial setup.
It does not invent gateway models. Use `--no-catalog` to skip generation.
Keep catalog inputs, login and gateway settings local to each machine.

Alias launches and `pi models` refresh routing from local inputs. Use
`pi --launcher-refresh` for an explicit offline refresh, or `pi --launcher-check`
to check for drift without writing. A saved remote gateway connection also
enables throttled background `pi-gateway auto-sync` on launches (see
[existing gateway](existing-gateway.md)). There is no shell prompt hook.

For a machine that does NOT use the local model-gateway (e.g. Pi hitting Databricks directly), point `--gateway-url` at the endpoint and `--provider-name` at the Pi provider, and feed a catalog alias file from whatever source is appropriate.

### Access tiers and family defaults

With no policy file, Pi prefers subscriptions for named GPT and Claude families.
This includes profiles with a gateway alias of the same name. Versioned aliases
follow the same rule: if the plan lacks Astra 6.5, use `pi astra65 --api` to
select an available API route deliberately. A newer paid version never upgrades
an automatic subscription choice. Existing concrete personal defaults stay stock.

Google has two namespaces. `pi agy carbon` and `pi agy neon` use Antigravity;
`pi carbon` and `pi neon` use configured API routes (Databricks on a work profile).
A missing route never changes one into the other. The same distinction applies
to Argon and Hydrogen. The usual full slugs and effort suffixes work after `agy`.

An optional owned `pi-model-policy.json` next to `settings.json` sets the tier order.
The built-in policy is equivalent to:

    {"version":2,"auto":["subscription"],"explicit":["databricks","api","local"]}

- Choose the first tier in `auto` with a matching model, then the highest numeric
  version, then provider priority. This is catalog selection, not a retry after
  a provider failure. `explicit` allows one-invocation overrides. Omit a tier from
  both lists to disable its shortcuts. On subscription-first profiles, Google
  API names and existing unrelated exact API/local catalog aliases count as
  explicit requests; no API fallback is inferred from a missing plan model.
- Examples: `pi astra --subscription`, `pi astra --api`, `pi astra --databricks`,
  `pi <alias> --local`. Put one flag immediately after the alias. API/local
  routes come from the enabled gateway catalog, not ambient API keys. The launcher
  preserves gateway IDs; gateway-side routing and billing are separately configured.
- A work policy sets `auto` to `["databricks"]`. Its optional `prefer` provider
  list breaks ties within that tier. `gatewayPrefixes` defaults to `system.ai.` and
  `databricks-`. Version 1 work policies remain readable. The launcher also reads
  the configured native workspace providers, without rewriting generated files.
- `pi astra exp` opts into experimental Persistent mode for this launch. It requires
  GPT-6.3 Astra on the ChatGPT subscription, even when another route is preferred.
  It can use substantially more quota. Toggle it with `/persistent`; use
  `pi astra -- exp` for a literal prompt. Ordinary launches and saved defaults are unchanged.
  The extension follows Codex CLI 0.179's subscription behavior: `disabled` effort,
  `all_turns` for Responses Lite, and local UTC reminders. It reads Astra guidance
  and turn budgets from the user-owned `$CODEX_HOME/models_cache.json` (default
  `~/.codex/models_cache.json`), adapting Codex-only tool references for Pi. Without
  usable catalog data it uses built-in guidance and does not invent a deadline.
  A budget starts with the task, not each tool call. For example, a 24-hour budget
  with a 12-hour refresh renews from the next request at or after 12 hours. Timing
  guidance is in memory, not an enforced runtime limit or the API's hosted clock.
  No separate API billing, background process or extra compaction is enabled.
  Pi must stay running. Use `/goal` separately for tracked continuation across turns.
- `pi astra --default` follows the family, `pi astra63 --default` pins the version.
  Resumes and stock provider/model options retain their normal semantics.
- `pi models --explain astra` shows candidate routes and reasons; add `--json` or a
  tier flag to inspect an override. `pi models --all` includes explicit alternatives;
  `--refresh` reloads the local catalog, not workspace discovery. No inference is
  performed. These are launcher preferences, not access controls on the Pi picker.

## Included shared extensions

- `extensions/tool-summary` — raw-first deterministic oversized tool-result reduction and image aging:
  - leaves exact originals intact in session JSONL/history and substitutes only through Pi's ephemeral `context` hook after one raw provider exposure
  - stages summary and image-aging substitutions so they never re-bill a long cached prefix one edit at a time: applied edits stay applied; new ones apply together once their savings reach half of the re-billed suffix, after 5 idle minutes, or near half the context window
  - uses synchronous deterministic reduction across all providers and subagents (zero extra inference calls); freezes the first valid summary by tool-call ID, raw SHA-256, and policy version (also restoring historical `"model"` summary entries cleanly)
  - defaults to 16K standard and 24K high-fidelity thresholds; exempts `memory_read`; deterministic reductions reserve every recognized non-2xx HTTP status, diff file header, and scalar JSON exit code/count/artifact ID or keep the result raw when they cannot fit; retains a 3K target, 4K hard cap, and 40% minimum savings requirement
  - provides exact bounded `tool_result_recall` search/head/tail/line-range/json-pointer retrieval plus live `/tool-summary on|pause|off|status|threshold|images|reset` controls; see `extensions/tool-summary/README.md`
- `extensions/memory` — machine-local, project-only memory:
  - stores one curated Markdown file per repository in `~/.pi/memory/projects/`, limited to 12,000 characters (growth past the limit is refused)
  - injects the file once per session (refreshed after compaction) as untrusted project context, together with the memory policy
  - provides `memory_read` and `memory_write` (`set_section`, `replace`, optional `path` to target another repository) plus `/memory [path|restore|help]`
  - guides the active model to consolidate on writes near capacity, with private recovery snapshots and an optional confirmed restore; no scheduler or separate model call
  - global memory is intentionally not implemented; store only durable facts that are costly to rediscover and not derivable from the repository, never secrets, task progress, logs, or guesses
- `extensions/websearch` — local-search MCP-backed web tools:
  - `web_search` calls the MCP broker tool `web_search(query, num_results)`, plus an optional plain-language `objective` (`deep_research` sends its question); brokers that reject `objective` are retried without it
  - `web_fetch` calls the MCP broker tool `web_fetch(url, max_chars)`
  - the broker is the stable entry point and owns provider policy. The standalone `local_web_search` service uses Brave Search or Parallel and its own bounded fetch fallbacks; Pi does not bypass the broker. See `extensions/websearch/README.md`.
- `extensions/steps` — lean flat execution checklist and closeout check:
  - `update_steps({ steps })` (`exposure: "model-only"`) replaces the ordered list of `0..12` `{ title, status, note? }` items (`pending`, `in_progress`, `done`, `skipped`), requiring `note` whenever a step is `skipped`
  - `/steps [clear]` inspects or clears the checklist; completed checklists auto-clear when the next prompt starts, and UI/hooks yield automatically when the `antigravity` provider is active
  - `agent_settled` triggers at most one `steps-reconcile` follow-up per distinct open-step state when an interactive top-level turn ends normally with `pending`/`in_progress` steps; pure bookkeeping closeouts (`update_steps` alone closing every step) terminate without an extra LLM call; see `extensions/steps/README.md`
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
  - `peer_send` defaults to notifications that wait for idle; `priority: true` delivers a one-way handoff after the current step without starting a turn. `requestResponse: true` asks for one reply, steered in after a busy recipient's current tool step or answered in an automatic turn when idle, with pending/answered status and durable duplicate-reply protection. Notifications never wake a peer; no message aborts work (`PI_SESSION_COORDINATOR_STEER=0` restores wait-for-idle)
  - `peer_message_status` exposes truthful `pending`, `queued`, `delivered`, `surfaced`, `acknowledged`, `replied`, `expired`, and `unread_session_ended` checkpoints; `surfaced` never claims read
  - exact same-session successors can safely adopt unread dead-runtime inboxes; ambiguous, different-session, and legacy ownership fails closed
  - see `extensions/session-coordinator/README.md` for storage, compatibility, lifecycle, and trust semantics
- `extensions/antigravity-chat` — interactive Pi chat front end over Google's unmodified Antigravity CLI (`agy acp`):
  - registers the `antigravity` provider (`antigravity/gemini-4-neon` default, plus other `agy models` base slugs) and pairs with the `pi agy` launcher shortcut (`pi agy`, `pi agy carbon`, `pi agy neon`, `pi agy <model> --default`, `pi agy --list-models`) when direct launchers are enabled and `agy` is installed
  - forwards only the latest user message (text and images) on consecutive Antigravity turns, and prepends unsynced non-system conversation history inside `<prior_conversation_context>` when switching from another provider (or returning after foreign-provider turns, compaction, `/tree`, `/fork`, or a failed resume); hides Pi active tools while active, cancels Pi-side compaction, and never sends Pi's system prompt or tool schemas
  - defaults to `bypass` mode (`agy acp --dangerously-skip-permissions`, switchable via `/agy-mode` to `auto`, `default`, `accept-edits`, or `plan`), renders live steps/tools in an above-editor widget, persists expandable `antigravity-activity` entries after `turn_end`, maps `session/request_permission` to Pi dialogs outside `bypass`, and restores sessions via `session/resume`
  - attaches a per-session stdio MCP server (`tools/pi-shared-mcp/server.mjs --profile=session`, with `mcp-server.mjs` fallback) exposing `memory_read` / `memory_write` (shared `extensions/_shared/project-memory.ts`), `ask_pi_model` (shared `extensions/_shared/ask-pi-model.ts`: routes `antigravity/*` and Gemini models listed in `agy models` to read-only headless `agy` by default with `viaApi: true` API opt-in and quota-aware failure reporting, and other models to `pi -p --no-session --no-tools --no-context-files`, always setting `PI_ANTIGRAVITY_NO_NEST=1`), and `pi_peers` (including one host-linked `inReplyTo` answer per response request), plus project-enabled `.pi/mcp.json` servers (stdio and HTTP, fail-closed on untrusted repo-defined servers)
  - pairs with `bin/pi-agy-sync` (`lib/pi_agy_sync.py`, invoked automatically by `bin/pi-shared-install` when `agy` is installed) to sync `~/.gemini/config/plugins/pi-shared/` (`plugin.json`, `rules/pi-shared-preferences.md` extracted from `AGENTS.md` under `agy`'s 24 KB rule limit with `trigger: always_on` and native `search_web` / `pi_app` routing, and `mcp_config.json` registering `tools/pi-shared-mcp/server.mjs --profile=antigravity` plus enabled global MCPs from `~/.pi/agent/mcp.json`) and `~/.gemini/config/skills.json`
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
  - default fan-out is 16 tasks with a host-wide 8-child concurrency lease shared by the subagent tools, background jobs, and independent Pi processes; foreground priority, starvation aging, and optional provider pools keep the queue responsive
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

## Included shared skills

- `skills/consumer-first-webdesign` — shapes consumer product landing pages around outcome-first storytelling, tactile real-world device photography, editorial typography/whitespace, and quiet micro-craft
- `skills/frontend-design` — high-quality frontend/UI design skill for building polished, distinctive web interfaces
- `skills/handoff` — writes a structured continuation handoff for a fresh Pi session
- `skills/panel` — orchestrates `/panel` second-opinion, image-capable delegation, and multi-model compare workflows using `panel_select` plus `subagent_run` / `subagent_parallel` with the `panelist` agent
- `skills/resume-handoff` — resumes from the most recent handoff file and verifies current repo state before continuing
- `skills/website-copy` — workshops and edits marketing-page copy (positioning, headlines, ledes, CTAs, metadata) from the project's `PRODUCT.md`, keeps repeated surfaces in sync, and checks for AI-sounding phrasing

## Shared vs local-only setup

- Shared capabilities and safety rules belong in `pi-shared`.
- Personal and team packages are separate. Install each only on approved machines.
- Project workflows and narrowly scoped approvals belong in that project's
  instructions, not in a global profile. Keep credentials machine-local.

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

The maintainer checkout publishes `main` directly to GitHub (`origin`). Check
the remote before publishing. After local verification, push the reviewed tip
with `git push origin main` and verify CI and secret scanning for that exact
commit before installing with `pi-shared update --modules-only`. There is no
intermediate bare repository or mirror sync step.

Secret scanning uses tracked pre-commit/pre-push hooks and the pinned GitHub
Gitleaks workflow. Install Gitleaks and activate the hooks once per clone:

```bash
brew install gitleaks
git config core.hooksPath .githooks
```

Do not bypass a failed scan. `.gitleaksignore` contains only exact fingerprints
for synthetic test credentials; never allowlist an entire file or credential
pattern.

### Private resources

Install a trusted local checkout with `pi install "$HOME/code/personal-tools"`.
Pi discovers its `skills/`, `extensions/`, `prompts/` and `themes/` directories.
For a single local skill, use `~/.pi/agent/skills/<name>/SKILL.md` instead.
Do not install the same resource both ways.

Keep personal instructions in `~/.pi/agent/APPEND_SYSTEM.md` rather than editing
the managed `AGENTS.md` symlink. A trusted project's `.pi/APPEND_SYSTEM.md`
takes precedence over the profile file.

### Adding a shared skill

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
| Configured servers such as Blender/FreeCAD/Peekaboo/Freeflow | Official Pi MCP (legacy adapter only during migration) | `/mcp`, codemode, `tool_search` |
| `browser_fetch`, `browser_inspect` | Native `pi-browser-capture` wrapper → independent browser-worker MCP | `dev_doctor` |
| `web_search`, `web_fetch`, `deep_research` | Native wrappers → independent search MCP broker | `dev_doctor` |
| `app_inspect`, `app_test` | In-process private-app browser runtime, not MCP | Pi tool inventory |

The `dev_doctor` tool (from `extensions/dev-doctor`) includes a read-only MCP inventory that combines source-checked official MCP registrations, optional legacy adapter metadata, and current-runtime wrapper tool registration, without opening connections, reading credentials, or launching servers. Cached metadata, registered tools and active tools are **not service-readiness checks**. If the adapter is absent or has not published a snapshot, its status remains unknown. The standalone `bin/pi-doctor` cannot observe the active Pi runtime.

Keep the wrappers and servers separate. Do not also register the browser/search servers in official MCP or the adapter merely to make them appear in `/mcp`; that can create duplicate tool routes and bypass wrapper-specific behavior. Repository folders under `local_code` are not scanned to discover servers.

## Installation verification

`bin/pi-shared-install --aliases PATH --overlay /path/to/overlay` wires the
shared and overlay packages into the unified profile. To check a source installation
with gateway models (omit `--require-models` for a native-only installation):

```bash
bin/pi-profile-check --agent-dir ~/.pi/agent --require-models \
  --expect-package "$PWD"
python3 bin/pi-browser-check
```

The profile check loads extensions through the installed Pi SDK, inspects its
error list, and fails on process errors, missing reports, or timeouts. It does
not call a model or source shell startup files. Optional browser readiness has
separate `READY`/`WARN` results, or `DISABLED` when unconfigured or when
`browserWorkerEnabled=false`; see the browser extension README. The doctor's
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
harness host. Configure any additional packages explicitly in the intended profile.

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
4. For optional public browser tools (`browser_fetch` / `browser_inspect`), deploy a standalone `browser-worker` service independently as documented in [Pi Browser Capture](../extensions/pi-browser-capture/README.md). When unconfigured (no `browserWorker*` / `BROWSER_WORKER_*` settings and no `~/srv/browser-worker/shared/tokens/pi-production` token file), the wrapper stays silent without startup warnings. If a default token file exists and you want to opt out, merge `"browserWorkerEnabled": false` into `~/.pi/research/config.json`; this suppresses optional-worker activation, not search or `app_*`.
5. For private `app_inspect`/`app_test` use, install Chromium explicitly (see below) and set `BROWSER_MCP_APP_BASE_URL` / `BROWSER_MCP_APP_ALLOWED_HOSTS` for the intended app. These tools do not use browser-worker.
6. Run the static doctor, then explicitly chosen dependency/import/service checks. Restart Pi or run `/reload`, then use `/mcp` and `dev_doctor` to see both MCP integration paths. Failed optional services must remain clearly reported as unavailable, not mistaken for successful full setup.

Example:

```bash
git clone https://github.com/GeorgeTheo99/pi-shared.git ~/local_code/pi-shared
~/local_code/pi-shared/install.sh --no-catalog   # safe settings/context wiring + locked extension deps
python3 ~/local_code/pi-shared/bin/pi-doctor     # static evidence; not service readiness
~/local_code/pi-shared/bin/pi-shared-check-deps   # verify: patchright, playwright resolve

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

From a clean source checkout with an upstream, update and re-run the installer
with the same options used for initial setup:

```bash
cd ~/local_code/pi-shared
git pull --ff-only
./install.sh  # use --no-catalog if installed without catalog generation
```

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
