"""Portable, offline ChatGPT subscription context policy."""
import json
from pathlib import Path
import stat
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from pi_codex_context import CODEX_MAX_CONTEXT, CODEX_STANDARD_CONTEXT, configure, subscription_contexts


SUBSCRIPTION_PROVIDERS = ("openai", "openai-codex")


@pytest.fixture(autouse=True)
def isolated_codex_home(tmp_path, monkeypatch):
    # Never read this machine's Codex CLI model cache.
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex"))
    return tmp_path / "codex"


def pi_catalog(profile, *models):
    """Write Pi's refreshed subscription catalog (models-store.json) for `profile`."""
    profile.mkdir(parents=True, exist_ok=True)
    (profile / "models-store.json").write_text(json.dumps({"openai-codex": {"models": [
        {"id": model, "contextWindow": window, "type": kind} for model, window, kind in models]}}))
    (profile / "models-store.json").chmod(0o600)


def codex_cache(codex_home, **ceilings):
    codex_home.mkdir(parents=True, exist_ok=True)
    (codex_home / "models_cache.json").write_text(json.dumps({"models": [
        {"slug": model, "context_window": 272000, "max_context_window": ceiling}
        for model, ceiling in ceilings.items()]}))


def windows(overrides):
    return {model: overrides[model]["contextWindow"] for model in CODEX_MAX_CONTEXT}


def test_new_profile_gets_subscription_ceilings(tmp_path):
    profile = tmp_path / "agent"
    path = profile / "models.json"
    assert configure(path, check=True) == 2 * len(CODEX_MAX_CONTEXT)
    assert not path.exists()
    assert configure(path) == 2 * len(CODEX_MAX_CONTEXT)
    data = json.loads(path.read_text())
    assert set(data["providers"]) == set(SUBSCRIPTION_PROVIDERS)
    for provider in SUBSCRIPTION_PROVIDERS:
        assert windows(data["providers"][provider]["modelOverrides"]) == CODEX_MAX_CONTEXT
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    before = path.read_bytes()
    assert configure(path) == 0
    assert path.read_bytes() == before


def test_preserves_explicit_overrides_custom_models_and_other_providers(tmp_path):
    path = tmp_path / "models.json"
    original = {"providers": {
        "openai": {"modelOverrides": {"gpt-6-sol": {"contextWindow": 272000}}},
        "openai-codex": {"models": [{"id": "custom"}], "headers": {"x-test": "value"},
                         "modelOverrides": {"gpt-6-sol": {"contextWindow": 300000, "name": "mine"},
                                            "gpt-6-luna": {"name": "Luna"}}},
        "other": {"models": []}}}
    path.write_text(json.dumps(original))
    assert configure(path) == 2 * (len(CODEX_MAX_CONTEXT) - 1)
    result = json.loads(path.read_text())["providers"]
    assert result["other"] == original["providers"]["other"]
    assert result["openai"]["modelOverrides"]["gpt-6-sol"] == {"contextWindow": 272000}
    assert result["openai"]["modelOverrides"]["gpt-6-luna"] == {"contextWindow": 872000}
    assert result["openai-codex"]["models"] == [{"id": "custom"}]
    assert result["openai-codex"]["headers"] == {"x-test": "value"}
    assert result["openai-codex"]["modelOverrides"]["gpt-6-sol"] == {
        "contextWindow": 300000, "name": "mine"}
    assert result["openai-codex"]["modelOverrides"]["gpt-6-luna"] == {
        "contextWindow": 872000, "name": "Luna"}


def test_openai_inherits_the_legacy_codex_choice(tmp_path):
    path = tmp_path / "models.json"
    legacy = {model: {"contextWindow": CODEX_STANDARD_CONTEXT} for model in CODEX_MAX_CONTEXT}
    legacy["gpt-6-sol"] = {"contextWindow": 300000}  # Not a reviewed choice: openai gets the ceiling.
    path.write_text(json.dumps({"providers": {"openai-codex": {"modelOverrides": legacy}}}))
    assert configure(path) == len(CODEX_MAX_CONTEXT)
    providers = json.loads(path.read_text())["providers"]
    assert providers["openai-codex"]["modelOverrides"] == legacy
    expected = {model: CODEX_STANDARD_CONTEXT for model in CODEX_MAX_CONTEXT}
    expected["gpt-6-sol"] = CODEX_MAX_CONTEXT["gpt-6-sol"]
    assert windows(providers["openai"]["modelOverrides"]) == expected


