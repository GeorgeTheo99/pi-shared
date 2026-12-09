"""Portable launcher options, unified profile defaults, and gateway discovery."""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
MODULE = ROOT / "lib/pi_catalog.py"
LAUNCH = ROOT / "bin/pi-launch"


@pytest.fixture
def machine(tmp_path):
    home = tmp_path / "home"
    aliases = home / ".pi/model-aliases.json"
    aliases.parent.mkdir(parents=True)
    aliases.write_text(json.dumps({"cloud:test": {
        "name": "test", "alias": "test", "provider": "openai", "provider_model_id": "test",
    }}))
    env = {k: v for k, v in os.environ.items() if not k.startswith("PI_SHARED_") and k != "MODEL_GATEWAY_ENDPOINT_FILE"}
    env.update(HOME=str(home), PI_INSTALL_DIR=str(tmp_path / "absent-install"))
    return home, aliases, env


def run(*cmd, env):
    return subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=30)


def paths(machine):
    home, aliases, _ = machine
    return aliases, home / ".pi/agent/models.json", home / ".pi/launcher.json"


def render(machine, *args):
    aliases, models, launcher = paths(machine)
    return run(sys.executable, str(MODULE), "--aliases", str(aliases),
               "--models-out", str(models), "--cli-out", str(launcher),
               *args, env=machine[2])


def install(machine, *args, extra_env=None):
    return run(str(ROOT / "bin/pi-shared-install"), "--no-deps", "--no-agy", *args,
               env={**machine[2], **(extra_env or {})})


def assert_state(machine, enabled, provider="model-gateway"):
    _, models, launcher = paths(machine)
    assert list(json.loads(models.read_text())["providers"]) == [provider]
    config = json.loads(launcher.read_text())
    routes = config["routes"]
    assert ("openai" in routes) is enabled
    assert ("anthropic" in routes) is enabled
    gen_args = config["generation"]["args"]
    assert "--ls99-extras" not in gen_args
    assert ("--direct-launchers" if enabled else "--no-direct-launchers") in gen_args
    assert gen_args[gen_args.index("--provider-name") + 1] == provider
    return config


def test_fresh_defaults_are_portable_and_opt_in(machine):
    result = render(machine)
    assert result.returncode == 0, result.stderr
    assert_state(machine, False)
    assert "ls99" not in paths(machine)[2].read_text()


@pytest.mark.parametrize("flag", ["--direct-launchers", "--ls99-extras"])
def test_canonical_and_legacy_flags_render_canonical_config(machine, flag):
    result = render(machine, flag, "--provider-name", "ls99-models")
    assert result.returncode == 0, result.stderr
    assert_state(machine, True, "ls99-models")
    assert render(machine, "--check").returncode == 0


@pytest.mark.parametrize("flags,enabled", [
    (["--direct-launchers", "--no-direct-launchers"], False),
    (["--no-direct-launchers", "--direct-launchers"], True),
    (["--ls99-extras", "--no-direct-launchers"], False),
])
def test_last_cli_option_wins(machine, flags, enabled):
    assert render(machine, *flags).returncode == 0
    assert_state(machine, enabled)


@pytest.mark.parametrize("args,extra_env,enabled", [
    (["--direct-launchers"], {}, True),
    (["--ls99-extras"], {}, True),
    ([], {"PI_SHARED_DIRECT_LAUNCHERS": "1"}, True),
    ([], {"PI_SHARED_LS99_EXTRAS": "1"}, True),
    ([], {"PI_SHARED_LS99_EXTRAS": "1", "PI_SHARED_DIRECT_LAUNCHERS": "0"}, False),
    (["--direct-launchers"], {"PI_SHARED_DIRECT_LAUNCHERS": "0"}, True),
    (["--no-direct-launchers"], {"PI_SHARED_DIRECT_LAUNCHERS": "1"}, False),
])
def test_installer_flags_and_environment_precedence(machine, args, extra_env, enabled):
    result = install(machine, *args, extra_env=extra_env)
    assert result.returncode == 0, result.stderr
    assert_state(machine, enabled)


