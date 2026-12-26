"""Data-only model shortcuts for the stock Pi CLI. No shell evaluation; remote discovery only via a detached, throttled pi-gateway auto-sync."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
COMMANDS = {"install", "remove", "uninstall", "update", "list", "config", "auth", "setup", "help", "version"}
CLAUDE_FAMILIES = ("fable", "opus", "sonnet", "haiku")
CLAUDE_SUBCOMMANDS = {"install", "remove", "uninstall", "list", "config", "auth", "mcp"}
# Older catalogs could use these names; retire the routes on refresh, not at load time.
RETIRED_ALIASES = {"models", "mcp"}
RESERVED_SHORTCUTS = COMMANDS | RETIRED_ALIASES | {"openai", "anthropic", "claude", "agy"}
# The packaged Pi 1.5.0 has no shell login. Explicit provider selection skips the saved default.
CHATGPT_LOGIN = "Run `pi --provider openai` in your terminal, then `/login openai` inside Pi and choose Sign in with ChatGPT."
CLAUDE_MODEL_RE = re.compile(r"^claude-([a-z][a-z0-9]*)-(\d{1,3})(?:[-.](\d{1,2}))?$", re.IGNORECASE)
CLAUDE_KNOWN_SHORTCUT_RE = re.compile(r"^(?:claude|(?:fable|opus|sonnet|haiku)\d*)$")
OPENAI_SUBSCRIPTION_MODEL_RE = re.compile(r"^gpt-(\d{1,3})(?:\.(\d{1,2}))?-([a-z][a-z0-9]*)$", re.IGNORECASE)
GENERIC_GPT_SUFFIXES = frozenset({"mini", "nano", "pro", "turbo", "latest", "preview", "chat"})
CLAUDE_MODELS_CACHE_TTL = 300
ANTHROPIC_ENV_KEYS = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
                      "ANTHROPIC_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN")
OPENAI_ENV_KEYS = ("OPENAI_API_KEY", "OPENAI_BASE_URL")
VALUES = {"--aliases", "--models-out", "--provider-name", "--gateway-url", "--gateway-api-key",
          "--pi-agent-dir", "--omlx-status", "--omlx-status-url", "--shared-dir"}
FLAGS = {"--direct-launchers", "--no-direct-launchers", "--allow-empty-catalog", "--direct-only",
         "--claude-bridge-only"}
PATHS = {"--aliases", "--models-out", "--pi-agent-dir", "--omlx-status", "--shared-dir"}
LIMIT = 8 * 1024 * 1024


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def read_owned(path, missing=False):
    path = Path(path)
    if missing and not path.exists() and not path.is_symlink():
        return b""
    target = path.resolve(strict=True)
    info, parent = target.stat(), target.parent.stat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022
            or info.st_nlink != 1 or parent.st_uid != os.getuid() or parent.st_mode & 0o022
            or info.st_size > LIMIT):
        raise ValueError(f"Unsafe or oversized launcher input: {path}")
    with target.open("rb") as stream:
        raw = stream.read(LIMIT + 1)
    if len(raw) > LIMIT:
        raise ValueError(f"Oversized launcher input: {path}")
    return raw


def atomic_write(path, content):
    target = Path(path).resolve()
    parent = target.parent
    ancestor = parent
    while not ancestor.exists():
        ancestor = ancestor.parent
    info = ancestor.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise ValueError(f"Unsafe output directory: {ancestor}")
    if target.exists():
        read_owned(target)
    parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, name = tempfile.mkstemp(prefix=".pi-launch-", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, target)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def dump(value):
    return json.dumps(value, indent=2, ensure_ascii=False) + "\n"


def generation_values(args):
    if not isinstance(args, list) or len(args) > 48 or any(
            not isinstance(a, str) or not a or "\0" in a or len(a) > 8192 for a in args):
        raise ValueError("Invalid generation arguments")
    values = {}
    i = 0
    while i < len(args):
        flag = args[i]
        if flag not in VALUES | FLAGS or flag in values:
            raise ValueError(f"Unsupported/duplicate generation option: {flag}")
        i += 1
        if flag in FLAGS:
            values[flag] = True
        else:
            if i == len(args):
                raise ValueError(f"Missing value: {flag}")
            values[flag] = args[i]
            i += 1
    if "--direct-launchers" in values and "--no-direct-launchers" in values:
        raise ValueError("Conflicting direct launcher flags")
    for key in PATHS & values.keys():
        if not Path(values[key]).is_absolute():
            raise ValueError(f"Generation path must be absolute: {key}")
    if "--direct-only" in values:
        if (set(values) - {"--direct-only", "--shared-dir", "--direct-launchers", "--no-direct-launchers"}
                or not ({"--direct-launchers", "--no-direct-launchers"} & values.keys())):
            raise ValueError("Direct-only launchers cannot include gateway generation settings")
    elif not values.get("--aliases"):
        raise ValueError("Missing generation identity")
    if not values.get("--shared-dir"):
        raise ValueError("Missing generation identity")
    if Path(values["--shared-dir"]).resolve() != ROOT:
        raise ValueError("Launcher belongs to another shared installation; regenerate with pi-catalog")
    roles = [Path(values[k]).resolve() for k in ("--aliases", "--models-out", "--omlx-status") if k in values]
    if len(roles) != len(set(roles)):
        raise ValueError("Input/output paths overlap")
    return values


def legacy_arguments(path):
    """Import only recognized JSON metadata; never source legacy shell code."""
    text = read_owned(path).decode("utf-8")
    prefix = "# pi-catalog-args: "
    rows = [line[len(prefix):] for line in text.splitlines() if line.startswith(prefix)]
    if not text.startswith("# Generated by pi-shared/bin/pi-catalog — do not hand-edit.\n") or len(rows) != 1:
        raise ValueError("Legacy launcher lacks recognized JSON metadata; leaving it untouched")
    args = json.loads(rows[0])
    if not isinstance(args, list):
        raise ValueError("Invalid legacy arguments")
    # Legacy output is deliberately NOT rewritten or sourced.
    indices = [i for i, arg in enumerate(args) if arg == "--launchers-out"]
    if len(indices) != 1 or indices[0] + 1 >= len(args):
        raise ValueError("Missing legacy output identity")
    i = indices[0]
    if Path(args[i + 1]).resolve() != Path(path).resolve():
        raise ValueError("Legacy output identity mismatch")
    args = args[:i] + args[i + 2:]
    generation_values(args)
    return args


def legacy_metadata(path):
    """Recover the status hints and models digest a legacy launcher recorded.

    Only the recognized ``# pi-catalog-status`` / ``# pi-catalog-models-sha256``
    comment lines are read; the shell body is never evaluated. Missing lines
    fall back to empty status / unmanaged digest so migration stays lossless
    but conservative.
    """
    text = read_owned(path).decode("utf-8")
    status, models_digest = {}, "unmanaged"
    for line in text.splitlines():
        if line.startswith("# pi-catalog-status: "):
            parsed = json.loads(line[len("# pi-catalog-status: "):])
            if isinstance(parsed, dict):
                status = parsed
        elif line.startswith("# pi-catalog-models-sha256: "):
            value = line[len("# pi-catalog-models-sha256: "):].strip()
            if re.fullmatch("[a-f0-9]{64}", value) or value == "unmanaged":
                models_digest = value
    return status, models_digest


def routes_for(aliases, provider, profile, direct, claude_bridge_only=False):
    from pi_catalog import _eligible_entries, _model_id_for, _pi_hints
    routes = {}
    for key, meta in _eligible_entries(aliases, claude_bridge_only=claude_bridge_only):
        for alias in [str(meta["alias"]), *(_pi_hints(meta).get("aliases") or [])]:
            if alias in RETIRED_ALIASES:
                continue
            if alias in COMMANDS:
                raise ValueError(f"Alias collides with stock Pi command: {alias}")
            routes[alias] = {"provider": provider, "model": _model_id_for(key, meta),
                             "profile": profile, "gateway": True}
    if direct:
        if "anthropic" in routes and not claude_bridge_only:
            raise ValueError("gateway alias 'anthropic' conflicts with the direct Anthropic shortcut; rename the gateway alias before enabling direct launchers")
        # No model: the profile's saved one, else stock Pi's own default (see pi_default_model).
        routes["openai"] = {"provider": "openai", "model": None,
                            "profile": None, "gateway": False}
        if not claude_bridge_only:
            routes["anthropic"] = {"provider": "anthropic", "model": "claude-sonnet-4-6",
                                   "profile": None, "gateway": False}
    return dict(sorted(routes.items()))


def loads_claude_bridge(profile):
    """True when the profile's settings.json loads the pi-claude-bridge package."""
    try:
        settings = json.loads((Path(profile).expanduser() / "settings.json").read_text())
    except (OSError, ValueError):
        return False
    packages = settings.get("packages") if isinstance(settings, dict) else None
    if not isinstance(packages, list):
        return False
    for entry in packages:
        if isinstance(entry, dict) and entry.get("extensions") == []:
            continue
        source = entry.get("source") if isinstance(entry, dict) else entry
        if isinstance(source, str) and "pi-claude-bridge" in source:
            return True
    return False


def claude_shortcut_route(model, env=None):
    """Auto-route a removed Claude model shortcut through claude-bridge when loaded
    in the active/unified profile (~/.pi/agent).

    Never falls back to Pi's native anthropic provider under --claude-bridge-only,
    and never redirects into the retired isolated ~/.pi-claude/agent profile.
    """
    if not model:
        return None
    source = os.environ if env is None else env
    home = Path(source["HOME"]).expanduser() if source.get("HOME") else Path.home()
    explicit = (source.get("PI_CODING_AGENT_DIR") or "").strip()
    profile = Path(explicit).expanduser() if explicit else home / ".pi/agent"
    if loads_claude_bridge(profile):
        return {"provider": "claude-bridge", "model": model, "profile": None, "gateway": False}
    return None


def parse_claude_model(model_id):
    """Parse `(family, major, minor)` from a Claude model ID (skips dated snapshots)."""
    match = CLAUDE_MODEL_RE.match(model_id)
    if not match:
        return None
    family = match.group(1).lower()
    major = int(match.group(2))
    minor = int(match.group(3)) if match.group(3) is not None else None
    return family, major, minor


def parse_openai_subscription_model(model_id):
    """Parse `(family, major, minor)` from a named ChatGPT subscription GPT model ID."""
    match = OPENAI_SUBSCRIPTION_MODEL_RE.match(model_id)
    if not match:
        return None
    family = match.group(3).lower()
    if family in GENERIC_GPT_SUFFIXES:
        return None
    major = int(match.group(1))
    minor = int(match.group(2)) if match.group(2) is not None else None
    return family, major, minor


def _version_rank(major, minor):
    return (major, -1 if minor is None else minor)


def build_family_aliases(models, parser, *, exclude=()):
    """Generate standardized family & versioned aliases from a provider's model IDs.

    Each parsed model yields:
    - Versioned alias: `<family><major>[<minor>]` (e.g. `fable52`, `astra62`, `astra6`).
    - Family alias: `<family>` pointing at the highest-versioned model in that family.
    """
    blocked = RESERVED_SHORTCUTS | set(exclude)
    best_family = {}
    best_version = {}
    for index, model_id in enumerate(models):
        if not isinstance(model_id, str) or not model_id:
            continue
        parsed = parser(model_id)
        if parsed is None:
            continue
        family, major, minor = parsed
        score = (_version_rank(major, minor), -index)
        if family not in blocked:
            prev = best_family.get(family)
            if prev is None or score > prev[0]:
                best_family[family] = (score, model_id)
        version_token = f"{major}" if minor is None else f"{major}{minor}"
        versioned = f"{family}{version_token}"
        if versioned not in blocked:
            prev = best_version.get(versioned)
            if prev is None or score > prev[0]:
                best_version[versioned] = (score, model_id)

    aliases = {alias: model_id for alias, (_score, model_id) in best_version.items()}
    for alias, (_score, model_id) in best_family.items():
        aliases[alias] = model_id
    return dict(sorted(aliases.items()))


TIERS = ("subscription", "databricks", "api", "local")
TIER_FLAGS = {"--" + tier for tier in TIERS}
GOOGLE_MODEL_RE = re.compile(r"^gemini-(\d{1,3})(?:[.-](\d{1,2}))?-(carbon|neon|argon|hydrogen)$")
GOOGLE_ALIAS_RE = re.compile(r"^(carbon|neon|argon|hydrogen)\d*$")
WORK_PROVIDERS = ["model-gateway", "databricks-direct-openai", "databricks-direct-claude",
                  "databricks-direct-chat", "databricks-direct-gemini"]


