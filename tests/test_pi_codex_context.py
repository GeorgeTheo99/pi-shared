"""Portable, offline ChatGPT subscription context policy."""
import json
from pathlib import Path
import stat
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from pi_codex_context import (
    CHOICE_FILE,
    configure,
    saved_choice,
    subscription_contexts,
    subscription_verbosities,
)


LOW_VERBOSITY = {"samplingParams": {"text": {"verbosity": "low"}}}

# Pi's subscription catalog in these tests: (id, default context).
CATALOG = (("gpt-6-sol", 272000), ("gpt-6-luna", 272000), ("gpt-6.1-sol", 500000))
MAX = {model: 872000 for model, _ in CATALOG}
STANDARD = dict(CATALOG)


@pytest.fixture(autouse=True)
def isolated_codex_home(tmp_path, monkeypatch):
    # Never read this machine's Codex CLI model cache.
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex"))
    return tmp_path / "codex"


def pi_catalog(profile, *models):
    """Write Pi's refreshed subscription catalog (models-store.json) for `profile`."""
    profile.mkdir(parents=True, exist_ok=True)
    (profile / "models-store.json").write_text(json.dumps({"openai-codex": {"models": [
        {"id": model[0], "contextWindow": model[1], "type": model[2] if len(model) > 2 else "chat"}
        for model in models or CATALOG]}}))
    (profile / "models-store.json").chmod(0o600)


def codex_cache(codex_home, **ceilings):
    codex_home.mkdir(parents=True, exist_ok=True)
    (codex_home / "models_cache.json").write_text(json.dumps({"models": [
        {"slug": model, "context_window": 272000, "max_context_window": ceiling}
        for model, ceiling in ceilings.items()]}))


def windows(overrides, models=MAX):
    return {model: overrides[model]["contextWindow"] for model in models}


def test_new_profile_gets_subscription_ceilings(tmp_path):
    profile = tmp_path / "agent"
    pi_catalog(profile)
    path = profile / "models.json"
    assert configure(path, check=True) == len(CATALOG)
    assert not path.exists()
    assert configure(path) == len(CATALOG)
    providers = json.loads(path.read_text())["providers"]
    assert set(providers) == {"openai"}
    assert providers["openai"]["modelOverrides"] == {
        model: {"contextWindow": size, **LOW_VERBOSITY} for model, size in MAX.items()}
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    before = path.read_bytes()
    assert configure(path) == 0
    assert path.read_bytes() == before


def test_profile_pi_has_not_run_in_gets_nothing(tmp_path):
    path = tmp_path / "models.json"
    assert configure(path) == 0
    assert not path.exists()
    path.write_text('{"providers":{}}')
    assert configure(path) == 0
    assert path.read_text() == '{"providers":{}}'


def test_preserves_explicit_overrides_custom_models_and_other_providers(tmp_path):
    pi_catalog(tmp_path)
    path = tmp_path / "models.json"
    original = {"providers": {
        "openai": {"modelOverrides": {"gpt-6-sol": {"contextWindow": 272000}}},
        "openai-codex": {"models": [{"id": "gpt-6.3-astra"}], "headers": {"x-test": "value"},
                         "modelOverrides": {"gpt-6-sol": {"contextWindow": 872000, "name": "mine"},
                                            "gpt-6-luna": {"name": "Luna"},
                                            "gpt-5.6-sol": {"contextWindow": 872000}}},
        "other": {"models": []}}}
    path.write_text(json.dumps(original))
    assert configure(path) == len(CATALOG)
    result = json.loads(path.read_text())["providers"]
    assert result["other"] == original["providers"]["other"]
    assert result["openai"]["modelOverrides"]["gpt-6-sol"] == {"contextWindow": 272000, **LOW_VERBOSITY}
    assert result["openai"]["modelOverrides"]["gpt-6-luna"] == {"contextWindow": 872000, **LOW_VERBOSITY}
    assert result["openai-codex"] == original["providers"]["openai-codex"]
    assert set(result["openai"]["modelOverrides"]) == set(STANDARD)
    assert configure(path, check=True) == 0  # Missing legacy overrides never count.


