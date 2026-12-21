from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import shlex
import subprocess

import pytest


SHARED_ROOT = Path(__file__).resolve().parents[1]
REPAIR = SHARED_ROOT / "bin/pi-omlx-repair"


def run_repair(tmp_path: Path, *, settings=None, package_dirs=(), version=None):
    agent = tmp_path / "agent"
    agent.mkdir(exist_ok=True)
    if settings is not None:
        (agent / "settings.json").write_text(json.dumps(settings))
    bins = tmp_path / "bin"
    bins.mkdir(exist_ok=True)
    python = bins / "python3"
    if not python.exists():
        python.symlink_to(Path(shutil.which("python3")).resolve())
    # A runtime is optional for profile wiring; only a known 0.99+ version opts
    # into codemode. The obsolete PI_INSTALL_DIR override stays irrelevant.
    env = {**os.environ, "HOME": str(tmp_path), "PATH": str(bins) + ":/usr/bin:/bin",
           "PI_OMLX_AGENT_DIR": str(agent), "PI_SHARED_DIR": str(SHARED_ROOT),
           "PI_OMLX_PACKAGE_DIRS": os.pathsep.join(map(str, package_dirs)),
           "PI_INSTALL_DIR": str(tmp_path / "runtime")}
    env.pop("PI_UPSTREAM_BIN", None)
    if version is not None:
        executable = bins / "stock-pi"
        executable.write_text("#!/bin/sh\n[ \"$1\" = --version ] || exit 2\nprintf '%s\\n' " + shlex.quote(version) + "\n")
        executable.chmod(0o700)
        env["PI_UPSTREAM_BIN"] = str(executable)
    return subprocess.run([str(REPAIR)], env=env, text=True, capture_output=True, timeout=20)


def test_profile_wiring_without_runtime_is_idempotent(tmp_path):
    first = run_repair(tmp_path)
    assert first.returncode == 0, first.stderr
    agent = tmp_path / "agent"
    before = (agent / "settings.json").read_bytes()
    settings = json.loads(before)
    assert [(agent / p).resolve() for p in settings["packages"]] == [SHARED_ROOT]
    assert settings["enableSkillCommands"] is True
    assert settings["defaultThinkingLevel"] == "high"
    assert settings["tuiMode"] == "regular"
    assert (agent / "AGENTS.md").resolve() == SHARED_ROOT / "AGENTS.md"
    second = run_repair(tmp_path)
    assert second.returncode == 0, second.stderr
    assert (agent / "settings.json").read_bytes() == before
    assert "runtime unchanged" in second.stdout


def test_preserves_explicit_preferences_and_package_filters(tmp_path):
    package = {"source": str(SHARED_ROOT), "skills": []}
    original = {"packages": ["npm:other-package", package], "defaultProvider": "example",
                "defaultModel": "chosen", "defaultThinkingLevel": "off", "theme": "dark",
                "tuiMode": "fullscreen",
                "extensions": ["./custom.ts"]}
    result = run_repair(tmp_path, settings=original)
    assert result.returncode == 0, result.stderr
    actual = json.loads((tmp_path / "agent/settings.json").read_text())
    assert actual == {**original, "enableSkillCommands": True}


def test_default_profile_keeps_owner_instructions_and_explicit_choices(tmp_path):
    """Gateway launchers run the repair against ~/.pi/agent on every launch."""
    agent = tmp_path / "agent"
    agent.mkdir()
    (agent / "AGENTS.md").write_text("my own instructions\n")
    original = {"packages": None, "enableSkillCommands": False}
    result = run_repair(tmp_path, settings=original)
    assert result.returncode == 0, result.stderr
    assert not (agent / "AGENTS.md").is_symlink()
    assert (agent / "AGENTS.md").read_text() == "my own instructions\n"
    actual = json.loads((agent / "settings.json").read_text())
    assert actual["enableSkillCommands"] is False
    assert actual["packages"] == [str(SHARED_ROOT)]


def test_unchanged_settings_are_not_rewritten_and_writes_keep_links_and_mode(tmp_path):
    agent = tmp_path / "agent"
    agent.mkdir()
    real = tmp_path / "dotfiles-settings.json"
    real.write_text("{}")
    real.chmod(0o640)
    (agent / "settings.json").symlink_to(real)
    assert run_repair(tmp_path).returncode == 0
    assert (agent / "settings.json").is_symlink()
    assert real.stat().st_mode & 0o777 == 0o640
    assert json.loads(real.read_text())["packages"] == [str(SHARED_ROOT)]
    assert not list(agent.glob(".settings-*")) and not list(tmp_path.glob(".settings-*"))
    inode = real.stat().st_ino
    assert run_repair(tmp_path).returncode == 0
    assert real.stat().st_ino == inode


