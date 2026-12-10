"""Sync pi-shared customizations into Antigravity (`agy`) native config.

Writes a native Antigravity plugin and a skills registration so `agy`
sessions get the same preferences, skills and global MCP servers as Pi:

* ``<gemini>/config/plugins/pi-shared/plugin.json`` — plugin manifest.
* ``<gemini>/config/plugins/pi-shared/rules/pi-shared-preferences.md`` — an
  always-on rule extracted from ``<root>/AGENTS.md`` with every
  ``<!-- agy:omit:start -->`` ... ``<!-- agy:omit:end -->`` section (Pi-harness
  mechanics that do not exist in agy) removed.
* ``<gemini>/config/plugins/pi-shared/mcp_config.json`` — the pi-shared MCP
  server plus every enabled server from ``<pi-agent-dir>/mcp.json``. Values are
  copied literally; secrets are never resolved or printed.
* ``<gemini>/config/skills.json`` — one managed entry pointing at
  ``<root>/skills`` (Pi-only skills excluded); unrelated entries and
  ``inherits`` are preserved.

``<gemini>/config/config.json`` (agy's enable/disable state) is never read or
written. Writes are atomic and mode 0600; repeated runs are idempotent.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PLUGIN_NAME = "pi-shared"
RULE_NAME = "pi-shared-preferences.md"
RULE_BYTE_LIMIT = 24_000  # agy truncates rule files at 24,000 bytes.
RULE_FRONTMATTER = (
    "---\n"
    "trigger: always_on\n"
    "description: Shared user preferences, safety boundaries, and routing rules from pi-shared\n"
    "---\n"
)
PLUGIN_MANIFEST = {
    "name": PLUGIN_NAME,
    "displayName": "Pi Shared",
    "description": "Shared preferences, skills, and MCP servers from pi-shared.",
    "version": "1.0.0",
}
PI_ONLY_SKILLS = ["handoff", "resume-handoff", "panel"]
RESERVED_SERVERS = {"pi-shared", "pi-session"}

OMIT_START = "<!-- agy:omit:start -->"
OMIT_END = "<!-- agy:omit:end -->"
_MARKER = re.compile(r"<!--\s*agy:omit:(?:start|end)\s*-->")
# Whole-line marker pairs drop their lines entirely; inline pairs drop only the span.
_OMIT_LINES = re.compile(
    r"^[ \t]*<!--\s*agy:omit:start\s*-->[ \t]*\n.*?^[ \t]*<!--\s*agy:omit:end\s*-->[ \t]*(?:\n|\Z)",
    re.M | re.S,
)
_OMIT_INLINE = re.compile(r"[ \t]*<!--\s*agy:omit:start\s*-->.*?<!--\s*agy:omit:end\s*-->", re.S)


# Map Pi-harness tool references in AGENTS.md to Antigravity's native / MCP equivalents.
AGY_RULE_REPLACEMENTS: tuple[tuple[str, str], ...] = (
    (
        "| Find information (no specific URL) | `web_search`; `deep_research` for multi-source synthesis |",
        "| Find information (no specific URL) | `search_web` (built-in); `research` subagent for multi-source synthesis |",
    ),
    (
        "| Explore or debug a local/private app | `app_inspect` |",
        "| Explore or debug a local/private app | `pi_app` (`inspect`) |",
    ),
    (
        "| Reproducible local/private app test | `app_test` |",
        "| Reproducible local/private app test | `pi_app` (`test`) |",
    ),
)


class SyncError(Exception):
    """A configuration problem that must be fixed before syncing."""


def _check_markers(text: str) -> None:
    depth = 0
    for match in _MARKER.finditer(text):
        line = text.count("\n", 0, match.start()) + 1
        if "start" in match.group():
            if depth:
                raise SyncError(f"AGENTS.md line {line}: nested {OMIT_START}")
            depth = 1
        else:
            if not depth:
                raise SyncError(f"AGENTS.md line {line}: {OMIT_END} without a matching start")
            depth = 0
    if depth:
        raise SyncError(f"AGENTS.md: unterminated {OMIT_START}")


def extract_rule_body(text: str) -> str:
    """Return AGENTS.md without agy:omit sections, adapted for Antigravity tools."""
    _check_markers(text)
    body = _OMIT_INLINE.sub("", _OMIT_LINES.sub("", text))
    for source, target in AGY_RULE_REPLACEMENTS:
        body = body.replace(source, target)
    body = re.sub(r"\n{3,}", "\n\n", body)
    return body.strip() + "\n"


def render_rule(agents_md: str) -> str:
    rule = RULE_FRONTMATTER + "\n" + extract_rule_body(agents_md)
    size = len(rule.encode("utf-8"))
    if size >= RULE_BYTE_LIMIT:
        raise SyncError(
            f"Extracted rule is {size} bytes; agy truncates rules at {RULE_BYTE_LIMIT}. "
            f"Wrap more Pi-only sections of AGENTS.md in {OMIT_START} ... {OMIT_END}."
        )
    return rule


def _string_map(value, label: str) -> dict:
    if value is None:
        return {}
    if not isinstance(value, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in value.items()):
        raise SyncError(f"{label} must be an object of strings")
    return dict(value)


PI_SYNTAX_RE = re.compile(r"\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)")


def _filter_pi_syntax(mapping: dict[str, str], server: str, field: str) -> dict[str, str]:
    """Drop Pi-only !command and $VAR/${VAR} values that agy does not expand."""
    kept: dict[str, str] = {}
    for key, val in mapping.items():
        if val.startswith("!") or PI_SYNTAX_RE.search(val):
            print(
                f"pi-agy-sync: skipping {server!r} {field}.{key}: uses Pi-only !command or $VAR syntax",
                file=sys.stderr,
            )
            continue
        kept[key] = val
    return kept


def convert_server(name: str, entry, pi_agent_dir: Path | None = None) -> dict | None:
    """Convert one Pi mcp.json server to Antigravity's schema (None = skip)."""
    if not isinstance(entry, dict) or entry.get("enabled") is False or name in RESERVED_SERVERS:
        return None
    if isinstance(entry.get("command"), str) and entry["command"]:
        out: dict = {"command": entry["command"]}
        args = entry.get("args")
        if args:
            if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
                raise SyncError(f"mcp.json server {name!r}: args must be an array of strings")
            out["args"] = list(args)
        env = _filter_pi_syntax(
            _string_map(entry.get("env"), f"mcp.json server {name!r}: env"),
            name,
            "env",
        )
        if env:
            out["env"] = env
        cwd = entry.get("cwd")
        if cwd:
            if not isinstance(cwd, str):
                raise SyncError(f"mcp.json server {name!r}: cwd must be a string")
            expanded = Path(os.path.expanduser(cwd))
            if not expanded.is_absolute():
                base = pi_agent_dir if pi_agent_dir is not None else Path.cwd()
                expanded = (base / expanded).resolve()
            out["cwd"] = str(expanded)
        return out
    if isinstance(entry.get("url"), str) and entry["url"]:
        out = {"url": entry["url"]}
        headers = _filter_pi_syntax(
            _string_map(entry.get("headers"), f"mcp.json server {name!r}: headers"),
            name,
            "headers",
        )
        if headers:
            out["headers"] = headers
        return out
    print(f"pi-agy-sync: skipping mcp.json server {name!r}: no command or url", file=sys.stderr)
    return None