def test_plain_installer_rerun_preserves_provider_and_direct_launchers(machine):
    assert render(machine, "--ls99-extras", "--provider-name", "ls99-models").returncode == 0
    before_models = paths(machine)[1].read_bytes()
    for _ in range(2):
        result = install(machine)
        assert result.returncode == 0, result.stderr
        assert_state(machine, True, "ls99-models")
        assert paths(machine)[1].read_bytes() == before_models
    assert install(machine, "--no-direct-launchers").returncode == 0
    assert install(machine).returncode == 0
    assert_state(machine, False, "ls99-models")


def test_invalid_installer_option_fails_before_writes(machine):
    result = install(machine, extra_env={"PI_SHARED_DIRECT_LAUNCHERS": "yes"})
    assert result.returncode != 0
    assert "must be 0 or 1" in result.stderr
    assert not paths(machine)[1].exists()
    assert not (machine[0] / ".pi/agent/settings.json").exists()


@pytest.mark.parametrize("content", ["{bad json", "[]", '{"providers": []}',
                                     '{"providers": {"a": {"baseUrl": "http://localhost:9111/v1"},'
                                     ' "b": {"baseUrl": "http://127.0.0.1:9111/v1"}}}'])
def test_bad_or_ambiguous_models_fail_without_writing_outputs(machine, content):
    assert render(machine).returncode == 0
    _, models, launcher = paths(machine)
    before = launcher.read_bytes()
    models.write_text(content)
    result = render(machine)
    assert result.returncode != 0
    assert models.read_text() == content
    assert launcher.read_bytes() == before


def test_explicit_provider_override_can_migrate_label(machine):
    assert render(machine, "--provider-name", "ls99-models").returncode == 0
    assert render(machine, "--provider-name", "model-gateway").returncode == 0
    assert_state(machine, False)


def test_owner_providers_are_never_adopted_and_do_not_block_reruns(machine):
    models = paths(machine)[1]
    ollama = {"baseUrl": "http://localhost:11434/v1", "api": "openai-completions", "apiKey": "ollama",
              "models": [{"id": "llama"}]}
    models.parent.mkdir(parents=True)
    models.write_text(json.dumps({"providers": {"ollama": ollama}}))
    for _ in range(2):
        result = render(machine)
        assert result.returncode == 0, result.stderr
        providers = json.loads(models.read_text())["providers"]
        assert providers["ollama"] == ollama
        assert providers["model-gateway"]["baseUrl"] == "http://localhost:9111/v1"
    assert install(machine).returncode == 0
    assert list(json.loads(models.read_text())["providers"]) == ["ollama", "model-gateway"]


def test_gateway_provider_label_survives_loopback_spelling_and_ambiguity_is_explicit(machine):
    assert render(machine, "--provider-name", "ls99-models").returncode == 0
    result = render(machine, "--gateway-url", "http://127.0.0.1:9111")
    assert result.returncode == 0, result.stderr
    models = paths(machine)[1]
    providers = json.loads(models.read_text())["providers"]
    assert list(providers) == ["ls99-models"]
    assert providers["ls99-models"]["baseUrl"] == "http://127.0.0.1:9111/v1"
    providers["second"] = dict(providers["ls99-models"], baseUrl="http://localhost:9111/v1/")
    before = json.dumps({"providers": providers})
    models.write_text(before)
    result = render(machine)
    assert result.returncode != 0
    assert "multiple providers point at" in result.stderr
    assert models.read_text() == before


