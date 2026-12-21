import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// The runner resolves ~/.pi/agent when it loads, so isolate HOME first.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subscription-routing-"));
process.env.HOME = home;
process.env.PI_CODING_AGENT_DIR = path.join(home, "empty-profile");
const { resolveSubagentModel, schedulerResourceKey, subagentEnv } = await import("../extensions/_shared/pi-agent-runner.ts");
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

function profile(name: string, auth: Record<string, unknown>): string {
	const dir = path.join(home, name);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify(auth));
	return fs.realpathSync(dir);
}

const signedIn = profile("sign-in-with-chatgpt", { openai: { type: "oauth" }, "openai-codex": { type: "oauth" } });
const legacy = profile("legacy-codex", { "openai-codex": { type: "oauth" } });
const apiKey = profile("api-key", { openai: { type: "api_key", key: "test-only" } });

test("GPT subagents use Sign in with ChatGPT on the openai provider", () => {
	assert.deepEqual(resolveSubagentModel("gpt-6-sol", signedIn), { agentDir: signedIn, model: "openai/gpt-6-sol" });
	assert.deepEqual(resolveSubagentModel("gpt-6-sol:high", signedIn), {
		agentDir: signedIn,
		model: "openai/gpt-6-sol:high",
	});
	assert.deepEqual(resolveSubagentModel("openai/gpt-6-astra", signedIn), { agentDir: signedIn, model: "openai/gpt-6-astra" });
});

test("retired routes are rejected, never remapped to a different provider", () => {
	for (const dir of [signedIn, legacy, apiKey]) {
		assert.throws(() => resolveSubagentModel("openai-codex/gpt-6-sol:high", dir), /\/login openai\b/);
	}
});

test("retired-only auth cannot fall back to ambient or stored OpenAI API keys", () => {
	const both = profile("stale-and-key", { openai: { type: "api_key" }, "openai-codex": { type: "oauth" } });
	for (const dir of [legacy, both]) {
		for (const model of ["gpt-6-sol:high", "chatgpt-test", "o3", "openai/gpt-6-sol"]) {
			assert.throws(() => resolveSubagentModel(model, dir), /Sign in with ChatGPT/);
		}
	}
});

test("without any ChatGPT login, GPT subagents run as requested", () => {
	assert.deepEqual(resolveSubagentModel("openai/gpt-6-sol", apiKey), { agentDir: apiKey, model: "openai/gpt-6-sol" });
	assert.deepEqual(resolveSubagentModel("gpt-6-sol:high", undefined), { agentDir: undefined, model: "gpt-6-sol:high" });
});

test("other models and profiles are untouched", () => {
	assert.deepEqual(resolveSubagentModel("model-gateway/glm-5.3-fw", apiKey), {
		agentDir: apiKey,
		model: "model-gateway/glm-5.3-fw",
	});
	const model = "model-gateway/gpt-6-sol:high";
	assert.deepEqual(resolveSubagentModel(model, apiKey), { agentDir: apiKey, model });
	// Retiring Codex must not redirect existing subscription calls to a paid gateway.
	assert.deepEqual(resolveSubagentModel(model, signedIn), { agentDir: signedIn, model: "openai/gpt-6-sol:high" });
	assert.throws(() => resolveSubagentModel(model, legacy), /Sign in with ChatGPT/);
	assert.deepEqual(resolveSubagentModel(undefined, undefined), { agentDir: undefined, model: undefined });
});

test("resource caps use the resolved provider directly", () => {
	assert.equal(schedulerResourceKey("openai/gpt-6-sol"), "openai");
	assert.equal(schedulerResourceKey("anthropic/claude-sonnet-4-6"), "anthropic");
	assert.equal(schedulerResourceKey(undefined), "default");
});

test("subscription children never receive an OpenAI API key", () => {
	const base = { OPENAI_API_KEY: "test-only", OPENAI_BASE_URL: "https://invalid.example", KEEP: "1" };
	assert.deepEqual(subagentEnv({ ...base, PI_CODING_AGENT_DIR: signedIn }, "openai/gpt-6-sol"), { KEEP: "1", PI_CODING_AGENT_DIR: signedIn });
	assert.deepEqual(subagentEnv({ ...base }, "model-gateway/glm-5.3-fw"), base);
	// Without a ChatGPT login, openai is the requested API route and keeps its key.
	const api = { ...base, PI_CODING_AGENT_DIR: apiKey };
	assert.deepEqual(subagentEnv({ ...api }, "openai/gpt-6-sol"), api);
});

function bridgeProfile(name: string, packages: unknown[]): string {
	const dir = profile(name, {});
	fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ packages }));
	return dir;
}

test("Claude subagents use the Claude subscription through claude-bridge", () => {
	const bridge = bridgeProfile("claude-bridge", ["npm:pi-shared", { source: "../../local_code/pi-claude-bridge" }]);
	assert.deepEqual(resolveSubagentModel("anthropic/claude-opus-5-5:high", bridge), {
		agentDir: bridge,
		model: "claude-bridge/claude-opus-5-5:high",
	});
	assert.deepEqual(resolveSubagentModel("claude-fable-5-2", bridge), { agentDir: bridge, model: "claude-bridge/claude-fable-5-2" });
	assert.deepEqual(resolveSubagentModel("claude-bridge/claude-sonnet-5-5", bridge), {
		agentDir: bridge,
		model: "claude-bridge/claude-sonnet-5-5",
	});
});

test("without claude-bridge in any profile, Claude subagents run as requested", () => {
	assert.deepEqual(resolveSubagentModel("anthropic/claude-opus-5-5", apiKey), {
		agentDir: apiKey,
		model: "anthropic/claude-opus-5-5",
	});
});

test("claude-bridge children never receive an Anthropic API key", () => {
	const base = { ANTHROPIC_API_KEY: "test-only", ANTHROPIC_AUTH_TOKEN: "test-only", ANTHROPIC_BASE_URL: "https://invalid.example", KEEP: "1" };
	assert.deepEqual(subagentEnv({ ...base }, "claude-bridge/claude-opus-5-5"), { KEEP: "1" });
	assert.deepEqual(subagentEnv({ ...base }, "anthropic/claude-opus-5-5"), base);
});

// Last: it signs in ~/.pi/agent, which the earlier tests rely on having no login.
test("a profile without a login or bridge falls back to ~/.pi/agent", () => {
	const fallback = profile(path.join(".pi", "agent"), { openai: { type: "oauth" } });
	assert.deepEqual(resolveSubagentModel("gpt-6-sol", legacy), { agentDir: fallback, model: "openai/gpt-6-sol" });
	assert.deepEqual(resolveSubagentModel("gpt-6-sol", apiKey), { agentDir: fallback, model: "openai/gpt-6-sol" });
	fs.writeFileSync(path.join(fallback, "settings.json"), JSON.stringify({ packages: ["npm:pi-claude-bridge@0.11.0"] }));
	assert.deepEqual(resolveSubagentModel("claude-opus-5-5", apiKey), { agentDir: fallback, model: "claude-bridge/claude-opus-5-5" });
});
