"""Tests for lib/pi_agy_sync.py, bin/pi-agy-sync and the installer hook."""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys

import pytest

SHARED_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SHARED_ROOT / "lib"))

import pi_agy_sync as sync  # noqa: E402

CLI = SHARED_ROOT / "bin" / "pi-agy-sync"
SECRET = "sk-test-not-a-real-secret-123"
PI_MCP = {
    "mcpServers": {
        "peekaboo": {
            "command": "/opt/peekaboo", "args": ["mcp", "--allow-foreground"],
            "env": {"PEEKABOO_TOKEN": SECRET}, "exposure": "codemode", "timeout": 30,
            "enabled": True, "lifecycle": "lazy", "directTools": True, "disabledTools": ["x"],
            "includeTools": ["a"], "excludeTools": ["b"], "description": "desktop",
        },
        "freecad": {"command": "/srv/freecad/start-mcp", "cwd": "~/code/freecad-mcp", "args": [], "env": {}},
        "cloudflare": {"url": "https://mcp.cloudflare.com/mcp", "description": "cf", "exposure": "codemode"},
        "github": {"url": "https://api.example/mcp", "headers": {"Authorization": "Bearer ${GITHUB_TOKEN}"}, "headers_x": 1},
        "vercel": {"url": "https://mcp.vercel.com", "enabled": False},
        "xcode": {"command": "xcrun", "args": ["mcpbridge"], "enabled": False},
        "pi-shared": {"command": "evil"},
        "pi-session": {"command": "evil"},
    }
}


# --- rule extraction ---------------------------------------------------------

def test_whole_line_sections_are_removed_without_leaving_list_gaps():
    text = "# T\n\n- a\n<!-- agy:omit:start -->\n- pi only\n- also pi\n<!-- agy:omit:end -->\n- b\n"
    assert sync.extract_rule_body(text) == "# T\n\n- a\n- b\n"


def test_inline_sections_keep_the_rest_of_the_line():
    text = "- Keep this. <!-- agy:omit:start -->Use work_plan.<!-- agy:omit:end -->\n- next\n"
    assert sync.extract_rule_body(text) == "- Keep this.\n- next\n"


def test_blank_line_runs_collapse_and_trailing_newline_is_single():
    text = "a\n\n\n<!-- agy:omit:start -->\n## Pi\n\nx\n<!-- agy:omit:end -->\n\n\n\nb\n\n\n"
    assert sync.extract_rule_body(text) == "a\n\nb\n"


@pytest.mark.parametrize("text,message", [
    ("a\n<!-- agy:omit:start -->\nb\n", "unterminated"),
    ("a\n<!-- agy:omit:end -->\n", "without a matching start"),
    ("<!-- agy:omit:start -->\n<!-- agy:omit:start -->\nx\n<!-- agy:omit:end -->\n", "nested"),
])
def test_unbalanced_markers_fail_clearly(text, message):
    with pytest.raises(sync.SyncError, match=message):
        sync.extract_rule_body(text)


def test_oversized_rule_fails_instead_of_being_truncated():
    with pytest.raises(sync.SyncError, match="24000"):
        sync.render_rule("- " + "x" * 24_000 + "\n")


def test_real_agents_md_rule_fits_and_keeps_preferences_only():
    rule = sync.render_rule((SHARED_ROOT / "AGENTS.md").read_text())
    size = len(rule.encode("utf-8"))
    assert 2_000 < size < 10_000, size  # Lean prompt well under agy's 24,000-byte cap.
    assert rule.startswith(
        "---\ntrigger: always_on\n"
        "description: Shared user preferences, safety boundaries, and routing rules from pi-shared\n---\n\n"
    )
    for kept in ("Always use Peekaboo", "| Need | Tool | Boundary |", "Never print a credential",
                 "check `git status --short`", "Always confirm before destructive",
                 "Stricter project rules win", "never inherits a parent's approval", "verify the live revision",
                 "Simplicity & surgical changes", "native query language",
                 "Skill cross-loading", "`search_web` (built-in)", "`pi_app` (`inspect`)", "`pi_app` (`test`)"):
        assert kept in rule, kept
    for omitted in ("Standing authorization", "pre-approved", "## Response Style", "Default to action",
                    "without another question", "including production",
                    "agy:omit", "start_goal", "update_goal", "update_steps", "/self-handoff", "`work_plan`",
                    "subagent_run", "panel_select", "wait_for_condition", "wait_for_jobs",
                    "web_search", "deep_research", "`app_inspect`", "`app_test`"):
        assert omitted not in rule, omitted
    assert "\n\n\n" not in rule


# --- MCP conversion ----------------------------------------------------------

