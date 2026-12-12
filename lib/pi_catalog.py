#!/usr/bin/env python3
"""Render Pi CLI artifacts from a model catalog alias file.

This is the Pi-side of the model-gateway / Pi separation. model-gateway emits a
generic ``model-aliases.json`` catalog (its public contract); this module
consumes that catalog and renders the Pi-specific artifacts:

  1. ``models.json`` — a Pi provider/models config targeting the gateway (or
     any OpenAI-compatible endpoint) with capability-aware thinking controls
     plus the Pi protocol/tool/replay compatibility that lives here.
  2. ``launcher.json`` (``--cli-out``) — data-only routes/status config
     consumed by ``lib/pi_cli.py``.

The model id used in the launcher ALWAYS matches the id written to models.json
(local models use the alias key / omlx_id; cloud models use provider_model_id),
so the two outputs can never drift.

Inputs:
  --aliases      path to model-aliases.json (required)
  --models-out   write Pi models.json here (optional)
  --cli-out      write unified pi-launch CLI config JSON here (optional)
  --provider-name Pi provider name (default: existing gateway provider, else model-gateway)
  --gateway-url  endpoint Pi providers point at (default: the local gateway's
                 endpoint.json discovery file, else http://localhost:9111)
  --gateway-api-key  apiKey for the Pi provider (default: the discovered gateway's
                     pi-runtime key file reference, else the legacy shared key)
  --pi-agent-dir  PI_CODING_AGENT_DIR the launcher sets (default: none = default profile)
  --omlx-status  optional JSON from oMLX /v1/models/status for thinking_default fallback
  --direct-launchers include direct subscription routes (openai, anthropic, antigravity)
  --no-direct-launchers omit them (otherwise preserve the existing selection)
  --ls99-extras  deprecated alias for --direct-launchers
  --claude-bridge-only  omit Claude models and the direct Anthropic route, so
                 Claude runs only through claude-bridge
  --no-claude-bridge-only  include them again (otherwise preserve the existing selection)
  --check        drift check only; exit 1 when outputs are stale

Modes:
    pi-catalog --aliases ~/.pi/model-aliases.json \\
                --models-out ~/.pi/agent/models.json \\
                --cli-out ~/.pi/launcher.json --direct-launchers
"""

from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import os
import re
import stat
import sys
import urllib.parse
from pathlib import Path

DEFAULT_GATEWAY_URL = "http://localhost:9111"
# The shared key that gateways accepted before per-consumer keys; current ones answer it with HTTP 401.
LEGACY_GATEWAY_API_KEY = "cloud"

# --- Local gateway discovery -------------------------------------------------


def gateway_endpoint_path() -> Path | None:
    """The discovery file model-gateway writes; ``MODEL_GATEWAY_ENDPOINT_FILE`` overrides, empty disables."""
    configured = os.environ.get("MODEL_GATEWAY_ENDPOINT_FILE")
    if configured is not None:
        configured = configured.strip()
        return Path(configured).expanduser() if configured else None
    return Path.home() / "Library" / "Application Support" / "model-gateway" / "endpoint.json"


def discover_gateway() -> dict:
    """Return the local gateway's discovery document, or {} when absent, disabled, or untrusted.

    The file holds URLs and paths only. It is honored only when it is a regular
    file owned by this user and not writable by anyone else, because it decides
    where the Pi provider sends its key.
    """
    path = gateway_endpoint_path()
    if path is None:
        return {}
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return {}
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o022 or info.st_size > 65536):
            return {}
        with os.fdopen(fd, "r", encoding="utf-8", closefd=False) as handle:
            data = json.loads(handle.read(65537))
    except (OSError, UnicodeError, ValueError):
        return {}
    finally:
        os.close(fd)
    if not isinstance(data, dict) or data.get("service") != "model-gateway" or data.get("version") != 1:
        return {}
    return data


def default_gateway_url() -> str:
    """Gateway origin (no ``/v1``) from discovery, else the legacy default."""
    base = discover_gateway().get("base_url")
    if isinstance(base, str) and re.fullmatch(r"https?://[A-Za-z0-9.\[\]:-]+(/v1)?/?", base):
        return base.rstrip("/").removesuffix("/v1")
    return DEFAULT_GATEWAY_URL


def default_aliases_path() -> str | None:
    """Alias catalog path published by discovery, if any."""
    value = discover_gateway().get("model_aliases")
    return value if isinstance(value, str) and value.startswith("/") else None


def resolve_gateway_api_key(value: str | None, gateway_url: str) -> str:
    """Return the Pi provider apiKey for a gateway endpoint.

    Any other explicit value is kept. An unset value or the legacy shared key
    becomes a ``!pi-gateway key`` reference to the ``pi-runtime`` consumer key
    file that discovery publishes, when that file is a usable credential. Only
    for the discovered endpoint itself: for any other gateway the reference
    would send this machine's key there.
    """
    if value not in (None, LEGACY_GATEWAY_API_KEY):
        return value
    discovery = discover_gateway()
    consumers, base = discovery.get("consumers"), discovery.get("base_url")
    consumer = consumers.get("pi-runtime") if isinstance(consumers, dict) else None
    key_file = consumer.get("key_file") if isinstance(consumer, dict) else None
    # Plain origins only: Pi's URL parser and urllib disagree on forms such as
    # "http://other.example\@127.0.0.1:9111", which must never look local here.
    if (isinstance(key_file, str) and isinstance(base, str)
            and re.fullmatch(r"https?://[A-Za-z0-9.\[\]:-]+", gateway_url.rstrip("/"))
            and _same_endpoint(base.rstrip("/").removesuffix("/v1"), gateway_url.rstrip("/"))):
        from pi_gateway import key_reference, read_key
        try:
            read_key(key_file)
            return key_reference(key_file)
        except (OSError, ValueError):
            pass
    return LEGACY_GATEWAY_API_KEY


