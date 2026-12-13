import assert from "node:assert/strict";
import test from "node:test";
import {
	appendAuthRecoveryHint,
	formatAuthRecoveryHint,
	isAuthErrorMessage,
} from "../extensions/_shared/auth-hints.ts";

const EXACT_OPENAI_EXPIRED =
	'OpenAI API error (401): {"message":"Provided authentication token is expired.","type":null,"code":"token_expired","param":null}';

test("direct Pi openai token_expired returns /login openai hint", () => {
	const hint = formatAuthRecoveryHint({
		errorMessage: EXACT_OPENAI_EXPIRED,
		provider: "openai",
		model: "gpt-6.3-astra",
		isUsingOAuth: true,
	});
	assert.ok(hint);
	assert.match(hint, /\/login openai/);
	assert.match(hint, /Sign in with ChatGPT/);
	assert.match(hint, /separate from Model Gateway/i);
});

test("direct Pi openai-codex returns /login openai-codex hint", () => {
	const hint = formatAuthRecoveryHint({
		errorMessage: EXACT_OPENAI_EXPIRED,
		provider: "openai-codex",
		model: "gpt-6.3-astra",
	});
	assert.ok(hint);
	assert.match(hint, /\/login openai-codex/);
});

test("claude-bridge returns claude auth login and warns against Pi /login", () => {
	const hint = formatAuthRecoveryHint({
		errorMessage: "Authentication failed: not logged in",
		provider: "claude-bridge",
		model: "claude-opus-5-5",
	});
	assert.ok(hint);
	assert.match(hint, /claude auth login/);
	assert.match(hint, /not Pi's \/login/i);
});

test("antigravity returns agy login", () => {
	const hint = formatAuthRecoveryHint({
		errorMessage: "HTTP 401 Unauthorized: session expired",
		provider: "antigravity",
		model: "gemini-4-neon",
	});
	assert.ok(hint);
	assert.match(hint, /agy login/);
});

test("model-gateway ChatGPT plan returns model-gateway chatgpt login and Myai path", () => {
	const hint = formatAuthRecoveryHint({
		errorMessage: "401 authentication_error: The ChatGPT plan is signed out (chatgpt_signed_out)",
		provider: "ls99-models",
		model: "gpt-6.3-astra",
		baseUrl: "http://localhost:9111/v1",
	});
	assert.ok(hint);
	assert.match(hint, /model-gateway chatgpt login/);
	assert.match(hint, /Myai/);
});

test("model-gateway cloud API key 401 returns model-gateway admin", () => {
	const hint = formatAuthRecoveryHint({
		errorMessage: 'OpenAI API error (401): {"message":"Incorrect API key","type":"invalid_api_key"}',
		provider: "ls99-models",
		model: "gpt-6.3-astra",
		baseUrl: "http://127.0.0.1:9111/v1",
	});
	assert.ok(hint);
	assert.match(hint, /model-gateway admin/);
	assert.match(hint, /OpenAI API key/);
});

test("model-gateway Databricks 401 returns model-gateway workspace repair", () => {
	const hint = formatAuthRecoveryHint({
		errorMessage: "401 Unauthorized from Databricks workspace",
		provider: "ls99-models",
		baseUrl: "http://127.0.0.1:9111/v1",
	});
	assert.ok(hint);
	assert.match(hint, /model-gateway workspace repair/);
});

test("model-gateway client key rejection returns pi-shared setup hint", () => {
	const hint = formatAuthRecoveryHint({
		errorMessage: "401 Missing or invalid model-gateway client key",
		provider: "ls99-models",
		baseUrl: "http://localhost:9111/v1",
	});
	assert.ok(hint);
	assert.match(hint, /pi-shared setup --with model-gateway/);
});

test("headless surface prefixes slash commands with pi", () => {
	const out = appendAuthRecoveryHint(EXACT_OPENAI_EXPIRED, {
		provider: "openai",
		model: "gpt-6.3-astra",
		surface: "headless",
	});
	assert.match(out, /pi\s+# then run: \/login openai/);
	// Idempotent: never double-appends.
	assert.equal(
		appendAuthRecoveryHint(out, { provider: "openai", model: "gpt-6.3-astra", surface: "headless" }),
		out,
	);
});

test("non-auth errors return undefined", () => {
	for (const msg of [
		"429 rate_limit_error: Too many requests",
		"400 context_length_exceeded: Input is too long",
		"502 Bad Gateway",
		"Request was aborted",
		"",
	]) {
		assert.equal(isAuthErrorMessage(msg), false, `expected non-auth: ${msg}`);
		assert.equal(formatAuthRecoveryHint({ errorMessage: msg, provider: "openai" }), undefined);
	}
});
