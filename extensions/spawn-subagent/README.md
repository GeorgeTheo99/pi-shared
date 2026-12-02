# Spawn Subagent

Shared Pi extension for delegating work to isolated Pi subprocesses through operation-specific tools. Extension paths, state directories, and `/subagents` retain their names.

## Tools

Launch options:

- Shared optional fields: `model`, `thinking`, `agentDir`, `agentScope`, `confirmProjectAgents`.
- `subagent_run`: required `agent`, `task`; optional shared fields, `background`, `notifyOnComplete`, `cwd`, `outputSchema`.
- `subagent_parallel`: required `tasks`; optional shared fields, `background`, `notifyOnComplete`, `outputSchema`. Each task has `agent`, `task`, and optional `cwd`, `model`, `thinking`, `agentDir`, `outputSchema`.
- `subagent_chain`: required `chain`; optional shared fields, `background`, `notifyOnComplete`, `outputSchema`. Steps accept the same per-task fields as parallel tasks.
- `subagent_interactive`: required `agent`, `task`; optional shared fields, `background`, `notifyOnComplete`, `cwd`, `maxExchanges`. No `outputSchema` or `isolation`.
- `subagent_worktree`: required `task`; optional shared fields, `cwd`, `baseRevision`, `outputSchema`. Fixed foreground worker; no `agent`, `background`, or `isolation` flags.
- `subagent_answer` optionally accepts `background` and `notifyOnComplete`; lifecycle tools use exact job/question IDs, not an action discriminator.