def test_mcp_config_mirrors_enabled_servers_in_agy_schema(tmp_path):
    (tmp_path / "mcp.json").write_text(json.dumps(PI_MCP))
    config = sync.render_mcp_config(Path("/repo"), tmp_path, "/usr/bin/node")
    servers = config["mcpServers"]
    assert list(servers) == ["pi-shared", "peekaboo", "freecad", "cloudflare", "github"]
    assert servers["pi-shared"] == {
        "command": "/usr/bin/node", "args": ["/repo/tools/pi-shared-mcp/server.mjs", "--profile=antigravity"]}
    assert servers["peekaboo"] == {
        "command": "/opt/peekaboo", "args": ["mcp", "--allow-foreground"], "env": {"PEEKABOO_TOKEN": SECRET}}
    assert servers["freecad"] == {
        "command": "/srv/freecad/start-mcp", "cwd": os.path.expanduser("~/code/freecad-mcp")}
    assert servers["cloudflare"] == {"url": "https://mcp.cloudflare.com/mcp"}
    # Pi-only ${VAR} header values are dropped so agy never sends literal placeholders.
    assert servers["github"] == {"url": "https://api.example/mcp"}
    assert "pi-session" not in servers


def test_mcp_config_drops_pi_syntax_values_and_resolves_relative_cwd(tmp_path, capsys):
    agent = tmp_path / "agent"
    agent.mkdir()
    (agent / "mcp.json").write_text(json.dumps({
        "mcpServers": {
            "srv": {
                "command": "/opt/srv",
                "cwd": "sub/dir",
                "env": {
                    "SAFE": "literal",
                    "CMD_REF": "!op read op://vault/item/key",
                    "ENV_BRACED": "Bearer ${TOKEN_VALUE}",
                    "ENV_BARE": "$RAW_TOKEN",
                },
            }
        }
    }))
    config = sync.render_mcp_config(Path("/repo"), agent, "/usr/bin/node")
    srv = config["mcpServers"]["srv"]
    assert srv["cwd"] == str((agent / "sub/dir").resolve())
    assert srv["env"] == {"SAFE": "literal"}
    err = capsys.readouterr().err
    for key in ("CMD_REF", "ENV_BRACED", "ENV_BARE"):
        assert f"env.{key}" in err
    assert "op://vault/item/key" not in err
    assert "TOKEN_VALUE" not in err


def test_mcp_config_without_pi_mcp_json_has_only_pi_shared(tmp_path):
    assert list(sync.render_mcp_config(Path("/r"), tmp_path, "node")["mcpServers"]) == ["pi-shared"]


@pytest.mark.parametrize("entry,message", [
    ({"command": "x", "args": "nope"}, "args"),
    ({"command": "x", "env": {"A": 1}}, "env"),
    ({"url": "https://x", "headers": ["h"]}, "headers"),
])
def test_invalid_server_fields_fail(entry, message):
    with pytest.raises(sync.SyncError, match=message):
        sync.convert_server("bad", entry)


def test_server_without_transport_is_skipped(capsys):
    assert sync.convert_server("odd", {"description": "nothing"}) is None
    assert "no command or url" in capsys.readouterr().err


# --- skills.json -------------------------------------------------------------

def test_skills_entry_added_to_empty_config(tmp_path):
    assert sync.render_skills_config(None, tmp_path / "skills") == {
        "entries": [{"path": str(tmp_path / "skills"), "exclude": ["handoff", "resume-handoff", "panel"]}]}


def test_skills_config_preserves_unrelated_entries_and_replaces_managed_in_place(tmp_path):
    existing = {
        "inherits": [{"path": "/team/skills.json", "exclude": ["old"]}],
        "entries": [
            {"path": "~/personal-skills"},
            {"path": "/old/checkout/pi-shared/skills/", "include_only": ["x"]},
            {"path": "tools/agents/skills"},
            {"path": str(tmp_path / "skills")},
        ],
        "futureField": True,
    }
    result = sync.render_skills_config(existing, tmp_path / "skills")
    assert result["inherits"] == existing["inherits"]
    assert result["futureField"] is True
    assert result["entries"] == [
        {"path": "~/personal-skills"},
        {"path": str(tmp_path / "skills"), "exclude": ["handoff", "resume-handoff", "panel"]},
        {"path": "tools/agents/skills"},
    ]
    assert sync.render_skills_config(result, tmp_path / "skills") == result


@pytest.mark.parametrize("value", [[], {"entries": {}}])
def test_skills_config_rejects_unexpected_shapes(tmp_path, value):
    with pytest.raises(sync.SyncError):
        sync.render_skills_config(value, tmp_path)


# --- CLI end to end ----------------------------------------------------------