def model_policy(profile):
    """The order of automatic tiers is significant. All other tiers fail closed."""
    path = Path(profile).expanduser() / "pi-model-policy.json"
    raw = read_owned(path, missing=True)
    data = json.loads(raw) if raw or path.exists() else {
        "version": 2, "auto": ["subscription"], "explicit": ["api", "databricks", "local"]}
    error = "Invalid pi-model-policy.json"
    if not isinstance(data, dict) or type(data.get("version")) is not int:
        raise ValueError(error)
    if data["version"] == 1 and set(data) == {"version", "prefer", "gatewayPrefixes"}:
        data.update(version=2, auto=["databricks"], explicit=["subscription", "local"])
    if data["version"] != 2 or not {"auto", "explicit"} <= data.keys() or set(data) - {
            "version", "auto", "explicit", "prefer", "gatewayPrefixes"}:
        raise ValueError(error)
    data.setdefault("prefer", WORK_PROVIDERS)
    data.setdefault("gatewayPrefixes", ["system.ai.", "databricks-"])
    for key in ("auto", "explicit", "prefer", "gatewayPrefixes"):
        items = data[key]
        if (not isinstance(items, list) or (key != "explicit" and not items)
                or any(not isinstance(s, str) or not re.fullmatch(r"[a-zA-Z0-9._-]+", s) for s in items)
                or len(set(items)) != len(items)):
            raise ValueError(error)
    if (not set(data["auto"] + data["explicit"]) <= set(TIERS)
            or set(data["auto"]) & set(data["explicit"])):
        raise ValueError(error)
    return data


def subscription_first(policy):
    return policy["auto"][0] == "subscription"


def parse_family(model, policy):
    for prefix in policy["gatewayPrefixes"]:
        if model.startswith(prefix):
            model = model[len(prefix):]
            break
    # Some gateway catalogs use provider-qualified IDs; only strip recognized lab prefixes.
    model = re.sub(r"^(?:openai|anthropic|google)/", "", model)
    google = GOOGLE_MODEL_RE.fullmatch(model)
    if google:
        return google[3], int(google[1]), int(google[2]) if google[2] else None
    model = re.sub(r"^gpt-(\d+)-(\d+)-", r"gpt-\1.\2-", model)
    return parse_openai_subscription_model(model) or parse_claude_model(model)


def catalog_entries(config):
    from pi_catalog import _eligible_entries
    values = generation_values(config["generation"]["args"])
    if "--direct-only" in values:
        return []
    raw = read_owned(Path(values["--aliases"]), missing="--allow-empty-catalog" in values)
    if digest(raw) != config["generation"]["aliasesSha256"]:
        raise ValueError("Catalog changed while listing models; retry pi models")
    return _eligible_entries(json.loads(raw) if raw else {}, claude_bridge_only="--claude-bridge-only" in values)


class ModelRoutes:
    """One ranked inventory for launch, list, saved families and explanation.

    A candidate keeps the original wire ID. Neither catalog order nor a higher
    version in a different tier can override an earlier automatic tier.
    """
    def __init__(self, policy):
        self.policy = policy
        self.by_alias = {}
        self.candidates = []
        self.families = {"astra", "sol", "luna", "terra", *CLAUDE_FAMILIES}

    def family_alias(self, alias):
        return bool(GOOGLE_ALIAS_RE.fullmatch(alias) or alias.rstrip("0123456789") in self.families)

    def add(self, tier, route, names=(), *, label=None, group=None, identity=None):
        model = route["model"]
        parsed = parse_family(identity or model, self.policy)
        aliases = list(names)
        version = (-1, -1)
        family = pin = None
        if parsed:
            family, major, minor = parsed
            self.families.add(family)
            version = _version_rank(major, minor)
            pin = family + str(major) + (str(minor) if minor is not None else "")
            aliases = [a for a in (family, pin) if a not in RESERVED_SHORTCUTS] + aliases
        # Unaliased native entries still validate a concrete model saved through /model.
        aliases = list(dict.fromkeys(aliases))
        candidate = dict(tier=tier, route=route, aliases=aliases, family=family, version=version,
                         label=label or model, group=group or "direct", pin=pin)
        self.candidates.append(candidate)
        for alias in aliases:
            self.by_alias.setdefault(alias, []).append(candidate)

    def mode(self, candidate, alias):
        tier = candidate["tier"]
        if self.family_alias(alias):
            # A stale catalog nickname cannot claim a different family or version.
            if alias not in (candidate["family"], candidate["pin"]):
                return "disabled"
            if GOOGLE_ALIAS_RE.fullmatch(alias) and tier == "local":
                return "disabled"
        if tier in self.policy["auto"]:
            # An agy entry is never an implicit Gemini API candidate.
            return "explicit" if candidate["route"]["provider"] == "antigravity" else "enabled"
        if tier not in self.policy["explicit"]:
            return "disabled"
        # On ordinary Pi a Google name is itself an API selector. Other
        # explicit, non-family catalog shortcuts remain usable as before.
        if subscription_first(self.policy) and tier in ("api", "local") and (
                (tier == "api" and GOOGLE_ALIAS_RE.fullmatch(alias)) or not self.family_alias(alias)):
            return "enabled"
        return "explicit"

    def rank(self, item):
        order = self.policy["auto"]
        providers = self.policy["prefer"]
        provider = item["route"]["provider"]
        major, minor = item["version"]
        return (order.index(item["tier"]) if item["tier"] in order else len(order),
                -major, -minor, providers.index(provider) if provider in providers else len(providers))

    def resolve(self, alias, tier=None):
        matches = (c for c in self.by_alias.get(alias, ())
                   if (self.mode(c, alias) == "enabled" if tier is None else
                       c["tier"] == tier and self.mode(c, alias) != "disabled"))
        return min(matches, key=self.rank, default=None)

    def explain(self, alias, tier=None):
        winner = self.resolve(alias, tier)
        choices = []
        for item in sorted(self.by_alias.get(alias, ()), key=self.rank):
            mode = self.mode(item, alias)
            if item is winner:
                reason = "explicit selection" if tier else "latest in preferred tier"
            elif mode == "disabled":
                reason = "disabled"
            elif tier and item["tier"] != tier:
                reason = "different tier"
            elif not tier and mode == "explicit":
                reason = "explicit only"
            elif winner and item["tier"] != winner["tier"]:
                reason = "lower priority tier"
            elif winner and item["version"] != winner["version"]:
                reason = "older version"
            else:
                reason = "lower provider priority"
            choices.append({"tier": item["tier"], **item["route"], "reason": reason, "selected": item is winner})
        return {"alias": alias, "requestedTier": tier, "selected": next((c for c in choices if c["selected"]), None),
                "candidates": choices}


def route_inventory(config, profile, policy, *, token=None, tier=None, explain=False):
    from pi_catalog import _is_cloud_key, _norm_provider, _pi_hints
    table = ModelRoutes(policy)
    if tier != "subscription":
        for key, meta in catalog_entries(config):
            names = [name for name in [meta["alias"], *(_pi_hints(meta).get("aliases") or [])]
                     if name in config["routes"] and config["routes"][name]["gateway"]]
            if not names:
                continue
            route = config["routes"][names[0]]
            group = ("gateway" if _norm_provider(meta) == "model-gateway" else
                     "cloud" if _is_cloud_key(key) else "local")
            identity = meta.get("provider_model_id") or route["model"]
            workspace = (route["provider"] in policy["prefer"] and
                         identity.startswith(tuple(policy["gatewayPrefixes"])))
            kind = "local" if group == "local" else "databricks" if workspace else "api"
            table.add(kind, route, names, label=_pi_hints(meta).get("name") or meta.get("name"),
                      group=group, identity=identity)
        gateway = generation_values(config["generation"]["args"]).get("--provider-name", "model-gateway")
        path = Path(profile).expanduser() / "models.json"
        try:
            raw = read_owned(path, missing=True)
            providers = (json.loads(raw) if raw else {}).get("providers", {})
        except (ValueError, OSError):
            if "databricks" in policy["auto"]:
                raise
            providers = {}
        for provider in policy["prefer"]:
            if provider == gateway:
                continue
            for model in providers.get(provider, {}).get("models", []):
                mid = model.get("id") if isinstance(model, dict) else None
                if isinstance(mid, str) and model.get("type", "chat") == "chat":
                    table.add("databricks", dict(provider=provider, model=mid, profile=None, gateway=False))

    # Antigravity is a separate explicit namespace: its models are never
    # candidates for bare names, even when a subscription is the first tier.
    if tier and tier != "subscription":  # Never probe plan providers for an explicit API/work launch.
        return table
    if token and not tier and "subscription" not in policy["auto"] and not explain:
        return table
    plan = config["routes"].get("openai")
    if plan and not plan["gateway"] and plan["provider"] == "openai":
        for mid in openai_subscription_models(profile):
            if parse_openai_subscription_model(mid):
                table.add("subscription", {**plan, "model": mid},
                          label=f"{mid} · ChatGPT subscription")
    if loads_claude_bridge(profile):
        models = []
        if token is None:
            models = _claude_bridge_models_for_listing(profile)
        elif token != "claude":
            known = CLAUDE_KNOWN_SHORTCUT_RE.fullmatch(token) or any(
                "claude-" in c["route"]["model"] for c in table.by_alias.get(token, ()))
            cached, _ = _read_claude_bridge_cache(profile, None)
            if known or token in build_family_aliases(cached, parse_claude_model):
                models = _claude_bridge_models_for_listing(profile)
                if token not in build_family_aliases(models, parse_claude_model) and os.environ.get("PI_UPSTREAM_BIN"):
                    models, _ = claude_bridge_models_cached(upstream(), profile, os.environ, refresh=True)
        for mid in models:
            if parse_claude_model(mid):
                table.add("subscription", dict(provider="claude-bridge", model=mid, profile=None, gateway=False),
                          label=f"{mid} · Claude Code bridge (claude-bridge)")
    return table


def saved_family(profile, saved):
    if not saved:
        return None
    raw = read_owned(Path(profile).expanduser() / "settings.json", missing=True)
    follow = (json.loads(raw) if raw else {}).get("piSharedDefaultFamily")
    if (isinstance(follow, dict) and isinstance(follow.get("family"), str)
            and all(follow.get(k) == saved[k] for k in ("model", "provider"))):
        return follow["family"]
    return None


def policy_default(config, table, profile):
    """Leave existing personal defaults alone; only a saved floating family follows changes."""
    policy = table.policy
    saved = saved_model_default(config, profile)
    family = saved_family(profile, saved)
    if not family:
        if subscription_first(policy):
            return saved_model_default(config)
        if saved:
            for candidate in table.candidates:
                route = candidate["route"]
                if all(route[k] == saved[k] for k in ("model", "provider")):
                    if candidate["tier"] in policy["auto"]:
                        return saved
                    break
            # Don't silently retarget a missing pin within the work tier.
            if saved["provider"] in policy["prefer"]:
                return None
            parsed = parse_family(saved["model"], policy)
            family = parsed[0] if parsed else None
        else:
            family = next((c["family"] for c in sorted(table.candidates, key=table.rank)
                           if c["family"] and c["tier"] in policy["auto"]), None)
    item = table.resolve(family)
    if not item:
        return None
    route = item["route"]
    return {"provider": route["provider"], "model": route["model"], "profile": str(route["profile"] or profile)}


def openai_subscription_models(profile):
    """Use Pi's subscription catalog (metadata only) plus local openai chat models."""
    profile = Path(profile).expanduser()
    models = []
    seen = set()

    def collect(entries, *, check_type=False):
        if not isinstance(entries, list):
            return
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            if check_type and entry.get("type", "chat") != "chat":
                continue
            model_id = entry.get("id")
            if isinstance(model_id, str) and model_id and model_id not in seen:
                seen.add(model_id)
                models.append(model_id)

    try:
        raw = read_owned(profile / "models-store.json", missing=True)
        store = json.loads(raw) if raw else {}
    except (OSError, ValueError):
        store = {}
    codex = store.get("openai-codex") if isinstance(store, dict) else None
    collect(codex.get("models") if isinstance(codex, dict) else None, check_type=True)

    try:
        raw = read_owned(profile / "models.json", missing=True)
        local_models = json.loads(raw) if raw else {}
    except (OSError, ValueError):
        local_models = {}
    providers = local_models.get("providers") if isinstance(local_models, dict) else None
    local = providers.get("openai") if isinstance(providers, dict) else None
    collect(local.get("models") if isinstance(local, dict) else None)
    return models


