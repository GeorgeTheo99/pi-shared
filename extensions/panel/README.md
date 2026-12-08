# Panel

Shared Pi extension for user-invoked alternate-model second opinions.

## Command

```text
/panel                       # second opinion on current conversation
/panel <task>                # second opinion on an explicit task
/panel <model-pattern> <task> # prefer a specific model
/panel --compare [task]      # compare multiple model families
/panel --list [search]       # list available runtime models
```

The command forwards normal opinion requests into the `panel` skill workflow. The skill then uses `panel_select` and `subagent_run` (or `subagent_parallel` for compare mode) with the shared `panelist` agent.

## Tools

- `panel_models` — lists currently available Pi models grouped by detected family, including configured alternate Pi profiles and each model's `vision`/`text-only` capability.
- `panel_select` — selects one or more alternate models from the current session and configured alternate Pi profiles. Pass `requiresImages: true` for image-dependent tasks so text-only models fail closed during selection.

## Configuration

Optional config files are merged in this order:

1. `~/.pi/panel-config.json`
2. nearest `.pi/panel-config.json` in the current project tree

Example:

```json
{
  "preferredModels": ["claude", "gemini", "qwen"],
  "compareModels": ["claude", "gpt", "gemini"],
  "excludeModels": ["*mini*", "*flash*"],
  "defaultCompareCount": 3,
  "modelProfileDirs": ["~/.pi-omlx/agent"]
}
```

Config values are model patterns, not hardcoded shared defaults. They are resolved against the active machine's runtime model registries. `modelProfileDirs` defaults to `["~/.pi-omlx/agent", "~/.pi/agent"]` when omitted and is honored only from `~/.pi/panel-config.json`, not project `.pi/panel-config.json`, because profile directories are a trust boundary. GPT-family panel choices prefer ChatGPT subscription models (`openai` signed in with Sign in with ChatGPT, then legacy `openai-codex`) over API-routed GPT entries, including `openai` with an API key, and compare mode counts `openai/X` and `openai-codex/X` as one model. Claude-family choices likewise prefer `claude-bridge` (the Claude subscription through Claude Code) over `anthropic` and other API-routed Claude entries, and compare mode counts `anthropic/X` and `claude-bridge/X` as one model.

## Notes

- Model discovery uses Pi's extension-facing `ctx.modelRegistry` for the active profile and async `ModelRuntime` instances for configured alternate profiles rather than shelling out to `pi --list-models` (with the legacy registry factory retained for Pi 0.80.7).
- Compare mode depends on `subagent_parallel` task-level `model` and `agentDir` overrides (`tasks[].model`, `tasks[].agentDir`).
- For vision assistance, give the selected image-capable child an accessible local image path and a bounded visual question; image bytes stay out of the text-only parent model's request history.
- Alternate profiles load Pi settings/extensions from that profile; only use trusted profile directories.
- When the Antigravity CLI (`agy`) is installed and signed in, its models appear as `antigravity/<slug>` (from `agy models`, cached for 10 minutes, or 1 minute when agy lists none; listed `text-only`, as agy receives the task as text). A panelist on one runs agy with its own tools instead of a Pi session (see [Antigravity subagents](../spawn-subagent/README.md#antigravity-subagents)). Gemini choices (including fuzzy explicit patterns such as `/panel carbon`) prefer Antigravity over API-billed Gemini and prefer `-high` over lower effort tiers; pass an explicit provider key (such as `ls99-models/google/gemini-4-carbon`) to target an API route. Claude choices rank Antigravity below `claude-bridge` and above `anthropic`. Exclude them with `"excludeModels": ["antigravity/*"]`.
- The `panelist` agent omits `tools:` frontmatter, so spawned panelists get a full Pi session; its prompt tells them to default to read-only unless implementation is explicitly requested.
