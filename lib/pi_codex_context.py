"""Install ChatGPT subscription context ceilings and default verbosity without replacing user choices.

ChatGPT subscription models accept up to their max_context_window, which
OpenAI Codex's model catalog (codex-rs/models-manager/models.json) and the
Sign in with ChatGPT model list report; Pi's catalog records only the smaller
default context_window. These are not API-key context limits. They apply to
the `openai` provider, which the openai shortcut signs in to with Sign in with
ChatGPT, and to the legacy `openai-codex` provider.

Legacy `openai-codex` (`openai-codex-responses`) also sends `text.verbosity: "low"`
by default, matching `default_verbosity` in Codex's catalog, whereas Pi's
`openai` (`openai-responses`) driver omits `text.verbosity` and falls back to
the API's `medium` default. Setting `samplingParams.text.verbosity` in
`providers.openai.modelOverrides` restores that parity natively in Pi without
a runtime extension/shim, while preserving any explicit user verbosity setting.

The models are those in Pi's own subscription catalog (the `openai-codex` entry
of the profile's models-store.json, which Pi refreshes), plus any custom
subscription chat models declared in `providers.openai.models` (such as newly
released `gpt-6.3-astra` before Pi's catalog ships it), so models Pi adds are
covered without a pi-shared release, retired ones are not re-added, and a
profile Pi has not run in yet gets nothing. Each model's ceiling is the
max_context_window the local Codex CLI cached from the ChatGPT model list
(~/.codex/models_cache.json) when it lists the model, and otherwise
SUBSCRIPTION_MAX_CONTEXT, the ceiling that list reports for every long-context
subscription model so far.

`pi openai --set-context=standard|max` records its choice in the profile's
CHOICE_FILE, so models added later follow it; without one they get their max.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import sys

from pi_cli import atomic_write, dump, parse_openai_subscription_model, read_owned


CODEX_STANDARD_CONTEXT = 272000
SUBSCRIPTION_MAX_CONTEXT = 872000
SUBSCRIPTION_DEFAULT_VERBOSITY = "low"
VALID_VERBOSITIES = ("low", "medium", "high")
SUBSCRIPTION_PROVIDERS = ("openai", "openai-codex")
CHOICE_FILE = "pi-shared-openai-context.json"
CONTEXT_LIMIT = 10_000_000  # Rejects corrupt catalog values.


def _window(value) -> int | None:
    return value if type(value) is int and 0 < value <= CONTEXT_LIMIT else None


def _verbosity(value) -> str | None:
    return value if isinstance(value, str) and value in VALID_VERBOSITIES else None


def _catalog(path: Path, provider: str | None, key: str) -> dict[str, dict]:
    """Return a catalog's models by `key`, or {} when it is missing, unsafe or malformed."""
    try:
        data = json.loads(read_owned(path, missing=True) or b"{}")
    except (OSError, ValueError):
        return {}
    if provider is not None:
        data = data.get(provider) if isinstance(data, dict) else None
    models = data.get("models") if isinstance(data, dict) else None
    return {m[key]: m for m in models if isinstance(m, dict) and isinstance(m.get(key), str)} \
        if isinstance(models, list) else {}


def _codex_home(codex_home: Path | None) -> Path:
    return codex_home if codex_home is not None else Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")


def subscription_contexts(profile: Path, codex_home: Path | None = None) -> dict[str, tuple[int, int]]:
    """Map each subscription model in Pi's catalog to its (standard, max) context windows."""
    codex = {slug: ceiling for slug, model in _catalog(_codex_home(codex_home) / "models_cache.json", None, "slug").items()
             if (ceiling := _window(model.get("max_context_window")))}
    contexts = {}
    for model_id, model in _catalog(Path(profile) / "models-store.json", "openai-codex", "id").items():
        standard = _window(model.get("contextWindow"))
        if model.get("type", "chat") != "chat" or standard is None:
            continue
        # Short-context models (such as Spark) get a ceiling only when Codex reports one.
        ceiling = codex.get(model_id) or (
            SUBSCRIPTION_MAX_CONTEXT if standard >= CODEX_STANDARD_CONTEXT else None)
        if ceiling and ceiling >= standard:
            contexts[model_id] = (standard, ceiling)
    return contexts


def subscription_verbosities(profile: Path, openai_entry: dict | None = None,
                             codex_home: Path | None = None) -> dict[str, str]:
    """Map each ChatGPT subscription chat model on `openai` to its default text verbosity."""
    codex = {slug: level for slug, model in _catalog(_codex_home(codex_home) / "models_cache.json", None, "slug").items()
             if (level := _verbosity(model.get("default_verbosity")))}
    verbosities: dict[str, str] = {}
    for model_id, model in _catalog(Path(profile) / "models-store.json", "openai-codex", "id").items():
        if model.get("type", "chat") != "chat":
            continue
        verbosities[model_id] = codex.get(model_id, SUBSCRIPTION_DEFAULT_VERBOSITY)
    custom_models = openai_entry.get("models") if isinstance(openai_entry, dict) else None
    if isinstance(custom_models, list):
        for model in custom_models:
            if not isinstance(model, dict):
                continue
            model_id = model.get("id")
            if (isinstance(model_id, str)
                    and model.get("type", "chat") == "chat"
                    and model.get("api") in (None, "openai-responses")
                    and parse_openai_subscription_model(model_id) is not None):
                verbosities.setdefault(model_id, codex.get(model_id, SUBSCRIPTION_DEFAULT_VERBOSITY))
    return verbosities


