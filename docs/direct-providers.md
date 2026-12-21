# Direct providers without model-gateway

> Requires Homebrew package **0.1.8 or newer** and the updated shared module.
> Run `pi-shared update` first on existing installations; confirm that
> `pi-shared setup --help` lists `direct`. Do not replace installed runtime files
> or point production profiles at development worktrees.

The new explicit setup choice is:

```sh
pi-shared setup --mode direct --plan
pi-shared setup --mode direct
```

Direct mode installs shared resources and any separately selected search
components, **not model-gateway or oMLX**. Pi owns provider authentication and model
selection. Use `/login` and `/model` inside Pi, or its native `--provider` and
`--model` options. Provider/API credentials are not collected by this setup.
pi-shared fills missing native context overrides for `openai` (Sign in with
ChatGPT, used by `pi openai`) with each subscription
model's max context, on setup/update and on each `pi` launch. The models are exactly
the ones in Pi's own subscription catalog (`openai-codex` in the profile's
`models-store.json`, a metadata source, not a login), so newly released models are covered
without a pi-shared update and retired ones are not re-added. A profile Pi has not
run in yet has no catalog, so its overrides arrive on the launch after Pi's first run.
A launch creates `models.json` only for the `pi openai` shortcut's native profile;
other profiles are updated only when they already have one. The ceiling is the `max_context_window` that Codex's
catalog and the Sign in with ChatGPT model list report, taken from the Codex CLI's
cache (`$CODEX_HOME/models_cache.json`, default `~/.codex`) when it lists the model,
else 872K, the value reported for every long-context subscription model so far.
Models whose default is under 272K (such as Spark) get a ceiling only from that
cache. `openai` inherits a default or max choice already saved for `openai-codex`.
For `openai`, it also fills missing `samplingParams.text.verbosity: "low"` (matching Codex's
`default_verbosity`) on subscription models, including custom `providers.openai.models`
subscription entries like `gpt-6.3-astra`, without overwriting any explicit user verbosity setting.
It preserves existing overrides; models outside the subscription catalog keep Pi's
defaults. Overrides apply to the whole `openai` provider, so an
OpenAI API key used on the same profile shares them. This changes compaction
planning, not provider entitlements.
To persist a deliberate choice across future sessions, run one of:

```sh
pi openai --set-context=standard  # each model's default (272K or 500K)
pi openai --set-context=max       # each model's max (872K)
```

This offline command saves and exits without starting Pi. It replaces the
`contextWindow` values for every subscription model under `openai` in the
selected profile's `models.json`, including any earlier
per-model context choices, while preserving other override fields and models. A later
setup/update or launch fills only missing overrides, so it does not undo a saved
choice. The choice is saved in the profile's `pi-shared-openai-context.json`, so
models added later follow it (without one, they get their max).
Symlinked model files are refused; gateway providers in the same `models.json` are preserved. Existing Pi sessions
must restart to read the change; a larger configured window does not itself
consume tokens or guarantee provider entitlement.

The `openai-codex` connection is retired. If the saved default blocks startup:

1. In your terminal run `pi --provider openai` to bypass that default.
2. Inside Pi, type `/login openai` and choose **Sign in with ChatGPT** before sending a prompt.
3. Use `/model` to save an `openai` default with Ctrl+S. Once verified, you
   can use `/logout` and select the **legacy** connection to remove it.

Shell login and logout (`pi auth login` and `pi auth logout`) require Pi 1.5.1
or later. The interactive steps above also work on older installs with Pi 1.5.0.

The `pi openai` shortcut selects the **ChatGPT subscription** preset,
not OpenAI API-key billing. It uses that profile's `/model`-saved OpenAI default;
without one, it uses stock Pi's built-in default for the provider (read from the
installed Pi package; if that cannot be read it stops and asks for
`pi openai --model <id>`, then Ctrl+S in `/model`). The same default fills in any launch that passes
`--provider` without `--model`, which stock Pi would reject. Named subscription models
in the profile's `models-store.json` (`openai-codex`) also get standardized family and
versioned shortcuts (`pi astra` for the newest `gpt-*-astra`, `pi astra62`, `pi sol`,
`pi luna`, `pi terra`, etc.) using the same ChatGPT-plan auth rules and `--default` support.
Switching models without saving the default (Ctrl+S in `/model`) affects only the current session.
The launcher config now stores no model for this route (`"model": null`); an older
pi-shared module rejects that, so after a rollback run `pi-shared setup` to regenerate it.