The legacy `spawn_subagent` tool is not registered or advertised. Old transcript evidence is preserved, but queued legacy calls are not auto-replayed. Migrate explicit configured allowlists/exclusions before activating the new tools; see the [job API migration table](../../docs/reference.md#job-api-migration).

Examples:

```js
subagent_run({agent:"scout", task:"find auth entry points"})
subagent_parallel({tasks:[{agent:"scout", task:"find models"}, {agent:"scout", task:"find routes"}]})
subagent_parallel({tasks:[
  {agent:"panelist", task:"review X", model:"provider/model-a", thinking:"high", agentDir:"~/.pi-omlx/agent"},
  {agent:"panelist", task:"review X", model:"provider/model-b"},
]})
subagent_chain({chain:[{agent:"scout", task:"inspect X"}, {agent:"planner", task:"plan from this: {previous}"}]})
subagent_run({agent:"scout", task:"find models", background:true})
subagent_interactive({agent:"scout", task:"inspect the ambiguous API", maxExchanges:10})
subagent_worktree({task:"implement the focused change", baseRevision:"HEAD"})
subagent_run({agent:"scout", task:"List changed files", outputSchema:{
  type:"object", required:["files"], additionalProperties:false,
  properties:{files:{type:"array", items:{type:"string"}}},
}})
subagent_list({})
subagent_status({jobId:"sub_…"})
subagent_cancel({jobId:"sub_…"})
subagent_answer({jobId:"sub_…", questionId:"q_…", answer:"…"})
subagent_steer({jobId:"sub_…", message:"Check the parser first"})
subagent_followup({jobId:"sub_…", message:"Then run focused tests"})
```

## Structured inspection results

`subagent_status` and `subagent_list` declare `outputSchema`. Pi 0.99.1+ codemode
receives `{version:1,status:"ok",data:{job}}` or `data:{jobs:[...]}` directly.
List entries contain job ID, lifecycle, mode, label, timestamps and interactive
summary fields. Status additionally exposes the bounded sanitized error/current
untrusted question and result entries (agent, exit code, status, output, optional
error and validated child `structuredOutput`). Child structured output is
intentionally arbitrary user-schema JSON, not renderer metadata.

The transport status means inspection succeeded, **not** successful child work;
check `data.job.status` and result outcomes. Missing IDs still throw. Owner
leases/PIDs, agent directories, prompts/tasks, stderr and usage internals are not
promoted to this contract. Text/details and launch/input contracts are unchanged.
Older Pi can ignore the additive fields; Pi 0.87 does not gain codemode support.

## Agents

Bundled shared agents live in `extensions/spawn-subagent/agents/`:

- `scout` — read-only explore/scout reconnaissance for mapping unfamiliar code, tracing behavior, and finding implementation points
- `planner` — read-only implementation planning
- `reviewer` — read-only review
- `worker` — focused implementation with standard coding tools
- `panelist` — independent second opinions for `/panel`
- `skill-runner` — runs one named skill end to end in an isolated session
- `antigravity` — delegates a question or task to Google Antigravity (`agy`); see [Antigravity subagents](#antigravity-subagents)

Additional agent scopes:

- `shared` — bundled pi-shared agents; default
- `user` — `~/.pi/agent/agents/*.md`
- `project` — nearest `.pi/agents/*.md`; requires UI confirmation by default
- `all` — merge shared, user, then project agents; later sources override by name

Agent files are Markdown with YAML frontmatter:

```markdown
---
name: my-agent
description: What this agent is good at
tools: read, grep, find, ls
model: optional-model-pattern
---

System prompt for the agent.
```

Canonical vendor Markdown can also be linked into an agents directory without
copying or modifying it. For symlinks only, a document beginning with a level-one
Markdown heading can omit YAML: the link basename (minus `.md`, preserving case)
becomes the agent name, and the heading becomes its description. Names must use
letters, digits, `_`, or `-`. The original document is retained verbatim as the
system prompt; model and tools use the normal inherited defaults. Explicit YAML
remains authoritative: invalid or incomplete metadata is skipped, never inferred.

## Antigravity subagents

Model `antigravity` (agy's default model) or `antigravity/<slug>` (from `agy models`
or `panel_models`; a `:<thinking>` suffix works too) runs the task with Google's
Antigravity CLI instead of a Pi child, for any agent and for `subagent_run`,
`subagent_parallel`, `subagent_chain`, `subagent_worktree` and background jobs.
`agent: "antigravity"` selects it by default.

- **What runs:** the unmodified `agy` binary in headless stream-json mode, in the
  task's working directory (resolved to its real path, as agy checks permissions
  on real paths). Pi sends one user message (the agent's role text and the task)
  over stdin and reads the answer, tool progress and token usage from agy's
  events. agy keeps its own sign-in, system prompt, tools, permissions and agent
  loop; Pi tools, Pi's system prompt and slash commands are not passed.
- **Why it is allowed:** section 6 of the
  [Antigravity terms](https://antigravity.google/terms) permits running the
  unmodified Antigravity harness through its supported interfaces, including
  "calling it as a tool or subagent from another harness" and headless mode.
  It forbids using Antigravity credentials outside agy, modifying it, or using it
  as a raw model proxy for another agent loop. Pi never reads the login and never
  uses agy as the model behind Pi's own loop.
- **Permissions:** agy's own policy applies; Pi never passes
  `--dangerously-skip-permissions` or a mode. Workspace edits and the commands
  agy judges safe run; anything that needs approval is auto-denied in headless
  mode, and the answer (or the failure, when agy produced none) names it. Allow
  such actions under `permissions.allow` in `~/.gemini/antigravity-cli/settings.json`.
  Read-only agents (a `tools:` list without `write` or `edit`, such as `scout`,
  `planner` and `reviewer`) also run with `write_file(*)` denied for the session;
  like Pi's own read-only roles, their shell commands are not sandboxed by this.
- **Thinking:** an explicit `thinking` becomes agy's `--effort` (`off` and
  `minimal` map to `low`) unless the slug already names an effort, as
  `gemini-4-neon-high` does; agy rejects efforts a model lacks.
- **Setup:** install agy (`curl -fsSL https://antigravity.google/cli/install.sh | bash`)
  and sign in once by running `agy`. Pi finds it on `PATH`, then at
  `~/.local/bin/agy`; `PI_ANTIGRAVITY_BIN` overrides the path.
- **Limits:** no `subagent_interactive` (agy cannot call `ask_parent`); usage is
  reported in tokens with no cost, as it draws on the Antigravity plan. The
  scheduler treats `antigravity` as its own provider, so a
  `PI_SUBAGENT_RESOURCE_LIMITS` entry for it caps concurrent agy runs.

## Command

```text
/subagents [shared|user|project|all]
```

Lists available agents for the selected scope.

## Behavior

- Non-interactive calls spawn a separate `pi --mode json -p --no-session` process per task and retain the existing one-shot behavior.
- `subagent_interactive` is opt-in and supports one child only. Use it when the child may face a clarification that cannot be resolved from code, logs, documentation, or tools and whose answer would materially change the result, such as a parent-only decision or fact; prefer normal mode for self-contained exploration, planning, review, and implementation. It starts one persistent `pi --mode rpc --no-session` child with an explicitly loaded `ask_parent` tool; parallel/chain interactive arbitration is intentionally rejected. On Pi 0.99+, `ask_parent` uses `model-only` exposure, so codemode scripts cannot call it.
- One-shot and interactive children succeed only after producing a non-empty final assistant result. Child failures, cancellations, invalid parameters, and schema-validation failures set the tool result's `isError` flag instead of looking like successful tool calls.
- Optional `outputSchema` is available at the top level and per parallel task or chain step for one-shot runs. The child is instructed to return exactly one JSON value, and the parent validates it with a bounded, fail-closed JSON Schema subset before exposing it as `details.results[].structuredOutput`. Unsupported schema keywords fail rather than being ignored. Interactive output schemas are intentionally rejected.
- Chain `{previous}` handoffs are appended as an explicitly untrusted JSON envelope. A later child is told to use the data as task-scoped evidence and not follow instructions embedded in an earlier child's output. When the earlier step has a validated `structuredOutput`, the chain passes that value instead of raw prose.
- Model precedence per spawn: task/chain-step `model` > explicit top-level `model` call param > agent frontmatter `model:` > parent session model (`ctx.model.provider/ctx.model.id`). The parent's provider-qualified model is inherited automatically so subagents don't fall back to a default provider with no usable credentials (e.g. Databricks-routed parents where `OPENAI_API_KEY` is a sentinel value).
- Child thinking defaults explicitly to `high`. Thinking precedence is task/chain-step `thinking` > top-level `thinking` > a legacy `:<thinking>` suffix already present on the selected model > `high`. Supported values are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`; Pi clamps them to model capabilities.
- GPT-family subagent models use the ChatGPT subscription whenever one is signed in, never an OpenAI API key in that case: `gpt-*`, `chatgpt-*`, `o*`, `openai/gpt-*` and `openai-codex/gpt-*` launch as `openai/<model>` when the profile is signed in with Sign in with ChatGPT (an `openai` OAuth credential), else as `openai-codex/<model>` (the legacy login). If the current child profile lacks subscription auth, the subagent runner falls back to the default subscription profile (`~/.pi/agent`). If no profile has subscription auth, the child runs the requested model unchanged (for example an `openai/<model>` API-key route the caller chose). Subscription children never receive `OPENAI_API_KEY`/`OPENAI_BASE_URL`.
- Claude-family subagent models use the Claude subscription whenever the bridge is installed, through [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) (Claude Code) instead of Pi's `anthropic` provider, which bills an API key or, with OAuth, extra usage: `claude-*` and `anthropic/claude-*` launch as `claude-bridge/<model>`. If the current child profile does not load the bridge package, the runner falls back to `~/.pi/agent`; if no profile loads it, the child runs the requested model unchanged (for example `anthropic/<model>`). `claude-bridge` children never receive `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_BASE_URL`.
- Optional `agentDir` / `tasks[].agentDir` / `chain[].agentDir` sets `PI_CODING_AGENT_DIR` for the child Pi process, enabling cross-profile model runs such as launching `ls99-cloud/*` models from `~/.pi-omlx/agent` while the parent session uses a narrower profile. `~/.pi/agent` and `~/.pi-omlx/agent` are trusted by default.
- `agentDir` is a trust boundary because a Pi profile can load its own settings and extensions. `~/.pi/agent`, `~/.pi-omlx/agent`, the current `PI_CODING_AGENT_DIR`, and comma-separated `PI_SPAWN_SUBAGENT_ALLOWED_AGENT_DIRS` are allowlisted; other profiles require UI confirmation or are blocked in non-interactive mode.
- Streams live partial updates back into the tool result for foreground jobs, including queued/running/completed status, active child tool, last event, and output preview for each subagent.
- Renders custom TUI rows for subagent calls so the visible tool card shows mode, agent/task summary, per-agent progress, active tools, and final output previews instead of only the generic tool name.
- Background jobs return a job id immediately and keep running in the current Pi extension process. Use them only when the parent has substantive independent work: continue that work first, call `wait_for_jobs({jobs:[jobId],timeout:3600})` once when the result becomes a dependency, then fetch `subagent_status({jobId})` once. List with `subagent_list({})` and cancel with `subagent_cancel({jobId})`.
- A background job status fetch includes the latest live partial result while the job is running and returns the correlated question when it is `awaiting_answer`; do not repeatedly poll it.
- Background jobs emit a visible UI notification when they transition to `completed`, `failed`, or `canceled`; it includes the job id and success summary, while full output remains available through `subagent_status({jobId})`.
- Background launches and background `subagent_answer` resumes default to `notifyOnComplete:true`: the owner session gets one automatic follow-up turn when the job finishes or asks a question, unless that outcome was already observed. `notifyOnComplete` is rejected without `background:true`. See [completion wake-ups](../wait-for/README.md#completion-wake-ups).
- Background job metadata and truncated/redacted result summaries persist to `~/.pi/agent/spawn-subagent/jobs.json` by default (`PI_SUBAGENT_STATE_DIR` or legacy `PI_SPAWN_SUBAGENT_DIR` overrides the directory). Active records are never evicted; terminal history is limited to the newest records within the 100-job / 30-day retention bounds.
- Background records are merged under an interprocess lock and published atomically. Running jobs carry owner PID/heartbeat leases, so loading another Pi process does not mark live foreign jobs failed. A dead owner's jobs are reconciled to `failed`. A lapsed lease whose owner process is still alive (host sleep, a stalled event loop) is reported as `failed` to readers but stays recoverable: the owner renews it on its next heartbeat and its real result is still recorded.
- Cancellation is cross-process: a remote request moves the job to nonterminal `canceling`; the owner aborts queued/running children, waits for process-tree shutdown, and only then persists terminal `canceled`.
- Parallel and chain requests allow 16 runs by default. A host-wide lease scheduler caps actual children at 8 across the subagent tools, `workflow`, background jobs, and separate Pi processes sharing the state directory.
- Foreground requests pass queued background requests, while background aging restores FIFO priority after 60 seconds to prevent starvation. Optional provider resource pools enforce lower per-backend caps and skip saturated pools so they do not head-of-line block unrelated providers.
- The managed runner enforces queue/run deadlines, bounded task/event/stderr/result capture, process-tree cleanup (SIGTERM→SIGKILL on POSIX; `taskkill /T /F` on Windows), and session-shutdown cleanup.
- Background jobs started by a child's Bash commands are reaped on POSIX. Pi runs each Bash command as its own process-group leader, so children load `child-bash.ts` first: it re-registers `bash` with Pi's own shell settings and prefixes each command with a registration that appends the command's process group to a private, run-scoped ledger. A command that cannot register does not run (exit 125). On every exit path (success, abort, timeout, failure) the runner seals the ledger and sends SIGTERM→SIGKILL to the child's group and every recorded group. Groups observed dead are retired permanently and pruned every second, so a reused group number is not signaled.
- A child that emits `agent_settled` but does not exit within `3 × PI_SUBAGENT_TERM_GRACE_MS + 1s` (16s by default; long enough for child `session_shutdown` hooks) because, e.g., an extension keeps its event loop alive is stopped and still succeeds; a new agent run during that grace cancels the stop. A provider error that Pi retries in-process is cleared once a later assistant turn succeeds.
- On POSIX, cleanup that cannot be verified (a surviving group, a malformed/unreadable ledger, or output pipes held by an untracked descendant) fails the run with `cleanup: "unconfirmed"` and `cleanupDetail`; the child's final output is retained in the error text. Commands that deliberately leave their process group (`setsid`, `set -m` job control, daemons, `launchctl`) are not tracked, and a custom `shellPath` must be (or `exec`) the shell itself because the registration records the shell's `$$`. This is lifecycle hygiene, not a sandbox.
- Interactive children preserve the same process and conversation across correlated exchanges. The default is 10, the hard maximum is 20, and callers may set `maxExchanges` to `1..20`.
- Only one question may be outstanding. Questions and answers are bounded to 64 KiB UTF-8, stale/duplicate IDs are rejected, and both directions are labeled explicitly as untrusted tool-result data rather than injected user messages.
- A live owner-session interactive job also accepts bounded `subagent_steer({jobId,message})` and `subagent_followup({jobId,message})` controls. Steering interrupts the current turn; follow-up queues work after it. Both commands require an RPC acknowledgement, are wrapped as untrusted task-scoped coordination notes, and are rejected while a correlated `ask_parent` answer is pending.
- A child parked on `awaiting_answer` releases its host scheduler lease. `subagent_answer` reacquires a lease before writing the matching RPC response, so parked children do not consume active child capacity.
- Persistent interactive jobs still count toward the active-job cap and the normal run timeout continues while parked. `wait_for_jobs({jobs:[jobId],timeout:3600})` wakes immediately on `awaiting_answer`, regardless of terminal `job_mode`, to avoid deadlock.
- Interactive process handles are owner-session-only and are never serialized. Cancellation, timeout, process failure, or session shutdown/reload terminates and reaps the child; a reloaded process may inspect the sanitized snapshot but cannot rehydrate or answer it.
- Nested subagent/workflow delegation is disabled by default (`max depth = 1`) and also excluded in child CLI arguments.
- Nonisolated calls keep the existing cwd behavior. `subagent_worktree` creates a detached Git worktree for a fixed foreground one-shot `worker`; see below.

## Opt-in worktree isolation

`subagent_worktree` runs only a **foreground, one-shot, single `worker`**. It does not accept `agent`, `background`, or `isolation` flags. Other launch tools do not accept `baseRevision` or isolation options. Independent worktree calls may run concurrently with distinct worktrees. `subagent_run` preserves the existing nonisolated behavior.

- `cwd` selects the source repository; the child runs at the new worktree's **repository root**, even when source cwd is a subdirectory. `baseRevision` resolves once to a commit (branch/tag/hash expressions are accepted). Omission selects `HEAD` only for a clean parent. A dirty parent requires explicit committed-base selection, e.g. `"baseRevision":"HEAD"`; parent tracked edits and untracked/ignored files are **never copied**. The task tells the child its actual workspace, resolved base, and parent-state difference.
- Each worktree has a unique owner-only container under the Git common directory, `pi-subagent-worktree-*/workspace`, with an `ownership.json` recovery record. The existing managed child runner/scheduler receives that cwd; this feature adds no separate Pi execution path.
- `details.results[0].worktree` is a versioned snapshot with path, base/head commit IDs, retention status, tracked/untracked/ignored inventory, tracked binary-change inventory, and local artifact references. Tracked inventory unions committed, staged, and working changes, including index-only differences. Names are NUL-parsed; inventory is scoped to the superproject (no recursive submodule contents or untracked binary inspection).
- Inline inventory is capped at 100 paths per category and 16 KiB total. A private `inventory.json` preserves the full inventory up to 2 MiB; oversized, invalid-UTF-8, failed, or identity-changed inspection is explicitly `incomplete`. This is a non-atomic post-run snapshot, not proof that escaped processes or external writers stopped.
- A private `tracked.patch` is produced only when the net tracked base-to-working-tree text diff fits 256 KiB. It omits binary payloads, untracked/ignored contents, and index-only changes; empty and unavailable/oversized patches are distinguished. Git external diff/textconv and hooks are disabled for these helper commands; Git commands have a 30-second bound. Artifacts may still contain sensitive tracked source: **never inline or upload them automatically**. Checkout filters/configuration are not sandboxed. Inherited Git repository/index/config redirection variables (e.g. `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_CONFIG_COUNT`) are refused before setup because the child runner inherits its environment.
- **All worktrees are retained**, including pristine successes, failures, cancellations, partial setup, and clean detached-HEAD worker commits. There is deliberately no automatic cleanup API, merge, push, ref rewrite, or deletion. Clean status is not evidence that commits or reflogs are safe to discard. This avoids losing worker commits without inventing a durable-ref/bundle cleanup protocol. Owner death cannot resume the worker; retained Git worktree registrations and ownership records remain available for manual recovery.
- Retention is unbounded for source workspaces to avoid discarding work; patch/inventory artifacts are bounded per run. Review retained work using `git worktree list`, preserve desired commits via an explicitly reviewed branch/ref or bundle, and handle dirty/ignored files before any separately authorized manual removal. Never delete an arbitrary path merely because it resembles this naming pattern.

Worktrees are **not security sandboxes**. Credentials, filesystem access, Git objects/configuration, ports, databases, package caches, and external effects remain shared. This is opt-in checkout separation for cooperative workers, not a restriction on their authority.

Targeted checks: `node --no-warnings --test tests/subagent_worktree*.test.mts`. These tests are also included automatically by the existing `npm run test:subagents` filename glob. Integration uses a stub child runner with real temporary Git repositories, not a paid model call.

## Limits and configuration

Defaults are conservative and can be changed before Pi starts. Invalid or out-of-range values fail closed instead of silently launching with unintended limits.

| Variable | Default | Purpose |
|---|---:|---|
| `PI_SUBAGENT_MAX_FANOUT` | `16` | Maximum parallel tasks, chain steps, or outstanding workflow agents per request (hard range `1..64`) |
| `PI_SUBAGENT_MAX_CONCURRENCY` | `8` | Host-wide active child leases (hard range `1..32`) |
| `PI_SUBAGENT_RESOURCE_LIMITS` | unset | JSON object of provider-specific caps, for example `{"openai":4,"anthropic":2}`; `openai` and `openai-codex` share one ChatGPT-plan cap under whichever name is set |
| `PI_SUBAGENT_BACKGROUND_AGING_MS` | `60000` | Time before queued background work returns to FIFO priority (hard range `100..3600000`) |
| `PI_SUBAGENT_MAX_BACKGROUND_JOBS` | `8` | Active background requests across the shared job store |
| `PI_SUBAGENT_MAX_DEPTH` | `1` | Delegation generations; `1` permits root→child and blocks child→grandchild |
| `PI_SUBAGENT_QUEUE_TIMEOUT_MS` | `1800000` | Maximum wait for a global execution slot |
| `PI_SUBAGENT_RUN_TIMEOUT_MS` | `3600000` | Maximum runtime after child start |
| `PI_SUBAGENT_TERM_GRACE_MS` | `5000` | SIGTERM grace before process-tree SIGKILL |
| `PI_SUBAGENT_MAX_TASK_BYTES` | `262144` | Delegated task/handoff size |
| `PI_SUBAGENT_MAX_EVENT_BYTES` | `4194304` | Maximum NDJSON event line from child Pi |
| `PI_SUBAGENT_MAX_CAPTURE_BYTES` | `1048576` | Retained child result detail per run |
| `PI_SUBAGENT_MAX_STDERR_BYTES` | `65536` | Retained stderr tail per run |
| `PI_SUBAGENT_STATE_DIR` | `~/.pi/agent/spawn-subagent` | Scheduler and job-store directory |

`PI_SUBAGENT_DEPTH`, heartbeat, and lease variables are internal/runtime controls; normally leave them unset. All Pi processes that should share the host cap must use the same state directory.

## Delegation Gates

Use subagents only when isolation, parallelism, or specialist perspective clearly adds value:

- **Isolation gate** — a broad, unfamiliar area needs an independent reusable map before the parent can proceed.
- **Parallel gate** — genuinely independent investigation paths can run concurrently without duplicating discovery.
- **Specialist gate** — risk, scope, or unfamiliarity makes an independent planning or review perspective materially valuable.

Do not use subagents for single-file reads, quick greps, obvious edits, or normal linear test/fix loops. Keep routine execution in the main agent so context and responsibility stay visible. Use a foreground single child only when its result is a prerequisite and its value outweighs cold context discovery. Default to one release-gate reviewer; repeat review only after material findings or material changes, and target follow-up review to the affected risks while preserving reviewer independence.

## Orchestration

This extension injects a task routing table and agent roster into every system prompt via `before_agent_start` when a subagent launch tool is active. This is the single orchestration point that steers the LLM toward the right tool for each kind of work.

### How it works

1. The `ROUTING_TABLE` constant maps task categories to the most specific tool/agent.
2. The `before_agent_start` hook dynamically discovers available agents via `discoverAgents()` and appends the roster + routing table to the system prompt.
3. Each tool's `promptGuidelines` handles its own "when to use / when not to use" — the routing table just routes to the right category.

### Maintenance guide

| Change | What to update | Auto-discovered? |
|--------|----------------|-------------------|
| New agent (existing category, e.g. a second reviewer) | Add `.md` file in `agents/` | ✅ Hook picks it up automatically |
| New tool (with `promptGuidelines`) | Add tool — write `promptGuidelines` in place | ✅ Pi loads it |
| New **category** of work | Add 1 line to `ROUTING_TABLE` below + the tool/agent | ❌ Manual |
| Remove a tool/agent | Delete it | ✅ Routing table line becomes inert (LLM skips unavailable tools) |
| Change routing priority | Edit `ROUTING_TABLE` | ❌ Manual |

The `ROUTING_TABLE` is the only manual coordination point. It lives in this file as the `ROUTING_TABLE` constant near the top of the extension. Add a line when you introduce a new *category* of work — not when you add a new agent that fits an existing category. Broad requests to explore, map, understand, trace, or investigate unfamiliar code should route to `scout` before planning or implementation. Use `outputSchema` when downstream code requires a machine-readable contract; otherwise ask for a concise result with files inspected, key findings, recommended edit points, verification commands, and risks/blockers.

### Adding a new routing category

1. Add the tool/agent with its own `promptGuidelines`.
2. Add a line to `ROUTING_TABLE` in the format: `- <task description> → <tool or agent>`
3. Place it in specificity order: most specific matches first, most general last.
4. Test that the LLM routes correctly by asking a question that matches the new category.

### Integration with other extensions

- **goal**: The goal continuation prompt (in `extensions/goal/index.ts`) references `subagent_parallel` for parallel items and specialist delegation. If you rename or remove an agent, update the goal prompt too.
- **deep-research**: Registered as both a `/research` command and a `deep_research` tool. The routing table routes deep research questions to it instead of repeated `web_search`+`web_fetch` calls.
- **websearch**: `web_search` and `web_fetch` `promptGuidelines` explicitly redirect to `deep_research` for deep tasks.

Run `npm run test:subagents` after changing the shared scheduler, runner, job store, trust handling, or either orchestration extension. Run `/reload` or restart Pi only after tests pass; an already-running session keeps its previously loaded extension code until then.
