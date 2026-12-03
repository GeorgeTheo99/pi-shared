# activity-view

Compact live activity presentation for interactive Pi sessions.

Instead of flooding the chat transcript with multi-line tool cards while the agent works—which pushes previous user and assistant messages off screen and causes live redraw jitter—`activity-view` collapses tool calls out of the transcript by default and shows live progress in a single compact widget above the editor, matching `antigravity-chat`'s activity layout.

## What it does

- **Unified live widget above the editor**:
  - Accent header showing the currently running tool or active `work_plan` step.
  - Compact `work_plan` checklist (up to 6 visible lines, condensing earlier completed steps so the active step stays visible) without duplicating `work-plan`'s standalone widget.
  - Rolling tail of the last 6 tool calls (`… N earlier tools`, `✓`/`✗`/`⋯`, `[kind]` tag, concise single-line title), updated in place without tearing down the widget on every event.
  - Updates Pi's working bar (`setWorkingMessage`) with the active tool or step.
- **Clean transcript with full drill-down**:
  - Built-in and extension tool calls render as 0 lines when collapsed so previous conversation turns stay visible.
  - Interactive Q&A (`ask_user`) stays inline, and inline images returned by tools still display.
  - On `agent_end`, a single collapsible `compact-activity` summary line is appended to the session (surfacing up to 2 failed tools if any errored).
  - Press `Ctrl+O` (`app.tools.expand`) at any time to expand every tool call in full detail in the transcript.
- **Provider and headless boundaries**:
  - Automatically yields to `antigravity-chat` when the active provider is `antigravity`.
  - No-ops in non-UI sessions, subagents (`PI_SUBAGENT_DEPTH > 0`), and Pi runtimes without `registerToolRenderer`.

## Controls

- `/activity` — toggle between `compact` and `verbose` (inline tool cards).
- `/activity compact` | `/activity verbose` | `/activity status` — set or inspect the mode.
- `PI_ACTIVITY_VIEW=verbose` (or `0` / `off`) — start sessions in stock verbose inline tool mode.