def test_openai_inherits_the_legacy_codex_choice(tmp_path):
    pi_catalog(tmp_path)
    path = tmp_path / "models.json"
    legacy = {model: {"contextWindow": standard} for model, standard in CATALOG}
    legacy["gpt-6-sol"] = {"contextWindow": 300000}  # Not a standard/max choice: openai gets the ceiling.
    path.write_text(json.dumps({"providers": {"openai-codex": {"modelOverrides": legacy}}}))
    assert configure(path) == len(CATALOG)
    providers = json.loads(path.read_text())["providers"]
    assert providers["openai-codex"]["modelOverrides"] == legacy
    assert windows(providers["openai"]["modelOverrides"]) == {**STANDARD, "gpt-6-sol": 872000}


@pytest.mark.parametrize("legacy", [[], {"modelOverrides": []}, {"modelOverrides": {"gpt-6-sol": 1}}])
def test_malformed_legacy_settings_do_not_block_openai(tmp_path, legacy):
    pi_catalog(tmp_path)
    path = tmp_path / "models.json"
    path.write_text(json.dumps({"providers": {"openai-codex": legacy}}))
    assert configure(path) == len(CATALOG)
    providers = json.loads(path.read_text())["providers"]
    assert providers["openai-codex"] == legacy
    assert windows(providers["openai"]["modelOverrides"]) == MAX


@pytest.mark.parametrize("body", ["[]", '{"providers":[]}',
                                  '{"providers":{"openai":{"modelOverrides":[]}}}',
                                  '{"providers":{"openai":{"modelOverrides":{"gpt-6-sol":1}}}}',
                                  '{"providers":{"openai":{"modelOverrides":{"gpt-6-sol":{"samplingParams":1}}}}}',
                                  '{"providers":{"openai":{"modelOverrides":{"gpt-6-sol":{"samplingParams":{"text":1}}}}}}',
                                  '{"providers":{"openai":[]}}'])
def test_invalid_existing_config_is_unchanged(tmp_path, body):
    pi_catalog(tmp_path)
    path = tmp_path / "models.json"
    path.write_text(body)
    with pytest.raises(ValueError):
        configure(path, check=True)
    assert path.read_text() == body


def test_explicit_mode_switch_updates_only_subscription_windows_and_is_saved(tmp_path):
    pi_catalog(tmp_path)
    path = tmp_path / "models.json"
    original = {"providers": {
        "openai": {"modelOverrides": {
            "gpt-6-sol": {"contextWindow": 123456, "name": "Custom Sol"},
            "custom-model": {"contextWindow": 45000}}},
        "openai-codex": {"modelOverrides": {"gpt-6-sol": {"contextWindow": 300000}}},
        "other": {"modelOverrides": {"gpt-6-sol": {"contextWindow": 1000}}}}}
    path.write_text(json.dumps(original))
    assert configure(path, mode="standard") == len(CATALOG)
    providers = json.loads(path.read_text())["providers"]
    assert providers["other"] == original["providers"]["other"]
    assert providers["openai-codex"] == original["providers"]["openai-codex"]
    overrides = providers["openai"]["modelOverrides"]
    assert overrides["custom-model"] == {"contextWindow": 45000}
    assert overrides["gpt-6-sol"]["name"] == "Custom Sol"
    assert windows(overrides) == STANDARD  # A 500K model stays at 500K.
    assert saved_choice(tmp_path) == "standard"
    assert stat.S_IMODE((tmp_path / CHOICE_FILE).stat().st_mode) == 0o600
    before = path.read_bytes()
    assert configure(path, mode="standard") == 0
    assert path.read_bytes() == before
    assert configure(path) == 0  # An installer update or launch preserves the selected standard mode.
    assert path.read_bytes() == before
    assert configure(path, mode="max") == len(CATALOG)
    providers = json.loads(path.read_text())["providers"]
    assert providers["openai-codex"] == original["providers"]["openai-codex"]
    assert windows(providers["openai"]["modelOverrides"]) == MAX
    assert saved_choice(tmp_path) == "max"