def test_explicit_package_dirs_are_additive_and_preserve_filters(tmp_path):
    first, second = tmp_path / "first", tmp_path / "another package"
    first.mkdir()
    second.mkdir()
    filtered = {"source": "../first", "extensions": []}
    original = {"packages": [filtered], "extensions": ["../first/extensions"],
                "skills": ["~/.codex/skills"]}
    dirs = [first, second, second, SHARED_ROOT]
    result = run_repair(tmp_path, settings=original, package_dirs=dirs)
    assert result.returncode == 0, result.stderr
    settings = tmp_path / "agent/settings.json"
    before = settings.read_bytes()
    actual = json.loads(before)
    assert actual["packages"] == [filtered, str(SHARED_ROOT), str(second.resolve())]
    assert actual["extensions"] == original["extensions"]
    assert "skills" not in actual
    assert run_repair(tmp_path, package_dirs=dirs).returncode == 0
    assert run_repair(tmp_path).returncode == 0
    assert settings.read_bytes() == before


@pytest.mark.parametrize("source", [".", "missing", "file"])
def test_invalid_package_dirs_leave_profile_unchanged(tmp_path, source):
    (tmp_path / "file").touch()
    original = {"packages": ["npm:keep"]}
    directory = source if source == "." else tmp_path / source
    result = run_repair(tmp_path, settings=original, package_dirs=[tmp_path, directory])
    assert result.returncode != 0 and "PI_OMLX_PACKAGE_DIRS" in result.stderr
    assert json.loads((tmp_path / "agent/settings.json").read_text()) == original
    assert not (tmp_path / "agent/AGENTS.md").exists()


def test_does_not_touch_runtime_models_or_credentials(tmp_path):
    runtime = tmp_path / "runtime"
    runtime.mkdir()
    for name in ["dist/core/compaction/compaction.js", "dist/core/session-manager.js",
                 "dist/bundle/cli.js", "node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js"]:
        path = runtime / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"immutable packaged runtime sentinel\n")
        path.chmod(0o444)
    agent = tmp_path / "agent"
    agent.mkdir()
    for name in ["models.json", "auth.json"]:
        (agent / name).write_bytes(b"private data sentinel\n")
    before = {str(p.relative_to(tmp_path)): (p.read_bytes(), p.stat().st_mode)
              for p in tmp_path.rglob('*') if p.is_file()}
    result = run_repair(tmp_path)
    assert result.returncode == 0, result.stderr
    for name, evidence in before.items():
        path = tmp_path / name
        assert (path.read_bytes(), path.stat().st_mode) == evidence
    assert {str(p.relative_to(runtime)) for p in runtime.rglob('*') if p.is_file()} == {
        name.removeprefix('runtime/') for name in before if name.startswith('runtime/')}


@pytest.mark.parametrize("tools,expected", [
    (None, ["+codemode"]), ([], ["+codemode"]),
    (["codemode"], ["codemode"]), (["+codemode"], ["+codemode"]), (["-codemode"], ["-codemode"]),
    (["read", "codemode", "bash"], ["read", "codemode", "bash"]),
    (["read", "bash"], ["read", "bash", "+codemode"]),
])
def test_codemode_defaults_preserve_selection_and_are_idempotent(tmp_path, tools, expected):
    original = {} if tools is None else {"defaultTools": tools}
    result = run_repair(tmp_path, settings=original, version="0.99.1")
    assert result.returncode == 0, result.stderr
    settings = tmp_path / "agent/settings.json"
    before = settings.read_bytes()
    assert json.loads(before)["defaultTools"] == expected
    assert run_repair(tmp_path, version="0.99.1").returncode == 0
    assert settings.read_bytes() == before


@pytest.mark.parametrize("version", ["0.87.1", "0.98.0", "unverified"])
def test_codemode_not_added_on_old_or_unknown_pi(tmp_path, version):
    result = run_repair(tmp_path, settings={"defaultTools": ["read"]}, version=version)
    assert result.returncode == 0, result.stderr
    assert json.loads((tmp_path / "agent/settings.json").read_text())["defaultTools"] == ["read"]


@pytest.mark.parametrize("value", [None, "codemode", {}, False, 42])
def test_nonlist_default_tools_rejected_without_writes(tmp_path, value):
    settings = {"defaultTools": value}
    result = run_repair(tmp_path, settings=settings, version="0.99.1")
    assert result.returncode != 0
    assert "defaultTools" in result.stderr
    assert json.loads((tmp_path / "agent/settings.json").read_text()) == settings
    assert not (tmp_path / "agent/AGENTS.md").exists()


@pytest.mark.parametrize("contents", ['{broken', '{"packages": "invalid"}'])
def test_bad_settings_fail_without_overwriting_them(tmp_path, contents):
    agent = tmp_path / "agent"
    agent.mkdir()
    (agent / "settings.json").write_text(contents)
    result = run_repair(tmp_path)
    assert result.returncode != 0
    assert (agent / "settings.json").read_text() == contents
    assert not (agent / "AGENTS.md").exists()
