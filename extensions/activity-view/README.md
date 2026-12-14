# activity-view

Compact live activity presentation for interactive Pi sessions.

Instead of flooding the chat transcript with multi-line tool cards while the agent works—which pushes previous user and assistant messages off screen and causes live redraw jitter—`activity-view` collapses tool calls out of the transcript by default and shows live progress in a single compact widget above the editor, matching `antigravity-chat`'s activity layout.

## What it does

- **Unified live widget above the editor**:
  - Accent header showing the currently running tool or live thinking headline.
  - Rolling tail of the last 6 tool calls (`… N earlier tools`, `✓`/`✗`/`⋯`, `[kind]` tag, concise single-line title), updated in place without tearing down the widget on every event.
  - **Human-readable activity labels (default)**: translates tool calls into concise English (`Read src/app.ts (lines 10-29)`, `Check git status`, `Run test:activity-view`, `Fetch docs.databricks.com/aws/en/ai-gateway`), condenses long absolute and `node_modules` paths, and uses leading `# <description>` comments in shell commands or `// <description>` comments in `codemode` scripts directly as labels. Switch to verbatim labels anytime with `/activity labels raw` (or `PI_ACTIVITY_LABELS=raw`); `Ctrl+O` expand and `/activity verbose` always show full raw tool cards.
  - **Live subagent visibility**: expands active `subagent_run`, `subagent_parallel`, `subagent_chain`, `subagent_interactive`, `subagent_worktree`, and background subagent jobs into nested per-child status rows showing model, active tool + args (or child thinking headline), turn/tool counts, and elapsed time.
  - **Stable live `codemode` visibility**: previews script intent (`//` leading comment, `tools.*`, `searchTools()`, or first statement), expands `codemode` scripts into nested tool/model call rows (`details.calls` + `parentToolCallId` titles, durations, costs, and errors), and keeps the latest `codemode` tool's nested call rows visible after completion during model wait until a newer tool starts—then collapses earlier completed `codemode` tools to their 1-line summary (preserving up to 2 failed nested calls).
  - **Model-wait elapsed timer**: updates Pi's working bar (`setWorkingMessage`) and widget header with `Waiting for <model> (<elapsed>)…` between tool completion (or slow initial TTFT) and the first streamed model token so provider stalls are distinguishable from tool execution.
- **Background activity** stays above the editor with counts in the footer, independently of the steps checklist, provider and compact/verbose mode.
  - **Monitoring** shows a managed command or subagent with automatic follow-up armed. The session can accept input. **Background** means there is no automatic follow-up.
  - **Waiting** shows a blocking wait for completion, readiness or a condition. Observing a result in a wait suppresses a duplicate automatic follow-up.
  - **Attention** shows a pending subagent question or a failure, timeout or lost command (for 30 seconds). Success and cancellation remove the row.
  - Elapsed time updates locally. Command labels come from the runner, not the assistant's prose, argv or logs. Exiting or reloading cancels local jobs. If a command is monitoring an external service such as pi-jobs, stopping the monitor does not cancel the remote work.
- **Optional compact 1-line thought headlines**:
  - Full uncondensed thinking blocks are shown by default.
  - When enabled (`/thinking-view compact` or `PI_THINKING_VIEW=compact`), condenses visible `assistant-thinking` blocks in the transcript into a single line (`Thinking: <headline>`) using Gemini bold headings when present or the first sentence otherwise, updating live while streaming.
  - Compact mode requires Pi's `hideThinkingBlock` setting to be `false` (when `true`, Pi bypasses markdown transformers and prints its static `Thinking...` label).
- **Clean transcript with full drill-down**:
  - Built-in and extension tool calls render as 0 lines when collapsed so previous conversation turns stay visible.
  - Interactive Q&A (`ask_user`) stays inline, and inline images returned by tools still display.
  - On `agent_end`, a single collapsible `compact-activity` summary line is appended to the session (surfacing up to 2 failed tools if any errored).
  - Press `Ctrl+O` (`app.tools.expand`) at any time to expand every tool call in full detail in the transcript.
- **Provider and headless boundaries**:
  - Foreground tool presentation yields to `antigravity-chat` when the active provider is `antigravity`.
  - No-ops in non-UI sessions, subagents (`PI_SUBAGENT_DEPTH > 0`), and Pi runtimes without `registerToolRenderer`.

## Controls

- `/activity` — toggle between `compact` and `verbose` (inline tool cards).
- `/activity compact` | `/activity verbose` | `/activity status` — set or inspect the activity mode.
- `/activity labels [human | raw]` — toggle or set readable (`human`, default) vs verbatim (`raw`) activity labels live.
- `/thinking-view` — toggle between `full` (uncondensed thinking blocks, default) and `compact` (1-line thought headlines).
- `/thinking-view full` | `/thinking-view compact` | `/thinking-view status` — set or inspect thinking display mode.
- `PI_ACTIVITY_VIEW=verbose` (or `0` / `off`) — start sessions in stock verbose inline tool mode.
- `PI_ACTIVITY_LABELS=raw` — start sessions with raw verbatim activity labels instead of human-readable labels.
- `PI_THINKING_VIEW=compact` (or `on` / `1` / `true` / `headlines`) — start sessions with 1-line condensed thinking headlines.
