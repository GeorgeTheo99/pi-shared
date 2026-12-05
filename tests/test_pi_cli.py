"""Hermetic tests for the unified pi-launch CLI (lib/pi_cli.py) and the
pi-catalog --cli-out generator that feeds it.

No test starts a real Pi session or calls a provider: the stock executable is a
Python stub that only echoes argv/env, PI_UPSTREAM_BIN points at that stub, and
HOME is redirected into a temp dir so profile repair (if any) is contained.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
CATALOG = ROOT / "lib/pi_catalog.py"
LAUNCH = ROOT / "bin/pi-launch"

ALIASES = {
    "cloud:test": {"name": "Test", "alias": "test", "provider": "openai", "provider_model_id": "test-1"},
    "cloud:other": {"name": "Other", "alias": "other", "provider": "openai", "provider_model_id": "other-2"},
}


@pytest.fixture(autouse=True)
def no_gateway_discovery(monkeypatch):
    # Some tests call pi_cli in-process with the real HOME: never let them read
    # this machine's gateway discovery file or pick up a host-installed agy.
    monkeypatch.setenv("MODEL_GATEWAY_ENDPOINT_FILE", "")
    monkeypatch.setenv("PI_ANTIGRAVITY_BIN", "")


# Stock Pi's built-in defaults in the stub package (defaultModelPerProvider).
PI_DEFAULTS = {"openai": "gpt-pi-default", "openai-codex": "gpt-pi-default", "anthropic": "claude-pi-default"}


@pytest.fixture
def machine(tmp_path):
    home = tmp_path / "home"
    (home / ".pi").mkdir(parents=True)
    (home / ".pi-omlx/agent").mkdir(parents=True)
    aliases = tmp_path / "aliases.json"
    aliases.write_text(json.dumps(ALIASES))
    config = home / ".pi/launcher.json"
    # A stub "stock Pi" that echoes argv + a few env vars and never runs a model,
    # laid out like the installed package so its built-in default model can be read.
    package = tmp_path / "pi-package"
    (package / "dist/bundle").mkdir(parents=True)
    (package / "dist/core").mkdir()
    (package / "package.json").write_text('{"name": "@earendil-works/pi-coding-agent"}')
    (package / "dist/core/model-resolver.js").write_text(
        f"export const defaultModelPerProvider = {json.dumps(PI_DEFAULTS)};\n")
    upstream = package / "dist/bundle/cli.js"
    upstream.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "print(json.dumps({'argv': sys.argv[1:], 'env': {k: os.environ.get(k) "
        "for k in ('PI_CODING_AGENT_DIR', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY')}}))\n"
    )
    upstream.chmod(0o755)
    env = {k: v for k, v in os.environ.items()
           if not k.startswith("PI_") and k not in {
               "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
               "ANTHROPIC_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
           }}
    env.update(HOME=str(home), PI_LAUNCHER_CONFIG=str(config), PI_UPSTREAM_BIN=str(upstream),
               PI_ANTIGRAVITY_BIN="", CODEX_HOME=str(home / ".codex"))
    return {"home": home, "aliases": aliases, "config": config, "upstream": str(upstream), "env": env}


def render(machine, *args, cli_out=True, launchers=False, **overrides):
    cmd = [sys.executable, str(CATALOG), "--aliases", str(machine["aliases"]),
           "--models-out", str(machine["home"] / ".pi-omlx/agent/models.json"),
           "--provider-name", overrides.get("provider", "model-gateway"),
           "--pi-agent-dir", str(machine["home"] / ".pi-omlx/agent")]
    if cli_out:
        cmd += ["--cli-out", str(machine["config"])]
    if launchers:
        cmd += ["--launchers-out", str(machine["home"] / ".pi/generated/pi-launchers.zsh")]
    cmd += list(args)
    return subprocess.run(cmd, env=machine["env"], capture_output=True, text=True, timeout=30)


def launch(machine, *argv, env_extra=None, upstream=True):
    env = dict(machine["env"])
    if not upstream:
        env.pop("PI_UPSTREAM_BIN", None)
    if env_extra:
        env.update(env_extra)
    return subprocess.run([sys.executable, str(LAUNCH), *argv], env=env, capture_output=True, text=True, timeout=30)


def invocation(result):
    return json.loads(result.stdout.splitlines()[-1])


def test_models_command_capability_matches_supported_interface(machine):
    assert json.loads((ROOT / "lib/pi-launcher-capabilities.json").read_text()) == {"modelsCommand": 1, "directShortcutErrors": 1}
    assert render(machine, "--direct-launchers").returncode == 0
    result = launch(machine, "models", "--direct", "--json", upstream=False)
    assert result.returncode == 0, result.stderr
    assert [row["alias"] for row in json.loads(result.stdout)["models"]] == ["anthropic", "openai"]


# --- generation ------------------------------------------------------------

def test_cli_out_generates_expected_schema(machine):
    assert render(machine, "--no-direct-launchers").returncode == 0
    config = json.loads(machine["config"].read_text())
    assert config["version"] == 1
    assert config["defaultProfile"] is None
    assert set(config["routes"]) == {"other", "test"}
    route = config["routes"]["test"]
    assert route == {"provider": "model-gateway", "model": "test-1",
                     "profile": str(machine["home"] / ".pi-omlx/agent"), "gateway": True}
    assert set(config["generation"]) == {"args", "status", "modelsSha256", "aliasesSha256"}
    assert len(config["generation"]["modelsSha256"]) == 64


def test_direct_launchers_add_native_subscription_routes(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    routes = json.loads(machine["config"].read_text())["routes"]
    # No pinned model: the profile's saved one, else stock Pi's built-in default.
    assert routes["openai"] == {"provider": "openai", "model": None,
                                "profile": None, "gateway": False}
    assert routes["anthropic"] == {"provider": "anthropic", "model": "claude-sonnet-4-6",
                                   "profile": None, "gateway": False}
    assert render(machine, "--no-direct-launchers").returncode == 0
    assert not {"openai", "anthropic"} & json.loads(machine["config"].read_text())["routes"].keys()


def test_existing_gateway_anthropic_alias_survives_without_direct_but_refuses_collision(machine):
    aliases = {"cloud:claude": {"alias": "anthropic", "provider": "anthropic",
                                "provider_model_id": "claude-x"}}
    machine["aliases"].write_text(json.dumps(aliases))
    assert render(machine, "--no-direct-launchers").returncode == 0
    before = machine["config"].read_bytes()
    assert json.loads(before)["routes"]["anthropic"]["gateway"] is True
    result = render(machine, "--direct-launchers")
    assert result.returncode != 0 and "conflicts" in result.stderr
    assert machine["config"].read_bytes() == before


def test_cli_and_zsh_render_identical_routes(machine):
    assert render(machine, "--direct-launchers", launchers=True).returncode == 0
    zsh = (machine["home"] / ".pi/generated/pi-launchers.zsh").read_text()
    routes = json.loads(machine["config"].read_text())["routes"]
    for alias in ("test", "other"):
        assert f"\npi-{alias}() {{" in zsh and alias in routes


# --- argv routing ----------------------------------------------------------

def test_exact_alias_injects_provider_and_model_before_user_args(machine):
    assert render(machine).returncode == 0
    inv = invocation(launch(machine, "test", "hello", "--thinking", "high"))
    assert inv["argv"] == ["--provider", "model-gateway", "--model", "test-1",
                           "hello", "--thinking", "high"]


def test_unknown_positional_prompt_passes_through_unchanged(machine):
    assert render(machine).returncode == 0
    inv = invocation(launch(machine, "explain this file"))
    assert inv["argv"] == ["explain this file"]


@pytest.mark.parametrize("shortcut", ["openai", "anthropic"])
@pytest.mark.parametrize("args", [("do not send this",), ("-p", "do not send this", "--export", "")])
def test_disabled_direct_shortcut_is_not_a_literal_prompt(machine, shortcut, args):
    assert render(machine, "--no-direct-launchers").returncode == 0
    result = launch(machine, shortcut, *args)
    assert result.returncode == 1
    assert f"pi {shortcut} is unavailable" in result.stderr
    assert "pi models --direct" in result.stderr
    assert not result.stdout
    assert invocation(launch(machine, "--", shortcut))["argv"] == ["--", shortcut]


def test_double_dash_literal_bypasses_alias_resolution(machine):
    assert render(machine).returncode == 0
    inv = invocation(launch(machine, "--", "test"))
    assert inv["argv"] == ["--", "test"]  # 'test' stays a literal prompt, not the route


def test_stock_command_is_never_intercepted(machine):
    assert render(machine).returncode == 0
    for command in ("list", "help", "version"):
        inv = invocation(launch(machine, command))
        assert inv["argv"] == [command]


def test_explicit_model_wins_over_alias_and_skips_profile_switch(machine):
    assert render(machine).returncode == 0
    # The alias is still selected (consumed), but an explicit --provider/--model
    # wins over the route's injection and suppresses the implicit profile switch.
    inv = invocation(launch(machine, "test", "--provider", "x", "--model", "y"))
    assert inv["argv"] == ["--provider", "x", "--model", "y"]
    assert inv["env"]["PI_CODING_AGENT_DIR"] is None


def test_anthropic_preset_preserves_api_fallback_and_explicit_selection(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    inv = invocation(launch(machine, "anthropic", env_extra={"ANTHROPIC_API_KEY": "test-key"}))
    assert inv["argv"] == ["--provider", "anthropic", "--model", "claude-sonnet-4-6"]
    assert inv["env"]["ANTHROPIC_API_KEY"] == "test-key"
    assert invocation(launch(machine, "anthropic", "--model", "claude-opus-4-6"))["argv"] == [
        "--provider", "anthropic", "--model", "claude-opus-4-6"]
    assert invocation(launch(machine, "anthropic", "--provider", "other", "--model", "custom"))["argv"] == [
        "--provider", "other", "--model", "custom"]


@pytest.mark.parametrize("provider,model,expected", [
    ("anthropic", "claude-opus-4-6", "claude-opus-4-6"),
    ("openai-codex", "gpt-6-sol", "claude-sonnet-4-6"),
])
def test_anthropic_preset_uses_native_saved_model(machine, provider, model, expected):
    assert render(machine, "--direct-launchers").returncode == 0
    profile = machine["home"] / ".pi/agent"
    profile.mkdir()
    (profile / "settings.json").write_text(json.dumps({"defaultProvider": provider, "defaultModel": model}))
    assert invocation(launch(machine, "anthropic"))["argv"] == [
        "--provider", "anthropic", "--model", expected]
    listing = json.loads(launch(machine, "models", "--direct", "--json", upstream=False).stdout)
    route = next(row for row in listing["models"] if row["alias"] == "anthropic")
    assert route["model"] == expected
    assert route["default"] is (provider == "anthropic")
    assert f"anthropic\tanthropic/{expected}" in launch(machine, "--launcher-list", upstream=False).stdout


def test_openai_preset_unsets_api_key_env(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    inv = invocation(launch(machine, "openai", env_extra={
        "OPENAI_API_KEY": "secret", "OPENAI_BASE_URL": "https://invalid.example"}))
    assert inv["argv"] == ["--provider", "openai", "--model", "gpt-pi-default"]
    assert inv["env"]["OPENAI_API_KEY"] is None and inv["env"]["OPENAI_BASE_URL"] is None


@pytest.mark.parametrize("auth,provider", [
    ({}, "openai"),
    ({"openai": {"type": "oauth"}, "openai-codex": {"type": "oauth"}}, "openai"),
    ({"openai-codex": {"type": "oauth"}}, "openai-codex"),
    ({"openai": {"type": "api_key", "key": "stored"}, "openai-codex": {"type": "oauth"}}, "openai-codex"),
])
def test_openai_preset_uses_the_subscription_login(machine, auth, provider):
    assert render(machine, "--direct-launchers").returncode == 0
    profile = machine["home"] / ".pi/agent"
    profile.mkdir()
    (profile / "auth.json").write_text(json.dumps(auth))
    inv = invocation(launch(machine, "openai", env_extra={"OPENAI_API_KEY": "secret"}))
    assert inv["argv"] == ["--provider", provider, "--model", "gpt-pi-default"]
    assert inv["env"]["OPENAI_API_KEY"] is None


@pytest.mark.parametrize("auth,saved", [
    ({"openai": {"type": "oauth"}}, "openai"),
    ({"openai-codex": {"type": "oauth"}}, "openai-codex"),
    ({}, None),
    ({"openai": {"type": "api_key", "key": "stored"}}, None),
])
def test_openai_default_is_saved_only_with_a_plan_login(machine, auth, saved):
    assert render(machine, "--direct-launchers").returncode == 0
    profile = machine["home"] / ".pi/agent"
    profile.mkdir()
    (profile / "auth.json").write_text(json.dumps(auth))
    result = launch(machine, "openai", "--default")
    settings = profile / "settings.json"
    if saved:
        assert result.returncode == 0, result.stderr
        assert json.loads(settings.read_text())["defaultProvider"] == saved
    else:
        assert result.returncode != 0 and "/login openai" in result.stderr
        assert not settings.exists()


def test_openai_model_override_stays_on_the_plan(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    profile = machine["home"] / ".pi/agent"
    profile.mkdir()
    (profile / "auth.json").write_text(json.dumps({"openai-codex": {"type": "oauth"}}))
    inv = invocation(launch(machine, "openai", "--model", "gpt-6-sol", env_extra={"OPENAI_API_KEY": "secret"}))
    assert inv["argv"] == ["--provider", "openai-codex", "--model", "gpt-6-sol"]
    assert inv["env"]["OPENAI_API_KEY"] is None
    # An explicit provider still wins, as a stock selection.
    inv = invocation(launch(machine, "openai", "--provider", "other", "--model", "custom"))
    assert inv["argv"] == ["--provider", "other", "--model", "custom"]


def test_missing_model_uses_stock_pi_default(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    # Stock Pi rejects --provider without --model; the launcher adds Pi's own default.
    assert invocation(launch(machine, "--provider", "anthropic", "hi"))["argv"] == [
        "--model", "claude-pi-default", "--provider", "anthropic", "hi"]
    # Stock Pi's last --provider wins; --provider=x is not its option, so nothing is added.
    assert invocation(launch(machine, "--provider", "anthropic", "--provider", "openai-codex"))["argv"] == [
        "--model", "gpt-pi-default", "--provider", "anthropic", "--provider", "openai-codex"]
    assert invocation(launch(machine, "--provider=openai-codex"))["argv"] == ["--provider=openai-codex"]
    assert invocation(launch(machine, "--provider"))["argv"] == ["--provider"]
    assert invocation(launch(machine, "--", "--provider", "openai"))["argv"] == ["--", "--provider", "openai"]
    assert invocation(launch(machine, "--provider", "unknown"))["argv"] == ["--provider", "unknown"]
    profile = machine["home"] / ".pi/agent"
    profile.mkdir()
    (profile / "auth.json").write_text(json.dumps({"openai": {"type": "oauth"}}))
    result = launch(machine, "openai", "--default")
    assert result.returncode == 0 and "Saved Pi default: openai/gpt-pi-default" in result.stderr
    assert json.loads((profile / "settings.json").read_text())["defaultModel"] == "gpt-pi-default"


def test_openai_preset_explains_an_unreadable_pi_default(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    (Path(machine["upstream"]).parents[1] / "core/model-resolver.js").write_text("export const x = 1;\n")
    result = launch(machine, "openai")
    assert result.returncode == 1 and not result.stdout
    assert "pi openai --model <id> --default" in result.stderr


def test_openai_preset_refuses_a_stored_api_key(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    profile = machine["home"] / ".pi/agent"
    profile.mkdir()
    (profile / "auth.json").write_text(json.dumps({"openai": {"type": "api_key", "key": "stored"}}))
    result = launch(machine, "openai")
    assert result.returncode != 0 and "/login openai" in result.stderr
    assert not result.stdout


@pytest.mark.parametrize("provider,model,expected,is_default", [
    ("openai", "gpt-6-sol", "gpt-6-sol", True),
    # A legacy openai-codex default carries its model over; bare `pi` still uses openai-codex.
    ("openai-codex", "gpt-6-luna", "gpt-6-luna", False),
    # Nothing saved for OpenAI: stock Pi's own default, listed as such.
    ("anthropic", "claude-sonnet", "gpt-pi-default", False),
])
def test_openai_preset_uses_native_saved_default(machine, provider, model, expected, is_default):
    assert render(machine, "--direct-launchers").returncode == 0
    profile = machine["home"] / ".pi/agent"
    profile.mkdir()
    (profile / "settings.json").write_text(json.dumps({"defaultProvider": provider, "defaultModel": model}))
    inv = invocation(launch(machine, "openai"))
    assert inv["argv"] == ["--provider", "openai", "--model", expected]
    listing = json.loads(launch(machine, "models", "--json", upstream=False).stdout)
    route = next(row for row in listing["models"] if row["alias"] == "openai")
    listed = None if expected == "gpt-pi-default" else expected
    assert route["model"] == listed
    assert route["default"] is is_default
    legacy_listing = launch(machine, "--launcher-list", upstream=False)
    assert f"openai\topenai/{listed or '(Pi default)'}" in legacy_listing.stdout
    # An explicit model wins over the shortcut's saved default but stays on the plan.
    inv = invocation(launch(machine, "openai", "--model", "gpt-6-astra"))
    assert inv["argv"] == ["--provider", "openai", "--model", "gpt-6-astra"]


def pi_subscription_catalog(profile, *models):
    """Pi's refreshed subscription catalog (models-store.json), which the context policy reads."""
    store = profile / "models-store.json"
    store.write_text(json.dumps({"openai-codex": {"models": [
        {"id": model, "contextWindow": window, "type": "chat"}
        for model, window in models or (("gpt-6-sol", 272000), ("gpt-6.1-sol", 500000))]}}))
    store.chmod(0o600)