def test_installer_uses_the_discovered_consumer_key_and_keeps_it_on_rerun(machine):
    home = machine[0]
    key = home / "pi-runtime.key"
    key.write_text("consumer-test-token\n")
    key.chmod(0o600)
    endpoint = home / "Library/Application Support/model-gateway/endpoint.json"
    endpoint.parent.mkdir(parents=True)
    endpoint.write_text(json.dumps({"version": 1, "service": "model-gateway", "base_url": "http://127.0.0.1:9111/v1",
                                    "consumers": {"pi-runtime": {"key_file": str(key)}}}))
    endpoint.chmod(0o600)
    models = paths(machine)[1]
    for _ in range(2):
        result = install(machine)
        assert result.returncode == 0, result.stderr
        api_key = json.loads(models.read_text())["providers"]["model-gateway"]["apiKey"]
        assert api_key.startswith("!") and str(key) in api_key
        assert "consumer-test-token" not in models.read_text() + paths(machine)[2].read_text()
        assert "legacy shared key" not in result.stderr


def test_existing_provider_is_read_through_models_symlink(machine):
    assert render(machine, "--provider-name", "ls99-models").returncode == 0
    models = paths(machine)[1]
    target = models.with_name("real-models.json")
    models.rename(target)
    models.symlink_to(target)
    assert render(machine, "--direct-launchers").returncode == 0
    assert models.is_symlink()
    assert_state(machine, True, "ls99-models")


@pytest.mark.parametrize("empty_file", [False, True])
def test_management_bootstrap_never_creates_models_or_aliases(machine, empty_file):
    home, aliases, env = machine
    aliases.write_text("{}") if empty_file else aliases.unlink()
    result = render(machine, "--allow-empty-catalog", "--direct-launchers")
    assert result.returncode == 0, result.stderr
    assert not paths(machine)[1].exists()
    assert aliases.exists() is empty_file
    config = json.loads(paths(machine)[2].read_text())
    assert set(config["routes"]) == {"anthropic", "openai"}


def test_bootstrap_preserves_existing_models_symlink(machine):
    assert render(machine).returncode == 0
    aliases, models, launcher = paths(machine)
    target = models.with_name("preserved.json")
    models.rename(target)
    models.symlink_to(target)
    before = target.read_bytes()
    aliases.unlink()
    launcher.unlink()
    assert render(machine, "--allow-empty-catalog").returncode == 0
    assert models.is_symlink() and target.read_bytes() == before


def test_missing_catalog_does_not_erase_configured_launchers(machine):
    assert render(machine).returncode == 0
    aliases, models, launcher = paths(machine)
    before = (models.read_bytes(), launcher.read_bytes())
    aliases.unlink()
    result = render(machine, "--allow-empty-catalog")
    assert result.returncode != 0
    assert "refusing to replace" in result.stderr
    assert (models.read_bytes(), launcher.read_bytes()) == before


@pytest.mark.parametrize("dangling", [False, True])
def test_bootstrap_preserves_custom_or_dangling_legacy_source(machine, dangling):
    machine[1].unlink()
    legacy = machine[0] / ".pi/model-gateway/pi-launchers.zsh"
    legacy.parent.mkdir(parents=True)
    if dangling:
        legacy.symlink_to(legacy.with_name("missing.zsh"))
    else:
        legacy.write_text("# custom legacy config\npi-custom() { :; }\n")
    result = install(machine, "--bootstrap-launchers")
    assert result.returncode != 0
    assert not paths(machine)[2].exists()
    if dangling:
        assert legacy.is_symlink() and not legacy.exists()
    else:
        assert "pi-custom" in legacy.read_text()


@pytest.mark.parametrize("content", ["{bad json", "[]", "null"])
def test_bootstrap_rejects_malformed_catalog_without_writes(machine, content):
    machine[1].write_text(content)
    assert render(machine, "--allow-empty-catalog").returncode != 0
    assert not paths(machine)[1].exists() and not paths(machine)[2].exists()