# --- Pi models.json schema knowledge ----------------------------------------

# Thinking values that mean "this model can reason" (optional = user toggle,
# always = on by default). Mirrors model-info.json's `thinking` field.
THINKING_VALUES = {"optional", "always"}
THINKING_LEVELS = ("off", "minimal", "low", "medium", "high", "xhigh", "max")
ANTHROPIC_PROVIDERS = {"anthropic"}
# claude-x, anthropic/claude-x, us.anthropic.claude-x (Bedrock), claude-x@date; not *-Claude-Distill.
_CLAUDE_ID_RE = re.compile(r"(?:^|[/.:@])claude(?:[-_.@]|\d|$)", re.IGNORECASE)
_ALIAS_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]*$")
_RESERVED_ALIASES = {"default", "list", "long", "openai", "regen", "restart", "shared", "shared-update"}

# Default provider-level compat sent for an openai-completions provider. Per-model
# `compat` (thinkingFormat etc.) is added by apply_reasoning.
_DEFAULT_PROVIDER_COMPAT = {
    "supportsDeveloperRole": False,
    "supportsReasoningEffort": False,
    "supportsUsageInStreaming": False,
    "supportsStore": False,
    "maxTokensField": "max_tokens",
}


def _norm_provider(meta: dict) -> str:
    return (meta.get("provider") or "local").strip().lower()


def _is_cloud_key(key: str) -> bool:
    """Whether a catalog entry is routed to a cloud provider."""
    return key.startswith("cloud:")


def _pi_hints(meta: dict) -> dict:
    """Optional Pi-specific passthrough hints from the gateway catalog.

    The gateway carries an opaque ``pi:`` block per model (id/name/reasoning/
    thinkingLevelMap/compat) so machine-local config can shape the
    rendered Pi artifacts without this module needing provider-specific knowledge.
    """
    hints = meta.get("pi")
    return hints if isinstance(hints, dict) else {}


def _is_anthropic_shape(key: str, meta: dict) -> bool:
    """Should Pi talk anthropic-messages to the gateway for this model?

    True for native anthropic providers, for models whose upstream protocol is
    anthropic, and for claude-family models behind translating gateways (the
    gateway's /v1/messages path translates for openai-shaped upstreams, and
    Pi's anthropic client handles claude thinking/tool responses best).
    """
    if _norm_provider(meta) in ANTHROPIC_PROVIDERS:
        return True
    if not _is_cloud_key(key):
        return False
    if (meta.get("protocol") or "").strip().lower() == "anthropic":
        return True
    return str(meta.get("name", "")).lower().startswith("claude")


def _is_claude(key: str, meta: dict) -> bool:
    """Anthropic-hosted or Claude-family entry, whichever provider serves it."""
    ids = (_model_id_for(key, meta), str(meta.get("provider_model_id") or ""))
    names = (str(meta.get("name") or ""), str(_pi_hints(meta).get("name") or ""))
    return (_norm_provider(meta) in ANTHROPIC_PROVIDERS
            or any(_CLAUDE_ID_RE.search(value) for value in ids)
            or any(name.lower().startswith("claude") for name in names))


def _is_qwen_family(key: str, meta: dict) -> bool:
    haystack = " ".join(str(meta.get(k, "")) for k in ("alias", "name", "omlx_id", "provider_model_id"))
    return "qwen" in f"{key} {haystack}".lower()


def _is_local_key(key: str, meta: dict) -> bool:
    return not _is_cloud_key(key) and _norm_provider(meta) in {"local", "omlx", "mlx"}