`pi anthropic` selects Pi's native Anthropic provider. In Pi run `/login anthropic` and select Claude Pro/Max OAuth;
Pi stores and refreshes its own credential. **This is not the same billing as
Codex:** Pi's provider documentation says third-party Claude Pro/Max usage draws
from [extra usage](https://claude.ai/settings/usage) billed per token, not plan
limits. No login or charge is triggered by setup. Alternatively use `/login
anthropic` to store an API key, or set `ANTHROPIC_API_KEY`; Pi's saved auth
credential takes priority over the environment. The launcher does not create
or switch credentials. `pi anthropic` follows that profile's `/model`-saved
Anthropic default (fallback: `claude-sonnet-4-6`). Direct launchers are opt-in; `PI_SHARED_DIRECT_LAUNCHERS=0` omits
both shortcuts, and an existing opt-out is preserved on reruns. `pi models`
lists configured shortcuts, not every native Pi model. A preset label appears even
before authentication; the `/model` picker only shows models with available
credentials. The shared [Anthropic schema hook](../extensions/anthropic-schema/index.ts)
removes validation constraints unsupported by Anthropic from outgoing tool definitions
and disables strict sampling on affected tools to stay below Anthropic's nullable
union limit. For strict-converted tools it unwraps generated nullable optional
fields in the outbound schema; an originally required nullable field can look
identical and become optional to the provider. Pi still validates actual tool
arguments against their original local schemas, so missing required fields fail
rather than execute. Conversely, an optional nullable type-array can remain
provider-required; the wire transform cannot reconstruct every original
optional/required distinction from Pi's strict-converted payload.
If OAuth requests report `claude_code_version_too_old`, update the managed Pi
runtime through an approved package release. Updating the separate Claude CLI
or editing the installed Homebrew runtime does not update Pi.

## Isolation contract

- The launcher records `--direct-only` generation policy. It reads no gateway
  alias catalog, probes no gateway, and creates no gateway profile or generated
  gateway `models.json`. The installer and launcher may add only missing Codex
  context overrides to the native profile's `models.json`, preserving user-defined model
  entries and override values. Symlinked or gateway-generated native catalogs
  are never modified; auth remains Pi-owned.
  The packaged launcher uses the native profile saved by setup, including a custom
  `PI_SHARED_AGENT_DIR`; an explicit `PI_CODING_AGENT_DIR` still takes precedence.
- `pi models`, launcher checks, and launcher refresh run offline. Direct launches
  do not depend on a gateway service. They still require valid native provider
  credentials and network access when applicable.
- Direct access and gateway access coexist in the unified `~/.pi/agent` profile
  (`models.json` uses per-provider ownership: gateway updates replace only the
  gateway provider, while ChatGPT context overrides update only `openai`).
  An explicit gateway-enabled setup can upgrade a generated direct-only launcher,
  retaining native provider settings, credentials, the default profile, and the
  subscription-shortcut preference; adding gateway routes does not change the saved default.
- Installer integrations authorize this additive transition with
  `pi-shared-install --enable-gateway` (or `PI_SHARED_ENABLE_GATEWAY=1`) and
  `PI_SHARED_DIRECT_ONLY=0`. Prefer the CLI flag so older installers fail closed
  instead of ignoring an unfamiliar environment variable. Ordinary refreshes
  do not change connection policy. Symlinked or malformed `models.json` files are
  refused before installer writes; existing valid native providers are preserved
  when merging gateway models.
  Remote-gateway integrations should bootstrap with an absent alias-catalog
  path, then run `pi-gateway connect`, rather than adopt stale local aliases.
- Existing gateway/legacy launcher configurations are refused, not overwritten.
  Setup does not stop or uninstall any already-running service. Do not remove a
  receipt to force a migration; reconcile the old installation first.
- Updates retain the direct-only selection and native settings. Status validates
  configuration; it is not a provider authentication or inference test.

Existing Cloud/Local/Both gateway modes and Existing gateway connections retain
previous behavior. Databricks routing, OAuth management, workspace pools and
remote services are unchanged.