def _claude_bridge_cache_path(env=None):
    source = os.environ if env is None else env
    launcher = source.get("PI_LAUNCHER_CONFIG", "").strip()
    if launcher:
        return Path(launcher).expanduser().absolute().parent / "claude-bridge-models-cache.json"
    home = source.get("HOME", "").strip()
    base = Path(home) if home else Path.home()
    return base / ".pi" / "claude-bridge-models-cache.json"


def _file_stamp(path):
    try:
        st = Path(path).stat()
        return [st.st_mtime_ns, st.st_size]
    except OSError:
        return None


def _invalidate_claude_bridge_cache(env=None):
    try:
        _claude_bridge_cache_path(env).unlink()
    except OSError:
        pass


def _read_claude_bridge_cache(profile, executable=None, env=None):
    """Return `(models, is_fresh)` from the claude-bridge disk cache, or `([], False)`."""
    cache_path = _claude_bridge_cache_path(env)
    resolved_profile = Path(profile).expanduser().resolve()
    resolved_exec = str(Path(executable).resolve()) if executable else None
    try:
        raw = read_owned(cache_path, missing=True)
        if not raw:
            return [], False
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict) or data.get("version") != 1:
            return [], False
        if data.get("profile") != str(resolved_profile):
            return [], False
        if resolved_exec and data.get("executable") != resolved_exec:
            return [], False
        raw_models = data.get("models")
        if not isinstance(raw_models, list):
            return [], False
        models = [m.strip() for m in raw_models if isinstance(m, str) and m.strip()]
        if not models:
            return [], False
        updated_at = data.get("updatedAt")
        age = time.time() - updated_at if isinstance(updated_at, (int, float)) else -1
        fresh = (
            0 <= age <= CLAUDE_MODELS_CACHE_TTL
            and data.get("settingsStamp") == _file_stamp(resolved_profile / "settings.json")
            and data.get("bridgeConfigStamp") == _file_stamp(resolved_profile / "claude-bridge.json")
            and data.get("modelsStoreStamp") == _file_stamp(resolved_profile / "models-store.json")
            and (not resolved_exec or data.get("executableStamp") == _file_stamp(resolved_exec))
        )
        return models, fresh
    except (OSError, ValueError):
        return [], False


def _write_claude_bridge_cache(profile, executable, models, env=None):
    cache_path = _claude_bridge_cache_path(env)
    resolved_profile = Path(profile).expanduser().resolve()
    resolved_exec = str(Path(executable).resolve())
    try:
        payload = {
            "version": 1,
            "profile": str(resolved_profile),
            "executable": resolved_exec,
            "executableStamp": _file_stamp(resolved_exec),
            "settingsStamp": _file_stamp(resolved_profile / "settings.json"),
            "bridgeConfigStamp": _file_stamp(resolved_profile / "claude-bridge.json"),
            "modelsStoreStamp": _file_stamp(resolved_profile / "models-store.json"),
            "updatedAt": time.time(),
            "models": list(models),
        }
        atomic_write(cache_path, dump(payload))
    except (OSError, ValueError):
        pass


def claude_bridge_models(executable, profile, env):
    """List available claude-bridge model IDs from the active profile offline."""
    probe_env = {**env, "PI_CODING_AGENT_DIR": str(Path(profile).expanduser())}
    for key in ANTHROPIC_ENV_KEYS:
        probe_env.pop(key, None)
    try:
        result = subprocess.run(
            [executable, "--offline", "--no-approve", "--no-mcp", "--list-models", "claude-bridge"],
            env=probe_env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=20,
        )
    except subprocess.TimeoutExpired as exc:
        raise ValueError("pi claude: timed out listing claude-bridge models") from exc
    if result.returncode != 0:
        raise ValueError("pi claude: could not list models from the Pi runtime; check pi --version")
    models = []
    for line in result.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0] == "claude-bridge":
            models.append(parts[1])
    return models


def claude_bridge_models_cached(executable, profile, env, *, refresh=False):
    """Return `(models, from_cache)` for claude-bridge using disk cache with stale fallback."""
    cached, fresh = _read_claude_bridge_cache(profile, executable, env)
    if fresh and not refresh:
        return cached, True
    try:
        models = claude_bridge_models(executable, profile, env)
    except ValueError:
        if cached:
            return cached, True
        raise
    if models:
        _write_claude_bridge_cache(profile, executable, models, env)
        return models, False
    return cached, bool(cached)


def _claude_bridge_models_for_listing(profile, env=None):
    source = os.environ if env is None else env
    executable = None
    try:
        value = source.get("PI_UPSTREAM_BIN", "")
        candidate = Path(value)
        if (value and candidate.is_absolute() and candidate.is_file()
                and os.access(candidate, os.X_OK)
                and candidate.resolve() != (ROOT / "bin/pi-launch").resolve()):
            executable = str(candidate)
    except OSError:
        executable = None
    if executable:
        try:
            models, _ = claude_bridge_models_cached(executable, profile, source)
            return models
        except ValueError:
            return []
    cached, _ = _read_claude_bridge_cache(profile, None, source)
    return cached


CLAUDE_FAMILY_RANK = {"fable": 4, "opus": 3, "sonnet": 2, "haiku": 1}


def pick_claude_model(models, *, family=None, saved_default=None):
    """Select the newest model of `family`, or the saved/highest-versioned claude-bridge model."""
    if family:
        return build_family_aliases(models, parse_claude_model).get(family)
    if saved_default and saved_default.get("provider") == "claude-bridge" and saved_default.get("model") in models:
        return saved_default["model"]
    if not models:
        return None
    ranked = []
    for index, model in enumerate(models):
        parsed = parse_claude_model(model)
        if parsed:
            fam, major, minor = parsed
            ranked.append(((_version_rank(major, minor), CLAUDE_FAMILY_RANK.get(fam, 0), -index), model))
    if ranked:
        ranked.sort(key=lambda item: item[0])
        return ranked[-1][1]
    return models[0]


def claude_missing_error(shortcut, profile, env):
    home = Path(env["HOME"]).expanduser() if env.get("HOME") else Path.home()
    legacy = home / ".pi-claude/agent"
    legacy_hint = ""
    if not env.get("PI_CODING_AGENT_DIR") and loads_claude_bridge(legacy):
        legacy_hint = " (the isolated ~/.pi-claude/agent profile was retired so /model can switch across all providers)"
    return f"pi {shortcut}: Claude isn't set up in {profile}{legacy_hint}. Run: pi claude setup"


def claude_route(config, env=None):
    """Direct claude-bridge listing entry when the unified profile loads pi-claude-bridge."""
    source = os.environ if env is None else env
    home = Path(source["HOME"]).expanduser() if source.get("HOME") else Path.home()
    profile = Path(source.get("PI_CODING_AGENT_DIR") or home / ".pi/agent").expanduser()
    if "claude" in config["routes"] or not loads_claude_bridge(profile):
        return None
    return {"provider": "claude-bridge", "model": None, "profile": None, "gateway": False}


def removed_claude_shortcut(config, alias):
    """Claude model id behind a shortcut that --claude-bridge-only removed ("" for the
    direct Anthropic preset), else None. Lets the launcher auto-route or refuse it
    instead of passing the alias to Pi as a prompt."""
    from pi_catalog import _CLAUDE_ID_RE, _is_claude, _model_id_for, _pi_hints
    values = generation_values(config["generation"]["args"])
    if "--claude-bridge-only" not in values:
        return None
    if alias == "anthropic":
        return ""
    raw = read_owned(Path(values["--aliases"]), missing=True) if "--aliases" in values else b""
    # Scan only the removed Claude entries: they were never validated (rendering skips them),
    # so full eligibility checks here could fail every launch on a malformed Claude entry.
    for key, meta in (json.loads(raw) if raw else {}).items():
        if not meta.get("alias") or meta.get("supported") is False or not _is_claude(key, meta):
            continue
        hints = _pi_hints(meta).get("aliases")
        if alias in [str(meta["alias"]), *(hints if isinstance(hints, list) else [])]:
            model = _model_id_for(key, meta)
            match = _CLAUDE_ID_RE.search(model)  # anthropic/claude-x and Bedrock ids → claude-x
            return model[match.start():].lstrip("/.:@") if match else model
    return None


def make_config(aliases, args, status, models_digest, aliases_digest, default_profile=None):
    values = generation_values(args)
    if "--direct-only" in values and (aliases or default_profile is not None):
        raise ValueError("Direct-only launchers cannot include gateway aliases or a default profile")
    routes = routes_for(aliases, values.get("--provider-name", ""), values.get("--pi-agent-dir"),
                        "--direct-launchers" in values, "--claude-bridge-only" in values)
    return {"version": 1, "routes": routes, "defaultProfile": default_profile,
            "generation": {"args": args, "status": status, "modelsSha256": models_digest,
                           "aliasesSha256": aliases_digest}}


def load_config(path):
    config = json.loads(read_owned(path))
    if not isinstance(config, dict) or config.get("version") != 1:
        raise ValueError("Unsupported launcher config version")
    generation = config.get("generation")
    if not isinstance(generation, dict):
        raise ValueError("Missing generation metadata")
    values = generation_values(generation.get("args"))
    for key in ("--aliases", "--models-out", "--omlx-status"):
        if key in values and Path(values[key]).resolve() == path.resolve():
            raise ValueError("Launcher input/output paths overlap")
    for key in ("modelsSha256", "aliasesSha256"):
        value = generation.get(key)
        if not isinstance(value, str) or not (re.fullmatch("[a-f0-9]{64}", value) or value == "unmanaged"):
            raise ValueError("Invalid digest metadata")
    status = generation.get("status")
    if not isinstance(status, dict) or any(not isinstance(v, dict) or
            set(v) - {"max_context_window", "max_tokens", "thinking_default"} or
            any(not isinstance(x, (bool, int, str)) for x in v.values()) for v in status.values()):
        raise ValueError("Invalid cached status")
    profile = config.get("defaultProfile")
    if profile is not None and (not isinstance(profile, str) or not Path(profile).is_absolute() or "\0" in profile):
        raise ValueError("Invalid default profile")
    routes = config.get("routes")
    if not isinstance(routes, dict):
        raise ValueError("Invalid routes")
    for alias, route in routes.items():
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", alias) or alias in COMMANDS:
            raise ValueError("Invalid/reserved route alias")
        if not isinstance(route, dict) or set(route) != {"provider", "model", "profile", "gateway"}:
            raise ValueError("Invalid route")
        unresolved = alias == "openai" and route["model"] is None and route["gateway"] is False
        if any(not isinstance(route[k], str) or not route[k] or "\0" in route[k]
               for k in ("provider",) + (() if unresolved else ("model",))):
            raise ValueError("Invalid route model/provider")
        if type(route["gateway"]) is not bool:
            raise ValueError("Invalid route kind")
        p = route["profile"]
        if p is not None and (not isinstance(p, str) or not Path(p).is_absolute() or "\0" in p):
            raise ValueError("Invalid route profile")
    if "--direct-only" in values and (profile is not None or any(r["gateway"] or r["profile"] for r in routes.values())):
        raise ValueError("Direct-only launchers cannot select gateway routes/profiles")
    openai = routes.get("openai")
    if openai and not openai["gateway"] and openai["provider"] == "openai-codex":
        # Written before the shortcut moved to Sign in with ChatGPT; same route otherwise.
        routes["openai"] = {**openai, "provider": "openai"}
    if any(r["provider"].lower() == "openai-codex" for r in routes.values()):
        raise ValueError("openai-codex is retired; regenerate launcher routes with pi-shared update")
    return config


def initialize_direct(path, preference=None, check=False):
    """Bootstrap native presets without reading catalogs or managing models.json."""
    direct = True if preference is None else preference
    if path.exists() or path.is_symlink():
        previous = load_config(path)
        values = generation_values(previous["generation"]["args"])
        if "--direct-only" not in values:
            raise ValueError("Existing launcher is not direct-only; reconcile it explicitly before changing connection mode")
        if preference is None:
            direct = "--direct-launchers" in values
    args = ["--direct-only", "--shared-dir", str(ROOT),
            "--direct-launchers" if direct else "--no-direct-launchers"]
    config = make_config({}, args, {}, "unmanaged", digest(b""))
    if not check:
        atomic_write(path, dump(config))
    return config


