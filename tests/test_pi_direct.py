"""Native-only bootstrap must not depend on a gateway catalog, profile or service."""
import json
import subprocess
import sys

import pytest

from test_pi_cli import ROOT, invocation, launch, machine, render


def install_direct(machine, *args, **env):
    return subprocess.run(
        [str(ROOT / "bin/pi-shared-install"), "--no-deps", *args],
        env=dict(machine["env"], PI_SHARED_DIRECT_ONLY="1", PI_SHARED_BOOTSTRAP_LAUNCHERS="1",
                 PI_SHARED_CLI_OUT=str(machine["config"]), **env),
        capture_output=True, text=True, timeout=30,
    )


def pi_subscription_catalog(profile):
    """Pi's refreshed subscription catalog, which the context policy reads."""
    store = profile / "models-store.json"
    store.write_text(json.dumps({"openai-codex": {"models": [
        {"id": "gpt-6-sol", "contextWindow": 272000, "type": "chat"},
        {"id": "gpt-6.1-sol", "contextWindow": 500000, "type": "chat"}]}}))
    store.chmod(0o600)


def test_direct_install_ignores_catalog_and_preserves_native_models(machine):
    home = machine["home"]
    (home / ".pi-omlx/agent").rmdir()
    (home / ".pi-omlx").rmdir()
    native = home / ".pi/agent"
    native.mkdir()
    pi_subscription_catalog(native)
    models = native / "models.json"
    models.write_text('{"providers":{"custom":{"apiKey":"$CUSTOM_KEY"}}}')
    settings = native / "settings.json"
    settings.write_text('{"defaultProvider":"zai","defaultModel":"native-model"}')
    before = models.read_bytes()
    # Neither a stale/malformed catalog nor future gateway changes can affect direct routes.
    aliases = home / ".pi/model-aliases.json"
    aliases.write_text("not even JSON")
    result = install_direct(machine)
    assert result.returncode == 0, result.stderr
    assert not (home / ".pi-omlx").exists()
    policy = models.read_bytes()
    updated = json.loads(policy)
    assert updated["providers"]["custom"] == json.loads(before)["providers"]["custom"]
    for provider in ("openai", "openai-codex"):
        assert {v["contextWindow"] for v in updated["providers"][provider]["modelOverrides"].values()} == {872000}
    assert json.loads(settings.read_text())["defaultProvider"] == "zai"
    assert not (home / ".zshrc").exists()
    config = json.loads(machine["config"].read_text())
    assert config["generation"]["args"] == ["--direct-only", "--shared-dir", str(ROOT), "--direct-launchers"]
    assert set(config["routes"]) == {"openai", "anthropic"}
    for args in [("models",), ("--launcher-check",), ("--launcher-refresh",)]:
        check = launch(machine, *args, upstream=False)
        assert check.returncode == 0, check.stderr
    assert models.read_bytes() == policy
    inv = invocation(launch(machine, "--provider", "zai", "--model", "native-model"))
    assert inv["argv"] == ["--provider", "zai", "--model", "native-model"]
    assert inv["env"]["PI_CODING_AGENT_DIR"] is None
    assert invocation(launch(machine, "openai"))["argv"][0:2] == ["--provider", "openai"]
    assert not (home / ".pi-omlx").exists()
    assert install_direct(machine).returncode == 0
    assert models.read_bytes() == policy


def test_context_preflight_rejects_unsafe_native_directory_before_writes(machine):
    profile = machine["home"] / ".pi/agent"
    profile.mkdir()
    profile.chmod(0o777)
    try:
        result = install_direct(machine)
        assert result.returncode != 0 and "Unsafe native model config directory" in result.stderr
        assert not (machine["home"] / ".local/bin").exists()
        assert not machine["config"].exists()
    finally:
        profile.chmod(0o700)