@pytest.mark.parametrize("mode,expected,old", [("standard", STANDARD, MAX), ("max", MAX, STANDARD)])
def test_saved_choice_precedes_legacy_when_catalog_arrives(tmp_path, mode, expected, old):
    path = tmp_path / "models.json"
    legacy = {"modelOverrides": {model: {"contextWindow": size} for model, size in old.items()}}
    path.write_text(json.dumps({"providers": {"openai-codex": legacy}}))
    assert configure(path, mode=mode) == 0
    pi_catalog(tmp_path)
    assert configure(path) == len(CATALOG)
    providers = json.loads(path.read_text())["providers"]
    assert providers["openai-codex"] == legacy
    assert windows(providers["openai"]["modelOverrides"]) == expected


def test_models_added_later_follow_the_saved_choice(tmp_path):
    pi_catalog(tmp_path)
    path = tmp_path / "models.json"
    configure(path, mode="standard")
    pi_catalog(tmp_path, *CATALOG, ("gpt-7-nova", 500000))
    assert configure(path) == 1
    providers = json.loads(path.read_text())["providers"]
    assert providers["openai"]["modelOverrides"]["gpt-7-nova"] == {"contextWindow": 500000, **LOW_VERBOSITY}
    assert "openai-codex" not in providers
    configure(path, mode="max")
    pi_catalog(tmp_path, *CATALOG, ("gpt-7.1-nova", 272000))
    assert configure(path) == 1
    overrides = json.loads(path.read_text())["providers"]["openai"]["modelOverrides"]
    assert overrides["gpt-7.1-nova"] == {"contextWindow": 872000, **LOW_VERBOSITY}


@pytest.mark.parametrize("body", ["[]", '{"mode": "short"}', "not json"])
def test_malformed_saved_choice_fails_closed_until_replaced(tmp_path, body):
    pi_catalog(tmp_path)
    path = tmp_path / "models.json"
    (tmp_path / CHOICE_FILE).write_text(body)
    (tmp_path / CHOICE_FILE).chmod(0o600)
    with pytest.raises(ValueError):
        configure(path)
    assert not path.exists()
    configure(path, mode="standard")
    assert saved_choice(tmp_path) == "standard"


@pytest.mark.parametrize("mode", ["short", "maximum", ""])
def test_invalid_explicit_mode_does_not_change_config(tmp_path, mode):
    path = tmp_path / "models.json"
    path.write_text('{"providers":{}}')
    with pytest.raises(ValueError):
        configure(path, mode=mode)
    assert path.read_text() == '{"providers":{}}'
    assert not (tmp_path / CHOICE_FILE).exists()


def test_refuses_symlinked_config(tmp_path):
    target = tmp_path / "gateway-models.json"
    target.write_text('{"providers":{}}')
    link = tmp_path / "models.json"
    link.symlink_to(target)
    with pytest.raises(ValueError, match="symlinked"):
        configure(link)
    assert target.read_text() == '{"providers":{}}'


def test_catalog_filters_short_context_non_chat_and_malformed_models(tmp_path):
    pi_catalog(tmp_path, ("gpt-6.1-sol", 500000), ("gpt-5.3-codex-spark", 128000),
               ("gpt-6-image", 272000, "image"), ("bad", "272000"))
    assert subscription_contexts(tmp_path) == {"gpt-6.1-sol": (500000, 872000)}