def _reasoning_kind(key: str, meta: dict, status: dict) -> str:
    """Classify how a model wants its thinking controls, or "" if none.

    Conservative: only enable model-specific thinking parameters where the
    request shape is already known to tolerate them (recorded in model-info via
    thinking_format / provider). model-gateway is shared by other services, so
    Pi's generated config must not send speculative thinking params.
    """
    provider = _norm_provider(meta)
    thinking = meta.get("thinking") or ""
    thinking_format = (meta.get("thinking_format") or "").strip().lower()
    chat_template_kwargs = meta.get("chat_template_kwargs") if isinstance(meta.get("chat_template_kwargs"), dict) else {}

    if "thinking_levels" in meta and meta.get("thinking_levels") == []:
        # An explicit empty capability list is authoritative even when oMLX
        # status heuristics would otherwise identify a thinking model.
        return ""
    if meta.get("enable_thinking") is False or chat_template_kwargs.get("enable_thinking") is False:
        return ""
    # Explicit Pi hint wins in both directions: reasoning: false silences a
    # model that would otherwise get thinking controls (e.g. an anthropic-shape
    # model served without extended thinking).
    if _pi_hints(meta).get("reasoning") is False:
        return ""

    if _is_anthropic_shape(key, meta):
        return "anthropic"

    if _is_local_key(key, meta):
        if thinking in THINKING_VALUES and thinking_format == "qwen-chat-template":
            return "local-qwen"
        if thinking in THINKING_VALUES and thinking_format == "glm-chat-template":
            return "local-glm"
        if thinking in THINKING_VALUES and thinking_format == "deepseek-v4-dsml":
            return "local-deepseek-v4-dsml"
        # Qwen models discovered by oMLX as thinking_default=True but not marked
        # in model-info: treat thinking as optional so Pi can still turn it off.
        if _is_qwen_family(key, meta) and (thinking in THINKING_VALUES or status.get("thinking_default") is True):
            return "local-qwen"
        if meta.get("thinking_levels"):
            return "gateway"
        return ""

    if provider == "gguf":
        return ""

    if thinking in THINKING_VALUES and provider in {
        "fireworks", "moonshot", "moonshotai", "moonshotai-cn",
    }:
        identities = {
            str(meta.get(field) or "").lower()
            for field in ("name", "provider_model_id")
            if meta.get(field)
        }
        if "kimi-k3" in identities or any(value.endswith("/kimi-k3") for value in identities):
            return "kimi-k3"

    if provider == "fireworks" and thinking in THINKING_VALUES:
        # Pi's upstream registry uses Anthropic Messages shape for other
        # Fireworks reasoning models; the gateway's /v1/messages path translates that.
        return "fireworks-messages"

    if provider in {"zhipuai", "zai", "zai_coding", "bigmodel"} and thinking in THINKING_VALUES:
        return "zai"

    if provider == "openrouter" and thinking in THINKING_VALUES:
        return "openrouter"

    if provider == "openai" and thinking in THINKING_VALUES:
        # GPT-5.x rejects some reasoning+tools shapes on Chat Completions.
        return "openai-responses"

    if _pi_hints(meta).get("reasoning") is True or (
        _is_cloud_key(key) and thinking in THINKING_VALUES
    ):
        # Generic gateway-proxied reasoning model (no provider-specific branch
        # matched): mark reasoning without speculative thinking params — the
        # gateway/provider owns any request-shape translation.
        return "gateway"

    return ""


def _api_type_for(kind: str, key: str, meta: dict) -> str:
    # Gateway responses-native models (api_style: open_responses, e.g.
    # gpt-6-astra): their upstream only accepts function tools via the Open
    # Responses API, so Pi must speak openai-responses to the gateway.
    if str(meta.get("api_style") or "").strip().lower() == "open_responses":
        return "openai-responses"
    if _is_anthropic_shape(key, meta) or kind == "fireworks-messages":
        return "anthropic-messages"
    if kind == "openai-responses":
        return "openai-responses"
    return "openai-completions"


def _apply_reasoning(model: dict, kind: str, meta: dict) -> None:
    if not kind:
        return
    model["reasoning"] = True
    thinking = meta.get("thinking") or ""
    identities = {
        str(meta.get(field) or "").lower()
        for field in ("provider_model_id", "name", "omlx_id")
        if meta.get(field)
    }
    level_map: dict = {}
    if thinking == "always":
        level_map["off"] = None

    if kind == "local-qwen":
        # Boolean chat_template_kwargs.enable_thinking toggle, not graded effort.
        # Expose "high" as the on state; other levels collapse to it.
        model["compat"] = {"thinkingFormat": "qwen-chat-template"}
        level_map.update({"minimal": None, "low": None, "medium": None, "xhigh": None, "max": None})
    elif kind == "local-glm":
        model["compat"] = {
            "thinkingFormat": "chat-template",
            "chatTemplateKwargs": {
                "enable_thinking": {"$var": "thinking.enabled"},
                "preserve_thinking": True,
                "reasoning_effort": {"$var": "thinking.effort", "omitWhenOff": True},
            },
        }
        if any("glm-5.2" in identity for identity in identities):
            # GLM 5.2's template supports graded high/max effort.
            level_map.update({
                "minimal": "high", "low": "high", "medium": "high",
                "high": "high", "xhigh": "max", "max": "max",
            })
        else:
            # Keep unverified chat-template variants on the boolean high state.
            level_map.update({"minimal": None, "low": None, "medium": None, "xhigh": None, "max": None})
    elif kind == "local-deepseek-v4-dsml":
        model["compat"] = {"thinkingFormat": "qwen-chat-template", "stripDsmlToolMarkup": True}
        level_map.update({"minimal": None, "low": None, "medium": None, "xhigh": None, "max": None})
    elif kind == "zai":
        compat = {"supportsDeveloperRole": False, "thinkingFormat": "zai"}
        if identities & {"glm-4.7", "glm-5-turbo", "glm-5.1", "glm-5.2", "glm-5.3"}:
            compat["zaiToolStream"] = True
        if "glm-5.2" in identities:
            compat["supportsReasoningEffort"] = True
            level_map.update({"minimal": None, "low": "high", "medium": "high", "high": "high", "max": "max"})
        model["compat"] = compat
    elif kind == "openrouter":
        model["compat"] = {"thinkingFormat": "openrouter"}
        if str(meta.get("provider_model_id", "")).startswith("deepseek/"):
            model["compat"]["requiresReasoningContentOnAssistantMessages"] = True
            level_map.update({
                "minimal": None, "low": None, "medium": None,
                "high": "high", "xhigh": "xhigh", "max": None,
            })
    elif kind == "kimi-k3":
        model.setdefault("compat", {}).update({
            "supportsStore": False,
            "supportsDeveloperRole": False,
            "supportsReasoningEffort": False,
            "maxTokensField": "max_tokens",
            "supportsStrictMode": False,
            "thinkingFormat": "deepseek",
            "requiresReasoningContentOnAssistantMessages": True,
            "deferredToolsMode": "kimi",
        })
        level_map.update({
            "off": None,
            "minimal": None,
            "low": None,
            "medium": None,
            "high": None,
            "xhigh": None,
            "max": "max",
        })
    elif kind == "anthropic":
        compat = model.setdefault("compat", {})
        if "claude-fable-5" in identities:
            compat["forceAdaptiveThinking"] = True
            level_map.update({"off": None, "xhigh": "xhigh", "max": "max"})
        elif identities & {"claude-opus-4-7", "claude-opus-4-8"}:
            compat.update({"forceAdaptiveThinking": True, "supportsTemperature": False})
            level_map.update({"xhigh": "xhigh", "max": "max"})
        elif identities & {"claude-opus-4-6", "claude-sonnet-4-6"}:
            compat["forceAdaptiveThinking"] = True
            level_map["max"] = "max"

    if level_map:
        model["thinkingLevelMap"] = level_map