@pytest.mark.parametrize("body", ["[]", '{"providers":[]}',
                                  '{"providers":{"openai-codex":{"modelOverrides":{"gpt-6-sol":1}}}}',
                                  '{"providers":{"openai":{"modelOverrides":{"gpt-6-sol":1}}}}',
                                  '{"providers":{"openai":[]}}'])
def test_invalid_existing_config_is_unchanged(tmp_path, body):
    path = tmp_path / "models.json"
    path.write_text(body)
    with pytest.raises(ValueError):
        configure(path, check=True)
    assert path.read_text() == body


def test_explicit_mode_switch_updates_only_reviewed_subscription_windows(tmp_path):
    path = tmp_path / "models.json"
    original = {"providers": {
        "openai": {"modelOverrides": {"gpt-6-sol": {"contextWindow": 123456}}},
        "openai-codex": {"modelOverrides": {
            "gpt-6-sol": {"contextWindow": 300000, "name": "Custom Sol"},
            "custom-model": {"contextWindow": 45000}}},
        "other": {"modelOverrides": {"gpt-6-sol": {"contextWindow": 1000}}}}}
    path.write_text(json.dumps(original))
    assert configure(path, mode="standard") == 2 * len(CODEX_MAX_CONTEXT)
    providers = json.loads(path.read_text())["providers"]
    assert providers["other"] == original["providers"]["other"]
    overrides = providers["openai-codex"]["modelOverrides"]
    assert overrides["custom-model"] == {"contextWindow": 45000}
    assert overrides["gpt-6-sol"]["name"] == "Custom Sol"
    standard = {model: CODEX_STANDARD_CONTEXT for model in CODEX_MAX_CONTEXT}
    for provider in SUBSCRIPTION_PROVIDERS:
        assert windows(providers[provider]["modelOverrides"]) == standard
    before = path.read_bytes()
    assert configure(path, mode="standard") == 0
    assert path.read_bytes() == before
    assert configure(path) == 0  # An installer update preserves the user's selected standard mode.
    assert path.read_bytes() == before
    assert configure(path, mode="max") == 2 * len(CODEX_MAX_CONTEXT)
    providers = json.loads(path.read_text())["providers"]
    for provider in SUBSCRIPTION_PROVIDERS:
        assert windows(providers[provider]["modelOverrides"]) == CODEX_MAX_CONTEXT


@pytest.mark.parametrize("mode", ["short", "maximum", ""])
def test_invalid_explicit_mode_does_not_change_config(tmp_path, mode):
    path = tmp_path / "models.json"
    path.write_text('{"providers":{}}')
    with pytest.raises(ValueError):
        configure(path, mode=mode)
    assert path.read_text() == '{"providers":{}}'


def test_refuses_symlinked_config(tmp_path):
    target = tmp_path / "gateway-models.json"
    target.write_text('{"providers":{}}')
    link = tmp_path / "models.json"
    link.symlink_to(target)
    with pytest.raises(ValueError, match="symlinked"):
        configure(link)
    assert target.read_text() == '{"providers":{}}'


def test_models_added_to_pi_catalog_get_subscription_ceilings(tmp_path):
    pi_catalog(tmp_path, ("gpt-6-sol", 272000, "chat"), ("gpt-6.1-sol", 500000, "chat"),
               ("gpt-7-nova", 272000, "chat"), ("gpt-5.3-codex-spark", 128000, "chat"),
               ("gpt-6-image", 272000, "image"), ("bad", "272000", "chat"))
    path = tmp_path / "models.json"
    assert configure(path) == 2 * (len(CODEX_MAX_CONTEXT) + 2)
    for provider in SUBSCRIPTION_PROVIDERS:
        overrides = json.loads(path.read_text())["providers"][provider]["modelOverrides"]
        assert overrides["gpt-6.1-sol"] == {"contextWindow": 872000}
        assert overrides["gpt-7-nova"] == {"contextWindow": 872000}
        # No reported ceiling for a short-context model, and non-chat or malformed entries are ignored.
        assert not {"gpt-5.3-codex-spark", "gpt-6-image", "bad"} & set(overrides)
    pi_catalog(tmp_path, ("gpt-6-sol", 272000, "chat"), ("gpt-7.1-nova", 500000, "chat"))
    assert configure(path) == 2  # A later catalog refresh fills only the new model.