def test_saved_gateway_model_output_is_never_modified_on_rerun(machine):
    native = machine["home"] / ".pi/agent/models.json"
    native.parent.mkdir()
    catalog = ROOT / "lib/pi_catalog.py"
    result = subprocess.run([sys.executable, str(catalog), "--aliases", str(machine["aliases"]),
                             "--models-out", str(native), "--cli-out", str(machine["config"])],
                            env=machine["env"], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    before = native.read_bytes()
    decoy = machine["home"] / "elsewhere/models.json"
    result = subprocess.run([str(ROOT / "bin/pi-shared-install"), "--no-deps", "--bootstrap-launchers"],
                            env={**machine["env"], "PI_SHARED_AGENT_DIR": str(native.parent),
                                 "PI_SHARED_CLI_OUT": str(machine["config"]),
                                 "PI_SHARED_MODELS_OUT": str(decoy),
                                 "PI_SHARED_ALIASES": str(machine["aliases"])},
                            capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    assert native.read_bytes() == before
    assert not decoy.exists()
    assert launch(machine, "--launcher-check", upstream=False).returncode == 0


def test_legacy_gateway_model_output_is_never_modified(machine):
    native = machine["home"] / ".pi/agent/models.json"
    native.parent.mkdir()
    legacy = machine["home"] / ".pi/generated/pi-launchers.zsh"
    legacy.parent.mkdir()
    result = subprocess.run([sys.executable, str(ROOT / "lib/pi_catalog.py"),
                             "--aliases", str(machine["aliases"]),
                             "--models-out", str(native), "--launchers-out", str(legacy)],
                            env=machine["env"], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    before = native.read_bytes()
    decoy = machine["home"] / "elsewhere/models.json"
    result = subprocess.run([str(ROOT / "bin/pi-shared-install"), "--no-deps"],
                            env={**machine["env"], "PI_SHARED_AGENT_DIR": str(native.parent),
                                 "PI_SHARED_MODELS_OUT": str(decoy),
                                 "PI_SHARED_LAUNCHERS_OUT": str(legacy),
                                 "PI_SHARED_ALIASES": str(machine["aliases"])},
                            capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    assert native.read_bytes() == before


def test_direct_defaults_and_opt_out_survive_reinitialization(machine):
    assert install_direct(machine).returncode == 0
    (machine["home"] / ".pi/agent/auth.json").write_text('{"openai":{"type":"oauth"}}')
    assert launch(machine, "openai", "--default").returncode == 0
    settings = machine["home"] / ".pi/agent/settings.json"
    before = settings.read_bytes()
    assert install_direct(machine, "--no-direct-launchers").returncode == 0
    assert install_direct(machine).returncode == 0
    assert settings.read_bytes() == before
    assert json.loads(machine["config"].read_text())["routes"] == {}
    assert launch(machine, "--launcher-check", upstream=False).returncode == 0
    assert invocation(launch(machine))["argv"] == []


def test_direct_preflight_has_no_writes(machine):
    before = set(machine["home"].rglob("*"))
    result = launch(machine, "--launcher-check-direct", upstream=False)
    assert result.returncode == 0, result.stderr
    assert set(machine["home"].rglob("*")) == before


@pytest.mark.parametrize("configured", [True, False])
def test_direct_refuses_existing_gateway_or_bootstrap_launcher(machine, configured):
    if not configured:
        machine["aliases"].unlink()
    assert render(machine, "--allow-empty-catalog").returncode == 0
    before = machine["config"].read_bytes()
    result = install_direct(machine)
    assert result.returncode != 0
    assert "not direct-only" in result.stderr
    assert machine["config"].read_bytes() == before
    assert not (machine["home"] / ".local/bin").exists()


def test_direct_refuses_legacy_without_executing_or_rewriting(machine):
    legacy = machine["home"] / ".pi/generated/pi-launchers.zsh"
    legacy.parent.mkdir()
    body = "exit 99\n"
    legacy.write_text(body)
    result = install_direct(machine)
    assert result.returncode != 0 and "legacy launcher" in result.stderr
    assert legacy.read_text() == body
    assert not machine["config"].exists()
    assert not (machine["home"] / ".local/bin").exists()


@pytest.mark.parametrize("args", [("--no-catalog",), ("--aliases", "/unused"), ("--pi-agent-dir", "/unused")])
def test_direct_rejects_gateway_overrides_before_writes(machine, args):
    result = install_direct(machine, *args)
    assert result.returncode != 0
    assert not machine["config"].exists()
    assert not (machine["home"] / ".local/bin").exists()


def test_direct_launch_preserves_api_key_for_explicit_native_provider(machine):
    assert install_direct(machine).returncode == 0
    inv = invocation(launch(machine, "--provider", "openai", "--model", "native-model",
                            env_extra={"OPENAI_API_KEY": "test-key"}))
    assert inv["env"]["OPENAI_API_KEY"] == "test-key"


def test_mixed_launcher_direct_preset_works_without_gateway_service(machine):
    assert render(machine, "--direct-launchers").returncode == 0
    result = launch(machine, "openai")
    assert result.returncode == 0, result.stderr
    assert invocation(result)["argv"][0:2] == ["--provider", "openai"]


@pytest.mark.parametrize("mutation", ["generation", "route", "default"])
def test_direct_config_rejects_gateway_metadata(machine, mutation):
    assert install_direct(machine).returncode == 0
    config = json.loads(machine["config"].read_text())
    if mutation == "generation":
        config["generation"]["args"] += ["--aliases", str(machine["aliases"])]
    elif mutation == "route":
        config["routes"]["openai"].update(gateway=True, model="gateway-model")
    else:
        config["defaultProfile"] = str(machine["home"] / ".pi-omlx/agent")
    machine["config"].write_text(json.dumps(config))
    result = launch(machine, "--launcher-check", upstream=False)
    assert result.returncode != 0 and "Direct-only" in result.stderr


def install_combined(machine, *args, **env):
    return subprocess.run(
        [str(ROOT / "bin/pi-shared-install"), "--no-deps", *args],
        env={**machine["env"], "PI_SHARED_DIRECT_ONLY": "0", "PI_SHARED_ENABLE_GATEWAY": "1",
             "PI_SHARED_BOOTSTRAP_LAUNCHERS": "1", "PI_SHARED_ALIASES": str(machine["aliases"]),
             "PI_SHARED_CLI_OUT": str(machine["config"]), **env},
        capture_output=True, text=True, timeout=30,
    )


def test_pre_upgrade_openai_codex_route_still_checks_and_adds_a_gateway(machine):
    assert install_direct(machine).returncode == 0
    config = json.loads(machine["config"].read_text())
    config["routes"]["openai"]["provider"] = "openai-codex"  # As written before Sign in with ChatGPT.
    machine["config"].write_text(json.dumps(config))
    check = launch(machine, "--launcher-check", upstream=False)
    assert check.returncode == 0, check.stderr
    result = install_combined(machine)
    assert result.returncode == 0, result.stderr
    assert json.loads(machine["config"].read_text())["routes"]["openai"]["provider"] == "openai"


@pytest.mark.parametrize("shortcut", [True, False])
def test_add_gateway_preserves_native_configuration_and_is_idempotent(machine, shortcut):
    assert install_direct(machine, *([] if shortcut else ["--no-direct-launchers"])).returncode == 0
    native = machine["home"] / ".pi/agent"
    settings = native / "settings.json"
    original = json.loads(settings.read_text())
    original.update(defaultProvider="custom", defaultModel="native", theme="user-theme")
    settings.write_text(json.dumps(original))
    (native / "models.json").write_text('{"providers":{"custom":{"apiKey":"$USER_KEY"}}}')
    (native / "auth.json").write_text('{"custom":{"type":"api_key","key":"fixture-only"}}')
    pi_subscription_catalog(native)
    saved = {path: path.read_bytes() for path in native.glob("*.json")}
    result = install_combined(machine)
    assert result.returncode == 0, result.stderr
    config = json.loads(machine["config"].read_text())
    assert "--direct-only" not in config["generation"]["args"]
    assert set(config["routes"]) == {"test", "other"} | ({"openai", "anthropic"} if shortcut else set())
    assert config["defaultProfile"] is None
    assert invocation(launch(machine))["env"]["PI_CODING_AGENT_DIR"] is None
    assert invocation(launch(machine, "--provider", "custom", "--model", "native"))["argv"] == [
        "--provider", "custom", "--model", "native"]
    for path, body in saved.items():
        if path.name != "models.json":
            assert json.loads(path.read_bytes()) == json.loads(body)
    native_models = json.loads((native / "models.json").read_bytes())["providers"]
    assert native_models["custom"] == {"apiKey": "$USER_KEY"}
    for provider in ("openai", "openai-codex"):
        assert {v["contextWindow"] for v in native_models[provider]["modelOverrides"].values()} == {872000}
    gateway = machine["home"] / ".pi-omlx/agent"
    assert set(json.loads((gateway / "models.json").read_text())["providers"]) == {"model-gateway"}
    before = {path: path.read_bytes() for path in (machine["config"], gateway / "models.json", gateway / "settings.json")}
    result = install_combined(machine)
    assert result.returncode == 0, result.stderr
    assert all(path.read_bytes() == body for path, body in before.items())
    assert launch(machine, "--launcher-check", upstream=False).returncode == 0


@pytest.mark.parametrize("mutation", ["custom-route", "custom-field", "malformed", "catalog", "models", "empty-models", "models-link"])
def test_add_gateway_fails_before_writes_on_custom_or_malformed_inputs(machine, mutation):
    assert install_direct(machine).returncode == 0
    config = machine["config"]
    value = json.loads(config.read_text())
    models = machine["home"] / ".pi-omlx/agent/models.json"
    if mutation == "custom-route":
        value["routes"]["mine"] = dict(provider="custom", model="native", gateway=False, profile=None)
        config.write_text(json.dumps(value))
    elif mutation == "custom-field":
        value["userSetting"] = "retain"
        config.write_text(json.dumps(value))
    elif mutation == "malformed":
        config.write_text("invalid JSON")
    elif mutation == "catalog":
        machine["aliases"].write_text("[]")
    elif mutation == "models":
        models.write_text('{"providers":{"custom":{}}}')
    elif mutation == "empty-models":
        models.touch()
    else:
        models.symlink_to(machine["home"] / "missing-user-models.json")
    before = {p: p.read_bytes() for p in machine["home"].rglob("*") if p.is_file() and not p.is_symlink()}
    result = install_combined(machine)
    assert result.returncode != 0
    assert "Cannot safely add gateway routing" in result.stderr
    assert all(path.read_bytes() == body for path, body in before.items())
    assert not (machine["home"] / ".pi-omlx/agent/settings.json").exists()


def test_gateway_upgrade_requires_explicit_intent(machine):
    assert install_direct(machine).returncode == 0
    before = machine["config"].read_bytes()
    assert install_combined(machine, PI_SHARED_ENABLE_GATEWAY="0").returncode == 0
    assert machine["config"].read_bytes() == before
    assert not (machine["home"] / ".pi-omlx/agent/models.json").exists()
    assert install_combined(machine, "--enable-gateway", PI_SHARED_ENABLE_GATEWAY="0").returncode == 0
    assert "--direct-only" not in json.loads(machine["config"].read_text())["generation"]["args"]


def test_installer_help_advertises_gateway_upgrade_and_succeeds_without_writes(machine):
    before = set(machine["home"].rglob("*"))
    result = subprocess.run([str(ROOT / "bin/pi-shared-install"), "--help"],
                            env=machine["env"], capture_output=True, text=True, timeout=10)
    assert result.returncode == 0, result.stderr
    assert "--enable-gateway" in result.stdout
    assert set(machine["home"].rglob("*")) == before
    result = subprocess.run([str(ROOT / "bin/pi-shared-install"), "--not-a-real-option"],
                            env=machine["env"], capture_output=True, text=True, timeout=10)
    assert result.returncode != 0
    assert "unknown argument" in result.stderr


def test_add_gateway_bootstrap_without_catalog_retains_native_routes(machine):
    assert install_direct(machine).returncode == 0
    machine["aliases"].unlink()
    result = install_combined(machine)
    assert result.returncode == 0, result.stderr
    config = json.loads(machine["config"].read_text())
    assert "--direct-only" not in config["generation"]["args"]
    assert "--models-out" in config["generation"]["args"]
    assert set(config["routes"]) == {"openai", "anthropic"}
    assert not (machine["home"] / ".pi-omlx/agent/models.json").exists()
    assert launch(machine, "--launcher-check", upstream=False).returncode == 0


def _key(machine, mode=0o600):
    key = machine["home"] / "pi-runtime.key"
    key.write_text("installer-test-token\n")
    key.chmod(mode)
    return key


def _gateway_install(machine, *args, cli=True):
    env = {**machine["env"], "PI_SHARED_ALIASES": str(machine["aliases"])}
    if cli:
        env["PI_SHARED_CLI_OUT"] = str(machine["config"])
    return subprocess.run([str(ROOT / "bin/pi-shared-install"), "--no-deps", *args],
                          env=env, capture_output=True, text=True, timeout=60)


def test_installer_gateway_key_file_fresh_install_and_rerun_keep_reference(machine):
    key = _key(machine)
    result = _gateway_install(machine, "--gateway-key-file", str(key))
    assert result.returncode == 0, result.stderr
    models_path = machine["home"] / ".pi-omlx/agent/models.json"
    api_key = json.loads(models_path.read_text())["providers"]["model-gateway"]["apiKey"]
    resolved = subprocess.run(["sh", "-c", api_key[1:]], capture_output=True, text=True)
    assert api_key.startswith("!") and resolved.stdout.strip() == "installer-test-token"
    assert "installer-test-token" not in result.stdout + result.stderr
    for path in machine["home"].rglob("*"):
        if path.is_file() and path != key:
            assert b"installer-test-token" not in path.read_bytes(), path
    assert _gateway_install(machine).returncode == 0  # a plain update rerun
    assert json.loads(models_path.read_text())["providers"]["model-gateway"]["apiKey"] == api_key


@pytest.mark.parametrize("case", ["unsafe-key", "zsh-only", "no-catalog"])
def test_installer_gateway_key_file_rejected_before_writes(machine, case):
    key = _key(machine, 0o644 if case == "unsafe-key" else 0o600)
    extra = ["--no-catalog"] if case == "no-catalog" else []
    before = {p for p in machine["home"].rglob("*") if p != key}
    result = _gateway_install(machine, "--gateway-key-file", str(key), *extra, cli=case != "zsh-only")
    assert result.returncode != 0
    assert {p for p in machine["home"].rglob("*") if p != key} == before