def read_json(path: Path, default=None):
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return default
    if not raw.strip():
        return default
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise SyncError(f"{path}: invalid JSON ({exc.msg} at line {exc.lineno})") from None


def render_mcp_config(root: Path, pi_agent_dir: Path, node_bin: str) -> dict:
    servers: dict = {
        PLUGIN_NAME: {
            "command": node_bin,
            "args": [str(root / "tools" / "pi-shared-mcp" / "server.mjs"), "--profile=antigravity"],
        }
    }
    pi_config = read_json(pi_agent_dir / "mcp.json", {})
    if not isinstance(pi_config, dict):
        raise SyncError(f"{pi_agent_dir / 'mcp.json'}: expected a JSON object")
    pi_servers = pi_config.get("mcpServers") or {}
    if not isinstance(pi_servers, dict):
        raise SyncError(f"{pi_agent_dir / 'mcp.json'}: mcpServers must be an object")
    for name, entry in pi_servers.items():
        converted = convert_server(name, entry, pi_agent_dir=pi_agent_dir)
        if converted is not None:
            servers[name] = converted
    return {"mcpServers": servers}


def _normalize(path: str) -> str:
    return os.path.normpath(os.path.expanduser(path)).rstrip("/")


def _is_managed(entry, skills_dir: Path) -> bool:
    if not isinstance(entry, dict) or not isinstance(entry.get("path"), str):
        return False
    path = _normalize(entry["path"])
    return path == _normalize(str(skills_dir)) or path.endswith("/pi-shared/skills")


def render_skills_config(existing, skills_dir: Path) -> dict:
    """Return skills.json with exactly one managed pi-shared entry, in place."""
    config = {} if existing is None else existing
    if not isinstance(config, dict):
        raise SyncError("skills.json: expected a JSON object")
    entries = config.get("entries", [])
    if not isinstance(entries, list):
        raise SyncError("skills.json: entries must be an array")
    managed = {"path": str(skills_dir), "exclude": list(PI_ONLY_SKILLS)}
    result, placed = [], False
    for entry in entries:
        if _is_managed(entry, skills_dir):
            if not placed:
                result.append(managed)
                placed = True
        else:
            result.append(entry)
    if not placed:
        result.append(managed)
    return {**config, "entries": result}


