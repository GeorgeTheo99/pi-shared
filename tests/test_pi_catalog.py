"""Tests for pi-shared/lib/pi_catalog.py — Pi artifact renderer.

Covers: models.json reasoning/thinkingFormat/api_type/vision/baseUrl logic,
launcher id<->models.json id agreement, legacy launcher flag compatibility,
--check drift, symlink-safe writes, empty-catalog refusal.

Run:  cd ~/local_code/pi-shared && python3 -m pytest tests/ -q
"""

from __future__ import annotations

import json
import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

SHARED_ROOT = Path(__file__).resolve().parents[1]
MODULE = SHARED_ROOT / "lib" / "pi_catalog.py"


@pytest.fixture(autouse=True)
def isolate_operator_profile(tmp_path, monkeypatch):
    # Some tests execute generated launchers. Never let their repair helper
    # write the real HOME or patch the operator's installed Pi runtime.
    home = tmp_path / "operator-home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("PI_INSTALL_DIR", str(tmp_path / "pi-install"))
    for name in ("PI_OMLX_AGENT_DIR", "PI_SHARED_AGENT_DIR", "PI_SHARED_OMLX_AGENT_DIR", "PI_SHARED_BIN_DIR",
                 "MODEL_GATEWAY_ENDPOINT_FILE"):
        monkeypatch.delenv(name, raising=False)


def _run(*extra, env: dict | None = None) -> subprocess.CompletedProcess:
    e = dict(os.environ)
    e["PYTHONPATH"] = str(SHARED_ROOT / "lib") + (os.pathsep + e.get("PYTHONPATH", ""))
    if env:
        e.update(env)
    return subprocess.run(
        # Pin the legacy provider for these existing schema/compatibility tests.
        # test_pi_launcher_options.py covers the new portable defaults/migration.
        [sys.executable, str(MODULE), "--provider-name", "ls99-models", *extra],
        capture_output=True, text=True, env=e,
    )


def _load_aliases(tmp_path: Path, entries: dict) -> Path:
    p = tmp_path / "aliases.json"
    p.write_text(json.dumps(entries))
    return p


# --- models.json rendering --------------------------------------------------

def test_local_qwen_gets_qwen_chat_template(tmp_path):
    aliases = {
        "qwen3.6-27b-mlx": {
            "name": "qwen3.6-27b", "alias": "qwen36mlx", "desc": "local qwen",
            "provider": "local", "omlx_id": "qwen3.6-27b-mlx",
            "thinking": "always", "thinking_format": "qwen-chat-template",
            "context": 262144, "max_output_tokens": 32768, "vision": True,
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "models.json"))
    assert r.returncode == 0, r.stderr
    models = json.loads((tmp_path / "models.json").read_text())
    prov = models["providers"]["ls99-models"]
    m = prov["models"][0]
    assert m["id"] == "qwen3.6-27b-mlx"  # local id == alias key
    assert m["api"] == "openai-completions"
    assert m["reasoning"] is True
    assert m["compat"] == {"thinkingFormat": "qwen-chat-template"}
    assert m["thinkingLevelMap"]["off"] is None  # thinking=always disables off
    # high is the default on-level (not remapped); minimal/low/medium/xhigh collapse to it
    assert m["thinkingLevelMap"]["minimal"] is None
    assert "high" not in m["thinkingLevelMap"]
    assert m["input"] == ["text", "image"]  # vision=True
    assert m["contextWindow"] == 262144


def test_explicit_false_vision_overrides_local_name_heuristic(tmp_path):
    aliases = {
        "Laguna-S-2.1-MLX-6bit": {
            "name": "laguna-s-2.1-6bit", "alias": "laguna",
            "desc": "text model via mlx-vlm", "provider": "local",
            "omlx_id": "Laguna-S-2.1-MLX-6bit", "vision": False,
        },
        "gemma-vl": {
            "name": "gemma-vl", "alias": "gemma", "provider": "local",
            "omlx_id": "gemma-vl",
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "models.json"))
    assert r.returncode == 0, r.stderr
    models = json.loads((tmp_path / "models.json").read_text())["providers"]["ls99-models"]["models"]
    by_id = {m["id"]: m for m in models}
    assert by_id["Laguna-S-2.1-MLX-6bit"]["input"] == ["text"]
    assert by_id["gemma-vl"]["input"] == ["text", "image"]


def test_cloud_vision_capability_is_explicit_and_fails_closed_when_absent(tmp_path):
    aliases = {
        "cloud:text": {
            "name": "cloud-text", "alias": "cloudtext", "provider": "fireworks",
            "provider_model_id": "cloud-text", "vision": False,
        },
        "cloud:unknown": {
            "name": "cloud-vl-by-name", "alias": "cloudunknown", "provider": "anthropic",
            "provider_model_id": "cloud-unknown",
        },
        "cloud:vision": {
            "name": "cloud-vision", "alias": "cloudvision", "provider": "fireworks",
            "provider_model_id": "cloud-vision", "vision": True,
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "models.json"))
    assert r.returncode == 0, r.stderr
    models = json.loads((tmp_path / "models.json").read_text())["providers"]["ls99-models"]["models"]
    by_id = {m["id"]: m for m in models}
    assert by_id["cloud-text"]["input"] == ["text"]
    assert by_id["cloud-unknown"]["input"] == ["text"]
    assert by_id["cloud-vision"]["input"] == ["text", "image"]


