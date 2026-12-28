# pi-jobs tools

Schedule and inspect unattended coding-agent jobs on a [pi-jobs](https://github.com/GeorgeTheo99/pi-jobs)
server from any Pi session: "every weekday at 7, check model-gateway for new models and add them
with tests" becomes a job without leaving the conversation.

This extension is only a client. pi-jobs is a separate install that owns jobs, schedules, runs,
worktrees and its web UI; these tools call its HTTP API with an API token. Runs happen on the
server, in a fresh git worktree from the pushed tip of the base branch, and leave changes on a
branch, like a pull request. They never merge or deploy by themselves: a finished item is
released only when the user approves it (`jobs_ship` or **Approve & release** in the UI), by the
job's agent following its `releaseInstructions`, unless the job
has `autoRelease`.

```javascript
jobs_create({name:"Gateway model check", prompt:"…self-contained instructions…",
             schedule:"0 7 * * 1-5", checkCommand:"uv run pytest"})
jobs_run({jobId:3})            // try it once now
jobs_runs({runId:41})          // status, branch and the end of the log
jobs_update({jobId:3, enabled:false})
jobs_list({})
jobs_approve({runId:42, decision:"approve"})   // or "dismiss"
jobs_ship({runId:41})          // release that item's result (requires releaseInstructions)
```

| Tool | Required fields | Optional fields |
| --- | --- | --- |
| `jobs_list` | None | `jobId` (one job, with its full instructions) |
| `jobs_create` | `name`, `prompt` | `schedule`, `agent`, `baseRef`, `checkCommand`, `timeoutMinutes`, `webhook`, `pushBranch`, `watchCommand`, `approveRuns`, `releaseInstructions`, `verifyCommand`, `autoRelease`, `enabled`, `repo`, `serverRepoPath` |
| `jobs_update` | `jobId` | Same as `jobs_create`; only given fields change |
| `jobs_run` | `jobId` | None |
| `jobs_runs` | None | `jobId`, `runId`, `limit`, `logChars` |
| `jobs_approve` | `runId`, `decision` (`approve` or `dismiss`) | None |
| `jobs_ship` | `runId` (any run of the item) | None |

`watchCommand` makes each scheduled time run a command instead of the agent; every JSON line it
prints with a new `id` starts one run with that line as the payload. With `approveRuns`, runs from
the schedule, webhook or watch wait as `awaiting_approval` until `jobs_approve` or the UI decides.
Both need pi-jobs 0.3.0 or later; older servers ignore them.

`releaseInstructions` tells the job's agent how to release the
item: it continues the item's conversation and, in that run only, may merge, push, deploy and
publish. `agent` takes
`pi`, `claude`, `codex`, any agent added in the server's Settings, or (pi-jobs 0.11.0)
`pi:<alias>` for Pi on one of the server's model aliases, such as `pi:claude` for the Claude
bridge. `jobs_list` names the aliases the server's `pi models` lists. Older servers ignore the new
fields.

With pi-jobs 0.9.0, `jobs_ship` shows what the release would release (commit, size, how far the
base branch moved and whether it merges cleanly, the check) in its confirmation and pins the
release to that commit, so a follow-up that lands meanwhile makes it refuse. `verifyCommand` runs
after a release and must pass; `autoRelease` then also needs a `checkCommand`, and releases only
runs whose check passed and whose report says implemented or fixed.

## Open in Pi

An interactive session opened from the app can inspect current server state and act on it with
these same tools. A selection is context, not approval. A management session owns no items.
Before working on a handed-off item, check `latestHandoff.sessionId`, `returnedAt` and active runs;
stop if ownership is unclear. Use numeric **handoff IDs**, not Pi session UUIDs, for session actions.

```javascript
jobs_items({})                              // waiting Inbox; waiting:false for recent items
jobs_items({runId:41})                      // one item's history, handoff and reports
jobs_activity({runId:41, changes:"base"})   // phases, progress, diagnosis and changed files
jobs_sessions({action:"list"})              // optional jobId, itemId, limit
jobs_sessions({action:"focus", handoffId:5})  // resume instead if the session ended
jobs_sessions({action:"return", handoffIds:[5,6]}) // stop writers first; doesn't stop Pi
jobs_sessions({action:"manage", page:"jobs", jobIds:[3,4]})
jobs_settings({})                           // defaults and agent names, not commands
```

- `jobs_items` lists the latest run per item. Use `jobId`, `limit` (default 25) and `offset`
  to narrow the list, or `runId` alone for detail. `jobs_activity` accepts `changes:"previous"`
  or `"base"` for file counts without a patch. Use `jobs_runs` for logs.
- `jobs_sessions` can also `open` a `jobId`, `runId` or selected Inbox `runIds` (optional
  `agent` and `note`). Opening items transfers ownership. `manage` opens an Inbox, Jobs,
  Activity, Settings or Sessions page context without doing so (`page` is lowercase).
- `jobs_item_action`: `close`/`reopen` with `runIds`; `batch` with two or more `runIds`
  and optional `instructions`/`agent`; `accept`/`split` with `itemId` and `expectedRunId`.
  `report` and `resolve` take `itemId` and `message` and use the current Pi session ID.
  Resolve only after verified delivery: this closes the item and dismisses pending approval.
- `jobs_run_action`: `cancel`, `reverify`, `set-agent`, `propose`, `ask` or `change` with
  `runId`. `ask` and `change` require `instructions`; `set-agent` requires `agent`.
  Use the latest `thread.revision` from `jobs_items` as `revision` for `reply` (with
  `message` and optional `decision`) or `fix-job` (apply the proposed job settings only).
- `jobs_settings` accepts `changes` to `defaultAgent`, `maxConcurrent` and `handoffTmuxSession`.
  Manage credentials, agent commands and webhook tokens in the app.

## Bulk jobs and portable definitions

```javascript
jobs_export({jobIds:[3,4]})                 // or {all:true}; returns schemaVersion:1 and jobs
jobs_bulk({action:"edit", jobIds:[3,4], changes:{enabled:false}})
// Show every row, warning and automation effect. Wait for the user's explicit approval.
jobs_apply({revision:"<exact preview revision>"})
```

`jobs_bulk` is **preview only**. `edit`, `run`, `archive` and `delete` require 1–200 distinct
job IDs. Only `edit` takes `changes`. Use server draft fields (`folder`, `webhookEnabled`,
`setupCommand`, etc.), not local `repo` mapping. For import pass `action:"import"` and the
export's `jobs` array. New jobs start paused; existing matches by name and repository are
skipped unless `updateExisting:true`. No tokens, histories or private workspaces are exported.

Only the latest successful preview in the current Pi session can be applied. A separate
interactive confirmation shows the scope and changes, with long values excerpted. The server
receives the original request and exact revision. If anything changed, preview again and get
fresh approval. Never retry an uncertain write automatically; inspect the jobs and runs first.

These operations need a server with the corresponding API v1 routes. If a tool is missing,
`pi-jobs --help` lists available CLI commands. For private or large exports prefer
`pi-jobs jobs export 3 4 --file jobs.json` and review with `pi-jobs jobs bulk --file jobs.json`
without `--revision` first. Don't paste credentials into tool arguments or the session.

## Configuration

The tools are registered only when a server is configured:

| Source | Contents |
| --- | --- |
| `~/.config/pi-jobs/client.json` (mode `0600`) | `{"url": "…", "token": "pjt_…"}`, written by `pi-jobs client-config <url>` (which reads the token from stdin), or by `pi-jobs token create <name> --client-config` on the server itself |
| `PI_JOBS_URL` and `PI_JOBS_TOKEN` | Used instead of the file; set both or neither, so a token is never sent to a URL it wasn't saved with |

Plain `http://` is accepted only for loopback and tailnet hosts; anything else needs `https://`.
An incomplete or unsafe configuration disables the tools with a warning at session start.
Start a new session after configuring. Every call first checks the server's `/api/health`
`apiVersion` (currently `1`) and stops with an update hint if the server speaks another version.

## Which repository a job is for

`repo` (default: the session's working directory) is a local checkout. A linked worktree stands
for its main checkout.

- **Loopback server** (`127.0.0.1`, `localhost`): the job uses the checkout's own path.
- **Remote server** (for example over Tailscale): the tools send the checkout's remote URLs, and
  the server picks its own checkout of the same repository under `PI_JOBS_REPO_ROOTS`. An SSH
  remote such as `me@studio:repos/app.git` matches the server's checkout whose `origin` is
  `~/repos/app.git`. When the server finds none or several, pass `serverRepoPath`.

## Safeguards

- **Confirmation:** in interactive sessions `jobs_create`, `jobs_update`, `jobs_run` and `jobs_approve` show the
  job and act only after the user confirms. Non-interactive sessions (print mode, scripts) change
  nothing unless `PI_JOBS_AUTO_APPROVE=1` declares their prompt trusted. `jobs_ship` always asks
  the user in an interactive session, and is refused without one, auto-approve or not: a ship may
  not be undoable. All new management writes, including session actions, likewise require an
  interactive confirmation even with auto-approve. Job Manager shows one scrollable confirmation
  per action, not pages of tool arguments. Item decisions show job names, item subjects and
  links, the consequence of accepting, and the actual instructions. Combining work can push
  a working branch but never releases automatically. If the selection or push policy changes
  while you decide, review again. Job changes use named fields and before/after values.
  Manager refuses an unverified release preview and oversized decisions rather than
  dropping the end. In a terminal, a long selection uses pages of at most 12 lines and
  800 characters. Only the last page approves the action. `jobs_update`
  lists only the fields it changes. In terminal job dialogs long instructions appear as a
  one-line excerpt with their size; the full text is saved and shown by `jobs_list`.
- **Not offered inside runs:** nothing is registered inside a pi-jobs run (`PI_JOBS_RUN_ID` set).
  This keeps scheduled agents from reaching for these tools; it is not a sandbox, since an
  unsandboxed agent runs as the owner and could read a token file.
- **Subagents:** delegated subagents (`PI_SUBAGENT_DEPTH > 0`) can list jobs and runs but not
  create, change or start them.
- **Untrusted output:** job settings, instructions and run logs are returned inside nonce-tagged
  `<pi-jobs-data …>` markers as data, not instructions.
- **Token scope:** a pi-jobs token can run agents as the server's owner. Keep `client.json`
  private and revoke tokens in the pi-jobs UI when a machine no longer needs one.