def _apply_thinking_capabilities(model: dict, meta: dict) -> None:
    """Apply the gateway's explicit canonical thinking-level contract.

    Legacy catalogs omit ``thinking_levels`` and retain the historical maps
    above. When the field is present it is authoritative: every unavailable Pi
    level is explicitly nulled because omitted standard levels are otherwise
    treated as supported by Pi. Provider-native translation belongs to the
    gateway, so OpenAI-completions models send exact canonical levels through
    ``reasoning_effort``. Protocol/tool/replay compatibility remains intact.
    """
    if "thinking_levels" not in meta:
        return

    levels = meta.get("thinking_levels")
    if not isinstance(levels, list):
        return  # The gateway validates this field; tolerate malformed legacy input.

    hints = _pi_hints(meta)
    if not levels or hints.get("reasoning") is False:
        model["reasoning"] = False
        model.pop("thinkingLevelMap", None)
        return

    model["reasoning"] = True
    supported = set(levels)
    off_value = "none" if model.get("api") == "openai-responses" else "off"
    model["thinkingLevelMap"] = {
        level: (off_value if level == "off" else level) if level in supported else None
        for level in THINKING_LEVELS
    }

    if model.get("api") == "openai-completions":
        # Pi's format-specific encoders pre-translate or discard canonical
        # levels. The gateway accepts canonical reasoning_effort and owns the
        # provider-specific conversion, so retain only non-translation compat.
        compat = model.setdefault("compat", {})
        compat.pop("thinkingFormat", None)
        compat.pop("chatTemplateKwargs", None)
        compat["supportsReasoningEffort"] = True
    elif model.get("api") == "anthropic-messages":
        # Adaptive shape carries the selected canonical effort exactly to the
        # gateway; the gateway converts it for budget-based upstream models.
        model.setdefault("compat", {})["forceAdaptiveThinking"] = True


def _cost() -> dict:
    return {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}


def _eligible_entries(aliases: dict, *, claude_bridge_only: bool = False) -> list[tuple[str, dict]]:
    """Yield (key, meta) for catalog entries both render_models and render_launchers
    include — the single eligibility + dedup rule so launcher ids and models.json
    ids can never disagree.

    Rules (mirroring render_models' skip logic):
      - skip entries with no `alias` or `supported: false`
      - skip `provider: gguf` entries
      - cloud entries: skip if no `provider_model_id` or a duplicate one
      - local entries: skip duplicate keys
      - with claude_bridge_only: skip Claude entries (see _is_claude)
    Order: alias-file iteration order is preserved; local entries come out in
    file order, cloud entries in file order. (render_models concatenates
    local + cloud; render_launchers sorts by alias, so order doesn't matter for
    correctness, only for stable output.)
    """
    seen_local: set[str] = set()
    seen_cloud: set[str] = set()
    seen_aliases: set[str] = set()
    out: list[tuple[str, dict]] = []
    for key, alias_meta in aliases.items():
        meta = dict(alias_meta)
        if not meta.get("alias") or meta.get("supported") is False:
            continue
        provider = _norm_provider(meta)
        if provider == "gguf" or (claude_bridge_only and _is_claude(key, meta)):
            continue
        if _is_cloud_key(key):
            pm = meta.get("provider_model_id")
            if not pm or pm in seen_cloud:
                continue
            seen_cloud.add(pm)
        else:
            if key in seen_local:
                continue
            seen_local.add(key)
        # Validate only entries that survive the documented eligibility rules.
        alias = str(meta["alias"])
        extra_aliases = _pi_hints(meta).get("aliases") or []
        if not isinstance(extra_aliases, list) or any(not isinstance(value, str) for value in extra_aliases):
            raise ValueError(f"Pi launcher aliases for {alias!r} must be a list of strings")
        for launcher_alias in [alias, *extra_aliases]:
            if not _ALIAS_RE.fullmatch(launcher_alias):
                raise ValueError(f"invalid Pi launcher alias {launcher_alias!r}")
            if launcher_alias in _RESERVED_ALIASES:
                raise ValueError(f"reserved Pi launcher alias {launcher_alias!r}")
            if launcher_alias in seen_aliases:
                raise ValueError(f"duplicate Pi launcher alias {launcher_alias!r}")
            seen_aliases.add(launcher_alias)
        out.append((key, meta))
    return out