def refresh(path, config, check=False, *, write=True):
    """Re-render both outputs in memory; models.json changes only in the generated provider."""
    from pi_catalog import (merge_models, provider_digest, render_models,
                            resolve_gateway_api_key, _load_omlx_status)
    gen = config["generation"]
    values = generation_values(gen["args"])
    if "--direct-only" in values:
        updated = make_config({}, gen["args"], {}, "unmanaged", digest(b""))
        if updated != config:
            if check:
                raise ValueError("Direct-only launcher is stale; run --launcher-refresh")
            if write:
                atomic_write(path, dump(updated))
        return updated
    # A saved legacy shared key moves to the discovered gateway's consumer key
    # reference as soon as one is usable; any other saved key is kept.
    api_key = values.get("--gateway-api-key")
    if api_key is not None and "--gateway-url" in values \
            and (api_key := resolve_gateway_api_key(api_key, values["--gateway-url"])) != values["--gateway-api-key"]:
        values["--gateway-api-key"] = api_key
        gen = {**gen, "args": [part for flag, value in values.items()
                               for part in ([flag] if value is True else [flag, value])]}
    raw = read_owned(Path(values["--aliases"]), missing="--allow-empty-catalog" in values)
    aliases = json.loads(raw) if raw else {}
    if not isinstance(aliases, dict) or any(not isinstance(v, dict) for v in aliases.values()):
        raise ValueError("Expected an alias catalog object of model objects")
    if not aliases and ("--allow-empty-catalog" not in values or any(r["gateway"] for r in config["routes"].values())):
        raise ValueError("Refusing to erase configured routes with an empty catalog")
    status = gen["status"]
    if "--omlx-status" in values:
        read_owned(Path(values["--omlx-status"]))
        status = _load_omlx_status(Path(values["--omlx-status"]), None)
    models = Path(values["--models-out"]) if "--models-out" in values else None
    content = None
    expected = gen["modelsSha256"]
    if models:
        old = read_owned(models, missing=True)
        if aliases:
            content = merge_models(old, render_models(aliases, provider_name=values["--provider-name"],
                                   gateway_url=values["--gateway-url"], gateway_api_key=values["--gateway-api-key"],
                                   omlx_status=status, claude_bridge_only="--claude-bridge-only" in values),
                                   values["--provider-name"])
            expected = provider_digest(content, values["--provider-name"]) or "unmanaged"
    updated = make_config(aliases, gen["args"], status, expected, digest(raw), config.get("defaultProfile"))
    changed = updated != config or (content is not None and content.encode() != old)
    if check:
        if changed:
            raise ValueError("Launcher catalog is stale; run --launcher-refresh")
        return config
    if changed and write:
        # Check every output before writing either one.
        if path.exists():
            read_owned(path)
        if content is not None:
            atomic_write(models, content)
        atomic_write(path, dump(updated))
    return updated


def enable_gateway(path, args, *, check=False):
    """Add gateway routes to a generated native launcher, never adopt user models.

    Called only by the installer's explicit gateway-enable path. Existing mixed
    launchers use normal refresh/configure instead. Preflight renders in memory
    so a malformed catalog or customized launcher fails before installer writes.
    """
    previous = load_config(path)
    values = generation_values(previous["generation"]["args"])
    if "--direct-only" not in values:
        return False
    canonical = make_config({}, previous["generation"]["args"], {}, "unmanaged", digest(b""))
    if previous != canonical:
        raise ValueError("Customized direct launcher requires explicit reconciliation before adding a gateway")
    if not any(flag in args for flag in ("--direct-launchers", "--no-direct-launchers")):
        args = [*args, "--direct-launchers" if "--direct-launchers" in values else "--no-direct-launchers"]
    target_values = generation_values(args)
    if "--direct-only" in target_values or "--models-out" not in target_values:
        raise ValueError("Gateway enable requires gateway generation settings and a models output")
    for flag in ("--aliases", "--models-out", "--omlx-status"):
        if flag in target_values and Path(target_values[flag]).resolve() == path.resolve():
            raise ValueError("Launcher input/output paths overlap")
    models = Path(target_values["--models-out"])
    if models.is_symlink():
        raise ValueError("Refusing to write gateway models through a symlinked models.json")
    if models.exists():
        existing = json.loads(read_owned(models) or b"{}")
        if not isinstance(existing, dict) or not isinstance(existing.get("providers", {}), dict):
            raise ValueError("Existing models.json must be a JSON object with a providers object")
    candidate = make_config({}, args, {}, "unmanaged", digest(b""))
    updated = refresh(path, candidate, write=not check)
    if not check:
        # An empty-catalog bootstrap may equal candidate, but still replaces the
        # on-disk direct-only policy so a later remote connect can add models.
        atomic_write(path, dump(updated))
    return True


def configure(path, overrides):
    """Apply explicitly requested installer route changes, retaining other metadata."""
    from pi_catalog import main as render
    config = refresh(path, load_config(path))  # protect any manual model edits
    values = generation_values(config["generation"]["args"])
    if "--direct-only" in values:
        if overrides not in (["--direct-launchers"], ["--no-direct-launchers"]):
            raise ValueError("Direct-only launcher does not accept gateway routing overrides")
        initialize_direct(path, preference=overrides == ["--direct-launchers"])
        return
    original_models = values.get("--models-out")
    original_agent_dir = values.get("--pi-agent-dir")
    i = 0
    while i < len(overrides):
        flag = overrides[i]
        i += 1
        if flag in {"--direct-launchers", "--no-direct-launchers"}:
            values.pop("--direct-launchers", None)
            values.pop("--no-direct-launchers", None)
            values[flag] = True
        elif flag in {"--claude-bridge-only", "--no-claude-bridge-only"}:
            values.pop("--claude-bridge-only", None)
            if flag == "--claude-bridge-only":
                values[flag] = True
        elif flag in {"--aliases", "--models-out", "--provider-name", "--pi-agent-dir"} and i < len(overrides):
            value = overrides[i]
            i += 1
            if flag == "--pi-agent-dir" and not value:
                values.pop(flag, None)
            else:
                values[flag] = value
        elif flag == "--gateway-key-file" and i < len(overrides):
            # A remote connection's credential belongs to that host; changing it
            # here would send a local key elsewhere and break pi-gateway check.
            if values.get("--aliases") == str(path.with_name(path.stem + ".gateway-aliases.json")):
                raise ValueError("Remote gateway launchers manage their key; use pi-gateway connect --key-file")
            # Pi reads the key at request time; the token itself is never stored.
            from pi_gateway import key_reference, read_key
            read_key(overrides[i])
            values["--gateway-api-key"] = key_reference(overrides[i])
            i += 1
        else:
            raise ValueError("Unsupported installer routing override")
    args = [part for flag, value in values.items() for part in ([flag] if value is True else [flag, value])]
    generation_values(args)
    output = values.get("--models-out")
    if output and Path(output).is_symlink():
        raise ValueError("Refusing to write gateway models through a symlinked models.json")
    if output and (not original_models or Path(output).resolve() != Path(original_models).resolve()) and Path(output).exists():
        existing = json.loads(read_owned(Path(output)) or b"{}")
        if not isinstance(existing, dict) or not isinstance(existing.get("providers", {}), dict):
            raise ValueError("Existing models.json must be a JSON object with a providers object")
    with tempfile.TemporaryDirectory(prefix="pi-cli-configure-") as directory:
        cache = Path(directory) / "status.json"
        cache.write_text(json.dumps({"models": [{"id": key, **row} for key, row in config["generation"]["status"].items()]}))
        # The renderer preserves an omitted selection, so state its absence explicitly.
        bridge = [] if "--claude-bridge-only" in values else ["--no-claude-bridge-only"]
        result = render([*args, *bridge, "--cli-out", str(path), "--offline", "--status-cache", str(cache), "--quiet"])
    if result:
        raise ValueError("CLI configuration rendering failed")
    new_agent_dir = values.get("--pi-agent-dir")
    if original_agent_dir and new_agent_dir != original_agent_dir and config.get("defaultProfile") == original_agent_dir:
        updated = load_config(path)
        updated["defaultProfile"] = new_agent_dir
        atomic_write(path, dump(updated))


# Inspect only actual option tokens, not option values or literal prompts.
STOCK_VALUES = {"--provider", "--model", "--models", "--mode", "--api-key", "--thinking", "--session",
                "--fork", "--session-id", "--session-dir", "--name", "-n", "--tools", "-t", "--exclude-tools", "-xt",
                "-e", "--extension", "--skill", "--prompt-template", "--theme", "--system-prompt",
                "--append-system-prompt", "--tui-mode", "--use-theme", "--export", "--agent-dir"}


def options(argv):
    found = set()
    i = 0
    while i < len(argv):
        token = argv[i]
        if token == "--":
            break
        name = token.split("=", 1)[0]
        if name.startswith("-"):
            found.add(name)
        i += 2 if name in STOCK_VALUES and "=" not in token else 1
    return found


def upstream():
    value = os.environ.get("PI_UPSTREAM_BIN", "")
    path = Path(value)
    if not value or not path.is_absolute() or not path.is_file() or not os.access(path, os.X_OK):
        raise ValueError("PI_UPSTREAM_BIN must name the absolute stock Pi executable (provided by packaging)")
    # Packaging supplies an absolute stock executable and we exec that path
    # directly (never a PATH lookup), so a `pi` shim on PATH cannot recurse.
    # The only remaining risk is a misconfigured value pointing back at this
    # launcher; reject that explicitly. No environment guard is exported on the
    # exec, so spawned subagents/bash tools inherit no recursion guard.
    if path.resolve() == (ROOT / "bin/pi-launch").resolve():
        raise ValueError("Recursive Pi launcher target")
    return str(path)


MODEL_GROUPS = {
    "preferred": "PREFERRED · configured providers",
    "local": "LOCAL · via model gateway",
    "cloud": "CLOUD · via model gateway",
    "gateway": "GATEWAY · hosting unknown",
    "direct": "DIRECT · subscription",
}
MODELS_USAGE = "Usage: pi models [--local | --cloud | --direct | --all] [--refresh] [--verbose] [--json]"


def saved_model_default(config, profile=None):
    """Read only the selected profile's saved default, not project overrides/auth."""
    default_profile = config.get("defaultProfile") if isinstance(config, dict) else None
    profile = Path(profile or os.environ.get("PI_CODING_AGENT_DIR") or default_profile
                   or Path.home() / ".pi/agent").expanduser().resolve()
    try:
        raw = read_owned(profile / "settings.json", missing=True)
        settings = json.loads(raw) if raw else {}
        if not isinstance(settings, dict):
            raise ValueError("Expected a settings object")
        provider, model = settings.get("defaultProvider"), settings.get("defaultModel")
        if isinstance(provider, str) and provider and isinstance(model, str) and model:
            return {"provider": provider, "model": model, "profile": str(profile)}
    except (OSError, ValueError):
        print("pi-launch: unable to read saved profile default; using shortcut fallback.", file=sys.stderr)
    return None


def profile_auth_kinds(profile):
    """Return {provider: credential_type} from a profile's auth.json without exposing values."""
    try:
        auth = json.loads((Path(profile).expanduser() / "auth.json").read_text())
    except (OSError, ValueError):
        return {}
    if not isinstance(auth, dict):
        return {}
    return {name: entry.get("type") if isinstance(entry, dict) else entry
            for name, entry in auth.items()}


def check_subscription(profile, *, require_login=False):
    """Allow first-run sign-in but never substitute another credential for ChatGPT."""
    kinds = profile_auth_kinds(profile)
    if kinds.get("openai") == "oauth":
        return
    if "openai" in kinds:
        raise ValueError("The openai shortcut uses a ChatGPT plan, but this profile stores an OpenAI API key. "
                         + CHATGPT_LOGIN)
    if require_login or "openai-codex" in kinds:
        raise ValueError(CHATGPT_LOGIN)
    raw = read_owned(Path(profile).expanduser() / "models.json", missing=True)
    data = json.loads(raw) if raw else {}
    providers = data.get("providers", {}) if isinstance(data, dict) else None
    entry = providers.get("openai", {}) if isinstance(providers, dict) else None
    if not isinstance(entry, dict) or "apiKey" in entry:
        raise ValueError("The openai shortcut requires ChatGPT, not a models.json API key. " + CHATGPT_LOGIN)


