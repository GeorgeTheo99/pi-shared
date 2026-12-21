import assert from "node:assert/strict";
import test from "node:test";
import astraExp, { persistentPayload } from "../extensions/_shared/astra-exp.ts";

const model = { provider: "openai", api: "openai-responses", id: "gpt-6.3-astra" };
const payload = {
	model: model.id, reasoning: { effort: "high" }, store: false,
	input: [
		{ type: "additional_tools", tools: [] },
		{ role: "developer", content: "original instructions" },
		{ role: "user", content: "test" },
		{ type: "reasoning", encrypted_content: "fixture" },
		{ type: "function_call", call_id: "a" },
		{ type: "function_call_output", call_id: "a", output: "done" },
	],
};

test("Codex-style request preserves original inputs, reasoning history and tools", () => {
	const original = structuredClone(payload);
	const next = persistentPayload(payload, new Date("2026-12-21T00:00:00Z"))!;
	assert.deepEqual(next.reasoning, { effort: "disabled", context: "all_turns" });
	assert.deepEqual(next.include, ["reasoning.encrypted_content"]);
	assert.deepEqual(next.input.slice(0, 2), payload.input.slice(0, 2));
	assert.match(next.input[2].content, /<persistent_mode>/);
	assert.deepEqual(next.input.slice(3, -1), payload.input.slice(2));
	assert.match(next.input.at(-1).content, /2026-12-21 00:00:00 UTC/);
	assert.deepEqual(payload, original);
	assert.equal(persistentPayload({ ...payload, model: "other" }), undefined);
	assert.equal(persistentPayload({ model: model.id }), undefined);
});

test("launcher extension only affects the matching OAuth model and toggles without changing settings", async () => {
	const events: Record<string, Function> = {};
	let command: any;
	let status: string | undefined;
	let oauth = true;
	const ctx = { model: { ...model }, modelRegistry: { isUsingOAuth: () => oauth },
		ui: { setStatus: (_: string, value?: string) => { status = value; }, notify() {} } };
	astraExp({ on: (name: string, fn: Function) => { events[name] = fn; },
		registerCommand: (name: string, cmd: any) => { assert.equal(name, "persistent"); command = cmd; } } as any);
	const send = () => events.before_provider_request({ payload }, ctx);
	events.session_start({}, ctx);
	assert.match(status!, /Persistent/);
	assert.equal(send().reasoning.effort, "disabled");
	await command.handler("", ctx);
	assert.equal(send(), undefined);
	assert.equal(status, undefined);
	await command.handler("", ctx);
	assert.ok(send());
	ctx.model.provider = "other";
	events.model_select({}, ctx);
	assert.equal(status, undefined);
	assert.equal(send(), undefined);
	ctx.model.provider = "openai";
	oauth = false;
	assert.equal(send(), undefined);
});