def _model_id_for(key: str, meta: dict) -> str:
    """The model id used in BOTH models.json and the launcher (never drifts)."""
    if _is_cloud_key(key):
        return _pi_hints(meta).get("id") or meta.get("provider_model_id") or key
    return key  # local: alias key == omlx_id


def _image_capability(key: str, meta: dict) -> str:
    """Return ``native`` or ``none`` for Pi image input.

    ``vision`` is the authoritative capability. Pi replaces images with a note
    for a text-only model, as model-gateway does for other clients.
    """
    vision = meta.get("vision")
    if vision is True:
        return "native"
    if vision is not None or _is_cloud_key(key):
        return "none"
    haystack = " ".join(
        str(meta.get(field, ""))
        for field in ("alias", "name", "omlx_id", "provider_model_id", "desc")
    ).lower()
    return "native" if "vl" in haystack or "gemma" in haystack else "none"


def _supports_images(key: str, meta: dict) -> bool:
    return _image_capability(key, meta) != "none"


def render_models(
    aliases: dict,
    *,
    provider_name: str = "model-gateway",
    gateway_url: str = "http://localhost:9111",
    gateway_api_key: str = LEGACY_GATEWAY_API_KEY,
    omlx_status: dict | None = None,
    claude_bridge_only: bool = False,
) -> dict:
    """Render a Pi models.json targeting the gateway from an alias catalog.

    Local models are keyed by their alias key (the omlx_id); cloud models by
    provider_model_id — the launcher uses the same ids, so they never drift.
    """
    omlx_status = omlx_status or {}
    gw = gateway_url.rstrip("/")
    local_models: list[dict] = []
    cloud_models: list[dict] = []

    for key, meta in _eligible_entries(aliases, claude_bridge_only=claude_bridge_only):
        status = omlx_status.get(key, {})
        ctx = int(
            meta.get("context")
            or status.get("max_context_window")
            or meta.get("max_context_window")
            or 32768
        )
        max_out = int(
            meta.get("max_output_tokens")
            or status.get("max_tokens")
            or meta.get("max_tokens")
            or 32768
        )
        kind = _reasoning_kind(key, meta, status)
        api_type = _api_type_for(kind, key, meta)
        hints = _pi_hints(meta)
        desc = hints.get("name") or meta.get("desc") or key
        image_capability = _image_capability(key, meta)
        model: dict = {
            "id": _model_id_for(key, meta),
            "name": desc,
            "api": api_type,
            "reasoning": False,
            "input": (["text", "image"] if image_capability != "none" else ["text"]),
            "contextWindow": ctx,
            "maxTokens": max_out,
            "cost": _cost(),
        }
        if _is_cloud_key(key) and api_type == "anthropic-messages":
            # Pi's Anthropic client appends /v1/messages; OpenAI clients append
            # /chat/completions to a /v1 base. Keep provider base at /v1 for
            # OpenAI-shaped models but override Anthropic cloud models to the
            # gateway root to avoid /v1/v1/messages.
            model["baseUrl"] = gw
            # Gateway-translated anthropic streams don't support Pi's eager
            # tool-input streaming; disable it for proxied anthropic models.
            model.setdefault("compat", {})["supportsEagerToolInputStreaming"] = False
        _apply_reasoning(model, kind, meta)
        if kind == "gateway":
            model["reasoning"] = True
        _apply_thinking_capabilities(model, meta)
        if isinstance(hints.get("thinkingLevelMap"), dict):
            model["thinkingLevelMap"] = dict(hints["thinkingLevelMap"])
        if isinstance(hints.get("compat"), dict):
            model.setdefault("compat", {}).update(hints["compat"])
        if _is_cloud_key(key):
            cloud_models.append(model)
        else:
            local_models.append(model)

    return {
        "providers": {
            provider_name: {
                "baseUrl": gw + "/v1",
                "api": "openai-completions",
                "apiKey": gateway_api_key,
                "compat": dict(_DEFAULT_PROVIDER_COMPAT),
                "models": local_models + cloud_models,
            },
        }
    }


# --- IO / CLI ---------------------------------------------------------------

def _resolve_write_target(path: Path) -> Path:
    """Resolve symlinks so we write THROUGH the link, not replace it.

    models.json may be a symlink (e.g. ~/.pi/agent/models.json -> a shared
    file); a naive tmp.replace(path) would replace the symlink itself.
    """
    if path.is_symlink() or path.exists():
        try:
            return path.resolve()
        except OSError:
            return path
    return path


def _dump(data: dict) -> str:
    return json.dumps(data, indent=2) + "\n"


def merge_models(existing: bytes | str, rendered: dict, provider_name: str) -> str:
    """Replace only this generator's providers in a Pi models.json.

    The generator owns every provider pointing at its gateway endpoint (so a
    renamed provider is replaced, not duplicated). Everything else belongs to
    the owner: other providers, other top-level keys, and Pi's per-provider
    ``modelOverrides`` inside the generated provider.
    """
    text = existing.decode("utf-8") if isinstance(existing, bytes) else existing
    if not text.strip():
        return _dump(rendered)
    config = json.loads(text)
    providers = config.get("providers", {}) if isinstance(config, dict) else None
    if not isinstance(providers, dict):
        raise ValueError("existing models.json must be an object with a providers object")
    generated = dict(rendered["providers"][provider_name])
    owned = [name for name, value in providers.items()
             if name == provider_name
             or (isinstance(value, dict) and _same_endpoint(value.get("baseUrl"), generated["baseUrl"]))]
    overrides = next((providers[name]["modelOverrides"] for name in [provider_name, *owned]
                      if isinstance(providers.get(name), dict) and "modelOverrides" in providers[name]), None)
    if overrides is not None:
        generated["modelOverrides"] = overrides
    new_providers = {}
    placed = False
    for name, value in providers.items():
        if name in owned:
            if not placed:
                new_providers[provider_name] = generated
                placed = True
        else:
            new_providers[name] = value
    if not placed:
        new_providers[provider_name] = generated
    return _dump({**config, "providers": new_providers})


