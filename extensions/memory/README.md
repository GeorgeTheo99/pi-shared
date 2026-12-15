# Project Memory

Machine-local memory for Pi: one curated Markdown file per repository in ordinary sessions. Opted-in pi-jobs runs have separate job memory.

## Storage

```text
~/.pi/memory/projects/<project-name>-<project-id>.md
```

Project identity is derived from the git repo root plus `remote.origin.url` when available, falling back to the canonical current working directory for non-git folders. Linked worktrees use the main checkout's root, so they share its memory; submodules keep their own. `PI_MEMORY_DIR` overrides `~/.pi/memory`.

The file is ordinary Markdown organized into `## ` sections. Each section edited through the tool starts with an `<!-- updated: YYYY-MM-DD -->` line so readers can judge staleness. It can also be edited by hand.

No global memory is implemented. Do not store user-wide preferences here.

Data safety:

- Writes hold an interprocess lock (`<file>.lock`), so concurrent Pi sessions in the same project cannot overwrite each other's changes.
- Files are replaced atomically with mode `0600`; the previous version is kept as `<file>.bak`.
- The file is limited to 12,000 characters. Writes that would grow it past the limit are refused, so it must be condensed rather than silently cut; edits that shrink an oversized, hand-edited file are allowed.
- Text that looks like a credential (tokens, keys, JWTs, `Bearer` headers, URLs with passwords) is refused. This is a best-effort check, not a guarantee.

## Keeping space free

No schedule, separate model call, or pi-jobs installation is needed. Pi gets guidance in the ordinary session prompt and after writes. It acts **when updating memory**, not just because a file was opened:

- At 85% (10,200 characters), consolidate verified duplicates and tighten wording.
- Above 95% (11,400), try to make room before adding facts, aiming for 75% (9,000) only when safe.
- If a write exceeds the limit, the tool refuses it. Pi should re-read, condense safely and retry, or say what couldn't be saved.

These are instructions for the active model, not automatic pruning. Preserve decisions, preferences, pinned notes, reasons and troubleshooting fixes. Age alone is not evidence. As a backstop, shrinking a file at or above 85% cannot remove or empty a section flagged by the owner-review heuristic below. This doesn't verify the meaning of rewritten text.

## Tools

- `memory_read` — return the current memory file. `path` reads the memory of the repository containing that file or directory.
- `memory_write` — edit the memory file:
  - `set_section` with `section` and `content` creates or replaces a `## ` section; empty `content` removes it. Content cannot contain its own `## ` headings (fenced code is fine).
  - `replace` with `old_text` and `new_text` swaps one exact, unique piece of text; empty `new_text` deletes it. The containing section's date is updated.
  - `path` targets the repository a fact is about. In a folder that is not a git repository, such as a directory of checkouts, facts about one checkout belong in that checkout's memory.

`memory_read` declares a versioned output schema. Pi 0.99.1+ codemode receives `{version:1,status:"ok",data:{project:{id,name},document,chars,limit}}`; project root and storage paths are omitted. The document remains untrusted evidence.

## Prompt injection

The memory file is read once per session and appended to the system prompt together with the memory policy, an untrusted-content notice and the current size. It is refreshed when a new session starts, after compaction or after an explicit restore; ordinary writes made during a session do not change that session's prompt, which keeps the prompt cache stable. Use `memory_read` for the current file.

A legacy JSON store (`<project-name>-<project-id>.json`, from earlier versions) is not loaded; the prompt points to it so its useful facts can be folded into the Markdown file before it is moved into `~/.pi/memory/legacy/`.

## Command

```text
/memory [path|restore|help]
```

For recovery, `/memory restore` in the top-level interactive terminal lists saved versions of this project by time and size. Confirming replaces the **whole file**, including any later edits. Pi rechecks the selection and current document under lock, saves the displaced document as a recoverable version, and refreshes the next prompt. Cancel to leave memory untouched. No restore tool is exposed to the model.

