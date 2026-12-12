# steps

Adds a lean, flat `update_steps` execution checklist and closeout check for multi-step tasks in Pi (modeled on Antigravity's `update_steps`, without numeric task IDs, dependency graphs, or static system-prompt bloat).

## Surfaces

- **`update_steps({ steps })` (`exposure: "model-only"`)**:
  - Replaces the ordered step list (`0..12` items, each `{ title, status, note? }` where `status` is `"pending" | "in_progress" | "done" | "skipped"`). Pass `steps: []` to clear.
  - Requiring a `note` whenever `status === "skipped"` prevents silent dropping of trailing cleanup steps: temporary waits (`wait_for_condition`) and reversible choices (`ask_user`) are resolved in-turn, while genuine hard boundaries (missing human credentials, deleting the live runtime keg, or another live peer's unpushed branch) must be stated explicitly.
- **`/steps [clear]`**: prints the current checklist to the transcript or clears it.
- **Above-editor widget & status (`steps X/N`)**: shows the active step and checklist while steps exist, auto-clears finished checklists on the start of the next prompt so completed plans never linger on unrelated follow-up questions, and yields automatically when `antigravity` is the active provider (since `agy` renders its own native `update_steps` widget).

## Closeout check (`agent_settled`)

When an interactive top-level turn ends normally (`stopReason === "stop"`) while steps remain `pending` or `in_progress`, the extension fires **at most one** `steps-reconcile` follow-up per distinct step state:

- If the work was already completed, calling `update_steps` alone to mark all steps `done`/`skipped` terminates the reconcile turn immediately without an extra LLM call (unless user input was steered into the run or other tools ran alongside it).
- If trailing cleanup remains actionable in-session, the agent executes it (e.g. draining active runs via `wait_for_condition` or asking via `ask_user`) and marks the step `done`.
- Never fires after interrupts (`Esc`) or model errors, in non-UI print/JSON mode, inside subagents (`PI_SUBAGENT_DEPTH > 0`), during active `/goal` autopilot runs, while a `/self-handoff` orientation turn is pending, or when the `antigravity` provider is active.