def provider_digest(models_content: bytes | str, provider_name: str) -> str | None:
    """Return sha256 of only the gateway-owned provider block in models.json.

    Hashing the provider slice rather than the entire models.json lets native
    providers (such as openai/openai-codex context ceilings or user-defined
    providers) coexist in the same file without tripping gateway drift checks.
    """
    text = models_content.decode("utf-8") if isinstance(models_content, bytes) else models_content
    if not text.strip():
        return None
    try:
        config = json.loads(text)
    except ValueError:
        return None
    providers = config.get("providers") if isinstance(config, dict) else None
    if not isinstance(providers, dict) or not isinstance(providers.get(provider_name), dict):
        return None
    canonical = json.dumps(providers[provider_name], sort_keys=True, ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def _check_one(path: Path, rendered: str, label: str) -> bool:
    target = _resolve_write_target(path)
    current = target.read_text() if target.exists() else ""
    if current == rendered:
        return True
    diff = difflib.unified_diff(
        current.splitlines(keepends=True),
        rendered.splitlines(keepends=True),
        fromfile=f"{label} (on disk)",
        tofile=f"{label} (rendered)",
    )
    sys.stderr.write("".join(list(diff)[:60]))
    return False


def _load_omlx_status(path: Path | None, url: str | None) -> dict:
    """Load oMLX /v1/models/status JSON (file or URL) into an id->model map."""
    import urllib.request
    raw = None
    if path:
        if not path.exists():
            return {}
        raw = path.read_text()
    elif url:
        try:
            req = urllib.request.Request(url, headers={"Authorization": "Bearer omlx"})
            with urllib.request.urlopen(req, timeout=3) as r:  # noqa: S310 — local endpoint
                raw = r.read().decode()
        except OSError:
            return {}
    if not raw:
        return {}
    try:
        return {m["id"]: m for m in json.loads(raw).get("models", []) if "id" in m}
    except Exception:
        return {}


_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}


def _same_endpoint(left: object, right: str) -> bool:
    """Compare two base URLs, treating the loopback spellings as one host."""
    if not isinstance(left, str):
        return False
    try:
        a, b = urllib.parse.urlsplit(left), urllib.parse.urlsplit(right)
        return (a.scheme == b.scheme and a.port == b.port and a.path.rstrip("/") == b.path.rstrip("/")
                and (a.hostname == b.hostname or {a.hostname, b.hostname} <= _LOOPBACK_HOSTS))
    except ValueError:
        return False


def _existing_provider_name(path: Path | None, gateway_url: str) -> str:
    """Keep the label of the provider this generator already wrote into a models.json.

    Ownership is the gateway endpoint, as in merge_models. A provider that points
    anywhere else is the owner's and is never adopted, even when it is the only one.
    """
    if path and path.exists():
        data = json.loads(path.read_text())
        if not isinstance(data, dict) or not isinstance(data.get("providers", {}), dict):
            raise ValueError(f"{path}: expected a providers object")
        base = gateway_url.rstrip("/") + "/v1"
        owned = [name for name, value in data.get("providers", {}).items()
                 if isinstance(value, dict) and _same_endpoint(value.get("baseUrl"), base)]
        if len(owned) == 1:
            return owned[0]
        if owned:
            raise ValueError(f"{path}: multiple providers point at {base}; specify --provider-name explicitly")
    return "model-gateway"


def _cli_generation_args(*, aliases, provider_name, direct_launchers, pi_agent_dir,
                         shared_dir, aliases_path, models_out, omlx_status_path,
                         gateway_url, gateway_api_key, allow_empty_catalog,
                         claude_bridge_only=False) -> list[str]:
    """Build the data-only generation args embedded in the pi-launch CLI config.

    These are consumed (and re-validated) by lib/pi_cli.py; they describe how the
    config was produced so an offline `--launcher-refresh` can reproduce it
    without re-running this renderer. They are metadata only — pi_cli never runs
    shell or a provider from them.
    """
    args = ["--aliases", aliases_path, "--shared-dir", shared_dir,
            "--provider-name", provider_name,
            "--gateway-url", gateway_url, "--gateway-api-key", gateway_api_key]
    # Keep the future output path even before aliases exist. The unmanaged
    # digest prevents refresh from adopting an existing foreign models file.
    if models_out:
        args += ["--models-out", models_out]
    if pi_agent_dir:
        args += ["--pi-agent-dir", pi_agent_dir]
    if omlx_status_path:
        args += ["--omlx-status", omlx_status_path]
    if allow_empty_catalog:
        args += ["--allow-empty-catalog"]
    if claude_bridge_only:
        args += ["--claude-bridge-only"]
    args += ["--direct-launchers" if direct_launchers else "--no-direct-launchers"]
    return args


