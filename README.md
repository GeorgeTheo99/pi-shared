# pi-shared

A shared [Pi](https://pi.dev) coding-agent environment: model shortcuts, agent
workflows, development tools, and optional browser/search integrations.
**This README describes shipped capabilities, their prerequisites, and their limits.**
A bundled wrapper is not an installed service; configured credentials are not proof
that a provider works. Skills guide the agent—they are not standalone services.

[Install](#install-on-macos) · [Models](#models-and-connections) ·
[Search and MCP](#search-and-mcp) · [Browser](#browser-and-app-testing) ·
[Agent workflows](#agent-workflows) · [Development tools](#development-tools) ·
[Knowledge and artifacts](#knowledge-and-artifacts) · [Maintenance](#maintenance)

## Install on macOS

Review the [Homebrew formula and trust guidance](https://github.com/GeorgeTheo99/homebrew-tap)
first. Formula trust persists for future revisions; on older Homebrew versions
without `brew trust`, omit that command.

```bash
brew trust --formula georgetheo99/tap/pi-shared
brew install georgetheo99/tap/pi-shared
pi-shared setup            # Choose features, review, then approve
pi
```

Homebrew installs the CLI and a pinned stock Pi runtime. Setup installs selected
shared resources/services; it never downloads LLM weights or tests inference.
The checklist starts with native providers and, on supported Macs, Freeflow.
Web search and scheduled jobs are optional. Profiles default to
`"tuiMode": "regular"` so the plan, questions and editor scroll with the
transcript; an explicit `tuiMode` such as `"fullscreen"` is preserved.

The feature manager requires **Homebrew package 0.1.85 and updated shared
modules**. On older installations, run `pi-shared update` and check
`pi-shared setup --help`. Resolve any other installation owning `pi` deliberately;
do not blindly use `brew link --overwrite`.

### Guided setup and saved choices

Run `pi-shared` to update, **Manage features**, configure model connections or
check the installation. On a fresh Mac, `pi-shared setup` opens a checklist:
Space toggles, Enter continues, Esc cancels. On an existing install, it opens
Manage features instead of repeating setup.

**Adding Freeflow to an existing Mac?** Run `pi-shared features freeflow` or
`/setup freeflow` in Pi. Review the app and controller change, grant Freeflow
Accessibility, Screen Recording and Input Monitoring in macOS, then restart Pi
and use `pi-shared freeflow check`. Peekaboo stays installed but is disabled.

`pi-shared setup --guided` opens the advanced questionnaire. Explicit setup
flags still take precedence over saved choices and defaults. Scripts use
`--yes` to approve. `pi-shared setup --plan` never opens menus or applies changes.
[Full setup guide](https://github.com/GeorgeTheo99/pi-setup/blob/main/docs/homebrew.md).

### In-Pi capability setup

`/setup` shares the feature inventory and new markers. It also offers
search/research, public and private-app browsers,
MCP, PowerPoint/document prerequisites, Apple development,
a private knowledge base, models/connections, diagnostics, and Peekaboo. Each entry
also has a direct subcommand, such as `/setup search` or `/setup diagnostics`.

The hub previews evidence and changes first. Private KB metadata
creation requires exact-plan approval and never overwrites existing files. Broad
service/package installs and indexing use explicit **terminal handoffs** to their
existing owners; slash-command handoffs are prepared but never auto-submitted.
Requires the `pi-setup` capability backend in **Homebrew 0.1.22+**; an older CLI receives an upgrade
instruction, not an automatic update. Configured is not tested/ready, and no model,
browser, or desktop actions run as checks. [Flows and boundaries](extensions/setup/README.md).

### Linux and Omnigent sandboxes

The Homebrew/`pi-shared setup` flow is macOS-only. On Linux, install from source with
`./install.sh --no-catalog` ([source-only setup](docs/reference.md#source-only-setup-on-another-machine)).
Omnigent runs each Pi session with a per-session `PI_CODING_AGENT_DIR` that it
seeds from `~/.pi/agent/settings.json` **when the session starts**, so install
into `~/.pi/agent`, then start a new Omnigent Pi session (`/reload` in a running
one does not pick it up). [Details and fallback](docs/reference.md#linux-and-omnigent-sandboxes).

## Models and connections

### Native providers and subscriptions

`pi-shared setup --with direct` uses Pi's own provider authentication and model
selection, without requiring a gateway or oMLX.

**If `pi` or `pi astra` stops at sign-in**, run `pi --provider openai` in your
terminal to bypass the saved default. Inside Pi, type `/login openai`, choose
**Sign in with ChatGPT**, then retry your original command.

The `openai-codex` connection is retired. The optional `pi openai` preset uses
your ChatGPT plan, never a stored API key. It follows the OpenAI default saved
in `/model` or stock Pi's default when none is saved. The optional `pi anthropic` and
`pi-anthropic` presets use Pi's native Anthropic provider: sign in with
`/login anthropic` to use OAuth, or use an Anthropic API key. Unlike ChatGPT,
Pi's Claude Pro/Max OAuth usage is billed as **extra usage per token**, not
against plan limits. Subagents therefore run Claude models through
[pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) (Claude
Code on the plan) whenever a profile loads it, running the requested model
only when none does, and `/panel` prefers it. On setup/update and on each `pi` launch,
pi-shared adds missing ChatGPT subscription context overrides only to `openai`
for the subscription models in Pi's own catalog, including
models Pi adds later: each gets its max context (the `max_context_window` the Sign in
with ChatGPT model list reports, read from the Codex CLI's cache when present, else
872K). `openai` inherits an existing `openai-codex` choice, and existing overrides are
untouched. These overrides apply to the whole `openai` provider, so an OpenAI API
key used on the same profile shares them.
`pi openai --set-context=standard|max` explicitly saves each subscription model's
default or max context in the selected profile, for future sessions only; it replaces
those existing context values but leaves other models alone, and models added later
follow the saved choice.
The preset label is shown before authentication, but Claude appears in `/model`
only after Anthropic credentials are available. The [Anthropic tool-schema
compatibility hook](extensions/anthropic-schema/index.ts) removes unsupported
validation constraints from outbound tool definitions and disables strict sampling
for affected tools to avoid Anthropic's union limit; Pi retains local validation.
Login remains required. [Direct-provider contract](docs/direct-providers.md).

### Local gateway and local models

`--with model-gateway` adds a local gateway; provider onboarding and routes are
configured separately. `--with omlx` also selects that gateway, with explicit
`--omlx existing`, `install`, or `guide` handling. A fresh oMLX install requires
Apple Silicon/macOS 15+; selecting it does not download model weights.
[Component prerequisites](https://github.com/GeorgeTheo99/pi-setup/blob/main/docs/homebrew.md).

### Existing remote gateway

`pi-shared setup --gateway-url https://server.example/model-gateway` connects to
an already-running compatible gateway without installing one locally. Setup needs
a private client-key file and performs catalog discovery, not inference. Network
access, TLS/Tailscale, server credentials, and server maintenance remain separate.
`pi` re-reads the remote catalog in the background at most every 15 minutes, so
new gateway models appear from the next launch.
[Remote-gateway contract and catalog refresh](docs/existing-gateway.md).

### Combining model access

Repeat `--with` to add compatible access while keeping saved choices: direct
providers can coexist with either gateway type, but local and external gateways
cannot coexist in this setup. Legacy `--mode direct|cloud|local|both|later|existing-gateway`
shortcuts remain available; `both` means cloud plus local gateway use, not
native plus gateway. Changing a mode is not an uninstall/migration command.

### Model shortcuts and defaults

```bash
pi models                 # Configured aliases, grouped offline
pi models --cloud         # Gateway aliases classified as cloud-hosted
pi models --verbose       # Full route IDs and profiles
pi models --json          # Machine-readable alias listing
pi models --explain astra # Why this tier and version?
pi astra exp              # Experimental Persistent mode (GPT-6.3 Astra, ChatGPT only)
pi astra --api            # Explicit gateway API route, when configured
pi agy carbon             # Google subscription via Antigravity
pi carbon                 # Configured API route
pi <model-alias>           # Launch a listed route
pi <model-alias> --default # Save a default and exit
pi                        # Start with your saved choice
```

`pi models` lists configured shortcuts, **not every native Pi model**, and does
not check authentication or availability. Local hosting can be on another machine;
unknown gateway hosting is labeled unknown. `pi list` still lists packages;
`pi -- <text>` bypasses shortcut interpretation. Native presets can be explicitly
disabled. [Launcher reference](docs/reference.md).

## Search and MCP

### Built-in web search and page retrieval

`web_search` finds results; `web_fetch` retrieves bounded page text. They call a
search broker directly, not the generic MCP adapter. Setup can install local
Brave-backed search (`--search local`, with a private Brave API-key file), connect
an existing endpoint, or skip provisioning. Skipping does not stop existing services.
[Search configuration and credentials](extensions/websearch/README.md).

### Bring your own search backend

```bash
pi-shared setup --search existing \
  --search-url https://search.example/mcp --plan
```

An arbitrary search MCP is **not** a drop-in replacement: the endpoint must expose
`web_search(query, num_results)` and `web_fetch(url, max_chars)` with compatible
HTTP JSON-RPC responses. The native client expects JSON responses, not a general
stdio/session/SSE transport. `deep_research` also requires a JSON search payload
with a `results` array containing usable URLs; title/snippet fields improve evidence.
Different contracts need a compatibility bridge. For bearer authentication, add
`--search-key-file` pointing to a private `0600` file; use HTTPS or loopback HTTP.
[Exact client contract](extensions/websearch/README.md).

### General MCP servers

Use **Pi's official MCP support** (Pi 0.99+) for stdio/HTTP servers, independently
of built-in search. Configure `<agent-dir>/mcp.json` (normally
`~/.pi/agent/mcp.json`) or trusted project `.pi/mcp.json`; use `pi mcp add`,
`pi mcp list`, and `/mcp` to manage servers. No adapter package is needed.
Server executables, credentials and OS permissions are still required.

Existing `pi-mcp-adapter` installations are not silently removed. Migration must
translate tool restrictions and timeouts, disclose lifecycle differences, and
verify services before retiring the adapter. Keep the old config for rollback;
its `~/.config/mcp/mcp.json` is not Pi's native config. See the
[official MCP migration guide](docs/native-mcp.md).

### MCP discovery versus search routing

`/mcp` manages official MCP servers (or the legacy adapter when still installed).
`dev_doctor` reports source-checked official MCP tool registration, optional
legacy adapter metadata, and browser/search wrappers without connecting. Registration
is not connection health; use `/mcp` for the native connection state. Adding a search
server to MCP does **not** replace `web_search`, `web_fetch`, or `deep_research`.
Do not duplicate wrapper broker registrations just to make them appear in `/mcp`.
[Connection boundaries](docs/reference.md#mcp-discovery).

### Multi-source research

`deep_research` and `/research` collect ranked search results, fetched passages,
and diagnostics for the agent to synthesize. They require the same compatible
search broker and use bounded source/fetch budgets, with at most one gap-driven
follow-up round. Evidence is saved locally; completion does not mean exhaustive
coverage or independently verified conclusions.
[Research modes and limits](extensions/deep-research/README.md).

## Browser and app testing

### Public web browsing

`browser_fetch` renders one public page; `browser_inspect` operates short-lived
public browser sessions. They require a separately installed browser-worker
service, credentials, and browser runtime (inactive without warnings when unconfigured).
The worker enforces public-network access: these tools are not for localhost,
private apps, or bypassing site access controls.
[Public-browser setup](extensions/pi-browser-capture/README.md).

### Persistent private-app testing

The `app_inspect` tool (actions such as `open`, `click`, `type`, `screenshot`,
`console`/`network`, and `request`) targets configured local/private apps. It uses an
in-process browser with persistent app state, separate from browser-worker;
configure the app base URL/allowed hosts and install browser dependencies.
It is **not** an isolated fresh test.
[App-testing configuration](extensions/pi-browser-capture/README.md).

### Isolated app tests

`app_test` creates fresh desktop/mobile contexts for explicit steps, assertions,
accessibility snapshots, and opt-in traces. It stops at the first failure and
keeps its contexts separate from persistent `app_inspect` authentication. Requires the
local browser runtime. Evidence is deleted on normal close, expiry, or session
cleanup; crashes can leave private artifacts.
[Isolation and artifact limits](extensions/pi-browser-capture/README.md).

### Native Apple app diagnostics

`/apple-detect`, `/apple-simulators`, `/apple-build`, `/apple-run`, `/apple-test`,
`/apple-screenshot`, and `/apple-logs` support local Xcode app workflows.
They require macOS/full Xcode and appropriate targets/simulators; macOS capture
may require OS permission. These are commands, not model-callable UI-tapping tools
or a TestFlight uploader. [Apple app commands](extensions/apple-app-test/README.md).

### Native Mac computer use (opt-in)

[Peekaboo](docs/peekaboo.md) is the opinionated choice for native macOS desktop
interaction. Use its server through Pi's official MCP support (or the retained
adapter during migration); no separate computer-use skill is needed. [`/setup peekaboo`](extensions/setup/README.md)
previews a plan, asks once, then downloads, verifies and installs Peekaboo.app
(and the pinned CLI when none is found), launches the app and configures MCP. It also offers
a separate CLI and permission check. Direct CLI ownership and custom routes stay
under Advanced; recognized existing routes are preserved. Download-and-install
needs Homebrew **0.1.38+** (route-aware setup alone needs 0.1.23+).
MCP connection and desktop interaction remain separate checks. The wizard does not run
desktop actions or automatically grant macOS permissions. `/setup` opens the
full optional-capability menu; `/setup peekaboo` selects this flow directly.
[Setup](docs/peekaboo-setup.md) covers compatible pinned
releases, macOS permissions, the full tool catalog in direct and desktop-Bridge modes, foreground-capable operation,
and read-only verification. Tool availability is not blanket action authorization;
the integration is not a sandbox or cross-session desktop lock. Screenshots and UI text
returned to cloud models may also remain in Pi transcripts.

For native macOS desktop control and optional delegated multi-step UI tasks,
**Freeflow** (`Freeflow.app`, `com.gtlabs.freeflow`, `GeorgeTheo99/freeflow`)
ships as a menu-bar resident with an always-on same-UID localhost socket (no
pairing key required), account-free direct MCP tools, and an embedded lazy stdio
MCP server (`/Applications/Freeflow.app/Contents/MacOS/freeflow mcp`,
`exposure: "codemode"`). Fresh macOS `pi-shared setup` enables Freeflow by
default (`--no-freeflow` to skip) and manages its updates through
`pi-shared update` via `~/Library/Application Support/Freeflow/management.json`
(existing Peekaboo setups are preserved; switch anytime with
`pi-shared desktop use freeflow|peekaboo|none` or `/setup freeflow`). Never run
Freeflow and Peekaboo concurrently. See [Freeflow integration](docs/freeflow.md).

## Agent workflows

### Structured questions

`ask_user` offers choices or custom input in interactive UI sessions, and shows
any commands or steps the user has to perform alongside the question. Questions
wait indefinitely. Dismissing one stops the agent loop without assuming an answer.
It is not a headless approval mechanism.
[Question tool](extensions/ask-user/README.md).

### Compact activity view

Interactive Pi sessions collapse tool calls out of the chat transcript by
default so previous user and assistant messages stay visible without live
scroll/redraw jitter. A rolling tail of recent tool calls and live subagents
render in a single widget above the editor, with a collapsible summary
entry appended when a run finishes (`Ctrl+O` expands every tool card in full).
Use `/activity` to switch between `compact` and `verbose` inline tool cards (or
set `PI_ACTIVITY_VIEW=verbose`), and `/thinking-view` to condense thinking blocks
into 1-line headlines. Yields to Antigravity chat when that provider is
active. A separate indicator above the editor stays visible between turns:
**Monitoring** means automatic follow-up is armed, **Background** means it
isn't, **Waiting** marks a blocking wait, and **Attention** flags a question
or recent failure. [Activity-view behavior](extensions/activity-view/README.md).

### Narrow-terminal footer

Pi's footer cuts the model name when the token stats leave no room for it, so a
phone-width terminal can show a single letter. pi-shared's footer moves the model
to its own line instead and otherwise matches Pi's footer.
[Footer behavior](extensions/footer/README.md).

### Auth recovery hints

When a settled model turn fails with an expired token, 401 authentication
rejection, or missing credential, pi-shared displays a path-specific
re-authentication command (`/login openai`, `pi claude setup`, `agy login`,
`model-gateway chatgpt login`, or `model-gateway admin`) below the error without
adding noise to the conversation history.
[Covered paths](extensions/auth-hints/README.md).

### Execution checklists

`update_steps` maintains a flat ordered checklist (up to 12 steps) above the
editor for multi-step tasks without numeric IDs or dependency graphs. If an
interactive top-level turn settles with steps still `pending` or `in_progress`,
one closeout follow-up asks the agent to execute remaining work (or record an
explicit hard-boundary `skipped` note); completed checklists clear automatically
on the next prompt, and the widget yields to Antigravity chat when active.
[Checklist and closeout contract](extensions/steps/README.md).

### Long-running goals

`/goal` or `start_goal` persists an objective and queues continuation turns until
completion, interruption, a blocker, or the turn budget. `update_goal` records
progress; pause/resume controls remain available. This needs a running Pi session
and usable model access—not a reboot-resilient background daemon.
[Goal implementation and commands](extensions/goal/index.ts).

### Subagents and worktree isolation

The `subagent_*` tools run separate Pi contexts, singly, in parallel, in chains,
or with bounded clarification exchanges. Child models need working credentials;
project agents/alternate profiles have trust gates. Worktree mode starts from
committed Git state, retains its checkout, and never auto-merges. Context/process
isolation is not a security sandbox.
[Delegation contract](extensions/spawn-subagent/README.md).

### Bundled specialist roles

Seven [agent definitions](extensions/spawn-subagent/agents/) ship with delegation:
`scout`, `planner`, `worker`, `reviewer`, `panelist`, `skill-runner`, and `antigravity`.
They provide different task instructions, not independent permissions, guaranteed
expertise, or a bundled catalog of organization-specific data integrations.

`antigravity` (or any role with model `antigravity` or `antigravity/<agy slug>`)
hands the task to Google's own Antigravity CLI (`agy`) on the user's Antigravity
plan: agy runs headless with its own sign-in, tools and agent loop, and Pi only
sends the task and reads the answer. Antigravity's terms permit calling the
unmodified harness as a subagent this way; they forbid using its login or using
it as the model behind Pi's own loop, which this never does. Install `agy` and
sign in once by running it; `/panel` then lists its models too. See
[Antigravity subagents](extensions/spawn-subagent/README.md#antigravity-subagents)
and [Antigravity chat](extensions/antigravity-chat/README.md) for interactive
chat via `agy acp` (with `/agy-mode`, a synced Antigravity plugin via
`bin/pi-agy-sync` for shared preferences, skills, and the
[pi-shared MCP server](tools/pi-shared-mcp/README.md), plus per-session project
memory, peer messaging, `ask_pi_model`, and repo `.pi/mcp.json` forwarding).

### Alternate-model opinions

`/panel` requests an alternate-model opinion or comparison. `panel_models` and
`panel_select` discover/select candidates; the [panel skill](skills/panel/SKILL.md)
uses subagents to obtain opinions. It needs usable alternate-model authentication;
vision-required selection excludes text-only models. Selection alone does not
call or health-check a provider. [Panel tools](extensions/panel/README.md).

### Peer-session coordination

`peer_sessions`, `peer_send`, and receipt tools coordinate live sessions on the
same machine. Ordinary notifications wait for idle. Use `priority: true` for a
time-sensitive handoff at the next turn boundary without waking the peer. Use
`requestResponse: true` for one answer. Requests and linked replies reach compatible
sessions after the current tool step or in an automatic turn when idle. They never
abort work, restart closed sessions, guarantee answers, or lock shared files.
[Messaging and wake semantics](extensions/session-coordinator/README.md).

### Project memory

Each repository gets one curated, machine-local Markdown memory file (12,000
characters at most), loaded once per session as untrusted context and edited
with `memory_read`, `memory_write`, and `/memory`. Near capacity, Pi is guided
to condense notes during normal updates. `/memory restore` can recover a saved
version. No scheduled jobs are needed. There is no global or
cross-machine memory service. Do not store secrets. Opted-in pi-jobs runs use
separate job memory and optional read-only project context. Review a single file
with `bin/pi-memory-review FILE.md --json` (metadata only).
[Memory storage, scope and owner review](extensions/memory/README.md).

### Fresh-session handoff

`/self-handoff` creates a reviewable checkpoint, switches to a fresh session in the
same process, and transfers the active goal. It requires TUI and
a persisted session; the child summarizes and waits for user input before resuming.
Redaction is best effort; this is a user command, not a model tool.
[Handoff contract](extensions/self-handoff/README.md).

### File-based handoff

The [handoff](skills/handoff/SKILL.md) and
[resume-handoff](skills/resume-handoff/SKILL.md) skills write/read continuation
notes under `~/.pi/handoffs/`. They support a manually started fresh session;
resumption checks current state and asks before proceeding. They do not perform
the live goal-ownership transfer provided by `/self-handoff`.

## Development tools

### Recommended CLIs and provider scoping

pi-shared installs no third-party CLIs. The [toolchain guide](docs/toolchain.md) lists
the ones worth installing by stack (Postgres, Vercel, Neon, Stripe, Apple, Rust), and
shows how to enable provider MCP servers and skill packs per project so they do not
cost context in every session.

### Managed local commands

`command_start` launches bounded local jobs; status, logs, and cancel tools expose
separate process, readiness, and cleanup evidence. Jobs require workspace trust
and are tied to their owner, not restartable services; hard crashes can leave
descendants. A ready port is not a successful test, and cancellation is not
confirmed cleanup.
[Command-job contract](extensions/command-jobs/README.md).

### Scheduled agent jobs

With a [pi-jobs](https://github.com/GeorgeTheo99/pi-jobs) server configured, use `jobs_list`,
`jobs_create`, `jobs_update` and `jobs_run` to manage scheduled or on-demand work. Inspect
Inbox decisions with `jobs_items`, diagnose a run with `jobs_activity`, and use `jobs_sessions`
to open or resume Pi. An item handoff reserves work for Pi; a management session does not.
Manager asks once per operation in plain language. A combined run lists the affected
items and spells out checks, branch pushes and the separate release decision.

With pi-jobs 0.42.0 or later, export job definitions with `jobs_export`, preview a group
edit or import with `jobs_bulk`, then confirm the reviewed revision with `jobs_apply`.
Changed jobs require a fresh preview. Command jobs execute directly in their directory;
agent jobs normally use isolated worktrees. `jobs_ship` and configured automatic releases
can merge, push or deploy. The tools are absent inside pi-jobs runs and read-only for
subagents. [Tools, approvals and configuration](extensions/pi-jobs/README.md).

### Blocking waits

`wait_for_condition`, `wait_for_jobs`, and `wait_for_ready` block without repeated
model polling. Calls require a timeout; shell predicates must test the actual
outcome. A terminal job may have failed, and aborting a wait does not cancel its
jobs. [Wait semantics](extensions/wait-for/README.md).

### Completion wake-ups

Background subagents (default `notifyOnComplete:true`) and
`command_start({notify_on_complete:true})` commands let the session stay
interactive: the agent can end its turn, you keep chatting, and the owner session
gets one automatic follow-up turn when the job finishes or asks a question. Jobs
already seen through `wait_for_jobs` or a status tool are skipped, an interrupted
run is never resumed (pending updates join your next prompt), and print-mode runs
and delegated children never wake. Jobs still end with their owner session; this
is not a scheduler.
[Wake behavior](extensions/wait-for/README.md#completion-wake-ups).

### Environment diagnostics

`dev_doctor` and `pi-doctor` inspect configuration statically by default. Optional
probes resolve dependencies, import trusted extensions, or inspect browser tool
inventory. They do not repair the environment; imports/inventory are not proof
that models or browser actions work. [Diagnostic boundaries](extensions/dev-doctor/README.md).

### Structured results for codemode

Installers enable `+codemode` on detected Pi 0.99+; opt out with `"defaultTools": ["-codemode"]` (older/unknown runtimes and explicit codemode choices are preserved).

Job/status, wait, lookup and check tools expose selected versioned structured
results on Pi 0.99+, while retaining their existing text and input contracts.
Scripts can inspect fields without parsing prose. Check envelope status **and**
domain outcomes: a successfully inspected job can have failed, and a completed
wait is not a passing test. Official MCP returns its own `CallToolResult` envelope,
not this format. [Covered tools, examples and limits](docs/structured-results.md).

### Tool-result summaries and exact recall

Oversized results are deterministically shortened in later model context (zero
extra LLM calls) while originals remain in session history. `/tool-summary`
controls the policy; `tool_result_recall` retrieves bounded exact slices from
the active branch. Recall cannot recover content the original tool already
truncated. [Summary, image-aging, and recall policy](extensions/tool-summary/README.md).

### Secret redaction in tool results

Every tool result is scanned before Pi stores it or sends it to the model. Exact
values from local secret stores (`~/.config/<tool>/secrets/`, plus
`PI_SECRET_DIRS`) and well-known token formats are replaced with
`[REDACTED …]`. Images and on-disk overflow files are not redacted.
[What is matched and its limits](extensions/secret-guard/README.md).

## Knowledge and artifacts

### Software-engineering knowledge base

`kb_search`, `kb_read`, and `kb_sources` provide lexical reference search and
physical-PDF-page citations. Only the catalog/editorial cards ship—not book PDFs
or extracted text. An optional private corpus lives at
`~/.pi/knowledge/software-engineering` (or `PI_SOFTWARE_KB_ROOT`); ingestion needs
Python/Poppler, with optional macOS OCR. Indexing does not verify edition or
completeness. [KB storage and ingestion](knowledge/software-engineering/README.md)
· [KB tools](extensions/software-kb/index.ts).

### Frontend design and website copy

[frontend-design](skills/frontend-design/SKILL.md) guides distinctive interface
implementation; [impeccable](skills/impeccable/SKILL.md) covers design critique,
accessibility, layout, motion, and polish;
[consumer-first-webdesign](skills/consumer-first-webdesign/SKILL.md) shapes
consumer product landing pages around editorial restraint, real-world device
photography, and outcome-first storytelling. They are agent instructions and
references, not a running frontend builder; implementation and visual checks
still need the target app's tools.

[website-copy](skills/website-copy/SKILL.md) covers the words on a marketing page:
positioning, headline and lede options with a recommendation, editing passes, and an
AI-phrasing blacklist. It reads the same `PRODUCT.md` / `DESIGN.md` context, keeps
every surface that repeats a line (heading, title, description, social image) in
sync, and is adapted from the MIT-licensed
[marketingskills](skills/website-copy/third_party/marketingskills/NOTICE.md) library.
Unsupported claims are flagged instead of written.

### PowerPoint creation and previews

The [powerpoint skill](skills/powerpoint/SKILL.md) guides `.pptx`/`.potx` creation,
inspection, and editing, with layout/text/font helpers and mandatory rendered-slide
PNG verification via LibreOffice (`soffice --headless --convert-to pdf`) and Poppler
(`pdftoppm -png`). Install those system tools separately; preview rendering is not
guaranteed identical to Microsoft PowerPoint.

### iOS screenshots, TestFlight and Mac distribution

[ios-screenshots](skills/ios-screenshots/SKILL.md) captures per-screen simulator
images using app launch-argument routing; it needs full Xcode and suitable app
support. [ios-testflight](skills/ios-testflight/SKILL.md) guides signed builds and
uploads; it additionally needs Apple signing/App Store Connect credentials and
explicit approval for external publication. [apple-release](skills/apple-release/SKILL.md)
is the "get this ready to share" entry point: it detects the project type, routes iOS
to ios-testflight, and signs, notarizes, staples and verifies macOS apps (.zip/.dmg)
and installer packages from unattended Pi sessions through a dedicated signing
keychain. It needs Developer ID certificates, which a one-time Terminal setup copies
from the login keychain. None of these skills provisions Apple accounts or certificates.

### Custom resources

Shared skills and safety rules live here. Keep personal preferences in your
profile, project instructions in the project's `AGENTS.md`, and private resources
in explicitly installed packages. [Profile repair](docs/reference.md#omlxcloud-profile-repair)
accepts additional trusted directories via `PI_OMLX_PACKAGE_DIRS`; it no longer
loads packages just because they are next to this repository. `prompts/` and `themes/` are currently empty
extension points, **not bundled prompt/theme collections**. Core Pi supplies its
own functionality independently. [Resource and source-install reference](docs/reference.md).

## Maintenance

### Managed updates

`pi-shared update --plan` previews saved selections; `pi-shared update` applies
them. After verification, an interactive terminal offers newly available
features such as Freeflow. Review the change, snooze it for a week, or dismiss it
without losing access through Manage features. Pipes, CI and
`pi-shared update --no-suggestions` never prompt. Add `--verbose` for logs.
Bare `pi update` delegates to that updater on supported Homebrew installs;
explicit Pi update options retain their stock routing. The runtime follows the
published package pin, not npm latest. `--modules-only` skips the CLI/runtime
upgrade. Changes can restart selected services and are not rolled back as a unit.
[Update contract](https://github.com/GeorgeTheo99/pi-setup/blob/main/docs/updates.md).

### Status and reload

`pi-shared status` checks selected components, including trusted extension imports
and applicable local-service probes. It is not an inference or browser-execution
test; an external gateway's client configuration is checked offline, then one
authenticated catalog read warns about a rejected key or stale catalog
(`pi-shared update` applies the current catalog instead). Run `/reload`
after resource-only changes; restart Pi after runtime/Node changes. Legacy shell
launcher migrations may also require a new shell.

### Uninstall without deleting user data

`pi-shared uninstall --plan` previews detaching managed setup; applying teardown
can stop owned services for all their clients. It retains packages, model weights,
credentials, sessions, and other user data; it does not stop an external gateway.
Unsupported ownership/service cases require separate reconciliation. Homebrew
package removal is a separate operation.
[Teardown boundaries](https://github.com/GeorgeTheo99/pi-setup/blob/main/docs/uninstall.md).

### Vanilla recovery

`pi-vanilla` launches stock Pi without shared packages, extensions, skills,
prompts, themes, or context files to help diagnose customization failures.
It uses the ChatGPT plan with stock Pi's default model for it and needs Sign in with
ChatGPT (`/login openai`); `PI_VANILLA_PROVIDER` and `PI_VANILLA_MODEL` select another
available provider/model.
It is not a credential reset or environment repair tool.
[Recovery launcher](bin/pi-vanilla).

## Ownership and documentation contract

| Component | Responsibility |
|---|---|
| **pi-shared** | Shared resources, wrappers, model catalog/launcher integration |
| [pi-setup](https://github.com/GeorgeTheo99/pi-setup) | Setup, selected services, saved configuration, updates and teardown |
| [model-gateway](https://github.com/GeorgeTheo99/model-gateway) | Routing, provider authentication and optional federation |
| [Homebrew tap](https://github.com/GeorgeTheo99/homebrew-tap) | Packaged CLI/runtime releases and pins |
| Optional browser/search services and MCP servers | Their own execution, credentials and access policies |

Develop in source checkouts/worktrees, not Homebrew kegs or installed modules.
Publish approved changes, then install through `pi-shared update`; runtime/setup
releases also need their release/pin process. Do not point production profiles
at development branches. [Advanced operations and troubleshooting](docs/reference.md).

When changing a feature, update its entry here and its detailed documentation in
the same change. Describe shipped behavior, prerequisites, side effects, and
failure boundaries; keep proposals in `docs/plans/`. `npm run test:docs` checks
local links/heading anchors and feature/resource inventory coverage—it does **not**
prove prose correct. Reviewers must check that each feature has a clear title,
useful explanation, implementation evidence, and relevant behavioral tests.

**Developing on another machine?** Push a branch and open a pull request.
GitHub runs `npm run typecheck`, `npm test`, and `python -m pytest tests` on a
hosted Mac for pull requests and manual CI runs (`.github/workflows/ci.yml`).
You don't need the maintainer's VM tooling. Locally, run
`npm ci --prefix tools/typecheck` to install the pinned type-check toolchain
before `npm run typecheck`.

The maintainer's publication checkout gates direct pushes to `main` on a
passing test result for the exact commit in a disposable macOS VM. This
is a **local** check, not a repository-wide rule. A direct push from another
checkout or a web edit skips that gate and doesn't trigger the full hosted
suite. Use a pull request instead. GitHub security checks remain independent.
Extensions import only `extensions/_shared/`, never another extension.
Real-Keychain Apple tests run locally on macOS; hosted CI skips those five checks
unless `PI_APPLE_KEYCHAIN_TESTS=1` explicitly enables them in a usable security
session. The other Apple tests and all MCP/structured-result checks still run.