def sanitize_provider_env(env, profile, config, *, route=None, alias=None, explicit_provider=None,
                          shortcut_kind=None):
    """Apply consistent, profile-driven env sanitization so mid-session /model
    switching stays billing-safe regardless of which shortcut started Pi."""
    kinds = profile_auth_kinds(profile)
    # ChatGPT OAuth subscription profiles should never have ambient OPENAI_API_KEY
    # override subscription auth when switching to OpenAI mid-session.
    openai_shortcut = (
        shortcut_kind == "openai"
        or alias == "openai"
        or (route is not None and not route["gateway"] and route["provider"] == "openai")
    )
    if openai_shortcut or kinds.get("openai") == "oauth":
        for key in OPENAI_ENV_KEYS:
            env.pop(key, None)
    # Claude-bridge sessions and --claude-bridge-only profiles must never leak
    # ANTHROPIC_* API keys into Claude Code subprocesses (which would bill API).
    claude_bridge_only = bool(
        config and "--claude-bridge-only" in generation_values(config["generation"]["args"])
    )
    explicit_native_anthropic = (
        not claude_bridge_only
        and (
            alias == "anthropic"
            or (route is not None and not route["gateway"] and route["provider"] == "anthropic")
            or explicit_provider == "anthropic"
        )
    )
    claude_bridge_target = (
        shortcut_kind == "claude-bridge"
        or (route is not None and route["provider"] == "claude-bridge")
        or (alias in ("claude", *CLAUDE_FAMILIES) and not explicit_native_anthropic)
    )
    if claude_bridge_only or claude_bridge_target or (
        loads_claude_bridge(profile) and kinds.get("anthropic") is None and not explicit_native_anthropic
    ):
        for key in ANTHROPIC_ENV_KEYS:
            env.pop(key, None)


def pi_default_model(executable, provider):
    """Stock Pi's built-in default model for `provider`, or None when it cannot be read.

    Pi keeps it in defaultModelPerProvider (dist/core/model-resolver.js), which its
    package does not export, so read it from the installed package by path.
    """
    package = Path(executable).resolve().parents[2]  # <package>/dist/bundle/cli.js
    resolver = package / "dist/core/model-resolver.js"
    try:  # The interpreter stock Pi runs under, from its #! line.
        with open(executable, "rb") as stream:
            shebang = stream.readline(512).decode(errors="replace")[2:].split()
    except OSError:
        shebang = []
    node = (shebang[0] if shebang and Path(shebang[0]).name == "node" and os.access(shebang[0], os.X_OK)
            else shutil.which("node"))
    try:
        name = json.loads((package / "package.json").read_text()).get("name")
    except (OSError, ValueError, AttributeError):
        return None
    if name != "@earendil-works/pi-coding-agent" or not resolver.is_file() or not node:
        return None
    script = ("const [, url, provider] = process.argv;"
              "const { defaultModelPerProvider: models } = await import(url);"
              "const model = models?.[provider]; if (typeof model === 'string') process.stdout.write(model);")
    try:
        result = subprocess.run([node, "--input-type=module", "-e", script, resolver.as_uri(), provider],
                                stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return None
    model = result.stdout.strip()
    return model if result.returncode == 0 and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}", model) else None


def option_value(argv, name):
    """The value stock Pi uses for a space-separated option such as --provider: the last one."""
    value, i = None, 0
    while i < len(argv):
        token = argv[i]
        if token == "--":
            break
        if token == name:
            value = argv[i + 1] if i + 1 < len(argv) else None
        i += 2 if token in STOCK_VALUES else 1
    return value


def native_model_file(config, profile):
    """Return the profile's models.json for per-provider native overrides.

    Gateway models and native subscription overrides coexist in the same
    models.json because each owns disjoint provider keys.
    """
    model_file = Path(profile) / "models.json"
    if model_file.is_symlink():
        raise ValueError(f"Refusing to modify symlinked models.json: {model_file}")
    return model_file


ANTIGRAVITY_DEFAULT_MODEL = "gemini-4-neon"
ANTIGRAVITY_MODELS_CACHE_TTL = 300
ANTIGRAVITY_SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
ANTIGRAVITY_EFFORT_RE = re.compile(r"-(?:low|medium|high|xhigh|max)$", re.IGNORECASE)
ANTIGRAVITY_EFFORT_LABEL_RE = re.compile(r"\s*\((?:low|medium|high|xhigh|max)\)\s*$", re.IGNORECASE)
ANTIGRAVITY_THINKING_RE = re.compile(r":(off|minimal|low|medium|high|xhigh|max)$", re.IGNORECASE)


def _antigravity_cache_path(env=None):
    source = os.environ if env is None else env
    launcher = source.get("PI_LAUNCHER_CONFIG", "").strip()
    if launcher:
        return Path(launcher).expanduser().absolute().parent / "agy-models-cache.json"
    home = source.get("HOME", "").strip()
    base = Path(home) if home else Path.home()
    return base / ".pi" / "agy-models-cache.json"


def _parse_antigravity_pairs(pairs):
    entries = []
    for raw_slug, name in pairs:
        if not isinstance(raw_slug, str) or not isinstance(name, str):
            continue
        raw_slug, name = raw_slug.strip(), name.strip()
        if raw_slug and ANTIGRAVITY_SLUG_RE.fullmatch(raw_slug) and name:
            base_slug = ANTIGRAVITY_EFFORT_RE.sub("", raw_slug) or raw_slug
            entries.append((raw_slug, base_slug, name))
    return entries


def _read_antigravity_cache(binary, env=None):
    """Return `(entries, is_fresh)` from the disk cache for `binary`, or `([], False)`."""
    cache_path = _antigravity_cache_path(env)
    resolved = str(Path(binary).resolve())
    try:
        raw = read_owned(cache_path, missing=True)
        if not raw:
            return [], False
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict) or data.get("version") != 1 or data.get("binary") != resolved:
            return [], False
        raw_models = data.get("models")
        if not isinstance(raw_models, list):
            return [], False
        entries = _parse_antigravity_pairs(
            (item[0], item[1]) for item in raw_models if isinstance(item, list) and len(item) == 2
        )
        if not entries:
            return [], False
        updated_at = data.get("updatedAt")
        try:
            st = Path(binary).stat()
            age = time.time() - updated_at if isinstance(updated_at, (int, float)) else -1
            fresh = (
                data.get("binaryMtimeNs") == st.st_mtime_ns
                and data.get("binarySize") == st.st_size
                and 0 <= age <= ANTIGRAVITY_MODELS_CACHE_TTL
            )
        except OSError:
            fresh = False
        return entries, fresh
    except (OSError, ValueError):
        return [], False


def _write_antigravity_cache(binary, entries, env=None):
    cache_path = _antigravity_cache_path(env)
    try:
        st = Path(binary).stat()
        payload = {
            "version": 1,
            "binary": str(Path(binary).resolve()),
            "binaryMtimeNs": st.st_mtime_ns,
            "binarySize": st.st_size,
            "updatedAt": time.time(),
            "models": [[raw_slug, name] for raw_slug, _base, name in entries],
        }
        atomic_write(cache_path, dump(payload))
    except (OSError, ValueError):
        pass


def antigravity_models(env=None, *, timeout=10, refresh=False):
    """Return `(raw_slug, base_slug, display_name)` entries from `agy models`, with a disk cache fallback."""
    binary = antigravity_binary(env)
    if not binary:
        return []
    cached, fresh = _read_antigravity_cache(binary, env)
    if fresh and not refresh:
        return cached
    entries = []
    try:
        result = subprocess.run(
            [binary, "models"],
            env=os.environ if env is None else env,
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout,
        )
        if result.returncode == 0:
            entries = _parse_antigravity_pairs(
                line.split("\t", 1) for line in result.stdout.splitlines() if "\t" in line
            )
    except (OSError, subprocess.SubprocessError):
        entries = []
    if entries:
        _write_antigravity_cache(binary, entries, env)
        return entries
    return cached


def antigravity_models_payload(listed):
    """Serialize parsed `agy models` entries as `<slug>\\t<name>` lines for startup reuse."""
    return "\n".join(f"{raw_slug}\t{name}" for raw_slug, _base, name in listed)


def antigravity_base_entries(listed):
    """Deduplicated `(base_slug, clean_display_name)` pairs in `agy models` order."""
    seen = set()
    entries = []
    for _raw, base, name in listed:
        if base in seen:
            continue
        seen.add(base)
        clean_name = ANTIGRAVITY_EFFORT_LABEL_RE.sub("", name).strip() or base
        entries.append((base, clean_name))
    return entries


def antigravity_base_models(listed):
    """Deduplicated base model slugs in `agy models` order."""
    return [base for base, _name in antigravity_base_entries(listed)]


def antigravity_short_selector(listed, base):
    """Return the shortest unambiguous `pi agy <selector>` for `base`, falling back to `base`."""
    candidates = []
    claude_match = re.match(r"^claude-([a-z0-9]+)-(\d+)(?:-(\d+))?$", base.lower())
    if claude_match:
        candidates.append(claude_match.group(1))
    else:
        parts = base.lower().split("-")
        if len(parts) >= 2:
            candidates.append(parts[-1])
        if "orchestrator" in parts and len(parts) >= 3:
            idx = parts.index("orchestrator")
            candidates.append("-".join(parts[idx:]))
    for candidate in candidates:
        try:
            resolved, _thinking = pick_antigravity_model(listed, candidate)
        except ValueError:
            continue
        if resolved == base:
            return candidate
    return base


def antigravity_first_model(env=None):
    """Return the first base model slug listed by `agy models`, or None when unavailable."""
    listed = antigravity_models(env)
    return listed[0][1] if listed else None


def is_antigravity_selector(token):
    """True when a positional argument after `pi agy` looks like a model selector."""
    if not token or token.startswith(("-", "@")):
        return False
    base = ANTIGRAVITY_THINKING_RE.sub("", token)
    return bool(base and ANTIGRAVITY_SLUG_RE.fullmatch(base))


def pick_antigravity_model(listed, selector):
    """Resolve an Antigravity model selector (full slug or short name) against `agy models`."""
    thinking = None
    raw_selector = selector
    thinking_match = ANTIGRAVITY_THINKING_RE.search(raw_selector)
    if thinking_match:
        thinking = thinking_match.group(1).lower()
        raw_selector = raw_selector[:thinking_match.start()]
    target = raw_selector.lower()
    bases = antigravity_base_models(listed)

    for base in bases:
        if base.lower() == target:
            return base, thinking

    for raw_slug, base, _name in listed:
        if raw_slug.lower() == target:
            if thinking is None:
                effort = ANTIGRAVITY_EFFORT_RE.search(raw_slug)
                if effort:
                    thinking = effort.group(0)[1:].lower()
            return base, thinking

    allow_orchestrator = "orchestrator" in target
    suffix_matches = [
        base for base in bases
        if (allow_orchestrator or "orchestrator" not in base.lower())
        and base.lower().endswith("-" + target)
    ]
    if len(suffix_matches) == 1:
        return suffix_matches[0], thinking
    if len(suffix_matches) > 1:
        # A named Gemini line follows its highest numeric version. Arbitrary
        # suffixes and orchestrator names still fail closed on ambiguity.
        versions = [GOOGLE_MODEL_RE.fullmatch(base) for base in suffix_matches]
        if all(versions):
            return max(versions, key=lambda m: (int(m[1]), int(m[2] or 0)))[0], thinking
        raise ValueError(f"pi agy: ambiguous model {selector!r}; matches: {', '.join(suffix_matches)}")

    claude_pat = re.compile(rf"^claude-{re.escape(target)}-(\d+)(?:-(\d+))?$")
    claude_matches = []
    for base in bases:
        m = claude_pat.match(base.lower())
        if m:
            claude_matches.append(((int(m.group(1)), int(m.group(2) or 0)), base))
    if claude_matches:
        claude_matches.sort(key=lambda item: item[0])
        return claude_matches[-1][1], thinking

    if not allow_orchestrator:
        orch_matches = [base for base in bases if base.lower().endswith("-" + target)]
        if len(orch_matches) == 1:
            return orch_matches[0], thinking
        if len(orch_matches) > 1:
            raise ValueError(f"pi agy: ambiguous model {selector!r}; matches: {', '.join(orch_matches)}")

    available = ", ".join(bases) if bases else "(none)"
    raise ValueError(
        f"pi agy: unknown model {selector!r}. Available: {available}. "
        f"For a literal prompt, use pi agy -- {selector}"
    )


def antigravity_nesting_blocked(env=None):
    source = os.environ if env is None else env
    return source.get("PI_ANTIGRAVITY_NO_NEST", "").strip().lower() in ("1", "true")


def antigravity_binary(env=None):
    source = os.environ if env is None else env
    if "PI_ANTIGRAVITY_BIN" in source:
        override = source["PI_ANTIGRAVITY_BIN"].strip()
        return override or None
    found = shutil.which("agy", path=source.get("PATH", ""))
    if found:
        return found
    home = source.get("HOME")
    fallback = (Path(home) if home else Path.home()) / ".local/bin/agy"
    return str(fallback) if fallback.is_file() and os.access(fallback, os.X_OK) else None