def _render_cli_config(aliases, *, args, provider_name, direct_launchers, pi_agent_dir,
                       shared_dir, models_out, omlx_status_path, omlx_status, models_digest) -> str:
    """Render the unified pi-launch config JSON consumed by lib/pi_cli.py.

    Delegates schema construction/validation to pi_cli.make_config so the
    generator and the launcher share a single source of truth for the schema.
    """
    import pi_cli  # local import: pi_cli imports pi_catalog helpers at call time

    raw = args.aliases.read_bytes() if args.aliases.exists() else b""
    hints = {key: {name: value for name, value in row.items()
                   if name in {"max_context_window", "max_tokens", "thinking_default"}
                   and isinstance(value, (bool, int, str))}
             for key, row in (omlx_status or {}).items()
             if key in aliases and isinstance(row, dict)}
    gen_args = _cli_generation_args(
        aliases=aliases, provider_name=provider_name, direct_launchers=direct_launchers,
        pi_agent_dir=pi_agent_dir, shared_dir=shared_dir,
        aliases_path=str(args.aliases.expanduser().resolve()),
        models_out=models_out, omlx_status_path=omlx_status_path,
        gateway_url=args.gateway_url, gateway_api_key=args.gateway_api_key,
        allow_empty_catalog=args.allow_empty_catalog,
        claude_bridge_only=args.claude_bridge_only,
    )
    default_profile = None
    if args.cli_out.exists():
        previous = pi_cli.load_config(args.cli_out)
        default_profile = previous.get("defaultProfile")
        if not aliases and any(route["gateway"] for route in previous["routes"].values()):
            raise ValueError("refusing to replace configured CLI routes with an empty catalog")
    config = pi_cli.make_config(aliases, gen_args, hints, models_digest, hashlib.sha256(raw).hexdigest(), default_profile)
    # Use pi_cli's dumper so the on-disk bytes match what pi_cli itself writes
    # on --launcher-refresh (keeps `pi-catalog --check --cli-out` stable).
    return pi_cli.dump(config)