def _with_default_verbosity(override: dict, level: str, model: str, path: Path) -> dict | None:
    """Return an updated override with `samplingParams.text.verbosity`, or None if already set."""
    sampling = override.get("samplingParams")
    if sampling is None:
        return {**override, "samplingParams": {"text": {"verbosity": level}}}
    if not isinstance(sampling, dict):
        raise ValueError(f"Expected openai {model} samplingParams object: {path}")
    text = sampling.get("text")
    if text is None:
        return {**override, "samplingParams": {**sampling, "text": {"verbosity": level}}}
    if not isinstance(text, dict):
        raise ValueError(f"Expected openai {model} samplingParams.text object: {path}")
    if "verbosity" in text:
        return None
    return {**override, "samplingParams": {**sampling, "text": {**text, "verbosity": level}}}


def saved_choice(profile: Path) -> str:
    """The mode the last `pi openai --set-context` saved for this profile (max when none)."""
    raw = read_owned(Path(profile) / CHOICE_FILE, missing=True)
    if not raw:
        return "max"
    choice = json.loads(raw)
    if not isinstance(choice, dict) or choice.get("mode") not in ("standard", "max"):
        raise ValueError(f"Expected {{\"mode\": \"standard\"|\"max\"}} in {Path(profile) / CHOICE_FILE}")
    return choice["mode"]


def configure(path: Path, *, check: bool = False, mode: str | None = None,
              codex_home: Path | None = None) -> int:
    """Fill absent subscription contexts/verbosity, or explicitly set and save every context to standard or max."""
    if mode not in (None, "standard", "max") or (check and mode is not None):
        raise ValueError("Codex context mode must be standard or max")
    if path.is_symlink():
        raise ValueError(f"Refusing symlinked native model config: {path}")
    ancestor = path.resolve().parent
    while not ancestor.exists():
        ancestor = ancestor.parent
    info = ancestor.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o022 or not stat.S_ISDIR(info.st_mode):
        raise ValueError(f"Unsafe native model config directory: {ancestor}")
    raw = read_owned(path, missing=True)
    config = json.loads(raw) if raw else {}
    if not isinstance(config, dict):
        raise ValueError(f"Expected a model config object: {path}")
    providers = config.get("providers", {})
    if not isinstance(providers, dict):
        raise ValueError(f"Expected providers object: {path}")
    choice = saved_choice(path.parent) if mode is None else mode
    contexts = subscription_contexts(path.parent, codex_home)
    openai_raw = providers.get("openai", {})
    if not isinstance(openai_raw, dict):
        raise ValueError(f"Expected openai provider object: {path}")
    verbosities = subscription_verbosities(path.parent, openai_raw, codex_home)
    overrides_by_provider = {}
    for provider in SUBSCRIPTION_PROVIDERS:
        entry = providers.get(provider, {})
        if not isinstance(entry, dict):
            raise ValueError(f"Expected {provider} provider object: {path}")
        overrides = entry.get("modelOverrides", {})
        if not isinstance(overrides, dict):
            raise ValueError(f"Expected {provider} modelOverrides object: {path}")
        managed = set(contexts) | (set(verbosities) if provider == "openai" else set())
        for model, value in overrides.items():
            if model in managed and not isinstance(value, dict):
                raise ValueError(f"Expected {provider} {model} override object: {path}")
        overrides_by_provider[provider] = (entry, overrides)
    legacy = overrides_by_provider["openai-codex"][1]
    targets = {model: windows[choice == "max"] for model, windows in contexts.items()}
    changes = {}
    for provider, (entry, overrides) in overrides_by_provider.items():
        if mode is None:
            provider_targets = dict(targets)
            if provider == "openai":
                # Moving to Sign in with ChatGPT keeps the context the owner chose for openai-codex.
                provider_targets.update({model: value["contextWindow"] for model, value in legacy.items()
                                         if model in contexts and value.get("contextWindow") in contexts[model]})
            context_missing = {model for model in provider_targets if "contextWindow" not in overrides.get(model, {})}
        else:
            provider_targets = targets
            context_missing = {model for model, size in targets.items()
                               if overrides.get(model, {}).get("contextWindow") != size}
        updated_overrides = {**overrides}
        changed_models: set[str] = set()
        for model in context_missing:
            updated_overrides[model] = {**updated_overrides.get(model, {}), "contextWindow": provider_targets[model]}
            changed_models.add(model)
        if provider == "openai":
            for model, level in verbosities.items():
                current = updated_overrides.get(model, {})
                with_verbosity = _with_default_verbosity(current, level, model, path)
                if with_verbosity is not None:
                    updated_overrides[model] = with_verbosity
                    changed_models.add(model)
        if changed_models:
            changes[provider] = (entry, updated_overrides, changed_models)
    if changes and not check:
        config = dict(config)
        providers = dict(providers)
        for provider, (entry, updated_overrides, _) in changes.items():
            providers[provider] = {**entry, "modelOverrides": updated_overrides}
        config["providers"] = providers
        atomic_write(path, dump(config))
    if mode is not None:
        try:
            unchanged = saved_choice(path.parent) == mode
        except ValueError:
            unchanged = False  # An explicit choice replaces a malformed one.
        if not unchanged:
            atomic_write(path.parent / CHOICE_FILE, dump({"mode": mode}))
    return sum(len(change[2]) for change in changes.values())


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3) or (len(sys.argv) == 3 and sys.argv[2] != "--check"):
        raise SystemExit("Usage: pi_codex_context.py <native-profile-models.json> [--check]")
    try:
        count = configure(Path(sys.argv[1]).expanduser(), check=len(sys.argv) == 3)
    except (OSError, ValueError) as exc:
        raise SystemExit(f"Codex context policy: {exc}")
    print(f"Codex context overrides: {count} {'missing' if len(sys.argv) == 3 else 'added'}")