def antigravity_route(config, env=None):
    values = generation_values(config["generation"]["args"])
    if "--direct-launchers" not in values or "agy" in config["routes"]:
        return None
    if not antigravity_binary(env):
        return None
    return {"provider": "antigravity", "model": ANTIGRAVITY_DEFAULT_MODEL, "profile": None, "gateway": False}


def native_default_route(route, config, profile):
    """Use the native profile's selected model for this provider, if it has one."""
    default = saved_model_default(config, profile)
    # A model saved on the legacy openai-codex route carries over to Sign in with ChatGPT.
    if default and (default["provider"] == route["provider"]
                    or (route["provider"], default["provider"]) == ("openai", "openai-codex")):
        return {**route, "model": default["model"]}
    return route


def add_agy_models(table, config):
    if antigravity_route(config) is None or antigravity_nesting_blocked():
        return
    for mid in antigravity_base_models(antigravity_models()):
        if GOOGLE_MODEL_RE.fullmatch(mid):
            table.add("subscription", dict(provider="antigravity", model=mid, profile=None, gateway=False))


def model_listing(config, *, include_all=True):
    profile = os.environ.get("PI_CODING_AGENT_DIR") or Path.home() / ".pi/agent"
    policy = model_policy(profile)
    table = route_inventory(config, profile, policy)
    default = policy_default(config, table, profile)
    rows = []

    def add(names, name, group, route):
        selected_profile = Path(os.environ.get("PI_CODING_AGENT_DIR") or route["profile"]
                                or Path.home() / ".pi/agent").expanduser().resolve()
        rows.append({"alias": names[0], "aliases": names[1:], "name": str(name),
                     "group": group, **route,
                     "default": default == {"provider": route["provider"],
                                            "model": route["model"], "profile": str(selected_profile)}})

    for item in table.candidates:
        route, tier = item["route"], item["tier"]
        names = []
        for alias in item["aliases"]:
            if table.resolve(alias) is item:
                names.append(alias)
            elif include_all and table.resolve(alias, tier) is item:
                names.append(f"{alias} --{tier}")
        if not names:
            continue
        # A bare shortcut takes precedence over flag-qualified variants in a row.
        names.sort(key=lambda n: " " in n)
        if tier == "databricks":
            add(names, f"{route['model']} · {route['provider']}", "preferred", route)
        else:
            add(names, item["label"], item["group"], route)
    if include_all or "subscription" in policy["auto"]:
        direct = {a: r for a, r in config["routes"].items() if not r["gateway"]}
        allowed = policy["auto"] + policy["explicit"]
        if "subscription" not in allowed:
            direct.pop("openai", None)
        if "api" not in allowed:
            direct.pop("anthropic", None)
        if "subscription" in allowed and (cl := claude_route(config)) is not None:
            direct["claude"] = cl
        if "subscription" in allowed and (ag := antigravity_route(config)) is not None:
            listed = antigravity_models(timeout=8)
            direct["agy"] = {**ag, "model": listed[0][1]} if listed else ag
            for base, name in antigravity_base_entries(listed):
                selector = antigravity_short_selector(listed, base)
                add([f"agy {selector}"], f"{name} · Google Antigravity (agy)", "direct", {**ag, "model": base})
        labels = {"openai": "ChatGPT subscription", "anthropic": "Claude (OAuth or API key)",
                  "agy": "Google Antigravity (agy)", "claude": "Claude Code bridge (claude-bridge)"}
        for alias, route in direct.items():
            route = native_default_route(route, config, profile)
            add([alias], f"{route['model'] or 'Pi default model'} · {labels[alias]}", "direct", route)
    order = list(MODEL_GROUPS)
    rows.sort(key=lambda row: (order.index(row["group"]), row["alias"]))
    return {"version": 1, "models": rows, "savedDefault": default}


def explain_model(config, args):
    profile = os.environ.get("PI_CODING_AGENT_DIR") or Path.home() / ".pi/agent"
    policy = model_policy(profile)
    as_json = "--json" in args
    args = [a for a in args if a != "--json"]
    agy = len(args) == 2 and args[0] == "agy"
    if agy:
        args = [args[1], "--subscription"]
    if (len(args) not in (1, 2) or not re.fullmatch(r"[a-z0-9]+", args[0])
            or (len(args) == 2 and args[1] not in TIER_FLAGS)):
        raise ValueError("Usage: pi models --explain <family> [--subscription|--databricks|--api|--local] [--json]")
    alias = args[0]
    tier = args[1][2:] if len(args) == 2 else None
    if agy:
        table = ModelRoutes(policy)
        if antigravity_route(config) and not antigravity_nesting_blocked():
            model, _ = pick_antigravity_model(antigravity_models(), alias)
            table.add("subscription", dict(provider="antigravity", model=model, profile=None, gateway=False), [alias])
    else:
        table = route_inventory(config, profile, policy, token=alias, explain=True)
        if GOOGLE_ALIAS_RE.fullmatch(alias):
            add_agy_models(table, config)
    result = table.explain(alias, tier)
    if as_json:
        print(json.dumps(result, indent=2))
    else:
        winner = result["selected"]
        label = f"{winner['provider']}/{winner['model']}" if winner else "no eligible route"
        print(f"{alias} → {label}")
        for item in result["candidates"]:
            print(f"  {'*' if item['selected'] else '-'} {item['tier']}: {item['provider']}/{item['model']} · {item['reason']}")
        print("Catalog selection only; no live authentication or inference check.")
    return 0 if result["selected"] else 1


def print_models(config, flags):
    selected = next((group for group in MODEL_GROUPS if "--" + group in flags), None)
    listing = model_listing(config, include_all=bool(selected or "--all" in flags))
    rows = listing["models"]
    if selected:
        rows = listing["models"] = [row for row in rows if row["group"] == selected or (
            selected == "cloud" and row["group"] == "preferred" and row["gateway"])]
    if "--json" in flags:
        print(json.dumps(listing, indent=2))
        return

    def text(value):
        # Catalog labels are data, never terminal control sequences.
        return " ".join("".join(c if c.isprintable() else " " for c in str(value)).split())

    width = max([len("Alias"), *(len(row["alias"]) for row in rows)])
    sections = []
    for group, title in MODEL_GROUPS.items():
        entries = [row for row in rows if row["group"] == group]
        if not entries:
            continue
        lines = [title, f"    {'Alias':<{width}}  Model"]
        for row in entries:
            marker = "★" if row["default"] else " "
            alternate = f" (also: {', '.join(row['aliases'])})" if row["aliases"] else ""
            lines.append(f"  {marker} {row['alias']:<{width}}  {text(row['name'])}{alternate}")
            if "--verbose" in flags:
                lines.append(f"    {'':<{width}}  Route: {text(row['provider'])}/{text(row['model'] or '(Pi default)')}")
                profile = os.environ.get("PI_CODING_AGENT_DIR") or row["profile"] or str(Path.home() / ".pi/agent")
                lines.append(f"    {'':<{width}}  Profile: {text(profile)}")
        sections.append("\n".join(lines))
    print("\n\n".join(sections) if sections else "No configured model aliases match this view.")
    if any(row["default"] for row in rows):
        print("\n★ Saved profile default (project/session overrides may differ).")
    if any(row["group"] == "local" for row in rows):
        print("\nLocal = locally hosted inference, possibly on another machine.")
    if not loads_claude_bridge(os.environ.get("PI_CODING_AGENT_DIR") or Path.home() / ".pi/agent") and any(
            "claude" in str(row["model"]) for row in rows):
        print("\nUse your Claude plan instead of gateway or API billing: pi claude setup")
    print("\nLaunch: pi <alias> · Details: pi models --verbose")