Before a write to a file already at 85% or more, or a reduction of at least 256 characters at any size, Pi saves the original in `<file>.versions.json` (mode `0600`, up to 10 distinct versions and 1 MiB). This history is separate from the rolling `.bak`, manual archives, and prompt. It applies to plain project files, not linked paths, files over 1 MiB, or suspected credentials. An unsafe or invalid history blocks checkpointing rather than silently overwriting it. Restore rejects possible credentials, unclosed fences and growth past the character limit. Don't edit concurrently by hand.

## Job workspaces

With `PI_JOBS_WORKSPACE` **unset**, interactive and legacy behavior is unchanged, including `path` and linked project files. When set, the runner must supply an absolute, private `…/workspaces/<PI_JOBS_JOB_ID>` directory. A malformed workspace never falls back to project memory.

- `PI_JOBS_MEMORY=on`: `memory_read` and `memory_write` use only `memory.md` in that workspace, with the same 12,000-character limit, edit rules, locks and private backup. Every explicit `path` is rejected, including `.`. The job-only Pi action `memory_write(action="propose_project_update", section="Setup", content="…")` sets `## Proposed: Setup` in **job memory** for owner review. It never applies a project change. A subsequent proposal for the same heading replaces it.
- `PI_JOBS_MEMORY=off`: no job memory or memory tools. The interactive `/memory` command is never registered for a workspace.
- `PI_JOBS_PROJECT_MEMORY=none` (default), `read` or `sections` independently controls **read-only prompt context**, bound to the runner’s canonical `PI_JOBS_PROJECT_ROOT`. The session cwd must resolve to the same repository (including its linked worktrees), never a path chosen by tool arguments. `sections` uses `PI_JOBS_PROJECT_SECTIONS`, a JSON array of exact, case-sensitive titles without `## `. No preamble; malformed lists and unclosed fences supply nothing. The project excerpt is capped at 12,000 characters. A run without either kind of memory uses `off` + `none`.

The extension never opens the private notepad. Job and maintenance reads reject linked directories, symlinks, hard links, non-regular files and files over 1 MiB. These are memory-tool and prompt boundaries, **not** a sandbox for other tools, shell commands or processes running as the same OS user.

## Owner review

From the pi-shared checkout, supply one explicit file (for example, the path from `/memory path` or a job's `memory.md`). No discovery, model calls, automatic pruning or age-based deletion:

```sh
bin/pi-memory-review "$file" --json
```

Omit `--json` for a table. Both formats report only metadata: size, modification age, section numbers and lines, dates and ages when stamped, protection flags, revision and duplicate candidates (normalized headings, bodies and bullet lines). No titles, excerpts or paths are printed. A match or an old date is a prompt to investigate, not evidence that a note is obsolete.

After checking a section manually, the owner can explicitly archive **one** section using its 1-based `id` and the exact reviewed `revision`:

```sh
bin/pi-memory-review "$file" --archive 2 --revision "$revision"
```

This separate action works only on `memory.md` or project memory filenames, outside job runs. It checks the revision under the memory lock, retains the entire original in a new private `<file>.archive-<revision>.bak`, then atomically replaces the file. To recover, review that backup and restore the relevant lines by hand, preserving later edits. An existing backup, a stale revision, an unclosed fence or a possible credential blocks archival. Sections mentioning owners, users, decisions, policies, preferences or explicit protection are excluded; this is a heuristic, not a substitute for owner review. Do not edit the file concurrently by hand.

## Policy

The memory is a curated reference, not a log. Record what is costly to rediscover and not derivable from the code, git history or repository docs:

- decisions and their reasons
- machine-local setup, services, ports and paths
- gotchas and recurring fixes
- explicit user decisions

Do not record task progress, release or test logs, job IDs, guesses, secrets or sensitive personal data. Brief evidence (a file, command or user decision) helps. When something in memory turns out to be wrong or stale, fix it before finishing; prefer editing an existing section over adding one.