def test_codex_cache_reports_each_models_ceiling(tmp_path, isolated_codex_home):
    pi_catalog(tmp_path, ("gpt-6.1-sol", 500000, "chat"), ("gpt-5.3-codex-spark", 128000, "chat"),
               ("gpt-7-nova", 272000, "chat"))
    codex_cache(isolated_codex_home, **{"gpt-6.1-sol": 1050000, "gpt-5.3-codex-spark": 256000,
                                        "gpt-7-nova": "huge", "gpt-6-sol": 10**12})
    contexts = subscription_contexts(tmp_path)
    assert contexts["gpt-6.1-sol"] == (500000, 1050000)
    assert contexts["gpt-5.3-codex-spark"] == (128000, 256000)
    assert contexts["gpt-7-nova"] == (272000, 872000)  # Invalid cached values fall back.
    assert contexts["gpt-6-sol"] == (272000, 872000)


@pytest.mark.parametrize("store", ["[]", '{"openai-codex": []}', '{"openai-codex": {"models": {}}}', "not json"])
def test_malformed_pi_catalog_falls_back_to_reviewed_models(tmp_path, store):
    (tmp_path / "models-store.json").write_text(store)
    (tmp_path / "models-store.json").chmod(0o600)
    assert set(subscription_contexts(tmp_path)) == set(CODEX_MAX_CONTEXT)


def test_unsafe_pi_catalog_is_ignored(tmp_path):
    pi_catalog(tmp_path, ("gpt-7-nova", 272000, "chat"))
    (tmp_path / "models-store.json").chmod(0o666)
    assert set(subscription_contexts(tmp_path)) == set(CODEX_MAX_CONTEXT)


def test_saved_standard_choice_covers_new_models(tmp_path):
    pi_catalog(tmp_path, ("gpt-6-sol", 272000, "chat"), ("gpt-6.1-sol", 500000, "chat"))
    path = tmp_path / "models.json"
    assert configure(path, mode="standard") == 2 * (len(CODEX_MAX_CONTEXT) + 1)
    for provider in SUBSCRIPTION_PROVIDERS:
        overrides = json.loads(path.read_text())["providers"][provider]["modelOverrides"]
        assert overrides["gpt-6.1-sol"] == {"contextWindow": 500000}  # Its own standard, not 272K.
    pi_catalog(tmp_path, ("gpt-6.1-sol", 500000, "chat"), ("gpt-7-nova", 500000, "chat"))
    assert configure(path) == 2
    for provider in SUBSCRIPTION_PROVIDERS:
        overrides = json.loads(path.read_text())["providers"][provider]["modelOverrides"]
        assert overrides["gpt-7-nova"] == {"contextWindow": 500000}
    assert configure(path, mode="max") == 2 * (len(CODEX_MAX_CONTEXT) + 2)
    pi_catalog(tmp_path, ("gpt-7.1-nova", 272000, "chat"))
    assert configure(path) == 2
    overrides = json.loads(path.read_text())["providers"]["openai"]["modelOverrides"]
    assert overrides["gpt-7.1-nova"] == {"contextWindow": 872000}


def test_standard_choice_survives_a_raised_default_and_reaches_openai(tmp_path):
    path = tmp_path / "models.json"
    legacy = {model: {"contextWindow": CODEX_STANDARD_CONTEXT} for model in CODEX_MAX_CONTEXT}
    path.write_text(json.dumps({"providers": {
        "openai": {"modelOverrides": {"gpt-4o": {"temperature": 0}}},  # Not a context choice.
        "openai-codex": {"modelOverrides": legacy}}}))
    pi_catalog(tmp_path, ("gpt-6-sol", 400000, "chat"), ("gpt-7-nova", 500000, "chat"))
    configure(path)
    providers = json.loads(path.read_text())["providers"]
    for provider in SUBSCRIPTION_PROVIDERS:
        assert providers[provider]["modelOverrides"]["gpt-7-nova"] == {"contextWindow": 500000}
    assert providers["openai"]["modelOverrides"]["gpt-4o"] == {"temperature": 0}