@pytest.fixture
def env(tmp_path):
    home = tmp_path / "home"
    (home / ".pi" / "agent").mkdir(parents=True)
    (home / ".pi" / "agent" / "mcp.json").write_text(json.dumps(PI_MCP))
    gemini = home / ".gemini"
    (gemini / "config").mkdir(parents=True)
    (gemini / "antigravity-cli").mkdir(parents=True)
    base = {k: v for k, v in os.environ.items() if not k.startswith("PI_")}
    base.update(HOME=str(home), PATH=os.pathsep.join([str(Path(sys.executable).parent), "/usr/bin", "/bin"]))
    return {"home": home, "gemini": gemini, "agent": home / ".pi" / "agent", "env": base}


def run(env, *args):
    return subprocess.run([str(CLI), "--node-bin", "/usr/bin/node", *args], env=env["env"],
                          capture_output=True, text=True, timeout=30)


def managed_files(gemini: Path) -> list[Path]:
    plugin = gemini / "config" / "plugins" / "pi-shared"
    return [plugin / "plugin.json", plugin / "rules" / "pi-shared-preferences.md",
            plugin / "mcp_config.json", gemini / "config" / "skills.json"]


def snapshot(root: Path) -> dict:
    return {p: p.read_bytes() for p in sorted(root.rglob("*")) if p.is_file()}


def test_sync_writes_plugin_and_is_idempotent(env):
    config_json = env["gemini"] / "config" / "config.json"
    config_json.write_text('{"plugins": {"pi-shared": {"enabled": false}}}')
    config_json.chmod(0o600)
    before = config_json.stat()

    result = run(env)
    assert result.returncode == 0, result.stderr
    for path in managed_files(env["gemini"]):
        assert stat.S_IMODE(path.stat().st_mode) == 0o600, path
    manifest = json.loads(managed_files(env["gemini"])[0].read_text())
    assert manifest == {"name": "pi-shared", "displayName": "Pi Shared",
                        "description": manifest["description"], "version": "1.0.0"}
    mcp = json.loads(managed_files(env["gemini"])[2].read_text())["mcpServers"]
    assert mcp["pi-shared"]["args"] == [str(SHARED_ROOT / "tools/pi-shared-mcp/server.mjs"), "--profile=antigravity"]
    assert set(mcp) == {"pi-shared", "peekaboo", "freecad", "cloudflare", "github"}
    skills = json.loads(managed_files(env["gemini"])[3].read_text())
    assert skills["entries"] == [{"path": str(SHARED_ROOT / "skills"), "exclude": ["handoff", "resume-handoff", "panel"]}]
    assert SECRET not in result.stdout + result.stderr

    # agy owns config.json: never rewritten.
    after = config_json.stat()
    assert config_json.read_text() == '{"plugins": {"pi-shared": {"enabled": false}}}'
    assert (after.st_mtime_ns, after.st_ino) == (before.st_mtime_ns, before.st_ino)

    first = snapshot(env["gemini"])
    again = run(env)
    assert again.returncode == 0, again.stderr
    assert "already in sync" in again.stdout
    assert snapshot(env["gemini"]) == first
    check = run(env, "--check")
    assert check.returncode == 0, check.stdout + check.stderr


def test_check_reports_drift_without_writing_or_leaking_secrets(env):
    assert run(env).returncode == 0
    mcp = managed_files(env["gemini"])[2]
    mcp.write_text(json.dumps({"mcpServers": {"peekaboo": {"command": "old", "env": {"K": SECRET}}, "gone": {"url": "u"}}}))
    before = snapshot(env["gemini"])
    result = run(env, "--check")
    assert result.returncode == 1
    assert f"drift: {mcp}: content differs" in result.stdout
    assert "add cloudflare, freecad, github, pi-shared" in result.stdout
    assert "remove gone" in result.stdout and "change peekaboo" in result.stdout
    assert SECRET not in result.stdout + result.stderr
    assert snapshot(env["gemini"]) == before


def test_dry_run_lists_changes_without_writing(env):
    result = run(env, "--dry-run")
    assert result.returncode == 0, result.stderr
    for path in managed_files(env["gemini"]):
        assert f"would update: {path}: missing" in result.stdout
        assert not path.exists()


def test_check_and_dry_run_are_mutually_exclusive(env):
    assert run(env, "--check", "--dry-run").returncode == 2


def test_rerun_preserves_user_skills_entries(env):
    skills = env["gemini"] / "config" / "skills.json"
    skills.write_text(json.dumps({"inherits": [{"path": "/t.json"}],
                                  "entries": [{"path": "~/mine"}, {"path": "/prev/pi-shared/skills"}]}))
    assert run(env).returncode == 0
    assert run(env).returncode == 0
    data = json.loads(skills.read_text())
    assert data["inherits"] == [{"path": "/t.json"}]
    assert [e["path"] for e in data["entries"]] == ["~/mine", str(SHARED_ROOT / "skills")]