def test_codex_cache_reports_each_models_ceiling(tmp_path, isolated_codex_home):
    pi_catalog(tmp_path, ("gpt-6.1-sol", 500000), ("gpt-5.3-codex-spark", 128000),
               ("gpt-7-nova", 272000), ("gpt-6-sol", 272000))
    codex_cache(isolated_codex_home, **{"gpt-6.1-sol": 1050000, "gpt-5.3-codex-spark": 256000,
                                        "gpt-7-nova": "huge", "gpt-6-sol": 10**12})
    assert subscription_contexts(tmp_path) == {
        "gpt-6.1-sol": (500000, 1050000), "gpt-5.3-codex-spark": (128000, 256000),
        "gpt-7-nova": (272000, 872000), "gpt-6-sol": (272000, 872000)}  # Invalid cached values fall back.
    path = tmp_path / "models.json"
    assert configure(path) == 4
    providers = json.loads(path.read_text())["providers"]
    assert set(providers) == {"openai"}
    assert providers["openai"]["modelOverrides"]["gpt-6.1-sol"]["contextWindow"] == 1050000


@pytest.mark.parametrize("store", ["[]", '{"openai-codex": []}', '{"openai-codex": {"models": {}}}', "not json"])
def test_malformed_pi_catalog_gives_no_models(tmp_path, store):
    (tmp_path / "models-store.json").write_text(store)
    (tmp_path / "models-store.json").chmod(0o600)
    assert subscription_contexts(tmp_path) == {}


def test_unsafe_pi_catalog_is_ignored(tmp_path):
    pi_catalog(tmp_path)
    (tmp_path / "models-store.json").chmod(0o666)
    assert subscription_contexts(tmp_path) == {}


def test_verbosity_preserves_user_choices_and_covers_custom_subscription_models(tmp_path, isolated_codex_home):
    pi_catalog(tmp_path, ("gpt-6.2-astra", 272000), ("gpt-6-sol", 272000))
    isolated_codex_home.mkdir(parents=True, exist_ok=True)
    (isolated_codex_home / "models_cache.json").write_text(json.dumps({"models": [
        {"slug": "gpt-6.2-astra", "default_verbosity": "low"},
        {"slug": "gpt-6-sol", "default_verbosity": "invalid"},
    ]}))
    path = tmp_path / "models.json"
    path.write_text(json.dumps({"providers": {"openai": {
        "models": [
            {"id": "gpt-6.3-astra", "api": "openai-responses", "type": "chat"},
            {"id": "gpt-4o", "api": "openai-responses", "type": "chat"},
            {"id": "gpt-6.4-astra", "api": "openai-completions", "type": "chat"},
        ],
        "modelOverrides": {
            "gpt-6.2-astra": {"contextWindow": 872000, "samplingParams": {"text": {"verbosity": "high"}}},
            "gpt-6-sol": {"contextWindow": 872000, "samplingParams": {"top_p": 0.9, "text": {"format": {"type": "text"}}}},
        },
    }}}))
    assert subscription_verbosities(tmp_path, json.loads(path.read_text())["providers"]["openai"]) == {
        "gpt-6.2-astra": "low", "gpt-6-sol": "low", "gpt-6.3-astra": "low"}
    # Only gpt-6-sol and the custom gpt-6.3-astra need verbosity defaults.
    assert configure(path) == 2
    overrides = json.loads(path.read_text())["providers"]["openai"]["modelOverrides"]
    assert overrides["gpt-6.2-astra"] == {"contextWindow": 872000, "samplingParams": {"text": {"verbosity": "high"}}}
    assert overrides["gpt-6-sol"] == {
        "contextWindow": 872000,
        "samplingParams": {"top_p": 0.9, "text": {"format": {"type": "text"}, "verbosity": "low"}},
    }
    assert overrides["gpt-6.3-astra"] == LOW_VERBOSITY
    assert "gpt-4o" not in overrides
    assert "gpt-6.4-astra" not in overrides
    before = path.read_bytes()
    assert configure(path) == 0
    assert path.read_bytes() == before
