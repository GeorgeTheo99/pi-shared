"""Install ChatGPT subscription context ceilings without replacing user choices.

ChatGPT subscription models accept up to their max_context_window, which
OpenAI Codex's model catalog (codex-rs/models-manager/models.json) and the
Sign in with ChatGPT model list report; Pi's catalog records only the smaller
default context_window. These are not API-key context limits. They apply to
the `openai` provider, which the openai shortcut signs in to with Sign in with
ChatGPT, and to the legacy `openai-codex` provider.

The models come from Pi's own subscription catalog (the `openai-codex` entry
of the profile's models-store.json, refreshed by Pi), so models Pi adds later
are covered without a pi-shared release. Each model's ceiling is the
max_context_window the local Codex CLI cached from the ChatGPT model list
(~/.codex/models_cache.json) when it lists the model, and otherwise
SUBSCRIPTION_MAX_CONTEXT, the ceiling that list reports for every long-context
subscription model so far.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import sys

from pi_cli import atomic_write, dump, read_owned


CODEX_STANDARD_CONTEXT = 272000
SUBSCRIPTION_MAX_CONTEXT = 872000
SUBSCRIPTION_PROVIDERS = ("openai", "openai-codex")
# Reviewed subscription models, used when the profile has no Pi catalog yet.
CODEX_MAX_CONTEXT = {
    "gpt-5.6-luna": SUBSCRIPTION_MAX_CONTEXT,
    "gpt-5.6-sol": SUBSCRIPTION_MAX_CONTEXT,
    "gpt-5.6-terra": SUBSCRIPTION_MAX_CONTEXT,
    "gpt-6-astra": SUBSCRIPTION_MAX_CONTEXT,
    "gpt-6-luna": SUBSCRIPTION_MAX_CONTEXT,
    "gpt-6-sol": SUBSCRIPTION_MAX_CONTEXT,
}
CONTEXT_LIMIT = 10_000_000  # Rejects corrupt catalog values.


def _window(value) -> int | None:
    return value if type(value) is int and 0 < value <= CONTEXT_LIMIT else None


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


def subscription_contexts(profile: Path, codex_home: Path | None = None) -> dict[str, tuple[int, int]]:
    """Map each subscription model to its (standard, max) context windows."""
    if codex_home is None:
        codex_home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    codex = {slug: ceiling for slug, model in _catalog(codex_home / "models_cache.json", None, "slug").items()
             if (ceiling := _window(model.get("max_context_window")))}
    standards = {model: CODEX_STANDARD_CONTEXT for model in CODEX_MAX_CONTEXT}
    for model_id, model in _catalog(profile / "models-store.json", "openai-codex", "id").items():
        if model.get("type", "chat") == "chat" and (standard := _window(model.get("contextWindow"))):
            standards[model_id] = standard
    contexts = {}
    for model, standard in standards.items():
        # Short-context models (such as Spark) get a ceiling only when Codex reports one.
        ceiling = codex.get(model) or (
            SUBSCRIPTION_MAX_CONTEXT if standard >= CODEX_STANDARD_CONTEXT else None)
        if ceiling and ceiling >= standard:
            contexts[model] = (standard, ceiling)
    return contexts


def _saved_windows(overrides: dict, contexts: dict) -> dict:
    return {model: value["contextWindow"] for model, value in overrides.items()
            if model in contexts and isinstance(value, dict) and "contextWindow" in value}


def _prefers_standard(overrides: dict, contexts: dict) -> bool:
    """True after pi openai --set-context=standard: every reviewed and saved window is a standard."""
    saved = _saved_windows(overrides, contexts)
    choices = {model: standard for model, (standard, ceiling) in contexts.items() if standard != ceiling}
    reviewed = [model for model in CODEX_MAX_CONTEXT if model in choices]
    return (bool(reviewed) and all(model in saved for model in reviewed)
            # A default Pi later raises still counts, so the choice survives catalog updates.
            and all(saved[model] in (choices[model], CODEX_STANDARD_CONTEXT) for model in saved if model in choices))


def configure(path: Path, *, check: bool = False, mode: str | None = None,
              codex_home: Path | None = None) -> int:
    """Fill absent subscription ceilings, or explicitly set every subscription context to standard or max."""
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
    contexts = subscription_contexts(path.parent, codex_home)
    overrides_by_provider = {}
    for provider in SUBSCRIPTION_PROVIDERS:
        entry = providers.get(provider, {})
        if not isinstance(entry, dict):
            raise ValueError(f"Expected {provider} provider object: {path}")
        overrides = entry.get("modelOverrides", {})
        if not isinstance(overrides, dict):
            raise ValueError(f"Expected {provider} modelOverrides object: {path}")
        for model, value in overrides.items():
            if model in contexts and not isinstance(value, dict):
                raise ValueError(f"Expected {provider} {model} override object: {path}")
        overrides_by_provider[provider] = (entry, overrides)
    legacy = overrides_by_provider["openai-codex"][1]
    changes = {}
    for provider, (entry, overrides) in overrides_by_provider.items():
        if mode is None:
            # New models follow a saved standard choice; otherwise they get their ceiling.
            source = overrides if provider != "openai" or _saved_windows(overrides, contexts) else legacy
            standard_choice = _prefers_standard(source, contexts)
            targets = {model: standard if standard_choice else ceiling
                       for model, (standard, ceiling) in contexts.items()}
            if provider == "openai":
                # Moving to Sign in with ChatGPT keeps the context the owner chose for openai-codex.
                targets.update({model: value["contextWindow"] for model, value in legacy.items()
                                if model in contexts and value.get("contextWindow") in contexts[model]})
            missing = [model for model in targets if "contextWindow" not in overrides.get(model, {})]
        else:
            targets = {model: windows[mode == "max"] for model, windows in contexts.items()}
            missing = [model for model, size in targets.items()
                       if overrides.get(model, {}).get("contextWindow") != size]
        if missing:
            changes[provider] = (entry, overrides, missing, targets)
    if changes and not check:
        config = dict(config)
        providers = dict(providers)
        for provider, (entry, overrides, missing, targets) in changes.items():
            overrides = {**overrides}
            for model in missing:
                overrides[model] = {**overrides.get(model, {}), "contextWindow": targets[model]}
            providers[provider] = {**entry, "modelOverrides": overrides}
        config["providers"] = providers
        atomic_write(path, dump(config))
    return sum(len(change[2]) for change in changes.values())


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3) or (len(sys.argv) == 3 and sys.argv[2] != "--check"):
        raise SystemExit("Usage: pi_codex_context.py <native-profile-models.json> [--check]")
    try:
        count = configure(Path(sys.argv[1]).expanduser(), check=len(sys.argv) == 3)
    except (OSError, ValueError) as exc:
        raise SystemExit(f"Codex context policy: {exc}")
    print(f"Codex context overrides: {count} {'missing' if len(sys.argv) == 3 else 'added'}")