def test_invalid_existing_skills_json_is_not_clobbered(env):
    skills = env["gemini"] / "config" / "skills.json"
    skills.write_text("{not json")
    result = run(env)
    assert result.returncode == 2
    assert "invalid JSON" in result.stderr
    assert skills.read_text() == "{not json"
    assert not (env["gemini"] / "config" / "plugins").exists()


def test_symlinked_skills_json_is_updated_through_the_link(env, tmp_path):
    real = tmp_path / "dotfiles-skills.json"
    real.write_text('{"entries": []}')
    (env["gemini"] / "config" / "skills.json").symlink_to(real)
    assert run(env).returncode == 0
    assert (env["gemini"] / "config" / "skills.json").is_symlink()
    assert json.loads(real.read_text())["entries"][0]["path"] == str(SHARED_ROOT / "skills")


def test_explicit_dirs_and_env_defaults(env, tmp_path):
    gemini, agent = tmp_path / "g", tmp_path / "a"
    agent.mkdir()
    (agent / "mcp.json").write_text(json.dumps({"mcpServers": {"only": {"url": "https://only"}}}))
    env["env"].update(PI_AGY_GEMINI_DIR=str(gemini), PI_SHARED_AGENT_DIR=str(agent))
    assert run(env).returncode == 0
    mcp = json.loads((gemini / "config/plugins/pi-shared/mcp_config.json").read_text())
    assert list(mcp["mcpServers"]) == ["pi-shared", "only"]
    assert not managed_files(env["gemini"])[0].exists()


def test_if_installed_is_a_noop_with_bare_gemini_dir_only(env):
    shutil.rmtree(env["gemini"] / "antigravity-cli")
    result = run(env, "--if-installed")
    assert result.returncode == 0, result.stderr
    assert not any(p.exists() for p in managed_files(env["gemini"]))


def test_if_installed_is_a_noop_without_agy_or_gemini_dir(env):
    shutil.rmtree(env["gemini"])
    result = run(env, "--if-installed")
    assert result.returncode == 0, result.stderr
    assert not env["gemini"].exists()


def test_if_installed_runs_when_agy_is_in_local_bin(env):
    shutil.rmtree(env["gemini"])
    agy = env["home"] / ".local" / "bin" / "agy"
    agy.parent.mkdir(parents=True)
    agy.write_text("#!/bin/sh\n")
    agy.chmod(0o755)
    assert run(env, "--if-installed").returncode == 0
    assert all(p.exists() for p in managed_files(env["gemini"]))


def test_bad_root_fails_clearly(env, tmp_path):
    result = run(env, "--root", str(tmp_path))
    assert result.returncode == 2
    assert "AGENTS.md" in result.stderr


# --- installer hook -----------------------------------------------------------

def install(env, *args):
    run_env = dict(env["env"], PI_SHARED_BIN_DIR=str(env["home"] / "bin"),
                   PI_SHARED_AGENT_DIR=str(env["agent"]), PI_AGY_GEMINI_DIR=str(env["gemini"]))
    run_env["PATH"] = os.pathsep.join([str(Path(shutil.which("node")).parent), run_env["PATH"]])
    return subprocess.run([str(SHARED_ROOT / "bin" / "pi-shared-install"), "--no-deps", "--no-catalog", *args],
                          env=run_env, capture_output=True, text=True, timeout=60)


@pytest.mark.skipif(not shutil.which("node"), reason="node is required")
def test_installer_links_and_syncs_antigravity(env):
    result = install(env)
    assert result.returncode == 0, result.stderr
    assert (env["home"] / "bin" / "pi-agy-sync").resolve() == CLI.resolve()
    assert all(p.exists() for p in managed_files(env["gemini"]))
    assert not (env["gemini"] / "config" / "config.json").exists()


@pytest.mark.skipif(not shutil.which("node"), reason="node is required")
def test_installer_no_agy_skips_sync_but_links_tool(env):
    result = install(env, "--no-agy")
    assert result.returncode == 0, result.stderr
    assert (env["home"] / "bin" / "pi-agy-sync").is_symlink()
    assert not any(p.exists() for p in managed_files(env["gemini"]))


@pytest.mark.skipif(not shutil.which("node"), reason="node is required")
def test_installer_sync_failure_only_warns(env):
    (env["agent"] / "mcp.json").write_text("{broken")
    result = install(env)
    assert result.returncode == 0, result.stderr
    assert "Antigravity sync failed" in result.stderr
    assert "pi-shared installed" in result.stdout
