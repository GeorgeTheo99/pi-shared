"""`pi claude setup`: run Claude in Pi on the user's Claude plan. Safe to re-run."""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

import pi_cli

# Our fork of pi-claude-bridge also reads pi.dev's catalog, so new Claude models appear
# without a Pi upgrade. Pinned to a reviewed commit; re-running setup moves to this pin.
BRIDGE_REPO = "git:github.com/GeorgeTheo99/pi-claude-bridge"
BRIDGE_SOURCE = BRIDGE_REPO + "@3220315e82329dc79264e080627ae4d923eee5db"
USAGE = """Usage: pi claude setup [--keep-gateway-claude]

Run Claude in Pi on your Claude plan: installs the Claude Code bridge, signs you in,
and hides gateway and API Claude models so they can't be billed by accident.
Safe to re-run. --keep-gateway-claude leaves (or puts back) those models."""
CATALOG_TIMEOUT = 30


def say(message):
    print(message, file=sys.stderr, flush=True)


def bridge_source(profile):
    """The source string of the bridge this profile loads, or None."""
    if not pi_cli.loads_claude_bridge(profile):
        return None
    for entry in json.loads((Path(profile) / "settings.json").read_text())["packages"]:
        if isinstance(entry, dict) and entry.get("extensions") == []:
            continue
        source = entry.get("source") if isinstance(entry, dict) else entry
        if isinstance(source, str) and "pi-claude-bridge" in source:
            return source
    return None


def bridge_directory(profile, source):
    """Where Pi keeps an installed package; None for a source layout we don't know."""
    kind, _, name = source.partition(":")
    if kind == "npm":
        path = Path(profile) / "npm/node_modules" / name.split("@", 1)[0]
    elif kind == "git":
        path = Path(profile) / "git" / name.split("@", 1)[0].removesuffix(".git")
    else:
        path = Path(profile) / Path(source).expanduser()
    return path if path.is_dir() else None


def subscription_env(env, profile):
    """An API key or token in the shell must not stand in for the Claude plan login."""
    clean = {key: value for key, value in env.items() if key not in pi_cli.ANTHROPIC_ENV_KEYS}
    clean["PI_CODING_AGENT_DIR"] = str(profile)
    return clean


def login_status(binary, env):
    """Claude Code's auth status, or None when this binary cannot report one."""
    try:
        result = subprocess.run([binary, "auth", "status", "--json"], env=env, stdin=subprocess.DEVNULL,
                                capture_output=True, text=True, timeout=30)
        status = json.loads(result.stdout)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None
    return status if isinstance(status, dict) else None


def on_plan(status):
    return status.get("loggedIn") is True and status.get("authMethod") == "claude.ai"


def claude_code(directory, env):
    """`(binary, status)` for the bridge's bundled Claude Code, else one on PATH."""
    candidates = []
    if directory:
        for modules in (directory / "node_modules", directory.parent):  # nested, or hoisted by npm
            candidates += sorted(modules.glob("@anthropic-ai/claude-agent-sdk-*/claude"))
    installed = shutil.which("claude", path=env.get("PATH"))
    for binary in [*map(str, candidates), *([installed] if installed else [])]:
        status = login_status(binary, env)
        if status is not None:
            return binary, status
    raise ValueError("Claude Code could not run; re-run `pi claude setup`, or install Claude Code first")


def sign_in(directory, env):
    binary, status = claude_code(directory, env)
    if on_plan(status):
        say("✓ Signed in to your Claude plan")
        return
    if not sys.stdin.isatty():
        raise ValueError("Sign in to Claude needs a terminal; run: pi claude setup")
    say("Sign in with your Claude account…")
    subprocess.run([binary, "auth", "login"], env=env)
    if not on_plan(login_status(binary, env) or {}):
        raise ValueError("Claude sign-in did not finish; run `pi claude setup` to try again")
    say("✓ Signed in to your Claude plan")