def test_legacy_image_input_hints_are_ignored(tmp_path):
    # Older gateways exported pi.image_input for their removed image helpers.
    aliases = {
        "text-local": {
            "name": "text-local", "alias": "textlocal", "provider": "local",
            "omlx_id": "text-local", "vision": False,
            "pi": {"image_input": "gateway-assisted"},
        },
        "cloud:text": {
            "name": "cloud-text", "alias": "cloudtext", "provider": "fireworks",
            "provider_model_id": "cloud-text", "vision": False,
            "pi": {"image_input": "unknown"},
        },
        "vision-local": {
            "name": "vision-local", "alias": "visionlocal", "provider": "local",
            "omlx_id": "vision-local", "vision": True,
            "pi": {"image_input": "gateway-assisted"},
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run(
        "--aliases", str(p),
        "--models-out", str(tmp_path / "models.json"),
        "--cli-out", str(tmp_path / "launcher.json"),
    )
    assert r.returncode == 0, r.stderr
    models = json.loads((tmp_path / "models.json").read_text())["providers"]["ls99-models"]["models"]
    by_id = {model["id"]: model for model in models}
    assert by_id["text-local"]["input"] == ["text"]
    assert by_id["cloud-text"]["input"] == ["text"]
    assert by_id["vision-local"]["input"] == ["text", "image"]
    assert not any("assisted vision" in model["name"] for model in models)


def test_local_glm_gets_graded_reasoning(tmp_path):
    aliases = {
        "glm-5.2-4.5bit": {
            "name": "glm-5.2", "alias": "glm52mlx", "desc": "GLM 5.2",
            "provider": "local", "omlx_id": "glm-5.2-4.5bit",
            "thinking": "optional", "thinking_format": "glm-chat-template",
            "context": 1000000, "max_output_tokens": 128000,
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "models.json"))
    assert r.returncode == 0, r.stderr
    m = json.loads((tmp_path / "models.json").read_text())["providers"]["ls99-models"]["models"][0]
    assert m["compat"]["thinkingFormat"] == "chat-template"
    assert m["compat"]["chatTemplateKwargs"]["reasoning_effort"]["$var"] == "thinking.effort"
    assert m["thinkingLevelMap"]["xhigh"] == "max"
    assert m["thinkingLevelMap"]["max"] == "max"
    assert m["thinkingLevelMap"]["high"] == "high"


def test_capability_levels_constrain_generic_glm_openai_and_anthropic(tmp_path):
    aliases = {
        "cloud:generic": {
            "name": "generic-reasoner", "alias": "generic", "provider": "databricks",
            "provider_model_id": "generic-reasoner", "thinking": "optional",
            "thinking_levels": ["off", "low", "max"],
        },
        "glm-local": {
            "name": "glm-5.2", "alias": "glm", "provider": "local",
            "thinking": "always", "thinking_format": "glm-chat-template",
            "thinking_levels": ["high", "max"],
        },
        "cloud:gpt": {
            "name": "gpt-5.4", "alias": "gpt", "provider": "openai",
            "provider_model_id": "gpt-5.4", "thinking": "optional",
            "thinking_levels": ["off", "minimal", "high", "xhigh"],
        },
        "cloud:claude": {
            "name": "claude-opus-4.8", "alias": "claude", "provider": "anthropic",
            "provider_model_id": "claude-opus-4-8", "thinking": "optional",
            "thinking_levels": ["off", "low", "high", "max"],
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "models.json"))
    assert r.returncode == 0, r.stderr
    models = json.loads((tmp_path / "models.json").read_text())["providers"]["ls99-models"]["models"]
    by_id = {model["id"]: model for model in models}

    generic = by_id["generic-reasoner"]
    assert generic["thinkingLevelMap"] == {
        "off": "off", "minimal": None, "low": "low", "medium": None,
        "high": None, "xhigh": None, "max": "max",
    }
    assert list(generic["thinkingLevelMap"]) == [
        "off", "minimal", "low", "medium", "high", "xhigh", "max",
    ]
    assert generic["compat"]["supportsReasoningEffort"] is True
    assert "thinkingFormat" not in generic["compat"]

    glm = by_id["glm-local"]
    assert glm["thinkingLevelMap"] == {
        "off": None, "minimal": None, "low": None, "medium": None,
        "high": "high", "xhigh": None, "max": "max",
    }
    assert glm["reasoning"] is True
    assert glm["compat"] == {"supportsReasoningEffort": True}

    gpt = by_id["gpt-5.4"]
    assert gpt["thinkingLevelMap"] == {
        "off": "none", "minimal": "minimal", "low": None, "medium": None,
        "high": "high", "xhigh": "xhigh", "max": None,
    }

    claude = by_id["claude-opus-4-8"]
    assert claude["thinkingLevelMap"] == {
        "off": "off", "minimal": None, "low": "low", "medium": None,
        "high": "high", "xhigh": None, "max": "max",
    }
    assert claude["compat"]["forceAdaptiveThinking"] is True
    assert claude["compat"]["supportsEagerToolInputStreaming"] is False


def test_cloud_anthropic_uses_messages_api_and_root_baseurl(tmp_path):
    aliases = {
        "cloud:claude-opus-4-8": {
            "name": "claude-opus-4.8", "alias": "opus48", "desc": "Opus 4.8",
            "provider": "anthropic", "provider_model_id": "claude-opus-4-8",
            "thinking": "optional", "vision": True, "context": 1000000, "max_output_tokens": 128000,
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "models.json"))
    assert r.returncode == 0, r.stderr
    m = json.loads((tmp_path / "models.json").read_text())["providers"]["ls99-models"]["models"][0]
    assert m["id"] == "claude-opus-4-8"  # cloud id == provider_model_id
    assert m["api"] == "anthropic-messages"
    assert m["reasoning"] is True  # anthropic kind
    assert m["thinkingLevelMap"]["xhigh"] == "xhigh"
    assert m["thinkingLevelMap"]["max"] == "max"
    assert m["compat"]["forceAdaptiveThinking"] is True
    assert m["compat"]["supportsTemperature"] is False
    assert "sendSessionAffinityHeaders" not in m["compat"]
    assert m["baseUrl"] == "http://localhost:9111"  # root, not /v1 (avoid /v1/v1/messages)
    assert m["input"] == ["text", "image"]  # explicit vision=True


def test_gateway_proxied_anthropic_protocol_model(tmp_path):
    """A databricks-style pooled model with protocol: anthropic gets the
    anthropic-messages API, root baseUrl, eager-tool-streaming off, and pi
    hints (name override, reasoning: false) honored."""
    aliases = {
        "cloud:databricks-claude-fable-5": {
            "name": "claude-fable-5", "alias": "fable", "desc": "fable",
            "provider": "databricks-e2-west", "protocol": "anthropic",
            "provider_model_id": "databricks-claude-fable-5",
            "vision": True, "context": 1000000, "max_output_tokens": 128000,
            "pi": {"name": "Claude Fable 5 via Databricks"},
        },
        "cloud:databricks-claude-opus-4-8": {
            "name": "claude-opus-4.8", "alias": "opus48", "desc": "opus",
            "provider": "databricks", "protocol": "anthropic",
            "provider_model_id": "databricks-claude-opus-4-8",
            "thinking": "optional", "vision": True, "context": 1000000, "max_output_tokens": 128000,
            "pi": {"name": "pi-opus48", "reasoning": False},
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "models.json"))
    assert r.returncode == 0, r.stderr
    models = json.loads((tmp_path / "models.json").read_text())["providers"]["ls99-models"]["models"]
    by_id = {m["id"]: m for m in models}
    fable = by_id["databricks-claude-fable-5"]
    assert fable["api"] == "anthropic-messages"
    assert fable["baseUrl"] == "http://localhost:9111"
    assert fable["name"] == "Claude Fable 5 via Databricks"  # pi.name override
    assert fable["reasoning"] is True  # anthropic-shape default
    assert fable["thinkingLevelMap"] == {"off": None, "xhigh": "xhigh", "max": "max"}
    assert fable["compat"]["forceAdaptiveThinking"] is True
    assert fable["compat"]["supportsEagerToolInputStreaming"] is False
    assert "sendSessionAffinityHeaders" not in fable["compat"]
    opus = by_id["databricks-claude-opus-4-8"]
    assert opus["reasoning"] is False  # pi.reasoning: false wins
    assert opus["api"] == "anthropic-messages"


def test_gateway_proxied_openai_protocol_model(tmp_path):
    """OpenAI-protocol gateway models: openai-completions at provider /v1,
    generic reasoning from thinking, pi.id override for the model id, and
    pi.compat merged per-model."""
    aliases = {
        "cloud:databricks-gpt-5-5": {
            "name": "gpt-5.5", "alias": "gpt", "desc": "gpt",
            "provider": "databricks", "protocol": "openai",
            "provider_model_id": "databricks-gpt-5-5",
            "thinking": "optional", "context": 400000, "max_output_tokens": 128000,
            "pi": {
                "thinkingLevelMap": {"off": None, "max": "max"},
                "compat": {"supportsReasoningEffort": True},
            },
        },
        "cloud:databricks-gemini-3-1-pro": {
            "name": "gemini-3.1-pro", "alias": "gemini", "desc": "gemini",
            "provider": "databricks-e2", "protocol": "openai",
            "provider_model_id": "databricks-gemini-3-1-pro",
            "thinking": "optional", "vision": True, "context": 1000000, "max_output_tokens": 65536,
            "pi": {"id": "gemini-3.1-pro-preview"},
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "models.json"),
             "--cli-out", str(tmp_path / "launcher.json"))
    assert r.returncode == 0, r.stderr
    models = json.loads((tmp_path / "models.json").read_text())["providers"]["ls99-models"]["models"]
    by_id = {m["id"]: m for m in models}
    gpt = by_id["databricks-gpt-5-5"]
    assert gpt["api"] == "openai-completions"
    assert "baseUrl" not in gpt  # provider /v1 base
    assert gpt["reasoning"] is True  # generic gateway reasoning from thinking
    assert gpt["thinkingLevelMap"] == {"off": None, "max": "max"}
    assert gpt["compat"]["supportsReasoningEffort"] is True  # pi.compat merged
    gem = by_id["gemini-3.1-pro-preview"]  # pi.id override used as model id
    assert gem["reasoning"] is True
    # Launcher route uses the SAME overridden id.
    routes = json.loads((tmp_path / "launcher.json").read_text())["routes"]
    assert routes["gemini"]["model"] == "gemini-3.1-pro-preview"
    assert "fable" not in routes  # only defined aliases render


def test_cloud_gpt_uses_responses_api(tmp_path):
    aliases = {
        "cloud:gpt-5.4": {
            "name": "gpt-5.4", "alias": "gpt", "desc": "GPT-5.4",
            "provider": "openai", "provider_model_id": "gpt-5.4",
            "thinking": "optional", "context": 1000000, "max_output_tokens": 32768,
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "models.json"))
    assert r.returncode == 0, r.stderr
    m = json.loads((tmp_path / "models.json").read_text())["providers"]["ls99-models"]["models"][0]
    assert m["api"] == "openai-responses"
    assert m["reasoning"] is True
    assert "thinkingLevelMap" not in m  # Pi's generic levels; no per-model GPT map.
    assert "baseUrl" not in m  # openai-shaped uses provider /v1 base


def test_api_style_open_responses_renders_responses_api(tmp_path):
    """Gateway api_style: open_responses (e.g. gpt-6-astra) forces Pi onto
    the openai-responses protocol regardless of provider."""
    aliases = {
        "cloud:databricks-gpt-6-astra": {
            "name": "gpt-6-astra", "alias": "astra", "desc": "GPT-6 Astra",
            "provider": "databricks-e2", "provider_model_id": "databricks-gpt-6-astra",
            "api_style": "open_responses",
            "thinking": "always",
            "thinking_levels": ["minimal", "low", "medium", "high", "xhigh", "max"],
            "context": 1050000, "max_output_tokens": 128000, "pi": {"name": "GPT-6 Astra via Databricks"},
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "models.json"))
    assert r.returncode == 0, r.stderr
    m = json.loads((tmp_path / "models.json").read_text())["providers"]["ls99-models"]["models"][0]
    assert m["api"] == "openai-responses"
    assert m["name"] == "GPT-6 Astra via Databricks"
    assert m["reasoning"] is True
    # thinking_levels is authoritative: always-reasons model has no off level.
    assert m["thinkingLevelMap"]["off"] is None
    assert m["thinkingLevelMap"]["max"] == "max"
    assert "baseUrl" not in m  # responses client appends /responses to /v1 base


def test_cloud_fireworks_kimi_k3_keeps_native_deferred_tools_and_logical_id(tmp_path):
    aliases = {
        "cloud:kimi-k3": {
            "name": "kimi-k3", "alias": "kimi3", "desc": "Kimi K3",
            "provider": "fireworks",
            "provider_model_id": "accounts/fireworks/models/kimi-k3",
            "thinking": "always", "thinking_levels": ["max"],
            "context": 1000000, "max_output_tokens": 131072,
            "pi": {"id": "kimi-k3"},
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "models.json"))
    assert r.returncode == 0, r.stderr
    m = json.loads((tmp_path / "models.json").read_text())["providers"]["ls99-models"]["models"][0]
    assert m["id"] == "kimi-k3"
    assert m["api"] == "openai-completions"
    assert m["reasoning"] is True
    assert m["thinkingLevelMap"] == {
        "off": None,
        "minimal": None,
        "low": None,
        "medium": None,
        "high": None,
        "xhigh": None,
        "max": "max",
    }
    assert "thinkingFormat" not in m["compat"]
    assert m["compat"]["supportsReasoningEffort"] is True
    assert m["compat"]["requiresReasoningContentOnAssistantMessages"] is True
    assert m["compat"]["deferredToolsMode"] == "kimi"


def test_zai_exposes_model_specific_graded_efforts(tmp_path):
    aliases = {
        "cloud:glm-5.1": {
            "name": "glm-5.1", "alias": "glm51", "provider": "zai",
            "provider_model_id": "glm-5.1", "thinking": "optional",
        },
        "cloud:glm-5.2": {
            "name": "glm-5.2", "alias": "glm52", "provider": "zai",
            "provider_model_id": "glm-5.2", "thinking": "optional",
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "models.json"))
    assert r.returncode == 0, r.stderr
    models = json.loads((tmp_path / "models.json").read_text())["providers"]["ls99-models"]["models"]
    by_id = {model["id"]: model for model in models}
    assert "thinkingLevelMap" not in by_id["glm-5.1"]
    assert by_id["glm-5.1"]["compat"]["zaiToolStream"] is True
    assert "supportsReasoningEffort" not in by_id["glm-5.1"]["compat"]
    assert by_id["glm-5.2"]["thinkingLevelMap"] == {
        "minimal": None, "low": "high", "medium": "high", "high": "high", "max": "max",
    }
    assert by_id["glm-5.2"]["compat"]["supportsReasoningEffort"] is True


def test_zai_glm53_compatibility_route_preserves_legacy_launcher(tmp_path):
    thinking_map = {
        "off": "low",
        "minimal": "minimal",
        "low": "low",
        "medium": "medium",
        "high": "high",
        "xhigh": "xhigh",
        "max": "max",
    }
    aliases = {
        "cloud:glm-5.2": {
            "name": "glm-5.3-zai",
            "alias": "glm53zai",
            "provider": "zai_coding",
            "provider_model_id": "glm-5.2",
            "thinking": "always",
            "thinking_levels": ["minimal", "low", "medium", "high", "xhigh", "max"],
            "pi": {
                "id": "glm-5.3",
                "aliases": ["glm52zai"],
                "thinkingLevelMap": thinking_map,
            },
        },
    }
    p = _load_aliases(tmp_path, aliases)
    models_out = tmp_path / "models.json"
    cli_out = tmp_path / "launcher.json"
    r = _run(
        "--aliases", str(p),
        "--models-out", str(models_out),
        "--cli-out", str(cli_out),
    )
    assert r.returncode == 0, r.stderr
    models = json.loads(models_out.read_text())["providers"]["ls99-models"]["models"]
    assert len(models) == 1
    model = models[0]
    assert model["id"] == "glm-5.3"
    assert model["thinkingLevelMap"] == thinking_map
    assert model["compat"]["supportsReasoningEffort"] is True
    assert model["compat"]["zaiToolStream"] is True
    routes = json.loads(cli_out.read_text())["routes"]
    assert routes["glm53zai"]["model"] == "glm-5.3"
    assert routes["glm52zai"]["model"] == "glm-5.3"


def test_openrouter_deepseek_v4_matches_current_pi_effort_map(tmp_path):
    aliases = {
        "cloud:deepseek/deepseek-v4-flash": {
            "name": "deepseek-v4-flash", "alias": "dsv4", "provider": "openrouter",
            "provider_model_id": "deepseek/deepseek-v4-flash", "thinking": "optional",
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "models.json"))
    assert r.returncode == 0, r.stderr
    m = json.loads((tmp_path / "models.json").read_text())["providers"]["ls99-models"]["models"][0]
    assert m["thinkingLevelMap"] == {
        "minimal": None, "low": None, "medium": None,
        "high": "high", "xhigh": "xhigh", "max": None,
    }
    assert m["compat"]["requiresReasoningContentOnAssistantMessages"] is True


def test_cloud_gemini_openrouter_reasoning(tmp_path):
    aliases = {
        "cloud:google/gemini-3.1-pro-preview": {
            "name": "gemini-3.1-pro", "alias": "gemini", "desc": "Gemini",
            "provider": "openrouter", "provider_model_id": "google/gemini-3.1-pro-preview",
            "thinking": "optional", "thinking_format": "openrouter", "vision": True,
            "context": 1000000, "max_output_tokens": 65536,
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "models.json"))
    assert r.returncode == 0, r.stderr
    m = json.loads((tmp_path / "models.json").read_text())["providers"]["ls99-models"]["models"][0]
    assert m["api"] == "openai-completions"
    assert m["compat"]["thinkingFormat"] == "openrouter"
    assert m["reasoning"] is True


def test_supported_false_skipped(tmp_path):
    aliases = {
        "bad-mlx": {"name": "bad", "alias": "bad", "supported": False, "desc": "", "provider": "local"},
        "cloud:good-id": {
            "name": "good", "alias": "good", "provider": "openai",
            "provider_model_id": "good-id", "thinking": "optional",
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "models.json"))
    assert r.returncode == 0, r.stderr
    models = json.loads((tmp_path / "models.json").read_text())["providers"]["ls99-models"]["models"]
    assert [m["id"] for m in models] == ["good-id"]


def test_provider_name_override(tmp_path):
    aliases = {"cloud:x": {"name": "x", "alias": "x", "provider": "openai", "provider_model_id": "x", "thinking": "optional"}}
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"), "--provider-name", "my-prov")
    assert r.returncode == 0, r.stderr
    assert "my-prov" in json.loads((tmp_path / "m.json").read_text())["providers"]


# --- launcher rendering + id agreement --------------------------------------

def test_launcher_and_models_ids_agree(tmp_path):
    aliases = {
        "qwen3.6-27b-mlx": {
            "name": "qwen3.6-27b", "alias": "qwen36mlx", "desc": "local qwen",
            "provider": "local", "thinking": "optional", "thinking_format": "qwen-chat-template",
        },
        "cloud:claude-opus-4-8": {
            "name": "claude-opus-4.8", "alias": "opus48", "provider": "anthropic",
            "provider_model_id": "claude-opus-4-8", "thinking": "optional",
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"),
             "--cli-out", str(tmp_path / "launcher.json"), "--pi-agent-dir", "/tmp/.pi-omlx/agent")
    assert r.returncode == 0, r.stderr
    models = json.loads((tmp_path / "m.json").read_text())["providers"]["ls99-models"]["models"]
    routes = json.loads((tmp_path / "launcher.json").read_text())["routes"]
    assert {m["id"] for m in models} == {route["model"] for route in routes.values()}
    assert routes["qwen36mlx"]["provider"] == "ls99-models"
    assert routes["opus48"]["provider"] == "ls99-models"
    expected_agent_dir = str(Path("/tmp/.pi-omlx/agent").resolve())
    assert routes["qwen36mlx"]["profile"] == expected_agent_dir


def test_direct_launchers_flag_adds_native_routes(tmp_path):
    aliases = {"cloud:x": {"name": "x", "alias": "x", "provider": "openai", "provider_model_id": "x", "thinking": "optional"}}
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--cli-out", str(tmp_path / "launcher.json"), "--ls99-extras")
    assert r.returncode == 0, r.stderr
    routes = json.loads((tmp_path / "launcher.json").read_text())["routes"]
    assert "openai" in routes and routes["openai"]["profile"] is None
    assert "anthropic" in routes and routes["anthropic"]["profile"] is None


def test_models_only_output(tmp_path):
    aliases = {"cloud:x": {"name": "x", "alias": "x", "provider": "openai", "provider_model_id": "x", "thinking": "optional"}}
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"))
    assert r.returncode == 0, r.stderr


def test_cloud_missing_provider_model_id_skipped_in_both(tmp_path):
    # A cloud entry with no provider_model_id must be skipped in BOTH models.json
    # and launcher.json — the id-agreement edge case.
    aliases = {
        "cloud:no-pm": {"name": "np", "alias": "np", "provider": "openai", "thinking": "optional"},  # no provider_model_id
        "cloud:good": {"name": "g", "alias": "g", "provider": "openai", "provider_model_id": "good-id", "thinking": "optional"},
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"), "--cli-out", str(tmp_path / "launcher.json"))
    assert r.returncode == 0, r.stderr
    models = json.loads((tmp_path / "m.json").read_text())["providers"]["ls99-models"]["models"]
    ids = {m["id"] for m in models}
    assert "good-id" in ids
    assert "cloud:no-pm" not in ids  # skipped
    routes = json.loads((tmp_path / "launcher.json").read_text())["routes"]
    assert "g" in routes and "np" not in routes


def test_duplicate_provider_model_id_deduped_in_both(tmp_path):
    aliases = {
        "cloud:a": {"name": "a", "alias": "a", "provider": "openai", "provider_model_id": "dup-id", "thinking": "optional"},
        "cloud:b": {"name": "b", "alias": "b", "provider": "openai", "provider_model_id": "dup-id", "thinking": "optional"},
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"), "--cli-out", str(tmp_path / "launcher.json"))
    assert r.returncode == 0, r.stderr
    models = json.loads((tmp_path / "m.json").read_text())["providers"]["ls99-models"]["models"]
    assert len([m for m in models if m["id"] == "dup-id"]) == 1
    routes = json.loads((tmp_path / "launcher.json").read_text())["routes"]
    assert ("a" in routes) != ("b" in routes)


def test_gguf_provider_skipped_in_both(tmp_path):
    aliases = {
        "cloud:gg": {"name": "gg", "alias": "gg", "provider": "gguf", "provider_model_id": "gg-id", "thinking": "optional"},
        "cloud:ok": {"name": "ok", "alias": "ok", "provider": "openai", "provider_model_id": "ok-id", "thinking": "optional"},
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"), "--cli-out", str(tmp_path / "launcher.json"))
    assert r.returncode == 0, r.stderr
    models = json.loads((tmp_path / "m.json").read_text())["providers"]["ls99-models"]["models"]
    assert {m["id"] for m in models} == {"ok-id"}
    routes = json.loads((tmp_path / "launcher.json").read_text())["routes"]
    assert "ok" in routes and "gg" not in routes


def test_enable_thinking_false_disables_reasoning(tmp_path):
    aliases = {
        "qwen-mlx": {
            "name": "qwen", "alias": "qwen", "provider": "local",
            "thinking": "always", "thinking_format": "qwen-chat-template",
            "enable_thinking": False,  # short-circuits reasoning to off
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"))
    assert r.returncode == 0, r.stderr
    m = json.loads((tmp_path / "m.json").read_text())["providers"]["ls99-models"]["models"][0]
    assert m["reasoning"] is False
    assert "compat" not in m  # no thinkingFormat


def test_empty_capability_levels_disable_local_qwen_status_fallback(tmp_path):
    aliases = {
        "qwen3.5-VL-9b-8bit-10gb": {
            "name": "qwen3.5-9b", "alias": "qwen35tinyvl", "provider": "local",
            "omlx_id": "qwen3.5-VL-9b-8bit-10gb", "thinking_levels": [],
        },
    }
    status = tmp_path / "status.json"
    status.write_text(json.dumps({"models": [{
        "id": "qwen3.5-VL-9b-8bit-10gb", "thinking_default": True,
    }]}))
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"),
             "--omlx-status", str(status))
    assert r.returncode == 0, r.stderr
    m = json.loads((tmp_path / "m.json").read_text())["providers"]["ls99-models"]["models"][0]
    assert m["reasoning"] is False
    assert "thinkingLevelMap" not in m
    assert "compat" not in m


def test_pi_thinking_level_map_overrides_gateway_capabilities(tmp_path):
    aliases = {
        "cloud:override": {
            "name": "override", "alias": "override", "provider": "databricks",
            "provider_model_id": "override", "thinking": "always",
            "thinking_levels": ["max"],
            "pi": {"thinkingLevelMap": {"off": None, "high": "machine-high"}},
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"))
    assert r.returncode == 0, r.stderr
    m = json.loads((tmp_path / "m.json").read_text())["providers"]["ls99-models"]["models"][0]
    assert m["thinkingLevelMap"] == {"off": None, "high": "machine-high"}


def test_legacy_catalog_without_capability_levels_keeps_generated_map(tmp_path):
    aliases = {
        "legacy-glm": {
            "name": "glm-5.2", "alias": "legacy", "provider": "local",
            "thinking": "optional", "thinking_format": "glm-chat-template",
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"))
    assert r.returncode == 0, r.stderr
    m = json.loads((tmp_path / "m.json").read_text())["providers"]["ls99-models"]["models"][0]
    assert m["thinkingLevelMap"]["xhigh"] == "max"
    assert m["thinkingLevelMap"]["max"] == "max"
    assert m["compat"]["thinkingFormat"] == "chat-template"


def test_provider_compat_not_shared_between_providers(tmp_path):
    # _DEFAULT_PROVIDER_COMPAT is copied per-provider; mutation must not leak.
    aliases = {"cloud:x": {"name": "x", "alias": "x", "provider": "openai", "provider_model_id": "x", "thinking": "optional"}}
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"))
    assert r.returncode == 0, r.stderr
    prov = json.loads((tmp_path / "m.json").read_text())["providers"]["ls99-models"]
    assert prov["compat"]["maxTokensField"] == "max_tokens"
    assert "sendSessionAffinityHeaders" not in prov["compat"]


@pytest.mark.parametrize("alias", ["bad alias", "bad*glob", "bad'quote", "bad\nline", "long"])
def test_launcher_aliases_reject_unsafe_or_reserved_names(tmp_path, alias):
    aliases = {
        "cloud:x": {
            "name": "x", "alias": alias, "provider": "anthropic",
            "provider_model_id": "claude-x",
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--cli-out", str(tmp_path / "launcher.json"))
    assert r.returncode != 0
    assert "Pi launcher alias" in r.stderr


def test_gateway_anthropic_alias_allowed_without_direct_shortcut_and_conflicts_when_enabled(tmp_path):
    p = _load_aliases(tmp_path, {"cloud:x": {"alias": "anthropic", "provider": "anthropic",
                                              "provider_model_id": "claude-x"}})
    out = tmp_path / "launcher.json"
    assert _run("--aliases", str(p), "--cli-out", str(out), "--no-direct-launchers").returncode == 0
    assert json.loads(out.read_text())["routes"]["anthropic"]["gateway"] is True
    result = _run("--aliases", str(p), "--cli-out", str(out), "--direct-launchers")
    assert result.returncode != 0 and "conflicts" in result.stderr


def test_launcher_aliases_reject_unsafe_pi_compat_aliases(tmp_path):
    aliases = {
        "cloud:x": {
            "name": "x",
            "alias": "safe",
            "provider": "openai",
            "provider_model_id": "x",
            "pi": {"aliases": ["bad alias"]},
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--cli-out", str(tmp_path / "launcher.json"))
    assert r.returncode != 0
    assert "invalid Pi launcher alias" in r.stderr


def test_skipped_entries_do_not_validate_or_reserve_launcher_aliases(tmp_path):
    aliases = {
        "cloud:skipped-gguf": {
            "name": "skip", "alias": "bad alias", "provider": "gguf",
            "provider_model_id": "skip",
        },
        "cloud:skipped-missing-id": {
            "name": "skip", "alias": "same", "provider": "openai",
        },
        "cloud:valid": {
            "name": "valid", "alias": "same", "provider": "openai",
            "provider_model_id": "valid",
        },
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--cli-out", str(tmp_path / "launcher.json"))
    assert r.returncode == 0, r.stderr
    routes = json.loads((tmp_path / "launcher.json").read_text())["routes"]
    assert "same" in routes and "bad alias" not in routes


def test_duplicate_launcher_aliases_are_rejected(tmp_path):
    aliases = {
        "cloud:a": {"name": "a", "alias": "same", "provider": "anthropic", "provider_model_id": "a"},
        "cloud:b": {"name": "b", "alias": "same", "provider": "openai", "provider_model_id": "b"},
    }
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--cli-out", str(tmp_path / "launcher.json"))
    assert r.returncode != 0
    assert "duplicate Pi launcher alias 'same'" in r.stderr


def test_no_ls99_extras_omits_default_openai(tmp_path):
    aliases = {"cloud:x": {"name": "x", "alias": "x", "provider": "openai", "provider_model_id": "x", "thinking": "optional"}}
    p = _load_aliases(tmp_path, aliases)
    r = _run("--aliases", str(p), "--cli-out", str(tmp_path / "launcher.json"))
    assert r.returncode == 0, r.stderr
    routes = json.loads((tmp_path / "launcher.json").read_text())["routes"]
    assert "openai" not in routes and "anthropic" not in routes


# --- IO / drift / edge cases -------------------------------------------------

def test_check_drift_detection(tmp_path):
    aliases = {"cloud:x": {"name": "x", "alias": "x", "provider": "openai", "provider_model_id": "x", "thinking": "optional"}}
    p = _load_aliases(tmp_path, aliases)
    mp = tmp_path / "m.json"
    r = _run("--aliases", str(p), "--models-out", str(mp))
    assert r.returncode == 0
    r = _run("--aliases", str(p), "--models-out", str(mp), "--check")
    assert r.returncode == 0, r.stderr
    assert "in sync" in r.stdout
    mp.write_text("{}")
    r = _run("--aliases", str(p), "--models-out", str(mp), "--check")
    assert r.returncode == 1
    assert "DRIFT" in r.stderr or "DRIFT" in r.stdout


def test_symlink_safe_write(tmp_path):
    aliases = {"cloud:x": {"name": "x", "alias": "x", "provider": "openai", "provider_model_id": "x", "thinking": "optional"}}
    p = _load_aliases(tmp_path, aliases)
    target = tmp_path / "real-models.json"
    target.write_text("{}")
    link = tmp_path / "link-models.json"
    link.symlink_to(target)
    r = _run("--aliases", str(p), "--models-out", str(link))
    assert r.returncode == 0, r.stderr
    assert link.is_symlink()
    assert "ls99-models" in json.loads(target.read_text())["providers"]


def test_models_out_replaces_only_the_generated_provider(tmp_path):
    aliases = {"cloud:x": {"name": "x", "alias": "x", "provider": "openai", "provider_model_id": "x", "thinking": "optional"}}
    p = _load_aliases(tmp_path, aliases)
    mp = tmp_path / "m.json"
    owner = {"models": [{"id": "gpt-6-astra"}], "modelOverrides": {"gpt-6-astra": {"contextWindow": 872000}}}
    mp.write_text(json.dumps({"owner-setting": True, "providers": {
        "openai-codex": owner,
        "ls99-models": {"apiKey": "stale", "models": [], "modelOverrides": {"x": {"contextWindow": 1000}}},
    }}))
    r = _run("--aliases", str(p), "--models-out", str(mp))
    assert r.returncode == 0, r.stderr
    data = json.loads(mp.read_text())
    assert data["owner-setting"] is True
    assert data["providers"]["openai-codex"] == owner
    generated = data["providers"]["ls99-models"]
    assert generated["apiKey"] == "cloud"
    assert [m["id"] for m in generated["models"]] == ["x"]
    assert generated["modelOverrides"] == {"x": {"contextWindow": 1000}}
    r = _run("--aliases", str(p), "--models-out", str(mp), "--check")
    assert r.returncode == 0, r.stderr


def test_renamed_provider_replaces_the_old_label_across_loopback_spellings(tmp_path):
    p = _load_aliases(tmp_path, {"cloud:x": {"name": "x", "alias": "x", "provider": "openai", "provider_model_id": "x"}})
    mp = tmp_path / "m.json"
    assert _run("--aliases", str(p), "--models-out", str(mp), "--gateway-url", "http://localhost:9111").returncode == 0
    r = subprocess.run([sys.executable, str(MODULE), "--aliases", str(p), "--models-out", str(mp),
                        "--provider-name", "model-gateway", "--gateway-url", "http://127.0.0.1:9111"],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert list(json.loads(mp.read_text())["providers"]) == ["model-gateway"]


def test_unparseable_models_out_is_not_replaced(tmp_path):
    p = _load_aliases(tmp_path, {"cloud:x": {"name": "x", "alias": "x", "provider": "openai", "provider_model_id": "x", "thinking": "optional"}})
    mp = tmp_path / "m.json"
    mp.write_text("{not json")
    r = _run("--aliases", str(p), "--models-out", str(mp))
    assert r.returncode != 0
    assert "cannot merge" in r.stderr
    assert mp.read_text() == "{not json"


def test_empty_catalog_refused(tmp_path):
    p = _load_aliases(tmp_path, {})
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"))
    assert r.returncode != 0
    assert "empty catalog" in r.stderr


def test_no_output_targets_errors(tmp_path):
    p = _load_aliases(tmp_path, {"cloud:x": {"name": "x", "alias": "x", "provider": "openai", "provider_model_id": "x", "thinking": "optional"}})
    r = _run("--aliases", str(p))
    assert r.returncode != 0
    assert "nothing to do" in r.stderr


def test_installer_defaults_to_pi_owned_paths():
    installer = (SHARED_ROOT / "bin" / "pi-shared-install").read_text()
    assert "$HOME/.pi/model-aliases.json" in installer
    assert "$HOME/.pi/launcher.json" in installer
    assert "model-gateway-runtime" not in installer


def test_installer_replaces_existing_registration_for_same_package(tmp_path):
    home = tmp_path / "home"
    agent = home / ".pi" / "agent"
    agent.mkdir(parents=True)
    previous = tmp_path / "previous-pi-shared"
    previous.mkdir()
    (previous / "package.json").write_text('{"name":"pi-shared"}\n')
    unrelated = tmp_path / "unrelated"
    unrelated.mkdir()
    (unrelated / "package.json").write_text('{"name":"unrelated"}\n')
    settings = agent / "settings.json"
    settings.write_text(json.dumps({"packages": [
        {"source": os.path.relpath(previous, agent), "enabled": True},
        os.path.relpath(unrelated, agent),
    ]}))
    env = dict(os.environ)
    env.update({
        "HOME": str(home),
        "PI_SHARED_BIN_DIR": str(home / ".local" / "bin"),
        "PI_SHARED_AGENT_DIR": str(agent),
    })
    result = subprocess.run(
        [str(SHARED_ROOT / "bin" / "pi-shared-install"), "--no-deps", "--no-catalog"],
        capture_output=True, text=True, env=env,
    )
    assert result.returncode == 0, result.stderr
    packages = json.loads(settings.read_text())["packages"]
    assert len(packages) == 2
    assert packages[0]["enabled"] is True
    assert packages[0]["source"] == str(SHARED_ROOT.resolve())
    assert (agent / packages[1]).resolve() == unrelated.resolve()


def test_installer_registers_absolute_source_that_survives_profile_copy(tmp_path):
    # Omnigent copies ~/.pi/agent/settings.json into a per-session agent dir;
    # a relative package source would then resolve against the wrong directory.
    home = tmp_path / "home"
    agent = home / ".pi" / "agent"
    agent.mkdir(parents=True)
    settings = agent / "settings.json"
    settings.write_text(json.dumps({"packages": [os.path.relpath(SHARED_ROOT, agent)]}))
    session = home / ".omnigent" / "pi-native" / "abc123" / "pi-agent"
    env = {**os.environ, "HOME": str(home), "PI_SHARED_BIN_DIR": str(home / ".local" / "bin"),
           "PI_SHARED_AGENT_DIR": str(agent), "PI_CODING_AGENT_DIR": str(session)}
    result = subprocess.run([str(SHARED_ROOT / "bin" / "pi-shared-install"), "--no-deps", "--no-catalog"],
                            capture_output=True, text=True, env=env)
    assert result.returncode == 0, result.stderr
    assert json.loads(settings.read_text())["packages"] == [str(SHARED_ROOT.resolve())]
    assert "Omnigent per-session profile" in result.stderr
    assert "Start a new Omnigent Pi session" in result.stderr


@pytest.mark.parametrize("active,warned", [("other", True), ("agent", False), (None, False)])
def test_installer_warns_when_active_profile_is_not_configured(tmp_path, active, warned):
    home = tmp_path / "home"
    agent = home / ".pi" / "agent"
    agent.mkdir(parents=True)
    env = {k: v for k, v in os.environ.items() if k != "PI_CODING_AGENT_DIR"}
    env.update({"HOME": str(home), "PI_SHARED_BIN_DIR": str(home / ".local" / "bin"), "PI_SHARED_AGENT_DIR": str(agent)})
    if active:
        env["PI_CODING_AGENT_DIR"] = str(agent if active == "agent" else tmp_path / "other")
    result = subprocess.run([str(SHARED_ROOT / "bin" / "pi-shared-install"), "--no-deps", "--no-catalog"],
                            capture_output=True, text=True, env=env)
    assert result.returncode == 0, result.stderr
    assert ("is not the profile being configured" in result.stderr) is warned


def _install_settings_fixture(tmp_path, settings, version="0.99.1"):
    home = tmp_path / "codemode-home"
    agent = home / ".pi/agent"
    agent.mkdir(parents=True, exist_ok=True)
    target = agent / "settings.json"
    if settings is not None:
        target.write_text(json.dumps(settings))
    executable = tmp_path / "version-pi"
    executable.write_text("#!/bin/sh\n[ \"$1\" = --version ] || exit 2\nprintf '%s\\n' " + shlex.quote(version) + "\n")
    executable.chmod(0o700)
    env = {**os.environ, "HOME": str(home), "PI_SHARED_AGENT_DIR": str(agent),
           "PI_SHARED_BIN_DIR": str(home / "bin"), "PI_UPSTREAM_BIN": str(executable)}
    result = subprocess.run([str(SHARED_ROOT / "bin/pi-shared-install"), "--no-deps", "--no-catalog"],
                            env=env, capture_output=True, text=True, timeout=20)
    return result, target


@pytest.mark.parametrize("tools,expected", [
    (None, ["+codemode"]), ([], ["+codemode"]),
    (["codemode"], ["codemode"]), (["+codemode"], ["+codemode"]), (["-codemode"], ["-codemode"]),
    (["read", "codemode", "bash"], ["read", "codemode", "bash"]),
    (["read", "bash"], ["read", "bash", "+codemode"]),
])
def test_wire_settings_codemode_merge_and_idempotency(tmp_path, tools, expected):
    original = {"preserved": True, **({} if tools is None else {"defaultTools": tools})}
    result, target = _install_settings_fixture(tmp_path, original)
    assert result.returncode == 0, result.stderr
    assert "codemode default" in result.stdout
    before = target.read_bytes()
    actual = json.loads(before)
    assert actual["defaultTools"] == expected and actual["preserved"] is True
    result, _ = _install_settings_fixture(tmp_path, None)
    assert result.returncode == 0, result.stderr
    assert target.read_bytes() == before


@pytest.mark.parametrize("version", ["0.87.1", "0.98.0", "unknown"])
def test_wire_settings_skips_codemode_for_old_unknown_runtime(tmp_path, version):
    result, target = _install_settings_fixture(tmp_path, {"defaultTools": ["read"]}, version)
    assert result.returncode == 0, result.stderr
    assert json.loads(target.read_text())["defaultTools"] == ["read"]


@pytest.mark.parametrize("value", [None, "codemode", {}, False, 42])
def test_wire_settings_rejects_nonlist_default_tools(tmp_path, value):
    original = {"defaultTools": value}
    result, target = _install_settings_fixture(tmp_path, original)
    assert result.returncode != 0 and "defaultTools" in result.stderr
    assert json.loads(target.read_text()) == original


@pytest.mark.parametrize("mode", [0o600, 0o640, 0o644])
def test_wire_settings_preserves_permissions_and_does_not_clobber_a_fixed_temp_file(tmp_path, mode):
    result, target = _install_settings_fixture(tmp_path, {"defaultTools": ["-codemode"]})
    assert result.returncode == 0, result.stderr
    target.chmod(mode)
    stale = target.with_suffix(".json.tmp")
    stale.write_text("unrelated preserved sentinel")
    result, target = _install_settings_fixture(tmp_path, None)
    assert result.returncode == 0, result.stderr
    assert target.stat().st_mode & 0o777 == mode
    assert stale.read_text() == "unrelated preserved sentinel"
    assert not list(target.parent.glob(".settings-*.tmp"))


@pytest.mark.parametrize("settings,expected", [
    (None, "regular"), ({}, "regular"), ({"tuiMode": "fullscreen"}, "fullscreen"), ({"tuiMode": "regular"}, "regular"),
])
def test_wire_settings_defaults_to_regular_tui_and_keeps_explicit_mode(tmp_path, settings, expected):
    result, target = _install_settings_fixture(tmp_path, settings)
    assert result.returncode == 0, result.stderr
    assert json.loads(target.read_text())["tuiMode"] == expected


def test_wire_settings_new_profile_is_private(tmp_path):
    result, target = _install_settings_fixture(tmp_path, None)
    assert result.returncode == 0, result.stderr
    assert target.stat().st_mode & 0o777 == 0o600


def test_installer_renders_from_default_pi_alias_catalog(tmp_path):
    home = tmp_path / "home"
    aliases = home / ".pi" / "model-aliases.json"
    aliases.parent.mkdir(parents=True)
    aliases.write_text(json.dumps({
        "cloud:x": {
            "name": "x",
            "alias": "x",
            "provider": "openai",
            "provider_model_id": "x",
        }
    }))
    env = dict(os.environ)
    env.update({
        "HOME": str(home),
        "PI_SHARED_BIN_DIR": str(home / ".local" / "bin"),
        "PI_SHARED_AGENT_DIR": str(home / ".pi" / "agent"),
    })
    r = subprocess.run(
        [str(SHARED_ROOT / "bin" / "pi-shared-install"), "--no-deps", "--no-agy"],
        capture_output=True,
        text=True,
        env=env,
    )
    assert r.returncode == 0, r.stderr
    assert (home / ".pi" / "agent" / "models.json").is_file()
    assert (home / ".pi" / "launcher.json").is_file()
    assert not (home / ".pi-omlx").exists()


def test_real_alias_file_renders(tmp_path):
    """Smoke test against the live ls99 alias file if present."""
    af = Path.home() / ".pi" / "model-aliases.json"
    if not af.exists():
        pytest.skip("no live alias file")
    r = _run("--aliases", str(af), "--models-out", str(tmp_path / "m.json"),
             "--cli-out", str(tmp_path / "launcher.json"),
             "--direct-launchers", "--omlx-status-url", "http://localhost:9110/v1/models/status")
    assert r.returncode == 0, r.stderr
    models = json.loads((tmp_path / "m.json").read_text())["providers"]["ls99-models"]["models"]
    assert len(models) >= 30
    routes = json.loads((tmp_path / "launcher.json").read_text())["routes"]
    route_models = {route["model"] for route in routes.values() if route["gateway"]}
    for m in models:
        assert m["id"] in route_models, f"launcher missing model id {m['id']!r}"


# --- local gateway discovery (endpoint.json) ---------------------------------


def _write_endpoint(home: Path, doc: dict, mode: int = 0o600) -> Path:
    path = home / "Library" / "Application Support" / "model-gateway" / "endpoint.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(doc))
    path.chmod(mode)
    return path


_ENDPOINT = {"version": 1, "service": "model-gateway", "base_url": "http://127.0.0.1:19111/v1",
             "model_aliases": "/srv/gw/model-aliases.json"}


def test_gateway_url_defaults_to_discovered_endpoint(tmp_path):
    _write_endpoint(Path(os.environ["HOME"]), _ENDPOINT)
    p = _load_aliases(tmp_path, {"cloud:x": {"name": "x", "alias": "x", "provider": "openai", "provider_model_id": "x"}})
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"))
    assert r.returncode == 0, r.stderr
    provider = next(iter(json.loads((tmp_path / "m.json").read_text())["providers"].values()))
    assert provider["baseUrl"] == "http://127.0.0.1:19111/v1"


def _discovered_runtime_key(tmp_path, mode=0o600, consumer="pi-runtime"):
    key = Path(os.environ["HOME"]) / "pi-runtime.key"
    key.write_text("consumer-test-token\n")
    key.chmod(mode)
    _write_endpoint(Path(os.environ["HOME"]), {**_ENDPOINT, "consumers": {consumer: {"key_file": str(key)}}})
    return _load_aliases(tmp_path, {"cloud:x": {"name": "x", "alias": "x", "provider": "openai", "provider_model_id": "x"}})


def test_gateway_key_defaults_to_the_discovered_consumer_key_reference(tmp_path):
    p = _discovered_runtime_key(tmp_path)
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"), "--cli-out", str(tmp_path / "launcher.json"))
    assert r.returncode == 0, r.stderr
    assert "WARNING" not in r.stderr
    api_key = json.loads((tmp_path / "m.json").read_text())["providers"]["ls99-models"]["apiKey"]
    resolved = subprocess.run(["sh", "-c", api_key[1:]], capture_output=True, text=True)
    assert api_key.startswith("!") and resolved.stdout.strip() == "consumer-test-token"
    for name in ("m.json", "launcher.json"):
        assert "consumer-test-token" not in (tmp_path / name).read_text()
    gen_args = json.loads((tmp_path / "launcher.json").read_text())["generation"]["args"]
    assert gen_args[gen_args.index("--gateway-api-key") + 1] == api_key
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"), "--gateway-api-key", "explicit")
    assert json.loads((tmp_path / "m.json").read_text())["providers"]["ls99-models"]["apiKey"] == "explicit"


@pytest.mark.parametrize("case", ["other-endpoint", "ambiguous-url", "unusable-key", "no-consumer"])
def test_gateway_key_never_leaves_its_endpoint_and_legacy_fallback_warns(tmp_path, case):
    p = _discovered_runtime_key(tmp_path, 0o644 if case == "unusable-key" else 0o600,
                                "ha-runtime" if case == "no-consumer" else "pi-runtime")
    # urllib reads the second URL as the discovered loopback host; Pi's parser reads other.example.
    extra = {"other-endpoint": ["--gateway-url", "https://gateway.example"],
             "ambiguous-url": ["--gateway-url", "http://other.example\\@127.0.0.1:19111"]}.get(case, [])
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"), *extra)
    assert r.returncode == 0, r.stderr
    assert json.loads((tmp_path / "m.json").read_text())["providers"]["ls99-models"]["apiKey"] == "cloud"
    assert "WARNING: gateway routes use the legacy shared key" in r.stderr
    assert "WARNING" not in _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"), *extra, "--quiet").stderr


def test_explicit_gateway_url_beats_discovery(tmp_path):
    _write_endpoint(Path(os.environ["HOME"]), _ENDPOINT)
    p = _load_aliases(tmp_path, {"cloud:x": {"name": "x", "alias": "x", "provider": "openai", "provider_model_id": "x"}})
    r = _run("--aliases", str(p), "--models-out", str(tmp_path / "m.json"), "--gateway-url", "http://localhost:9111")
    assert r.returncode == 0, r.stderr
    provider = next(iter(json.loads((tmp_path / "m.json").read_text())["providers"].values()))
    assert provider["baseUrl"] == "http://localhost:9111/v1"


@pytest.mark.parametrize("case", ["missing", "group-writable", "symlink", "wrong-service", "bad-url", "not-json", "disabled"])
def test_untrusted_or_invalid_discovery_falls_back(tmp_path, monkeypatch, case):
    sys.path.insert(0, str(SHARED_ROOT / "lib"))
    import pi_catalog

    home = Path(os.environ["HOME"])
    doc = dict(_ENDPOINT)
    if case == "wrong-service":
        doc["service"] = "other"
    if case == "bad-url":
        doc["base_url"] = "http://evil.example/v1?x=1"
    if case != "missing":
        path = _write_endpoint(home, doc, 0o620 if case == "group-writable" else 0o600)
        if case == "not-json":
            path.write_text("{")
        if case == "symlink":
            real = tmp_path / "real.json"
            real.write_text(json.dumps(doc))
            real.chmod(0o600)
            path.unlink()
            path.symlink_to(real)
    if case == "disabled":
        monkeypatch.setenv("MODEL_GATEWAY_ENDPOINT_FILE", "")
    assert pi_catalog.default_gateway_url() == "http://localhost:9111"
    if case != "bad-url":
        assert pi_catalog.default_aliases_path() is None


def test_discovery_honors_endpoint_override(tmp_path, monkeypatch):
    sys.path.insert(0, str(SHARED_ROOT / "lib"))
    import pi_catalog

    target = tmp_path / "custom-endpoint.json"
    target.write_text(json.dumps(_ENDPOINT))
    target.chmod(0o600)
    monkeypatch.setenv("MODEL_GATEWAY_ENDPOINT_FILE", str(target))
    assert pi_catalog.default_gateway_url() == "http://127.0.0.1:19111"
    assert pi_catalog.default_aliases_path() == "/srv/gw/model-aliases.json"


@pytest.mark.parametrize(("key", "meta", "expected"), [
    ("cloud:claude-opus-5", {"provider": "anthropic", "provider_model_id": "claude-opus-5"}, True),
    ("cloud:x", {"provider": "anthropic", "provider_model_id": "any-id"}, True),
    ("cloud:x", {"provider": "openrouter", "provider_model_id": "anthropic/claude-y"}, True),
    ("cloud:x", {"provider": "bedrock", "provider_model_id": "us.anthropic.claude-sonnet-4-6"}, True),
    ("cloud:x", {"provider": "vertex", "provider_model_id": "claude-opus-4@2025"}, True),
    ("cloud:x", {"provider": "gw", "provider_model_id": "opus", "pi": {"id": "claude-opus"}}, True),
    ("cloud:x", {"provider": "gw", "provider_model_id": "opus", "name": "Claude Opus"}, True),
    ("cloud:x", {"provider": "gw", "provider_model_id": "opus", "pi": {"name": "claude-opus"}}, True),
    ("qwen3-8b-claude-distill", {"name": "Qwen3-8B-Claude-Distill"}, False),
    ("cloud:gpt-5.4", {"provider": "openai", "provider_model_id": "gpt-5.4", "name": "gpt-5.4"}, False),
])
def test_is_claude_matches_anthropic_hosted_and_claude_family(key, meta, expected):
    sys.path.insert(0, str(SHARED_ROOT / "lib"))
    import pi_catalog

    assert pi_catalog._is_claude(key, meta) is expected