def test_bootstrap_installer_wires_unified_profile_and_refresh_loads_new_aliases(machine):
    home, aliases, env = machine
    aliases.unlink()
    result = install(machine, "--bootstrap-launchers", "--direct-launchers")
    assert result.returncode == 0, result.stderr
    assert (home / ".pi/agent/settings.json").is_file()
    assert not (home / ".pi-omlx").exists()
    assert not paths(machine)[1].exists()
    aliases.write_text(json.dumps({"cloud:new": {"alias": "new", "name": "new", "provider_model_id": "new"}}))
    refreshed = run(sys.executable, str(LAUNCH), "--launcher-refresh",
                    env={**env, "PI_LAUNCHER_CONFIG": str(paths(machine)[2])})
    assert refreshed.returncode == 0, refreshed.stderr
    assert json.loads(paths(machine)[1].read_text())["providers"]["model-gateway"]["models"][0]["id"] == "new"
    assert "new" in json.loads(paths(machine)[2].read_text())["routes"]


def test_installer_no_catalog_still_skips_unless_bootstrapped(machine):
    machine[1].unlink()
    assert install(machine).returncode == 0
    assert not paths(machine)[2].exists()
    assert install(machine, "--bootstrap-launchers", "--no-catalog").returncode == 0
    assert not paths(machine)[2].exists()