def main(argv: list[str] | None = None) -> int:
    if argv is None and sys.argv[1:2] == ["--args-stdin"]:
        raw = sys.stdin.read(524289)
        if len(raw) > 524288:
            sys.exit("pi-catalog: argument data exceeds limit")
        try:
            supplied = json.loads(raw)
            if not isinstance(supplied, list) or len(supplied) > 64 or any(not isinstance(v, str) or len(v) > 8192 for v in supplied):
                raise ValueError
        except ValueError:
            sys.exit("pi-catalog: invalid argument data")
        argv = supplied + sys.argv[2:]
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--args-stdin", action="store_true", help="use as first option to read JSON arguments privately from stdin")
    parser.add_argument("--aliases", type=Path, required=True, help="path to model-aliases.json (gateway catalog contract)")
    parser.add_argument("--models-out", type=Path, default=None, help="write Pi models.json here")
    parser.add_argument("--cli-out", type=Path, default=None, help="write the unified pi-launch CLI config (JSON) here; data-only routes/status digest consumed by lib/pi_cli.py")
    parser.add_argument("--provider-name", help="Pi provider name (default: the existing provider that points at the gateway, else model-gateway)")
    parser.add_argument("--gateway-url", default=None,
                        help="endpoint Pi providers point at (default: endpoint.json discovery, else http://localhost:9111)")
    parser.add_argument("--gateway-api-key", default=None,
                        help="apiKey for the Pi provider (default: the discovered gateway's pi-runtime key file reference, else the legacy shared key)")
    parser.add_argument("--pi-agent-dir", default=None, help="PI_CODING_AGENT_DIR the launcher sets (default: none = default profile)")
    parser.add_argument("--shared-dir", type=Path, default=Path(__file__).resolve().parents[1], help="pi-shared checkout for the launcher configuration (default: this renderer's checkout)")
    parser.add_argument("--omlx-status", type=Path, default=None, help="optional oMLX /v1/models/status JSON file for thinking_default fallback")
    parser.add_argument("--omlx-status-url", default=None, help="optional oMLX status URL (default: http://localhost:9110/v1/models/status when --omlx-status not given)")
    parser.add_argument("--direct-launchers", "--ls99-extras", dest="direct_launchers", action="store_true", default=None,
                        help="include direct subscription shortcuts (openai, anthropic, antigravity) (--ls99-extras is a deprecated alias)")
    parser.add_argument("--no-direct-launchers", dest="direct_launchers", action="store_false",
                        help="omit direct shortcuts (default: preserve existing output; off for a new file)")
    parser.add_argument("--claude-bridge-only", dest="claude_bridge_only", action="store_true", default=None,
                        help="omit Claude models and the direct Anthropic route so Claude runs only through claude-bridge")
    parser.add_argument("--no-claude-bridge-only", dest="claude_bridge_only", action="store_false",
                        help="include Claude models again (default: preserve the existing --cli-out selection)")
    parser.add_argument("--allow-empty-catalog", action="store_true",
                        help="bootstrap launcher config for missing/empty aliases; never write models.json in this state")
    parser.add_argument("--offline", action="store_true", help="use catalog/file metadata only; never query status URLs")
    parser.add_argument("--status-cache", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--check", action="store_true", help="drift check only; exit 1 when stale")
    parser.add_argument("--quiet", action="store_true", help="suppress per-file write messages")
    args = parser.parse_args(argv)
    if args.gateway_url is None:
        args.gateway_url = default_gateway_url()
    args.gateway_api_key = resolve_gateway_api_key(args.gateway_api_key, args.gateway_url)
    if args.args_stdin:
        parser.error("--args-stdin must be the first option and cannot be nested")

    if not args.aliases.exists() and not args.allow_empty_catalog:
        sys.exit(f"pi-catalog: aliases file not found: {args.aliases}")
    if not args.models_out and not args.cli_out:
        sys.exit("pi-catalog: nothing to do (pass --models-out and/or --cli-out)")

    try:
        aliases = json.loads(args.aliases.read_text()) if args.aliases.exists() else {}
        if not isinstance(aliases, dict):
            raise ValueError("expected an alias catalog object")
        if not aliases:
            if not args.allow_empty_catalog:
                raise ValueError("refusing to render an empty catalog (alias file has no entries)")
            if not args.cli_out:
                raise ValueError("unconfigured catalogs require --cli-out; models.json is never changed")
        provider_name = args.provider_name if args.provider_name is not None else _existing_provider_name(args.models_out, args.gateway_url)
        direct_launchers = bool(args.direct_launchers) if args.direct_launchers is not None else False
        if (args.direct_launchers is None or args.claude_bridge_only is None) and args.cli_out and args.cli_out.exists():
            import pi_cli
            previous_args = pi_cli.load_config(args.cli_out)["generation"]["args"]
            if args.direct_launchers is None:
                direct_launchers = "--direct-launchers" in previous_args
            if args.claude_bridge_only is None:
                args.claude_bridge_only = "--claude-bridge-only" in previous_args
        args.claude_bridge_only = bool(args.claude_bridge_only)
    except (OSError, ValueError) as exc:
        parser.error(str(exc))

    # omlx_status is optional; only fetch if it could matter (local models present).
    has_local = any(not _is_cloud_key(k) for k in aliases)
    omlx_status_path = args.omlx_status.expanduser().resolve() if args.omlx_status else None
    omlx_status: dict = {}
    if has_local:
        if omlx_status_path:
            omlx_status = _load_omlx_status(omlx_status_path, None)
        elif args.offline and args.status_cache:
            omlx_status = _load_omlx_status(args.status_cache, None)
        elif not args.offline:
            omlx_status = _load_omlx_status(None, args.omlx_status_url or "http://localhost:9110/v1/models/status")

    pi_agent_dir = str(Path(args.pi_agent_dir).expanduser().resolve()) if args.pi_agent_dir else None
    shared_dir = str(args.shared_dir.expanduser().resolve())

    renders: list[tuple[Path, str, str]] = []
    models_digest = "unmanaged"
    if args.models_out and aliases:
        models = render_models(
            aliases,
            provider_name=provider_name,
            gateway_url=args.gateway_url,
            gateway_api_key=args.gateway_api_key,
            omlx_status=omlx_status,
            claude_bridge_only=args.claude_bridge_only,
        )
        target = _resolve_write_target(args.models_out)
        try:
            content = merge_models(target.read_bytes() if target.exists() else b"", models, provider_name)
        except (OSError, UnicodeError, ValueError) as exc:
            parser.error(f"cannot merge into {args.models_out}: {exc}")
        models_digest = provider_digest(content, provider_name) or "unmanaged"
        renders.append((args.models_out, content, "pi models.json"))
    if args.cli_out:
        renders.append((args.cli_out, _render_cli_config(
            aliases,
            args=args,
            provider_name=provider_name,
            direct_launchers=direct_launchers,
            pi_agent_dir=pi_agent_dir,
            shared_dir=shared_dir,
            models_out=str(args.models_out.expanduser().resolve()) if args.models_out else None,
            omlx_status_path=str(omlx_status_path) if omlx_status_path else None,
            omlx_status=omlx_status,
            models_digest=models_digest,
        ), "pi launcher config"))

    if args.check:
        ok = all(_check_one(path, content, label) for path, content, label in renders)
        if not ok:
            print("pi-catalog: DRIFT — regenerate with pi-catalog", file=sys.stderr)
            return 1
        print(f"pi-catalog: in sync ({len(aliases)} aliases, {len(renders)} outputs)")
        return 0

    for path, content, label in renders:
        target = _resolve_write_target(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(f"{target.suffix}.tmp.{os.getpid()}")
        created = None
        try:
            with open(tmp, "x", encoding="utf-8", opener=lambda p, flags: os.open(p, flags, 0o600)) as stream:
                info = os.fstat(stream.fileno())
                created = (info.st_dev, info.st_ino)
                stream.write(content)
            tmp.replace(target)
        finally:
            try:
                info = tmp.lstat()
                if created == (info.st_dev, info.st_ino):
                    tmp.unlink()
            except OSError:
                pass
        if not args.quiet:
            shown = path if path == target else f"{path} → {target}"
            print(f"pi-catalog: wrote {label} → {shown}")
    if not args.quiet:
        if not aliases:
            print("pi-catalog: unconfigured — management launchers ready; models.json unchanged")
        else:
            print(f"pi-catalog: {len(aliases)} aliases rendered")
            if args.gateway_api_key == LEGACY_GATEWAY_API_KEY:
                print("pi-catalog: WARNING: gateway routes use the legacy shared key, which current model-gateway "
                      "releases reject (HTTP 401). No usable pi-runtime consumer key was discovered for "
                      f"{args.gateway_url}; register one on the gateway and regenerate, or pass the installer "
                      "--gateway-key-file.", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