def dump_json(value) -> str:
    return json.dumps(value, indent=2, ensure_ascii=False) + "\n"


def desired_files(root: Path, gemini_dir: Path, pi_agent_dir: Path, node_bin: str) -> dict[Path, str]:
    config_dir = gemini_dir / "config"
    plugin_dir = config_dir / "plugins" / PLUGIN_NAME
    try:
        agents_md = (root / "AGENTS.md").read_text(encoding="utf-8")
    except FileNotFoundError:
        raise SyncError(f"{root / 'AGENTS.md'} not found; is --root a pi-shared checkout?") from None
    skills_path = config_dir / "skills.json"
    return {
        plugin_dir / "plugin.json": dump_json(PLUGIN_MANIFEST),
        plugin_dir / "rules" / RULE_NAME: render_rule(agents_md),
        plugin_dir / "mcp_config.json": dump_json(render_mcp_config(root, pi_agent_dir, node_bin)),
        skills_path: dump_json(render_skills_config(read_json(skills_path), root / "skills")),
    }


def atomic_write(path: Path, content: str) -> None:
    target = path.resolve()  # Write through a symlinked file instead of replacing the link.
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{target.name}.", dir=target.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, target)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def _server_changes(current: str, desired: str) -> str:
    try:
        old = (json.loads(current).get("mcpServers") or {}) if current.strip() else {}
    except (json.JSONDecodeError, AttributeError):
        return ""
    new = json.loads(desired)["mcpServers"]
    parts = [f"{label} {', '.join(sorted(names))}" for label, names in (
        ("add", new.keys() - old.keys()),
        ("remove", old.keys() - new.keys()),
        ("change", {n for n in new.keys() & old.keys() if new[n] != old[n]}),
    ) if names]
    return f" ({'; '.join(parts)})" if parts else ""


def plan(files: dict[Path, str]) -> list[tuple[Path, str]]:
    """Return (path, reason) for every file whose content differs. Never prints contents."""
    changes = []
    for path, content in files.items():
        try:
            current = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            changes.append((path, "missing"))
            continue
        if current != content:
            detail = _server_changes(current, content) if path.name == "mcp_config.json" else ""
            changes.append((path, "content differs" + detail))
    return changes


def agy_installed(gemini_dir: Path) -> bool:
    return (
        bool(shutil.which("agy"))
        or (Path.home() / ".local" / "bin" / "agy").exists()
        or (gemini_dir / "antigravity-cli").exists()
    )


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="pi-agy-sync", description=__doc__.split("\n", 1)[0])
    parser.add_argument("--root", type=Path, default=ROOT, help="pi-shared checkout (default: this module's repo)")
    parser.add_argument("--gemini-dir", type=Path,
                        default=Path(os.environ.get("PI_AGY_GEMINI_DIR") or "~/.gemini"),
                        help="Antigravity home (default: $PI_AGY_GEMINI_DIR or ~/.gemini)")
    parser.add_argument("--pi-agent-dir", type=Path,
                        default=Path(os.environ.get("PI_SHARED_AGENT_DIR") or "~/.pi/agent"),
                        help="Pi profile whose mcp.json is mirrored (default: $PI_SHARED_AGENT_DIR or ~/.pi/agent)")
    parser.add_argument("--node-bin", help="node executable for the pi-shared MCP server (default: node on PATH)")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="exit 1 if anything is out of sync; never writes")
    mode.add_argument("--dry-run", action="store_true", help="print what would change without writing")
    parser.add_argument("--if-installed", action="store_true",
                        help="do nothing unless agy or the Antigravity home directory exists")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    root = args.root.expanduser().resolve()
    gemini_dir = args.gemini_dir.expanduser().absolute()
    pi_agent_dir = args.pi_agent_dir.expanduser().absolute()
    if args.if_installed and not agy_installed(gemini_dir):
        return 0
    node_bin = args.node_bin or shutil.which("node") or "node"
    try:
        files = desired_files(root, gemini_dir, pi_agent_dir, node_bin)
        changes = plan(files)
        if not (root / "tools" / "pi-shared-mcp" / "server.mjs").is_file():
            print(f"pi-agy-sync: warning: {root / 'tools/pi-shared-mcp/server.mjs'} not found", file=sys.stderr)
        if args.check or args.dry_run:
            for path, reason in changes:
                print(f"{'drift' if args.check else 'would update'}: {path}: {reason}")
            if not changes:
                print("pi-agy-sync: Antigravity customizations are in sync")
            return 1 if args.check and changes else 0
        for path, reason in changes:
            atomic_write(path, files[path])
            print(f"updated: {path}: {reason}")
        if not changes:
            print("pi-agy-sync: Antigravity customizations already in sync")
        return 0
    except (SyncError, OSError) as exc:
        print(f"pi-agy-sync: error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