def test_openai_context_choice_persists_all_subscription_models_without_launching(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    profile = machine["home"] / ".pi/agent"
    profile.mkdir()
    pi_subscription_catalog(profile)
    (profile / "settings.json").write_text(json.dumps({
        "defaultProvider": "openai-codex", "defaultModel": "gpt-6-sol"}))
    model_file = profile / "models.json"
    model_file.write_text(json.dumps({"providers": {
        "openai": {"modelOverrides": {"gpt-6-sol": {"contextWindow": 1050000}}},
        "openai-codex": {"modelOverrides": {
            "gpt-6-sol": {"contextWindow": 872000, "name": "My Sol"},
            "other": {"contextWindow": 40000}}}}}))
    result = launch(machine, "openai", "--set-context=standard", upstream=False)
    assert result.returncode == 0 and not result.stdout, result.stderr
    assert "standard for 2 models (272K/500K)" in result.stderr
    data = json.loads(model_file.read_text())["providers"]
    standard = {"gpt-6-sol": 272000, "gpt-6.1-sol": 500000}
    assert {key: value["contextWindow"] for key, value in data["openai"]["modelOverrides"].items()} == standard
    overrides = data["openai-codex"]["modelOverrides"]
    assert overrides["other"] == {"contextWindow": 40000}
    assert overrides["gpt-6-sol"] == {"contextWindow": 272000, "name": "My Sol"}
    assert {key: value["contextWindow"] for key, value in overrides.items() if key != "other"} == standard
    assert json.loads((profile / "pi-shared-openai-context.json").read_text()) == {"mode": "standard"}
    assert json.loads((profile / "settings.json").read_text())["defaultModel"] == "gpt-6-sol"
    assert "(0 changed)" in launch(machine, "openai", "--set-context=standard", upstream=False).stderr
    assert launch(machine, "openai", "--set-context=max", upstream=False).returncode == 0
    data = json.loads(model_file.read_text())["providers"]
    for provider in ("openai", "openai-codex"):
        overrides = data[provider]["modelOverrides"]
        assert {value["contextWindow"] for key, value in overrides.items() if key != "other"} == {872000}
    assert invocation(launch(machine, "openai"))["argv"] == [
        "--provider", "openai", "--model", "gpt-6-sol"]


def test_openai_context_choice_uses_explicit_native_profile(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    profile = machine["home"] / "custom-native-profile"
    profile.mkdir()
    pi_subscription_catalog(profile)
    result = launch(machine, "openai", "--set-context=standard", upstream=False,
                    env_extra={"PI_CODING_AGENT_DIR": str(profile)})
    assert result.returncode == 0, result.stderr
    overrides = json.loads((profile / "models.json").read_text())["providers"]["openai-codex"]["modelOverrides"]
    assert {key: item["contextWindow"] for key, item in overrides.items()} == {
        "gpt-6-sol": 272000, "gpt-6.1-sol": 500000}
    assert not (machine["home"] / ".pi/agent/models.json").exists()
    # Before Pi's first run there are no models yet, but the choice is still saved.
    empty = machine["home"] / "fresh-profile"
    empty.mkdir()
    result = launch(machine, "openai", "--set-context=standard", upstream=False,
                    env_extra={"PI_CODING_AGENT_DIR": str(empty)})
    assert result.returncode == 0 and "no models yet" in result.stderr, result.stderr
    assert json.loads((empty / "pi-shared-openai-context.json").read_text()) == {"mode": "standard"}


def test_launch_fills_ceilings_for_models_pi_adds_later(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    profile = machine["home"] / ".pi/agent"
    profile.mkdir()
    model_file = profile / "models.json"
    model_file.write_text(json.dumps({"providers": {"openai": {"modelOverrides": {
        "gpt-6-sol": {"contextWindow": 300000}}}}}))
    store = profile / "models-store.json"
    store.write_text(json.dumps({"openai-codex": {"models": [
        {"id": "gpt-6.1-sol", "contextWindow": 500000, "type": "chat"}]}}))
    store.chmod(0o600)
    result = launch(machine, "openai")
    assert result.returncode == 0 and not result.stderr, result.stderr
    data = json.loads(model_file.read_text())["providers"]
    for provider in ("openai", "openai-codex"):
        assert data[provider]["modelOverrides"]["gpt-6.1-sol"] == {"contextWindow": 872000}
    assert data["openai"]["modelOverrides"]["gpt-6-sol"] == {"contextWindow": 300000}
    before = model_file.read_bytes()
    assert launch(machine, "openai").returncode == 0
    assert model_file.read_bytes() == before
    # Only the shortcut's native profile is given a models.json, once Pi has listed models.
    other = machine["home"] / "other-profile"
    other.mkdir()
    pi_subscription_catalog(other)
    assert launch(machine, "openai", env_extra={"PI_CODING_AGENT_DIR": str(other)}).returncode == 0
    assert not (other / "models.json").exists()
    model_file.unlink()
    store.unlink()
    assert launch(machine, "openai").returncode == 0
    assert not model_file.exists()  # Pi has not listed any models yet.
    pi_subscription_catalog(profile)
    assert launch(machine, "openai").returncode == 0
    assert set(json.loads(model_file.read_text())["providers"]["openai"]["modelOverrides"]) == {
        "gpt-6-sol", "gpt-6.1-sol"}
    # A gateway-generated profile is never changed by a launch.
    generated = machine["home"] / ".pi-omlx/agent/models.json"
    before = generated.read_bytes()
    result = launch(machine, env_extra={"PI_CODING_AGENT_DIR": str(generated.parent)})
    assert result.returncode == 0 and not result.stderr, result.stderr
    assert generated.read_bytes() == before


def test_openai_context_choice_refuses_gateway_output_and_unavailable_route(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    generated = machine["home"] / ".pi-omlx/agent/models.json"
    before = generated.read_bytes()
    result = launch(machine, "openai", "--set-context=standard", upstream=False,
                    env_extra={"PI_CODING_AGENT_DIR": str(generated.parent)})
    assert result.returncode == 1 and "gateway-generated" in result.stderr
    assert generated.read_bytes() == before
    assert render(machine, "--no-direct-launchers").returncode == 0
    result = launch(machine, "openai", "--set-context=standard", upstream=False)
    assert result.returncode == 1 and "not configured" in result.stderr
    assert not (machine["home"] / ".pi/agent/models.json").exists()


def test_openai_context_choice_refuses_legacy_gateway_output(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    profile = machine["home"] / ".pi/agent"
    profile.mkdir()
    model_file = profile / "models.json"
    legacy = machine["home"] / ".pi/generated/pi-launchers.zsh"
    result = subprocess.run([sys.executable, str(CATALOG), "--aliases", str(machine["aliases"]),
                             "--models-out", str(model_file), "--provider-name", "model-gateway",
                             "--launchers-out", str(legacy)], env=machine["env"],
                            capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    before = model_file.read_bytes()
    result = launch(machine, "openai", "--set-context=standard", upstream=False)
    assert result.returncode == 1 and "gateway-generated" in result.stderr
    assert model_file.read_bytes() == before
    legacy.write_text("# Unknown legacy launcher; ownership cannot be checked.\n")
    result = launch(machine, "openai", "--set-context=max", upstream=False)
    assert result.returncode == 1 and "Cannot verify legacy model output" in result.stderr
    assert model_file.read_bytes() == before


def test_openai_context_choice_requires_exact_command_and_safe_file(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    for args in [("--set-context=short",), ("--set-context=max", "--model", "gpt-6-sol"),
                 ("--set-context",)]:
        result = launch(machine, "openai", *args, upstream=False)
        assert result.returncode == 1 and "Usage: pi openai --set-context" in result.stderr
    profile = machine["home"] / ".pi/agent"
    profile.mkdir()
    target = machine["home"] / "unrelated.json"
    target.write_text('{"providers":{}}')
    (profile / "models.json").symlink_to(target)
    result = launch(machine, "openai", "--set-context=max", upstream=False)
    assert result.returncode == 1 and "symlinked" in result.stderr
    assert target.read_text() == '{"providers":{}}'


def test_openai_preset_respects_explicit_profile_default(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    profile = machine["home"] / "other-profile"
    profile.mkdir()
    (profile / "settings.json").write_text(json.dumps({
        "defaultProvider": "openai", "defaultModel": "gpt-6-sol"}))
    env = {"PI_CODING_AGENT_DIR": str(profile)}
    inv = invocation(launch(machine, "openai", env_extra=env))
    assert inv["argv"] == ["--provider", "openai", "--model", "gpt-6-sol"]
    listing = json.loads(launch(machine, "models", "--json", upstream=False, env_extra=env).stdout)
    assert next(row for row in listing["models"] if row["alias"] == "openai")["default"] is True


# --- defaults + save -------------------------------------------------------

def test_default_saves_settings_and_default_profile_then_exits(machine):
    assert render(machine).returncode == 0
    result = launch(machine, "test", "--default")
    assert result.returncode == 0 and "Saved Pi default" in result.stderr
    assert not result.stdout  # save + exit, no upstream exec
    settings = json.loads((machine["home"] / ".pi-omlx/agent/settings.json").read_text())
    assert settings == {"defaultProvider": "model-gateway", "defaultModel": "test-1"}
    assert json.loads(machine["config"].read_text())["defaultProfile"] == str(machine["home"] / ".pi-omlx/agent")
    # A later plain invocation adopts the saved default profile.
    inv = invocation(launch(machine, "explain"))
    assert inv["env"]["PI_CODING_AGENT_DIR"] == str(machine["home"] / ".pi-omlx/agent")


def test_default_must_be_alone_after_an_alias(machine):
    assert render(machine).returncode == 0
    result = launch(machine, "test", "--default", "--thinking", "high")
    assert result.returncode == 1 and "--default must be used alone" in result.stderr


def test_explicit_profile_env_is_respected_and_not_persisted(machine):
    assert render(machine).returncode == 0
    other = machine["home"] / "explicit-profile"
    other.mkdir()
    result = launch(machine, "test", "--default", env_extra={"PI_CODING_AGENT_DIR": str(other)})
    assert result.returncode == 0
    # settings.json is saved into the explicit profile, but the config default is untouched.
    assert (other / "settings.json").is_file()
    assert json.loads(machine["config"].read_text())["defaultProfile"] is None


@pytest.mark.parametrize("flag", ["--resume", "--continue", "--session", "--fork"])
def test_session_flags_suppress_implicit_default_profile(machine, flag):
    assert render(machine).returncode == 0
    result = launch(machine, "test", "--default")
    assert result.returncode == 0
    inv = invocation(launch(machine, flag, "value"))
    assert inv["env"]["PI_CODING_AGENT_DIR"] is None


# --- read-only interfaces --------------------------------------------------

def test_launcher_check_and_list_work_without_upstream(machine):
    assert render(machine).returncode == 0
    check = launch(machine, "--launcher-check", upstream=False)
    assert check.returncode == 0 and "OK" in check.stdout
    listing = launch(machine, "--launcher-list", upstream=False)
    assert listing.returncode == 0
    assert "test\tmodel-gateway/test-1" in listing.stdout


def test_models_lists_aliases_offline_without_changing_defaults(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    assert launch(machine, "test", "--default").returncode == 0
    before = machine["config"].read_bytes()
    listing = launch(machine, "models", upstream=False)
    assert listing.returncode == 0, listing.stderr
    assert "CLOUD · via model gateway" in listing.stdout
    assert "DIRECT · subscription" in listing.stdout
    assert "★ test" in listing.stdout
    assert "model-gateway/test-1" not in listing.stdout
    assert "ChatGPT subscription" in listing.stdout
    assert machine["config"].read_bytes() == before


@pytest.fixture
def mixed_models(machine):
    aliases = {
        **ALIASES,
        "local-8bit": {"alias": "local", "name": "Local Model · 8-bit"},
        "cloud:remote": {"alias": "remote", "provider": "model-gateway",
                         "provider_model_id": "remote-model"},
        "cloud:synonyms": {"alias": "primary", "provider": "fireworks", "name": "Fallback",
                           "provider_model_id": "org/full-model-id",
                           "pi": {"name": "Friendly Model", "aliases": ["alternate", "short"]}},
        "unsupported": {"alias": "hidden", "supported": False},
    }
    machine["aliases"].write_text(json.dumps(aliases))
    assert render(machine, "--direct-launchers").returncode == 0
    return machine


def test_models_groups_names_and_collapses_explicit_synonyms(mixed_models):
    result = launch(mixed_models, "models", upstream=False)
    assert result.returncode == 0, result.stderr
    output = result.stdout
    assert output.index("LOCAL ·") < output.index("CLOUD ·") < output.index("GATEWAY ·") < output.index("DIRECT ·")
    assert "Local Model · 8-bit" in output
    assert "Friendly Model (also: alternate, short)" in output
    assert "Fallback" not in output and "hidden" not in output
    assert "org/full-model-id" not in output
    assert "possibly on another machine" in output
    # Collapsing presentation must not remove any launchable aliases or TSV rows.
    legacy = launch(mixed_models, "--launcher-list", upstream=False).stdout
    for alias in ("primary", "alternate", "short"):
        assert f"{alias}\tmodel-gateway/org/full-model-id" in legacy
        assert invocation(launch(mixed_models, alias))["argv"][:4] == [
            "--provider", "model-gateway", "--model", "org/full-model-id"]


@pytest.mark.parametrize("flag,group", [("--local", "local"), ("--cloud", "cloud"), ("--direct", "direct")])
def test_models_filters_and_json(mixed_models, flag, group):
    result = launch(mixed_models, "models", flag, "--json", upstream=False)
    assert result.returncode == 0, result.stderr
    data = json.loads(result.stdout)
    assert data["version"] == 1 and data["savedDefault"] is None
    assert data["models"] and {row["group"] for row in data["models"]} == {group}
    text = launch(mixed_models, "models", flag, upstream=False).stdout
    assert group.upper() + " ·" in text
    for other in {"LOCAL", "CLOUD", "DIRECT", "GATEWAY"} - {group.upper()}:
        assert other + " ·" not in text


def test_models_json_preserves_ids_aliases_and_unknown_hosting(mixed_models):
    result = launch(mixed_models, "models", "--json", upstream=False)
    assert result.returncode == 0, result.stderr
    data = json.loads(result.stdout)
    rows = {row["alias"]: row for row in data["models"]}
    assert rows["primary"]["aliases"] == ["alternate", "short"]
    assert rows["primary"]["model"] == "org/full-model-id"
    assert rows["primary"]["name"] == "Friendly Model"
    assert rows["remote"]["group"] == "gateway"
    assert rows["openai"]["gateway"] is False
    assert not any(row["default"] for row in rows.values())
    assert launch(mixed_models, "models", "--verbose", "--json", upstream=False).stdout == result.stdout


def test_models_verbose_shows_routes_and_profiles(mixed_models):
    result = launch(mixed_models, "models", "--verbose", upstream=False)
    assert result.returncode == 0, result.stderr
    assert "Route: model-gateway/org/full-model-id" in result.stdout
    assert f"Profile: {mixed_models['home'] / '.pi-omlx/agent'}" in result.stdout


def test_models_default_synonym_and_explicit_profile(mixed_models):
    assert launch(mixed_models, "alternate", "--default").returncode == 0
    result = launch(mixed_models, "models", "--json", upstream=False)
    data = json.loads(result.stdout)
    assert [row["alias"] for row in data["models"] if row["default"]] == ["primary"]
    assert data["savedDefault"]["model"] == "org/full-model-id"
    profile = mixed_models["home"] / "custom"
    profile.mkdir()
    env = {"PI_CODING_AGENT_DIR": str(profile)}
    (profile / "auth.json").write_text(json.dumps({"openai": {"type": "oauth"}}))
    assert launch(mixed_models, "openai", "--default", env_extra=env).returncode == 0
    data = json.loads(launch(mixed_models, "models", "--json", env_extra=env, upstream=False).stdout)
    assert [row["alias"] for row in data["models"] if row["default"]] == ["openai"]
    assert data["savedDefault"]["profile"] == str(profile)


def test_models_does_not_mark_default_from_an_inactive_profile(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    assert launch(machine, "test", "--default").returncode == 0
    # Same provider/model saved elsewhere does not make that route the active default.
    profile = machine["home"] / "different-profile"
    profile.mkdir()
    config = json.loads(machine["config"].read_text())
    config["defaultProfile"] = str(profile)
    machine["config"].write_text(json.dumps(config))
    (profile / "settings.json").write_text(json.dumps({"defaultProvider": "model-gateway", "defaultModel": "test-1"}))
    data = json.loads(launch(machine, "models", "--json", upstream=False).stdout)
    assert not any(row["default"] for row in data["models"])


@pytest.mark.parametrize("body", ["not json", "[]"])
def test_models_bad_settings_warn_without_blocking_listing(machine, body):
    assert render(machine).returncode == 0
    profile = machine["home"] / ".pi/agent"
    profile.mkdir()
    (profile / "settings.json").write_text(body)
    result = launch(machine, "models", "--json", upstream=False)
    assert result.returncode == 0
    assert "unable to read saved profile default" in result.stderr
    assert json.loads(result.stdout)["savedDefault"] is None
    assert (profile / "settings.json").read_text() == body


def test_models_empty_view_and_direct_only_without_catalog(machine):
    assert launch(machine, "--launcher-init-direct", upstream=False).returncode == 0
    machine["aliases"].write_text("invalid catalog must never be read")
    result = launch(machine, "models", "--local", upstream=False)
    assert result.returncode == 0 and "No configured model aliases" in result.stdout
    assert json.loads(launch(machine, "models", "--local", "--json", upstream=False).stdout)["models"] == []
    assert "DIRECT ·" in launch(machine, "models", upstream=False).stdout
    assert launch(machine, "--launcher-init-direct", "--no-direct-launchers", upstream=False).returncode == 0
    assert "No configured model aliases" in launch(machine, "models", upstream=False).stdout


def test_models_missing_bootstrap_catalog(machine):
    machine["aliases"].unlink()
    assert render(machine, "--allow-empty-catalog", "--direct-launchers").returncode == 0
    result = launch(machine, "models", "--json", upstream=False)
    assert result.returncode == 0, result.stderr
    assert [row["alias"] for row in json.loads(result.stdout)["models"]] == ["anthropic", "openai"]


def test_models_sanitizes_terminal_controls_in_names(machine):
    aliases = {"cloud:x": {"alias": "safe", "provider_model_id": "x", "name": "Bad\u001b[2J\nName\u202e"}}
    machine["aliases"].write_text(json.dumps(aliases))
    assert render(machine).returncode == 0
    result = launch(machine, "models", upstream=False)
    assert result.returncode == 0
    assert "\u001b" not in result.stdout and "\u202e" not in result.stdout
    data = json.loads(launch(machine, "models", "--json", upstream=False).stdout)
    assert data["models"][0]["name"] == aliases["cloud:x"]["name"]


def test_models_retires_old_colliding_alias_without_rejecting_config(machine):
    aliases = dict(ALIASES, **{"cloud:collision": {"alias": "models", "provider_model_id": "collision"}})
    machine["aliases"].write_text(json.dumps(aliases))
    assert render(machine).returncode == 0
    config = json.loads(machine["config"].read_text())
    assert "models" not in config["routes"]
    # Older generators allowed this alias; refreshing must remain possible.
    config["routes"]["models"] = dict(config["routes"]["test"])
    machine["config"].write_text(json.dumps(config))
    result = launch(machine, "models", upstream=False)
    assert result.returncode == 0, result.stderr
    assert "models\t" not in result.stdout
    assert "models" not in json.loads(machine["config"].read_text())["routes"]


@pytest.mark.parametrize("args", [("--", "models"), ("--system-prompt", "models")])
def test_models_literal_or_option_value_passes_through(machine, args):
    assert invocation(launch(machine, *args))["argv"] == list(args)


@pytest.mark.parametrize("flag", ["-h", "--help"])
def test_models_help_works_without_config(machine, flag):
    result = launch(machine, "models", flag, upstream=False)
    assert result.returncode == 0 and "pi models" in result.stdout


@pytest.mark.parametrize("args", [("unexpected",), ("--unknown",), ("--local", "--cloud"),
                                 ("--cloud", "--direct"), ("--local", "--direct")])
def test_models_extra_args_are_not_sent_to_upstream(machine, args):
    result = launch(machine, "models", *args)
    assert result.returncode == 1 and "Usage: pi models" in result.stderr
    assert not result.stdout


@pytest.mark.parametrize("mode", ["models", "--launcher-check", "--launcher-list", "--launcher-refresh"])
def test_read_only_modes_fail_when_cli_mode_unconfigured(machine, mode):
    assert not machine["config"].exists()
    result = launch(machine, mode, upstream=False)
    assert result.returncode == 1 and "not configured" in result.stderr


def test_launcher_help_needs_no_config_or_upstream(machine):
    result = launch(machine, "--launcher-help", upstream=False)
    assert result.returncode == 0 and "exact-alias" in result.stdout


def test_launcher_refresh_is_offline_and_idempotent(machine):
    assert render(machine).returncode == 0
    before = machine["config"].read_bytes()
    result = launch(machine, "--launcher-refresh", upstream=False)
    assert result.returncode == 0
    assert machine["config"].read_bytes() == before


def test_launcher_refresh_adds_new_alias_from_catalog(machine):
    assert render(machine).returncode == 0
    aliases = dict(ALIASES, **{"cloud:fresh": {"alias": "fresh", "name": "Fresh", "provider_model_id": "fresh-9"}})
    machine["aliases"].write_text(json.dumps(aliases))
    assert launch(machine, "--launcher-refresh", upstream=False).returncode == 0
    assert "fresh" in json.loads(machine["config"].read_text())["routes"]


# --- status digest + models protection -------------------------------------

def test_status_hints_are_captured_and_reused(machine):
    machine["aliases"].write_text(json.dumps({"qwen": {"alias": "qwen", "omlx_id": "qwen"}}))
    cache = machine["home"] / "observed.json"
    cache.write_text(json.dumps({"models": [{"id": "qwen", "max_context_window": 4242, "thinking_default": True}]}))
    assert render(machine, "--offline", "--status-cache", str(cache)).returncode == 0
    status = json.loads(machine["config"].read_text())["generation"]["status"]
    assert status["qwen"] == {"max_context_window": 4242, "thinking_default": True}


def test_refresh_keeps_owner_models_outside_generated_provider(machine):
    assert render(machine).returncode == 0
    models = machine["home"] / ".pi-omlx/agent/models.json"
    data = json.loads(models.read_text())
    data["providers"]["openai-codex"] = {"modelOverrides": {"gpt-6-astra": {"contextWindow": 872000}}}
    data["providers"]["model-gateway"]["apiKey"] = "hand-edited"
    models.write_text(json.dumps(data))
    result = launch(machine, "--launcher-refresh", upstream=False)
    assert result.returncode == 0, result.stderr
    refreshed = json.loads(models.read_text())["providers"]
    assert refreshed["openai-codex"] == data["providers"]["openai-codex"]
    assert refreshed["model-gateway"]["apiKey"] != "hand-edited"
    assert launch(machine, "--launcher-check", upstream=False).returncode == 0


def test_refresh_moves_a_saved_legacy_key_to_the_discovered_consumer_key(machine):
    assert render(machine).returncode == 0
    assert render(machine, "--gateway-api-key", "custom-key", "--provider-name", "model-gateway").returncode == 0
    models = machine["home"] / ".pi-omlx/agent/models.json"
    key = machine["home"] / "pi-runtime.key"
    key.write_text("consumer-test-token\n")
    key.chmod(0o600)
    endpoint = machine["home"] / "endpoint.json"
    endpoint.write_text(json.dumps({"version": 1, "service": "model-gateway", "base_url": "http://127.0.0.1:9111/v1",
                                    "consumers": {"pi-runtime": {"key_file": str(key)}}}))
    endpoint.chmod(0o600)
    discovered = {"MODEL_GATEWAY_ENDPOINT_FILE": str(endpoint)}

    # Any saved key other than the legacy shared one is the owner's choice.
    assert launch(machine, "--launcher-refresh", upstream=False, env_extra=discovered).returncode == 0
    assert json.loads(models.read_text())["providers"]["model-gateway"]["apiKey"] == "custom-key"

    assert render(machine, "--gateway-api-key", "cloud").returncode == 0
    assert launch(machine, "--launcher-check", upstream=False).returncode == 0
    assert launch(machine, "--launcher-check", upstream=False, env_extra=discovered).returncode != 0
    result = launch(machine, "--launcher-refresh", upstream=False, env_extra=discovered)
    assert result.returncode == 0, result.stderr
    api_key = json.loads(models.read_text())["providers"]["model-gateway"]["apiKey"]
    assert api_key.startswith("!") and str(key) in api_key
    args = json.loads(machine["config"].read_text())["generation"]["args"]
    assert args[args.index("--gateway-api-key") + 1] == api_key
    assert "consumer-test-token" not in models.read_text() + machine["config"].read_text()
    assert launch(machine, "--launcher-check", upstream=False, env_extra=discovered).returncode == 0


# --- migration -------------------------------------------------------------

def test_migrate_legacy_launcher_preserves_identity_without_shell(machine):
    zsh = machine["home"] / ".pi/generated/pi-launchers.zsh"
    assert render(machine, "--no-direct-launchers", cli_out=False, launchers=True).returncode == 0
    sentinel = machine["home"] / "never-run"
    zsh.write_text(zsh.read_text() + f"\ntouch {sentinel}\n")  # shell side effect must never fire
    result = launch(machine, "--launcher-migrate", str(zsh), upstream=False)
    assert result.returncode == 0, result.stderr
    assert not sentinel.exists()
    config = json.loads(machine["config"].read_text())
    assert set(config["routes"]) == {"other", "test"}
    assert config["routes"]["test"]["profile"] == str(machine["home"] / ".pi-omlx/agent")
    # Recorded digest lets the migrated config verify without immediate drift.
    assert launch(machine, "--launcher-check", upstream=False).returncode == 0


def test_migrate_refuses_to_clobber_existing_config(machine):
    assert render(machine, launchers=True).returncode == 0
    zsh = machine["home"] / ".pi/generated/pi-launchers.zsh"
    result = launch(machine, "--launcher-migrate", str(zsh), upstream=False)
    assert result.returncode == 1 and "Refusing to overwrite" in result.stderr


def test_migrate_rejects_unrecognized_launcher(machine):
    fake = machine["home"] / "custom.zsh"
    fake.write_text("# hand-written\npi-test() { : ; }\n")
    result = launch(machine, "--launcher-migrate", str(fake), upstream=False)
    assert result.returncode == 1 and "recognized JSON metadata" in result.stderr


# --- robustness ------------------------------------------------------------

@pytest.mark.parametrize("body", ["", "{bad json", "[]", '{"version": 2}',
                                  '{"version": 1, "routes": {}}'])
def test_broken_config_fails_alias_routing_but_never_writes(machine, body):
    machine["config"].write_text(body)
    result = launch(machine, "test")
    assert result.returncode == 1
    assert machine["config"].read_text() == body


@pytest.mark.parametrize("body", ["", "{bad json", "[]", '{"version": 2}'])
def test_broken_config_does_not_block_stock_utilities(machine, body):
    machine["config"].write_text(body)
    inv = invocation(launch(machine, "--version"))
    assert inv["argv"] == ["--version"]


def test_missing_config_passes_argv_through_untouched(machine):
    assert not machine["config"].exists()
    inv = invocation(launch(machine, "anything"))
    assert inv["argv"] == ["anything"]


def test_reserved_alias_is_rejected_at_generation(machine):
    machine["aliases"].write_text(json.dumps({"cloud:x": {"alias": "list", "provider_model_id": "x"}}))
    result = render(machine)
    assert result.returncode != 0
    assert not machine["config"].exists()


@pytest.mark.parametrize("value", ["", "/nonexistent/pi", str(LAUNCH)])
def test_bad_or_recursive_upstream_is_rejected(machine, value):
    assert render(machine).returncode == 0
    result = launch(machine, "test", env_extra={"PI_UPSTREAM_BIN": value})
    assert result.returncode == 1
    lowered = result.stderr.lower()
    assert "pi_upstream_bin" in lowered or "recursive" in lowered


def test_no_launch_active_guard_leaks_to_subagents(machine):
    # The launcher must not export a recursion guard into the child environment;
    # a spawned subagent that runs `pi` again would otherwise be wrongly blocked.
    assert render(machine).returncode == 0
    result = launch(machine, "test")
    assert result.returncode == 0
    inv = invocation(result)
    assert "PI_LAUNCH_ACTIVE" not in json.dumps(inv["env"])
    # And PI_LAUNCH_ACTIVE=1 in the parent env must not break resolution.
    assert launch(machine, "test", env_extra={"PI_LAUNCH_ACTIVE": "1"}).returncode == 0


def test_saved_defaults_and_direct_preference_survive_catalog_regeneration(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    assert launch(machine, "test", "--default").returncode == 0
    assert render(machine).returncode == 0
    config = json.loads(machine["config"].read_text())
    assert config["defaultProfile"] == str(machine["home"] / ".pi-omlx/agent")
    assert "openai" in config["routes"]
    inv = invocation(launch(machine, "--mode", "json"))
    assert inv["env"]["PI_CODING_AGENT_DIR"] == config["defaultProfile"]
    assert inv["argv"] == ["--mode", "json"]


def test_bootstrap_remembers_future_models_output_and_accepts_first_catalog(machine):
    machine["aliases"].unlink()
    result = render(machine, "--allow-empty-catalog", "--direct-launchers")
    assert result.returncode == 0, result.stderr
    assert launch(machine, "--launcher-check", upstream=False).returncode == 0
    machine["aliases"].write_text(json.dumps(ALIASES))
    result = launch(machine, "--launcher-refresh", upstream=False)
    assert result.returncode == 0, result.stderr
    assert (machine["home"] / ".pi-omlx/agent/models.json").exists()
    assert "test" in json.loads(machine["config"].read_text())["routes"]


def test_cli_catalog_refuses_empty_replacement_of_configured_routes(machine):
    assert render(machine).returncode == 0
    before = machine["config"].read_bytes()
    machine["aliases"].write_text("{}")
    result = render(machine, "--allow-empty-catalog")
    assert result.returncode != 0
    assert machine["config"].read_bytes() == before


def install_cli(machine):
    return subprocess.run([str(ROOT / "bin/pi-shared-install"), "--no-deps", "--bootstrap-launchers",
        "--cli-out", str(machine["config"]), "--aliases", str(machine["aliases"])],
        env=machine["env"], capture_output=True, text=True, timeout=30)


def test_cli_installer_generates_no_shell_and_preserves_saved_defaults_on_rerun(machine):
    result = install_cli(machine)
    assert result.returncode == 0, result.stderr
    assert machine["config"].is_file()
    assert not (machine["home"] / ".pi/generated/pi-launchers.zsh").exists()
    assert "source the generated" not in result.stdout
    assert launch(machine, "test", "--default").returncode == 0
    before = json.loads(machine["config"].read_text())["defaultProfile"]
    assert install_cli(machine).returncode == 0
    assert json.loads(machine["config"].read_text())["defaultProfile"] == before


def test_cli_installer_explicit_overlay_aliases_replace_bootstrap_input(machine):
    original = machine["aliases"]
    original.unlink()
    assert render(machine, "--allow-empty-catalog", "--direct-launchers").returncode == 0
    machine["aliases"] = machine["home"] / ".pi/enterprise-aliases.json"
    machine["aliases"].write_text(json.dumps(ALIASES))
    result = install_cli(machine)
    assert result.returncode == 0, result.stderr
    config = json.loads(machine["config"].read_text())
    assert "test" in config["routes"] and "openai" in config["routes"]
    assert str(machine["aliases"]) in config["generation"]["args"]
    assert str(original) not in config["generation"]["args"]
    assert launch(machine, "--launcher-check", upstream=False).returncode == 0


def test_cli_installer_migrates_legacy_without_rewriting_or_executing_shell(machine):
    assert render(machine, "--no-direct-launchers", cli_out=False, launchers=True, provider="original-provider").returncode == 0
    legacy = machine["home"] / ".pi/generated/pi-launchers.zsh"
    before = legacy.read_bytes()
    result = install_cli(machine)
    assert result.returncode == 0, result.stderr
    assert legacy.read_bytes() == before
    config = json.loads(machine["config"].read_text())
    assert config["routes"]["test"]["provider"] == "original-provider"
    assert "openai" not in config["routes"]


def test_gateway_key_file_override_stores_reference_not_token(machine):
    sys.path.insert(0, str(ROOT / "lib"))
    from pi_cli import configure
    assert render(machine).returncode == 0
    models_path = machine["home"] / ".pi-omlx/agent/models.json"
    key = machine["home"] / "pi-runtime.key"
    key.write_text("consumer-test-token\n")
    key.chmod(0o600)
    configure(machine["config"], ["--gateway-key-file", str(key)])
    api_key = json.loads(models_path.read_text())["providers"]["model-gateway"]["apiKey"]
    assert api_key.startswith("!")
    resolved = subprocess.run(["sh", "-c", api_key[1:]], capture_output=True, text=True)
    assert resolved.returncode == 0, resolved.stderr
    assert resolved.stdout.strip() == "consumer-test-token"
    for path in (machine["config"], models_path):
        assert "consumer-test-token" not in path.read_text()
    # Routine refresh (pi-shared update) keeps the reference.
    result = launch(machine, "--launcher-refresh", upstream=False)
    assert result.returncode == 0, result.stderr
    assert json.loads(models_path.read_text())["providers"]["model-gateway"]["apiKey"] == api_key
    key.chmod(0o644)
    with pytest.raises(ValueError, match="mode-0600"):
        configure(machine["config"], ["--gateway-key-file", str(key)])


def test_gateway_key_file_override_refuses_remote_gateway_launcher(machine):
    sys.path.insert(0, str(ROOT / "lib"))
    from pi_cli import configure
    remote_aliases = machine["config"].with_name(machine["config"].stem + ".gateway-aliases.json")
    remote_aliases.write_text(json.dumps(ALIASES))
    machine["aliases"] = remote_aliases
    assert render(machine).returncode == 0
    key = machine["home"] / "pi-runtime.key"
    key.write_text("consumer-test-token\n")
    key.chmod(0o600)
    before = machine["config"].read_bytes()
    with pytest.raises(ValueError, match="pi-gateway connect"):
        configure(machine["config"], ["--gateway-key-file", str(key)])
    assert machine["config"].read_bytes() == before


CLAUDE_ALIASES = {
    **ALIASES,
    "cloud:claude-native": {"name": "claude-native", "alias": "native", "provider": "anthropic",
                            "provider_model_id": "claude-x-1", "protocol": "anthropic"},
    "cloud:anthropic/claude-y": {"name": "Routed", "alias": "routed", "provider": "openrouter",
                                 "provider_model_id": "anthropic/claude-y"},
}


def gateway_model_ids(machine):
    models = json.loads((machine["home"] / ".pi-omlx/agent/models.json").read_text())
    return {model["id"] for model in models["providers"]["model-gateway"]["models"]}


def test_claude_bridge_only_drops_claude_models_and_direct_anthropic_route(machine):
    machine["aliases"].write_text(json.dumps(CLAUDE_ALIASES))
    assert render(machine, "--direct-launchers").returncode == 0
    assert {"native", "routed", "anthropic"} <= json.loads(machine["config"].read_text())["routes"].keys()
    result = render(machine, "--direct-launchers", "--claude-bridge-only")
    assert result.returncode == 0, result.stderr
    config = json.loads(machine["config"].read_text())
    assert set(config["routes"]) == {"openai", "other", "test"}
    assert "--claude-bridge-only" in config["generation"]["args"]
    assert gateway_model_ids(machine) == {"test-1", "other-2"}
    # Routine refresh (pi-shared update) and a plain re-render keep the policy.
    assert launch(machine, "--launcher-check", upstream=False).returncode == 0
    result = launch(machine, "--launcher-refresh", upstream=False)
    assert result.returncode == 0, result.stderr
    assert render(machine).returncode == 0
    assert set(json.loads(machine["config"].read_text())["routes"]) == {"openai", "other", "test"}
    assert gateway_model_ids(machine) == {"test-1", "other-2"}


def test_claude_bridge_only_installer_override_toggles_policy(machine):
    sys.path.insert(0, str(ROOT / "lib"))
    from pi_cli import configure
    machine["aliases"].write_text(json.dumps(CLAUDE_ALIASES))
    assert render(machine, "--direct-launchers").returncode == 0
    configure(machine["config"], ["--claude-bridge-only"])
    assert set(json.loads(machine["config"].read_text())["routes"]) == {"openai", "other", "test"}
    assert gateway_model_ids(machine) == {"test-1", "other-2"}
    configure(machine["config"], ["--no-claude-bridge-only"])
    config = json.loads(machine["config"].read_text())
    assert {"anthropic", "native", "routed"} <= config["routes"].keys()
    assert "--claude-bridge-only" not in config["generation"]["args"]


def test_claude_bridge_only_rejects_legacy_zsh_output(machine):
    result = render(machine, "--claude-bridge-only", launchers=True)
    assert result.returncode != 0 and "--cli-out" in result.stderr


def test_claude_bridge_only_refuses_removed_shortcuts_instead_of_prompting(machine):
    machine["aliases"].write_text(json.dumps(CLAUDE_ALIASES))
    assert render(machine, "--direct-launchers", "--claude-bridge-only").returncode == 0
    for alias, hint in (("native", "claude-bridge/claude-x-1"), ("routed", "claude-bridge/claude-y"),
                        ("anthropic", "claude-bridge/<model>")):
        result = launch(machine, alias)
        assert result.returncode == 1 and not result.stdout
        assert "only through claude-bridge" in result.stderr and hint in result.stderr
    # Literal prompts and unrelated words still reach Pi unchanged.
    assert invocation(launch(machine, "--", "native"))["argv"] == ["--", "native"]
    assert invocation(launch(machine, "hello"))["argv"] == ["hello"]
    # Without the policy the shortcut is an ordinary route again.
    assert render(machine, "--no-claude-bridge-only").returncode == 0
    assert invocation(launch(machine, "native"))["argv"][:2] == ["--provider", "model-gateway"]


def test_claude_bridge_only_ignores_malformed_removed_claude_entries(machine):
    # Rendering skips Claude entries before validating them, so the shortcut lookup must too.
    aliases = {**CLAUDE_ALIASES, "cloud:claude-dup": {"name": "dup", "alias": "other", "provider": "anthropic",
                                                     "provider_model_id": "claude-dup", "protocol": "anthropic"}}
    machine["aliases"].write_text(json.dumps(aliases))
    assert render(machine, "--direct-launchers", "--claude-bridge-only").returncode == 0
    assert invocation(launch(machine, "hello"))["argv"] == ["hello"]


def test_claude_bridge_only_auto_routes_via_claude_bridge_in_default_profile(machine):
    machine["aliases"].write_text(json.dumps(CLAUDE_ALIASES))
    assert render(machine, "--direct-launchers", "--claude-bridge-only").returncode == 0
    agent = machine["home"] / ".pi/agent"
    agent.mkdir(parents=True)
    # Disabled extensions do not count as loading claude-bridge.
    (agent / "settings.json").write_text(json.dumps({
        "packages": [{"source": "npm:pi-claude-bridge@0.12.0", "extensions": []}],
    }))
    assert launch(machine, "native").returncode == 1
    # Loaded bridge auto-routes removed Claude aliases and scrubs ANTHROPIC_API_KEY.
    (agent / "settings.json").write_text(json.dumps({"packages": ["../../local_code/pi-claude-bridge"]}))
    inv = invocation(launch(machine, "native", env_extra={"ANTHROPIC_API_KEY": "sk-test"}))
    assert inv["argv"] == ["--provider", "claude-bridge", "--model", "claude-x-1"]
    assert inv["env"]["PI_CODING_AGENT_DIR"] is None
    assert inv["env"]["ANTHROPIC_API_KEY"] is None
    assert invocation(launch(machine, "routed", "-p", "hi"))["argv"] == [
        "--provider", "claude-bridge", "--model", "claude-y", "-p", "hi",
    ]
    # Direct `pi anthropic` remains refused under --claude-bridge-only; `--` stays literal.
    assert launch(machine, "anthropic").returncode == 1
    assert invocation(launch(machine, "--", "native"))["argv"] == ["--", "native"]
    # Saving as default records claude-bridge in the active profile.
    saved = launch(machine, "native", "--default")
    assert saved.returncode == 0, saved.stderr
    settings = json.loads((agent / "settings.json").read_text())
    assert settings["defaultProvider"] == "claude-bridge" and settings["defaultModel"] == "claude-x-1"


def test_claude_bridge_only_auto_routes_via_homebrew_claude_profile(machine):
    machine["aliases"].write_text(json.dumps(CLAUDE_ALIASES))
    assert render(machine, "--direct-launchers", "--claude-bridge-only").returncode == 0
    bridge = machine["home"] / ".pi-claude/agent"
    bridge.mkdir(parents=True)
    (bridge / "settings.json").write_text(json.dumps({"packages": ["npm:pi-claude-bridge@0.12.0"]}))
    inv = invocation(launch(machine, "native", env_extra={"ANTHROPIC_API_KEY": "sk-test"}))
    assert inv["argv"] == ["--provider", "claude-bridge", "--model", "claude-x-1"]
    assert inv["env"]["PI_CODING_AGENT_DIR"] == str(bridge)
    assert inv["env"]["ANTHROPIC_API_KEY"] is None
    # An explicit caller profile without claude-bridge or anthropic auth is never overridden.
    custom = machine["home"] / "custom-agent"
    custom.mkdir()
    assert launch(machine, "native", env_extra={"PI_CODING_AGENT_DIR": str(custom)}).returncode == 1


def test_claude_bridge_only_never_falls_back_to_native_anthropic(machine):
    machine["aliases"].write_text(json.dumps(CLAUDE_ALIASES))
    assert render(machine, "--direct-launchers", "--claude-bridge-only").returncode == 0
    # Even with ANTHROPIC_API_KEY and native auth.json configured, --claude-bridge-only
    # refuses instead of falling back to Pi's native anthropic provider.
    agent = machine["home"] / ".pi/agent"
    agent.mkdir(parents=True)
    (agent / "auth.json").write_text(json.dumps({"anthropic": {"type": "oauth"}}))
    for alias in ("native", "routed", "anthropic"):
        result = launch(machine, alias, env_extra={"ANTHROPIC_API_KEY": "sk-test"})
        assert result.returncode == 1 and not result.stdout
        assert "only through claude-bridge" in result.stderr


def test_antigravity_shortcut_requires_direct_and_agy_binary(machine, tmp_path):
    fake_agy = tmp_path / "agy"
    fake_agy.write_text("#!/bin/sh\nexit 0\n")
    fake_agy.chmod(0o755)
    assert render(machine, "--direct-launchers").returncode == 0

    # Without agy installed, pi antigravity fails clearly and pi models --direct omits it.
    missing = launch(machine, "antigravity")
    assert missing.returncode == 1 and "requires the Antigravity CLI" in missing.stderr
    assert invocation(launch(machine, "--", "antigravity"))["argv"] == ["--", "antigravity"]

    # With agy installed, pi antigravity routes to antigravity/gemini-4-neon and shows in pi models --direct.
    ag_env = {"PI_ANTIGRAVITY_BIN": str(fake_agy)}
    assert invocation(launch(machine, "antigravity", env_extra=ag_env))["argv"] == [
        "--provider", "antigravity", "--model", "gemini-4-neon",
    ]
    assert invocation(launch(machine, "antigravity", "--model", "claude-opus-5-5", env_extra=ag_env))["argv"] == [
        "--provider", "antigravity", "--model", "claude-opus-5-5",
    ]
    listed = json.loads(launch(machine, "models", "--direct", "--json", env_extra=ag_env, upstream=False).stdout)
    assert "antigravity" in [row["alias"] for row in listed["models"]]
    assert "antigravity\tantigravity/gemini-4-neon" in launch(
        machine, "--launcher-list", env_extra=ag_env, upstream=False
    ).stdout

    # Nesting guard refuses pi antigravity inside a nested Pi process started by agy.
    nested = launch(machine, "antigravity", env_extra={**ag_env, "PI_ANTIGRAVITY_NO_NEST": "1"})
    assert nested.returncode == 1 and "PI_ANTIGRAVITY_NO_NEST" in nested.stderr

    # With direct launchers disabled, pi antigravity fails even when agy is installed.
    assert render(machine, "--no-direct-launchers").returncode == 0
    disabled = launch(machine, "antigravity", env_extra=ag_env)
    assert disabled.returncode == 1 and "pi antigravity is unavailable" in disabled.stderr

