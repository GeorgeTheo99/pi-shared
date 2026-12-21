"""pi-vanilla defaults to the ChatGPT plan, never an OpenAI API key."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

VANILLA = Path(__file__).resolve().parents[1] / "bin/pi-vanilla"

pytestmark = pytest.mark.skipif(not shutil.which("plutil"), reason="plutil is required")


def run_vanilla(tmp_path, auth, *, rejected=None, models=None, **env):
    stub = tmp_path / "pi"
    stub.write_text(f"#!{sys.executable}\n" + "import json, os, sys\n"
                    "print(json.dumps({'args': sys.argv[1:], 'key': os.environ.get('OPENAI_API_KEY')}))\n")
    stub.chmod(0o755)
    agent = tmp_path / "agent"
    agent.mkdir()
    if auth is not None:
        (agent / "auth.json").write_text(json.dumps(auth))
    if models is not None:
        (agent / "models.json").write_text(json.dumps(models))
    result = subprocess.run(
        ["/bin/bash", str(VANILLA)], capture_output=True, text=True, timeout=30,
        env={**os.environ, "PI_VANILLA_PI_BIN": str(stub), "PI_VANILLA_AGENT_DIR": str(agent),
             "PI_VANILLA_SESSION_DIR": str(tmp_path / "sessions"),
             "PI_VANILLA_SOURCE_AGENT_DIR": str(tmp_path / "no-source"), "OPENAI_API_KEY": "test-only", **env})
    if rejected:
        assert result.returncode != 0 and rejected in result.stderr
        assert not result.stdout
        return
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


@pytest.mark.parametrize("auth,provider", [
    (None, "openai"),
    ({"openai": {"type": "oauth"}, "openai-codex": {"type": "oauth"}}, "openai"),
    ({"openai-codex": {"type": "oauth"}}, "openai"),
])
def test_default_provider_is_the_plan_login(tmp_path, auth, provider):
    launched = run_vanilla(tmp_path, auth)
    # No pinned model: the pi-shared launcher adds stock Pi's default for the provider.
    assert launched["args"][:4] == ["--provider", provider, "--thinking", "high"]
    assert launched["key"] is None


def test_never_falls_back_to_codex_or_stored_api_key(tmp_path):
    run_vanilla(tmp_path, {"openai": {"type": "api_key"}, "openai-codex": {"type": "oauth"}},
                rejected=f"PI_CODING_AGENT_DIR={tmp_path}/agent pi --provider openai, then /login openai")


def test_retired_override_explains_how_to_clear_it(tmp_path):
    run_vanilla(tmp_path, None, PI_VANILLA_PROVIDER="openai-codex", rejected="unset PI_VANILLA_PROVIDER")


def test_models_key_is_not_fixed_by_logging_in(tmp_path):
    run_vanilla(tmp_path, {"openai": {"type": "oauth"}},
                models={"providers": {"openai": {"apiKey": "test-only"}}},
                rejected="providers.openai.apiKey")


def test_missing_login_ignores_sequoia_plutil_diagnostic(tmp_path):
    tool = tmp_path / "plutil"
    tool.write_text("#!/bin/sh\necho 'File does not exist'\nexit 1\n")
    tool.chmod(0o755)
    launched = run_vanilla(tmp_path, None, PATH=f"{tmp_path}:{os.environ['PATH']}")
    assert launched["args"][:2] == ["--provider", "openai"]
    assert launched["key"] is None


def test_explicit_model_is_passed(tmp_path):
    launched = run_vanilla(tmp_path, {"openai": {"type": "oauth"}}, PI_VANILLA_MODEL="gpt-6.2-sol")
    assert launched["args"][:4] == ["--provider", "openai", "--model", "gpt-6.2-sol"]


def test_explicit_provider_is_kept_with_its_environment(tmp_path):
    launched = run_vanilla(tmp_path, {"openai": {"type": "oauth"}}, PI_VANILLA_PROVIDER="custom")
    assert launched["args"][:2] == ["--provider", "custom"]
    assert launched["key"] == "test-only"