def route_claude(path, keep):
    """Hide (or put back) gateway and API Claude routes in the managed launcher."""
    from pi_catalog import _is_claude
    if not path.exists():
        return
    config = pi_cli.load_config(path)
    values = pi_cli.generation_values(config["generation"]["args"])
    if "--direct-only" in values or ("--claude-bridge-only" in values) != keep:
        return
    if keep:
        pi_cli.configure(path, ["--no-claude-bridge-only"])
        say("✓ Gateway and API Claude models are listed again")
        return
    raw = pi_cli.read_owned(Path(values["--aliases"]), missing=True)
    aliases = json.loads(raw) if raw else {}
    if "anthropic" in config["routes"] or any(_is_claude(key, meta) for key, meta in aliases.items() if isinstance(meta, dict)):
        pi_cli.configure(path, ["--claude-bridge-only"])
        say("✓ Hid gateway and API Claude models (undo: pi claude setup --keep-gateway-claude)")


def has_catalog(profile):
    try:
        return bool(json.loads((Path(profile) / "models-store.json").read_text())["claude-bridge"]["models"])
    except (OSError, ValueError, KeyError, TypeError):
        return False


def fetch_models(executable, profile, directory, env):
    """Let the bridge fetch its model list: Pi refreshes catalogs when RPC mode starts. No inference."""
    if has_catalog(profile) or not directory:
        return
    say("Getting the current Claude models…")
    process = subprocess.Popen(
        [executable, "--mode", "rpc", "--no-session", "--no-approve", "--no-mcp", "--no-extensions",
         "--extension", str(directory)],
        env=env, cwd=profile, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        deadline = time.monotonic() + CATALOG_TIMEOUT
        while not has_catalog(profile) and process.poll() is None and time.monotonic() < deadline:
            time.sleep(0.2)
    finally:
        process.terminate()
        try:
            process.wait(5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        process.stdin.close()
    if not has_catalog(profile):
        say("  Not available yet; the newest models appear after your first session.")


def setup(path, executable, profile, env, *, keep=False):
    profile = Path(profile).expanduser().resolve()
    env = subscription_env(env, profile)
    source = bridge_source(profile)
    # Move our own pin forward, but leave a bridge the user chose themselves alone.
    if source is None or (source.startswith(BRIDGE_REPO) and source != BRIDGE_SOURCE):
        say("Installing the Claude Code bridge (about a minute)…")
        result = subprocess.run([executable, "install", BRIDGE_SOURCE], env=env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        source = bridge_source(profile)
        if result.returncode or source is None:
            say(result.stdout[-2000:])
            raise ValueError("Could not install the Claude Code bridge; run `pi claude setup` to try again")
    say("✓ Claude Code bridge installed")
    directory = bridge_directory(profile, source)
    sign_in(directory, env)
    route_claude(path, keep)
    fetch_models(executable, profile, directory, env)
    pi_cli._invalidate_claude_bridge_cache(env)


def offer(token, path, executable, profile, env, headless):
    """Set Claude up now when someone is there to agree; otherwise False."""
    if headless or not (sys.stdin.isatty() and sys.stderr.isatty()):
        return False
    say(f"pi {token} runs Claude on your Claude plan, which isn't set up here yet.\n"
        "Setup installs the Claude Code bridge, signs you in and hides gateway and API Claude models.")
    print("Set it up now? [Y/n] ", end="", file=sys.stderr, flush=True)
    answer = sys.stdin.readline()
    if not answer or answer.strip().lower() not in ("", "y", "yes"):  # end of input is not consent
        return False
    setup(path, executable, profile, env)
    return True


def main(argv, path, executable, profile, env):
    if argv in (["--help"], ["-h"]):
        print(USAGE)
        return 0
    if argv not in ([], ["--keep-gateway-claude"]):
        raise ValueError(USAGE.splitlines()[0])
    setup(path, executable, profile, env, keep=bool(argv))
    say("\nReady: pi opus · pi sonnet · pi haiku · pi fable")
    return 0