def test_python_neutral_defaults():
    spec = importlib.util.spec_from_file_location("pi_catalog_options", MODULE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    aliases = {"cloud:x": {"name": "x", "alias": "x", "provider_model_id": "x"}}
    assert list(module.render_models(aliases)["providers"]) == ["model-gateway"]


def test_two_machines_refresh_independently(tmp_path):
    fixtures = []
    for name, provider, port, enabled in [("laptop", "model-gateway", 19111, True),
                                          ("server", "ls99-models", 29111, False)]:
        home = tmp_path / name
        home.mkdir()
        aliases = home / "aliases.json"
        aliases.write_text(json.dumps({f"cloud:{name}": {
            "name": name, "alias": name, "provider_model_id": name,
        }}))
        fixture = (home, aliases, {**os.environ, "HOME": str(home)})
        result = render(fixture, "--provider-name", provider,
                        "--gateway-url", f"http://127.0.0.1:{port}",
                        "--direct-launchers" if enabled else "--no-direct-launchers")
        assert result.returncode == 0, result.stderr
        fixtures.append((fixture, paths(fixture)[1].read_bytes(), paths(fixture)[2].read_bytes()))
    for fixture, models, launcher in fixtures:
        result = run(sys.executable, str(LAUNCH), "--launcher-check",
                     env={**fixture[2], "PI_LAUNCHER_CONFIG": str(paths(fixture)[2])})
        assert result.returncode == 0, result.stderr
        assert paths(fixture)[1].read_bytes() == models
        assert paths(fixture)[2].read_bytes() == launcher
        other = "server" if fixture[0].name == "laptop" else "laptop"
        assert str(tmp_path / other) not in paths(fixture)[2].read_text()


def test_fresh_install_uses_the_gateway_discovery_file(machine, tmp_path):
    home, aliases, env = machine
    published = tmp_path / "gateway-state" / "model-aliases.json"
    published.parent.mkdir()
    aliases.rename(published)
    endpoint = home / "Library/Application Support/model-gateway/endpoint.json"
    endpoint.parent.mkdir(parents=True)
    endpoint.write_text(json.dumps({"version": 1, "service": "model-gateway",
                                    "base_url": "http://127.0.0.1:19111/v1",
                                    "model_aliases": str(published)}))
    endpoint.chmod(0o600)
    result = install(machine)
    assert result.returncode == 0, result.stderr
    _, models, launcher = paths(machine)
    provider = json.loads(models.read_text())["providers"]["model-gateway"]
    assert provider["baseUrl"] == "http://127.0.0.1:19111/v1"
    text = launcher.read_text()
    assert str(published) in text and "http://127.0.0.1:19111" in text


def test_existing_alias_link_wins_over_discovery(machine, tmp_path):
    home, aliases, env = machine
    endpoint = home / "Library/Application Support/model-gateway/endpoint.json"
    endpoint.parent.mkdir(parents=True)
    endpoint.write_text(json.dumps({"version": 1, "service": "model-gateway",
                                    "base_url": "http://127.0.0.1:9111/v1",
                                    "model_aliases": str(tmp_path / "absent.json")}))
    endpoint.chmod(0o600)
    result = install(machine)
    assert result.returncode == 0, result.stderr
    assert str(aliases) in paths(machine)[2].read_text()


def _launch(machine, *args):
    return run(sys.executable, str(LAUNCH), *args, env={**machine[2], "PI_LAUNCHER_CONFIG": str(paths(machine)[2])})


def test_refresh_reproduces_custom_generation_settings(machine, tmp_path):
    home, aliases, _ = machine
    aliases.write_text(json.dumps({"local-model": {"name": "local", "alias": "local", "provider": "local"}}))
    status = tmp_path / "status.json"
    status.write_text(json.dumps({"models": [{"id": "local-model", "max_context_window": 12345, "max_tokens": 456}]}))
    result = render(machine, "--gateway-api-key", "custom-key", "--omlx-status", str(status),
                    "--omlx-status-url", "http://status.example.test/models")
    assert result.returncode == 0, result.stderr
    _, models, launcher = paths(machine)
    provider = json.loads(models.read_text())["providers"]["model-gateway"]
    assert provider["apiKey"] == "custom-key"
    assert provider["models"][0]["contextWindow"] == 12345
    assert provider["models"][0]["maxTokens"] == 456
    gen_args = json.loads(launcher.read_text())["generation"]["args"]
    assert gen_args[gen_args.index("--gateway-api-key") + 1] == "custom-key"
    assert gen_args[gen_args.index("--omlx-status") + 1] == str(status.resolve())
    before = models.read_bytes()
    refreshed = _launch(machine, "--launcher-refresh")
    assert refreshed.returncode == 0, refreshed.stderr
    assert models.read_bytes() == before
    assert json.loads(launcher.read_text())["generation"]["args"] == gen_args


def test_generation_args_record_absolute_paths(tmp_path):
    relative_dir = tmp_path / "relative"
    relative_dir.mkdir()
    aliases = relative_dir / "aliases.json"
    aliases.write_text(json.dumps({"cloud:test": {
        "name": "test", "alias": "test", "provider": "openai", "provider_model_id": "test"}}))
    result = subprocess.run([sys.executable, str(MODULE), "--aliases", "aliases.json", "--models-out", "models.json",
                             "--cli-out", "launcher.json", "--pi-agent-dir", "agent"],
                            cwd=relative_dir, capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    gen_args = json.loads((relative_dir / "launcher.json").read_text())["generation"]["args"]
    for flag, expected in [("--aliases", aliases), ("--models-out", relative_dir / "models.json"),
                           ("--pi-agent-dir", relative_dir / "agent"), ("--shared-dir", ROOT)]:
        assert gen_args[gen_args.index(flag) + 1] == str(expected.resolve())


def test_reserved_alias_fails_without_replacing_outputs(machine):
    assert render(machine).returncode == 0
    _, models, launcher = paths(machine)
    before = models.read_bytes(), launcher.read_bytes()
    machine[1].write_text(json.dumps({"cloud:shared": {"alias": "shared", "provider_model_id": "shared"}}))
    result = render(machine)
    assert result.returncode != 0 and "reserved Pi launcher alias" in result.stderr
    assert (models.read_bytes(), launcher.read_bytes()) == before


def test_offline_renderer_never_reads_status_url(machine, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / "lib"))
    spec = importlib.util.spec_from_file_location("offline_catalog", MODULE)
    catalog = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(catalog)
    monkeypatch.setattr(catalog, "_load_omlx_status", lambda *a: (_ for _ in ()).throw(AssertionError("network probe")))
    machine[1].write_text(json.dumps({"local": {"alias": "local", "omlx_id": "local"}}))
    assert catalog.main(["--aliases", str(machine[1]), "--models-out", str(paths(machine)[1]),
                         "--omlx-status-url", "https://invalid.example/status", "--offline"]) == 0