def main(argv=None):
    # pi-launch receives ORDINARY Pi argv with NO extra transport separator
    # (packaging invokes `pi-launch <user argv...>` directly). A user's
    # `pi -- <literal>` therefore arrives here as `-- <literal>` and is passed
    # through to the stock CLI verbatim, so aliases never intercept it.
    argv = list(sys.argv[1:] if argv is None else argv)
    launch_argv = list(argv)
    path = Path(os.environ.get("PI_LAUNCHER_CONFIG", "~/.pi/launcher.json")).expanduser().absolute()
    try:
        if argv[:1] == ["models"]:
            if argv[1:] in (["--help"], ["-h"]):
                print(MODELS_USAGE + "\nList configured aliases offline, grouped by hosting/route.\n"
                      "--local/--cloud filter gateway hosting; --direct selects subscription presets.\n"
                      "--explain <alias> [--subscription|--databricks|--api|--local] [--json] shows tier choices.\n"
                      "--all includes fallback routes; --refresh reloads local catalogs (no inference).\n"
                      "--verbose shows full route IDs and profiles; --json emits structured data.\n"
                      "No availability/authentication checks. pi list lists packages.\n"
                      "Legacy tab-separated output: pi --launcher-list")
                return 0
            if argv[1:2] == ["--explain"]:
                return explain_model(refresh(path, load_config(path)), argv[2:])
            flags = set(argv[1:])
            if (flags - {"--local", "--cloud", "--direct", "--all", "--refresh", "--verbose", "--json"}
                    or len(flags & {"--local", "--cloud", "--direct", "--all"}) > 1):
                raise ValueError(MODELS_USAGE)
            if not path.exists():
                raise ValueError("Pi launcher CLI mode not configured; run pi-shared setup")
            print_models(refresh(path, load_config(path)), flags)
            return 0
        if argv[:1] == ["claude"] and argv[1:] in (["--help"], ["-h"]):
            print("Usage: pi claude [Pi options] [prompt...]\n"
                  "       pi <family>[<version>] [Pi options] [prompt...]   (e.g. pi fable, pi fable52, pi opus, pi opus55)\n"
                  "       pi claude --default | pi <family>[<version>] --default\n"
                  "       pi claude --list-models [search]\n"
                  "       pi claude setup   (install the bridge, sign in; safe to re-run)\n"
                  "       pi claude install|list|remove ...\n"
                  "\n"
                  "Launch Pi through the Claude Code bridge (pi-claude-bridge) in the unified\n"
                  "Pi profile (~/.pi/agent), with /model unrestricted across all configured providers.\n"
                  "The first launch offers to set Claude up.")
            return 0
        if argv[:1] == ["agy"] and argv[1:] in (["--help"], ["-h"]):
            print("Usage: pi agy [model] [Pi options] [prompt...]\n"
                  "       pi agy [model] --default\n"
                  "       pi agy --list-models [search]\n"
                  "\n"
                  "Launch Pi on Google Antigravity (agy) in the unified Pi profile (~/.pi/agent).\n"
                  "[model] matches a base slug or short name from `agy models` (for example\n"
                  "neon, carbon, hydrogen, opus, sonnet, gemini-4-carbon; optional :<thinking>).\n"
                  "\n"
                  "Examples:\n"
                  "  pi agy\n"
                  "  pi agy carbon\n"
                  "  pi agy neon -p \"summarize this repo\"\n"
                  "  pi agy carbon --default\n"
                  "  pi agy -- \"single-word prompt\"")
            return 0
        if argv == ["--launcher-help"]:
            print("pi <exact-alias> [Pi options] | pi <alias> --default (save and exit)\n"
                  "pi claude | pi <family>[<version>] (e.g. fable, fable52, opus, sonnet, haiku): Claude Code bridge (when pi-claude-bridge installed)\n"
                  "pi openai | pi <family>[<version>] (e.g. astra, astra62, sol, luna, terra): ChatGPT subscription presets (when direct routes enabled)\n"
                  "pi astra exp: experimental Persistent mode (GPT-6.3 Astra, ChatGPT subscription only)\n"
                  "pi <family> [--subscription|--databricks|--api|--local]: select one access tier; pi models --explain <family>\n"
                  "Google: pi agy carbon uses Antigravity; pi carbon selects a configured API route.\n"
                  f"ChatGPT sign-in: {CHATGPT_LOGIN}\n"
                  "pi openai --set-context=standard|max: save default or max context for ChatGPT plan models and exit\n"
                  "pi anthropic: Claude preset (OAuth sign-in or API key; when direct routes enabled)\n"
                  "pi agy [model]: Google Antigravity CLI chat preset (e.g. pi agy carbon, pi agy neon; when direct routes enabled and agy installed)\n"
                  "pi models: grouped configured aliases (see pi models --help)\n"
                  "--launcher-list: legacy tab-separated alias/route output\n"
                  "--launcher-check | --launcher-refresh | --launcher-help\n"
                  "--launcher-migrate <legacy pi-launchers.zsh> (offline, one-time bootstrap)\n"
                  "pi -- <literal prompt> bypasses aliases; pi list remains the stock package command.")
            return 0
        if argv[:1] in (["--launcher-init-direct"], ["--launcher-check-direct"]):
            if argv[1:] not in ([], ["--direct-launchers"], ["--no-direct-launchers"]):
                raise ValueError("Direct bootstrap accepts only --direct-launchers or --no-direct-launchers")
            preference = None if len(argv) == 1 else argv[1] == "--direct-launchers"
            initialize_direct(path, preference, check=argv[0] == "--launcher-check-direct")
            print("Direct-only launcher ready (offline; native Pi owns models and authentication).")
            return 0
        if argv[:1] == ["--launcher-migrate"]:
            # Offline one-time bootstrap: reconstruct the CLI config from a
            # legacy zsh launcher's recognized JSON metadata (source, provider,
            # profile, endpoint, direct opt-out) WITHOUT evaluating shell, and
            # without requiring PI_UPSTREAM_BIN. Never clobber an existing config.
            if len(argv) != 2:
                raise ValueError("--launcher-migrate takes exactly one legacy launcher path")
            if path.exists():
                raise ValueError(f"Refusing to overwrite an existing launcher config: {path}")
            legacy = Path(argv[1]).expanduser().absolute()
            args = legacy_arguments(legacy)
            status, models_digest = legacy_metadata(legacy)
            values = generation_values(args)
            raw = read_owned(Path(values["--aliases"]), missing="--allow-empty-catalog" in values)
            aliases = json.loads(raw) if raw else {}
            if not isinstance(aliases, dict) or any(not isinstance(v, dict) for v in aliases.values()):
                raise ValueError("Expected an alias catalog object of model objects")
            config = make_config(aliases, args, status, models_digest, digest(raw))
            atomic_write(path, dump(config))
            print(f"Migrated legacy launcher into {path} ({len(config['routes'])} routes).", file=sys.stderr)
            return 0
        if argv in (["--launcher-list"], ["--launcher-check"], ["--launcher-refresh"]):
            # --launcher-check is a read-only doctor helper: it must succeed
            # without PI_UPSTREAM_BIN (doctor calls it directly, off the exec
            # path). --launcher-refresh is explicit and offline; neither runs
            # inference or touches the stock executable. A required config must
            # exist: doctors must never report success for missing routing.
            if not path.exists():
                raise ValueError("Pi launcher CLI mode not configured; run pi-shared setup")
            config = load_config(path)
            config = refresh(path, config, check=argv == ["--launcher-check"])
            if argv == ["--launcher-list"]:
                listed = {a: row for row in model_listing(config)["models"]
                          for a in [row["alias"], *row["aliases"]] if " " not in a}
                for alias, route in sorted(listed.items()):
                    print(f"{alias}\t{route['provider']}/{route['model'] or '(Pi default)'}")
            else:
                print("Pi launcher configuration OK (offline; no inference).")
            return 0
        if argv[:1] == ["openai"] and len(argv) > 1 and argv[1].startswith("--set-context"):
            if len(argv) != 2 or argv[1] not in ("--set-context=standard", "--set-context=max"):
                raise ValueError("Usage: pi openai --set-context=standard|max (save and exit)")
            if not path.exists():
                raise ValueError("Pi launcher CLI mode not configured; run pi-shared setup")
            config = refresh(path, load_config(path))
            route = config["routes"].get("openai")
            if not route or route["provider"] != "openai" or route["gateway"]:
                raise ValueError("The openai ChatGPT subscription shortcut is not configured")
            from pi_codex_context import configure, subscription_contexts
            profile = Path(os.environ.get("PI_CODING_AGENT_DIR") or route["profile"]
                           or Path.home() / ".pi/agent").expanduser()
            model_file = native_model_file(config, profile)
            mode = argv[1].split("=", 1)[1]
            changed = configure(model_file, mode=mode)
            contexts = subscription_contexts(profile)
            sizes = "/".join(f"{s // 1000}K" for s in sorted({w[mode == "max"] for w in contexts.values()}))
            models = (f"{len(contexts)} models ({sizes})" if contexts else
                      "no models yet (Pi lists them after its first run)")
            print(f"Saved ChatGPT subscription context: {mode} for {models} in {model_file} "
                  f"({changed} changed); models added later follow it. Future sessions only.", file=sys.stderr)
            return 0
        executable = upstream()
        env = dict(os.environ)
        astra_exp = argv[:2] == ["astra", "exp"]
        if astra_exp:
            if options(argv[2:]) & (TIER_FLAGS | {"--provider", "--model", "--models", "--api-key", "--default", "--thinking"}):
                raise ValueError("pi astra exp uses GPT-6.3 Astra on ChatGPT only; omit route, key, default and thinking overrides")
            # Pin the tested model even if a newer family member or a gateway wins ordinary launches.
            argv = ["astra63", "--subscription", *argv[2:]]
        opts = options(argv)
        agent_dir_arg = option_value(argv, "--agent-dir")
        explicit_profile = str(Path(agent_dir_arg).expanduser().resolve()) if agent_dir_arg else None
        if argv[:1] == ["claude"] and len(argv) >= 2:
            # Handle `pi claude install|list|...` and `pi claude --list-models [search]`
            # in the unified profile (unless a gateway alias explicitly claims `claude`).
            claude_is_alias = False
            if path.exists():
                try:
                    claude_is_alias = "claude" in load_config(path)["routes"]
                except (OSError, ValueError, KeyError):
                    claude_is_alias = False
            if not claude_is_alias:
                if argv[1] == "setup":
                    from pi_claude_setup import main as claude_setup
                    return claude_setup(argv[2:], path, executable,
                                        env.get("PI_CODING_AGENT_DIR") or Path.home() / ".pi/agent", env)
                if argv[1] in CLAUDE_SUBCOMMANDS or argv[1] in ("-v", "--version"):
                    if argv[1] in ("install", "remove", "uninstall", "config"):
                        _invalidate_claude_bridge_cache(env)
                    os.execve(executable, [executable, *argv[1:]], env)
                if argv[1] == "--list-models":
                    if len(argv) > 3:
                        raise ValueError("Usage: pi claude --list-models [search]")
                    _invalidate_claude_bridge_cache(env)
                    search = argv[2] if len(argv) == 3 else "claude-bridge"
                    os.execve(executable, [executable, "--list-models", search], env)
        if argv[:1] == ["agy"] and len(argv) >= 2 and argv[1] == "--list-models":
            agy_is_alias = False
            if path.exists():
                try:
                    agy_is_alias = "agy" in load_config(path)["routes"]
                except (OSError, ValueError, KeyError):
                    agy_is_alias = False
            if not agy_is_alias:
                if len(argv) > 3:
                    raise ValueError("Usage: pi agy --list-models [search]")
                listed = antigravity_models(env, refresh=True)
                if listed:
                    env["PI_ANTIGRAVITY_MODELS"] = antigravity_models_payload(listed)
                search = argv[2] if len(argv) == 3 else "antigravity"
                os.execve(executable, [executable, "--list-models", search], env)
        direct_shortcut = bool(argv and argv[0] in ("openai", "anthropic", "agy"))
        utility = not direct_shortcut and (bool(argv and (argv[0] in COMMANDS or argv[0] == "mcp"))
                                           or bool(opts & {"--help", "-h", "--version", "-v", "--export", "--list-models"}))
        if astra_exp and utility:
            if argv[2:] in (["--help"], ["-h"]):
                print("Usage: pi astra exp [Pi options] [prompt...]\n"
                      "Experimental Persistent mode on GPT-6.3 Astra (ChatGPT only). May use more quota.\n"
                      "Toggle with /persistent. For a literal prompt: pi astra -- exp")
                return 0
            raise ValueError("Use pi astra exp --help for experimental launch options")
        explicit_model = bool(opts & {"--provider", "--model"})
        if not utility:
            scope = (option_value(argv, "--models") or "").split(",")
            scope.append(option_value(argv, "--model") or "")
            if ((option_value(argv, "--provider") or "").lower() == "openai-codex"
                    or any(mid.strip().lower().startswith("openai-codex/") for mid in scope)):
                raise ValueError("openai-codex is retired; use openai/<model>. " + CHATGPT_LOGIN)
        config = None
        route = None
        alias = None
        shortcut_kind = None
        active_profile = explicit_profile or env.get("PI_CODING_AGENT_DIR") or str(Path.home() / ".pi/agent")
        # Utilities and literal prompts must work even if launcher metadata is broken.
        literal = argv[:1] == ["--"]
        policy = model_policy(active_profile) if not utility else None
        tier = None
        table = selected = None
        token = argv[0] if argv and not argv[0].startswith("-") and not utility else None
        if not token and not utility and opts & TIER_FLAGS:
            raise ValueError("Place the tier flag after a family, e.g. pi astra --subscription")
        if token and opts & TIER_FLAGS:
            if (len(argv) < 2 or argv[1] not in TIER_FLAGS or len(opts & TIER_FLAGS) != 1
                    or options(argv[2:]) & TIER_FLAGS or explicit_model or "--default" in opts):
                raise ValueError("Use one tier flag immediately after a family, without --model, --provider or --default")
            tier = argv.pop(1)[2:]
        if not utility and not literal and path.exists():
            config = load_config(path)
        # Claude shortcuts mean the Claude plan. Without its bridge, offer to set it up, then start over.
        claude_unset = bool(token and CLAUDE_KNOWN_SHORTCUT_RE.fullmatch(token) and tier in (None, "subscription")
                            and subscription_first(policy) and not loads_claude_bridge(active_profile))
        if token == "agy" and antigravity_nesting_blocked(env):
            raise ValueError("pi agy is disabled inside a nested Pi session (PI_ANTIGRAVITY_NO_NEST=1)")
        if token and config:
            plan_only = tier == "subscription" or token in ("openai", "claude", "agy")
            if not plan_only or (token in ("claude", "agy") and token in config["routes"]):
                config = refresh(path, config)
            preset = config["routes"].get(token)
            if not tier and preset and not preset["gateway"]:
                route = preset
                if token == "openai":
                    shortcut_kind = "openai"
            elif not tier and token == "agy" and not preset:
                route = antigravity_route(config, env)
                if route is None and "--direct-launchers" in generation_values(config["generation"]["args"]):
                    raise ValueError("pi agy requires the Antigravity CLI (agy). Install it or set "
                                     "PI_ANTIGRAVITY_BIN. For a literal prompt, use pi -- agy")
            elif token != "claude" or preset:
                table = route_inventory(config, active_profile, policy, token=token, tier=tier)
                if tier == "subscription" and GOOGLE_ALIAS_RE.fullmatch(token):
                    add_agy_models(table, config)
                selected = table.resolve(token, tier)
                if selected:
                    route = selected["route"]
                    if selected["tier"] == "subscription":
                        shortcut_kind = route["provider"]
                elif (token in table.by_alias or tier) and not claude_unset:
                    raise ValueError(f"No eligible {tier or 'automatic'} route for {token}; see pi models --explain {token}")
        if token and route is None:
            # Positional slash commands are prompts in stock Pi, not interactive commands.
            if argv == ["/login openai"] or (token in ("login", "/login") and argv[1:] in ([], ["openai"])):
                raise ValueError("/login is an in-session command. " + CHATGPT_LOGIN)
            known_claude = bool(CLAUDE_KNOWN_SHORTCUT_RE.fullmatch(token))
            if table and token[-1:].isdigit() and table.family_alias(token) and not known_claude:
                raise ValueError(f"No matching model for {token}; check pi models or use pi -- {token} for a literal prompt")
            known_openai = re.fullmatch(r"(?:astra|luna|sol|terra)\d*", token)
            if known_openai and config and "openai" in config["routes"] and subscription_first(policy):
                # A fresh profile may not have a model catalog yet. Never submit the shortcut as a prompt.
                raise ValueError(f"No model listed for {token}; check `pi models` or use `pi -- {token}` "
                                 f"for a literal prompt. To sign in: {CHATGPT_LOGIN}")
            if token != "claude" and (GOOGLE_ALIAS_RE.fullmatch(token) or
                    (not subscription_first(policy) and (known_claude or known_openai))):
                raise ValueError(f"No preferred route for {token}; check pi models or use pi {token} --subscription")
            if known_claude:
                if not loads_claude_bridge(active_profile):
                    from pi_claude_setup import offer
                    if claude_unset and offer(token, path, executable, active_profile, env,
                                              headless=bool(opts & {"-p", "--print", "--mode"})):
                        os.execve(sys.executable, [sys.executable, str(ROOT / "bin/pi-launch"), *launch_argv], os.environ)
                    raise ValueError(claude_missing_error(token, active_profile, env))
                if explicit_model:
                    chosen = None
                elif token == "claude":
                    models, _ = claude_bridge_models_cached(executable, active_profile, env)
                    chosen = pick_claude_model(models, saved_default=saved_model_default(config, active_profile))
                    if not chosen:
                        raise ValueError("pi claude: no claude-bridge model is available; check pi claude --list-models")
                elif not config:
                    models, _ = claude_bridge_models_cached(executable, active_profile, env)
                    chosen = build_family_aliases(models, parse_claude_model).get(token)
                    if not chosen:
                        raise ValueError(f"pi {token}: no claude-bridge model matches {token!r}")
                else:
                    raise ValueError(f"pi {token}: no claude-bridge model matches {token!r}; check pi claude --list-models")
                route = {"provider": "claude-bridge", "model": chosen, "profile": None, "gateway": False}
                shortcut_kind = "claude-bridge"
            elif config and subscription_first(policy) and (model := removed_claude_shortcut(config, token)) is not None:
                route = claude_shortcut_route(model, env)
                if route is None:
                    raise ValueError(f"'{token}' is not available: Claude runs only through claude-bridge here; "
                                     f"use pi --model claude-bridge/{model or '<model>'} (or pi -- {token} for a literal prompt)")
                shortcut_kind = "claude-bridge"
        if tier and not selected:
            raise ValueError("No matching tier route; check pi models --all")
        if route and not route["gateway"]:
            if route["provider"] == "antigravity" and antigravity_nesting_blocked(env):
                raise ValueError("pi agy is disabled inside a nested Pi session started by Antigravity "
                                 "(PI_ANTIGRAVITY_NO_NEST=1)")
            if route["provider"] in ("openai", "claude-bridge", "antigravity", "anthropic"):
                kind = "api" if route["provider"] == "anthropic" else "subscription"
                if kind not in policy["auto"] + policy["explicit"]:
                    raise ValueError(f"{kind} is disabled in pi-model-policy.json")
        if direct_shortcut and route is None:
            raise ValueError(f"pi {argv[0]} is unavailable; check pi models --direct or run "
                             f"pi-shared setup to enable direct shortcuts. For a literal prompt, use pi -- {argv[0]}")
        agy_selector = None
        agy_thinking = None
        save = False
        if route:
            alias = argv.pop(0)
            if (alias == "agy" and route["provider"] == "antigravity"
                    and not route["gateway"] and not explicit_model
                    and argv and is_antigravity_selector(argv[0])):
                agy_selector = argv.pop(0)
            save = argv == ["--default"]
            if "--default" in options(argv) and not save:
                raise ValueError("--default must be used alone after an exact alias")
            if explicit_model:
                # A Claude model override stays on Anthropic unless the caller
                # explicitly selects a different provider as well.
                if (alias == "anthropic" and route["provider"] == "anthropic"
                        and not route["gateway"] and "--model" in opts and "--provider" not in opts):
                    argv = ["--provider", "anthropic", *argv]
                # A GPT model override stays on the ChatGPT plan, never an OpenAI API key.
                if (shortcut_kind == "openai" and route["provider"] == "openai"
                        and not route["gateway"] and "--model" in opts and "--provider" not in opts):
                    profile = explicit_profile or env.get("PI_CODING_AGENT_DIR", route["profile"] or str(Path.home() / ".pi/agent"))
                    check_subscription(profile)
                    argv = ["--provider", "openai", *argv]
                # An Antigravity model override stays on the antigravity provider.
                if (alias == "agy" and route["provider"] == "antigravity"
                        and not route["gateway"] and "--model" in opts and "--provider" not in opts):
                    listed = antigravity_models(env)
                    if listed:
                        env["PI_ANTIGRAVITY_MODELS"] = antigravity_models_payload(listed)
                    argv = ["--provider", "antigravity", *argv]
                # A Claude bridge model override stays on claude-bridge.
                if (shortcut_kind == "claude-bridge" and route["provider"] == "claude-bridge"
                        and not route["gateway"] and "--model" in opts and "--provider" not in opts):
                    argv = ["--provider", "claude-bridge", *argv]
                route = None  # Explicit stock selection wins, with no implicit profile switch.
        if route:
            profile = explicit_profile or env.get("PI_CODING_AGENT_DIR", route["profile"] or str(Path.home() / ".pi/agent"))
            if not explicit_profile and "PI_CODING_AGENT_DIR" not in env and route["profile"]:
                env["PI_CODING_AGENT_DIR"] = profile
            if shortcut_kind == "openai" and route["provider"] == "openai" and not route["gateway"]:
                check_subscription(profile, require_login=save or astra_exp)
            if shortcut_kind == "antigravity":
                env["PI_ANTIGRAVITY_MODELS"] = antigravity_models_payload(antigravity_models(env))
            if alias in ("openai", "anthropic", "agy") and not route["gateway"]:
                default = saved_model_default(config, profile)
                route = native_default_route(route, config, profile)
                if alias == "agy":
                    listed = antigravity_models(env)
                    if listed:
                        env["PI_ANTIGRAVITY_MODELS"] = antigravity_models_payload(listed)
                    if agy_selector is not None:
                        if not listed:
                            raise ValueError(
                                f"pi agy: could not list models from `agy models` to resolve {agy_selector!r}; "
                                f"check `agy models` or pass `pi agy --model <slug>`"
                            )
                        try:
                            chosen, agy_thinking = pick_antigravity_model(listed, agy_selector)
                        except ValueError:
                            refreshed = antigravity_models(env, refresh=True)
                            if refreshed and refreshed != listed:
                                listed = refreshed
                                env["PI_ANTIGRAVITY_MODELS"] = antigravity_models_payload(listed)
                                chosen, agy_thinking = pick_antigravity_model(listed, agy_selector)
                            else:
                                raise
                        if save and ANTIGRAVITY_THINKING_RE.search(agy_selector):
                            raise ValueError("pi agy: --default saves the model only; omit :<thinking>")
                        route = {**route, "model": chosen}
                    elif not (default and default["provider"] == "antigravity") and listed:
                        route = {**route, "model": listed[0][1]}
            if route["model"] is None:
                model = pi_default_model(executable, route["provider"])
                if model is None:
                    raise ValueError("No OpenAI model is saved and stock Pi's default could not be read; "
                                     "run `pi openai --model <id>` and save the default in `/model` (Ctrl+S)")
                route = {**route, "model": model}
            if save:
                settings_path = Path(profile).expanduser() / "settings.json"
                raw = read_owned(settings_path, missing=True)
                settings = json.loads(raw) if raw else {}
                if not isinstance(settings, dict):
                    raise ValueError("Expected settings object")
                if not subscription_first(policy) and (not selected or selected["tier"] not in policy["auto"]):
                    raise ValueError("Choose a preferred model for --default; fallback routes are per invocation")
                settings.pop("piSharedDefaultFamily", None)
                if selected and alias == selected["family"]:
                    settings["piSharedDefaultFamily"] = {"family": alias, "provider": route["provider"], "model": route["model"]}
                settings.update(defaultProvider=route["provider"], defaultModel=route["model"])
                atomic_write(settings_path, dump(settings))
                # Explicit profiles never change the profile of future unqualified invocations.
                if config is not None and not explicit_profile and "PI_CODING_AGENT_DIR" not in os.environ:
                    config["defaultProfile"] = route["profile"]
                    atomic_write(path, dump(config))
                print(f"Saved Pi default: {route['provider']}/{route['model']}", file=sys.stderr)
                return 0
            extra = ["--thinking", agy_thinking] if agy_thinking and "--thinking" not in opts else []
            if astra_exp:
                extension = ROOT / "extensions/_shared/astra-exp.ts"
                if shortcut_kind != "openai" or route["model"] != "gpt-6.3-astra" or not extension.is_file():
                    raise ValueError("pi astra exp requires GPT-6.3 Astra on ChatGPT and an up-to-date pi-shared installation")
                extra = ["--extension", str(extension)]
            argv = ["--provider", route["provider"], "--model", route["model"], *extra, *argv]
        elif not utility and "--provider" in opts and "--model" not in opts:
            # Stock Pi rejects --provider without --model: use its own default for that provider.
            # (It reads only the space form, last one wins; --provider=x is not its option.)
            provider = option_value(argv, "--provider")
            model = pi_default_model(executable, provider) if provider else None
            if model:
                argv = ["--model", model, *argv]
        elif (config or (literal and path.exists())) and not explicit_model and not opts & {"--resume", "-r", "--continue", "-c", "--session", "--fork"}:
            if config is None:
                config = load_config(path)
            default_profile = explicit_profile or env.get("PI_CODING_AGENT_DIR") or config.get("defaultProfile") or active_profile
            saved = saved_model_default(config, default_profile)
            family = saved_family(default_profile, saved)
            if (family and saved["provider"] in ("openai", "openai-codex")
                    and "openai" not in config["routes"] and subscription_first(policy)):
                # Turning off native shortcuts restores stock handling, not implicit API routing.
                family = None
            if (saved and saved["provider"] == "openai-codex" and subscription_first(policy)
                    and not family and "--models" not in opts):
                # Don't let stock Pi restore a retired default or silently bill an API key.
                check_subscription(default_profile, require_login=True)
                argv = ["--provider", "openai", "--model", saved["model"], *argv]
                shortcut_kind = "openai"
            elif "--models" not in opts and (not subscription_first(policy) or family):
                config = refresh(path, config)
                table = route_inventory(config, default_profile, policy, token=family)
                default = policy_default(config, table, default_profile)
                if not default:
                    raise ValueError("No preferred default available; choose pi <alias> --default from pi models")
                provider = default["provider"]
                if provider == "openai":
                    check_subscription(default_profile)
                    shortcut_kind = "openai"
                argv = ["--provider", provider, "--model", default["model"], *argv]
                default_profile = default["profile"]
            if not explicit_profile and "PI_CODING_AGENT_DIR" not in env and (config.get("defaultProfile") or default_profile != active_profile):
                env["PI_CODING_AGENT_DIR"] = str(default_profile)
        if not utility:
            sanitize_profile = explicit_profile or env.get("PI_CODING_AGENT_DIR", str(Path.home() / ".pi/agent"))
            sanitize_provider_env(env, sanitize_profile, config, route=route, alias=alias,
                                  explicit_provider=option_value(argv, "--provider"),
                                  shortcut_kind=shortcut_kind)
        # Repair only the configured gateway profile when it is a dedicated non-default profile.
        if not utility and not explicit_model and config:
            values = generation_values(config["generation"]["args"])
            gateway_profile = values.get("--pi-agent-dir") or str(Path.home() / ".pi/agent")
            active_profile = explicit_profile or env.get("PI_CODING_AGENT_DIR", str(Path.home() / ".pi/agent"))
            if active_profile == gateway_profile and (route["gateway"] if route else config.get("defaultProfile") == active_profile):
                config = refresh(path, config)
                repair_env = dict(env, PI_OMLX_AGENT_DIR=active_profile, PI_SHARED_DIR=str(ROOT))
                result = subprocess.run([str(ROOT / "bin/pi-omlx-repair")], env=repair_env, stdout=sys.stderr)
                if result.returncode:
                    return result.returncode
        if config and not utility:
            # Models in Pi's subscription catalog get their context ceiling. Both
            # native subscription overrides and gateway providers coexist in models.json.
            profile = Path(explicit_profile or env.get("PI_CODING_AGENT_DIR") or Path.home() / ".pi/agent").expanduser()
            shortcut = config["routes"].get("openai") or {}
            native = Path(shortcut.get("profile") or Path.home() / ".pi/agent").expanduser()
            try:
                try:
                    model_file = native_model_file(config, profile)
                except ValueError:
                    model_file = None
                if (model_file and not model_file.is_symlink()
                        and (model_file.is_file() or profile.resolve() == native.resolve())):
                    from pi_codex_context import configure as configure_context
                    configure_context(model_file)
            except Exception as exc:  # Never block a launch on this best-effort update.
                print(f"pi-launch: subscription context update skipped: {exc}", file=sys.stderr)
        if config and path.with_name(path.stem + ".gateway-aliases.json").exists():
            # A remote gateway's catalog is read in the background at most every
            # 15 minutes; new models appear from the next launch. Never blocks.
            try:
                from pi_gateway import start_auto_sync
                start_auto_sync(path, config)
            except Exception:
                pass
        os.execve(executable, [executable, *argv], env)
    except (OSError, ValueError, TypeError, KeyError) as exc:
        print(f"pi-launch: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
