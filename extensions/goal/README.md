# Goal

Durable, session-scoped goals that keep the agent working across turns until the
objective is complete, blocked, paused, or out of turn budget.

## Commands

```text
/goal <objective> [--max-turns N]   start a goal (default budget: 60 turns)
/goal status                        show the current goal and progress log
/goal pause | resume | clear        control autopilot
/goal reclaim                       recover a goal after an interrupted self-handoff
```

Pressing Escape during an active goal's turn pauses autopilot without consuming the
interrupted turn; `/goal resume` continues.

A failed model request (outage, quota, expired key) is not charged as a turn and
queues no continuation. Pi's own retries run first; if the request still fails
when Pi settles, the goal pauses until `/goal resume`.

## Tools

- `start_goal` — lets the agent create a goal from a normal session when the user
  explicitly requests or strongly implies multi-turn/autonomous tracking. Not for
  one-shot tasks.
- `update_goal` — records progress, completion (after an evidence audit), a blocker,
  or a pause.

## Behavior

- State is stored as `pi-goal-state` custom entries in the session file, so a goal
  follows the session branch and survives `/reload` and resume.
- After each finished agent run, an active goal queues a hidden continuation turn
  until a terminal status or the turn budget is reached.
- During a fresh `/self-handoff` child's orientation turn, goal changes and
  continuation are held until the user sends an explicit message.

A goal extends the work across turns, not the agent's permissions. The prompt
directs the agent to block before an action that needs approval and to verify
the requested outcome before reporting completion. A queued deployment is
not evidence that the intended revision is live. These instructions are not
an access-control mechanism; retain independent deployment gates.

## Limits

Goals run only inside a live Pi session with usable model access. This is not a
background daemon: nothing resumes after Pi exits or the machine reboots.
