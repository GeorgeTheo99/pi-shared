import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import astraExp, { PersistentWindow, readProfile } from "../extensions/_shared/astra-exp.ts";

const model = { provider: "openai", api: "openai-responses", id: "gpt-6.3-astra" };
const payload = {
	model: model.id, reasoning: { effort: "high", summary: "auto" }, store: false,
	input: [
		{ type: "additional_tools", tools: [] },
		{ role: "developer", content: "original instructions" },
		{ role: "user", content: "test" },
	],
};
const start = Date.parse("2026-12-21T00:00:00Z");
const hour = 3_600_000;
const profile = {
	lite: true, instructions: "Work carefully.",
	budget: { instructions: "Check results.", template: "Finish by {{ deadline }}.", duration: 24 * hour, refresh: 12 * hour },
};
function tool(id: string) {
	return [
		{ type: "reasoning", encrypted_content: "fixture" },
		{ type: "function_call", call_id: id },
		{ type: "function_call_output", call_id: id, output: "done" },
	];
}

test("subscription payload preserves tools, user input and earlier reminders on replay", () => {
	const window = new PersistentWindow(profile);
	const original = structuredClone(payload);
	window.begin(start);
	const first = window.payload(payload, start + 1000)!;
	assert.deepEqual(first.reasoning, { effort: "disabled", context: "all_turns" });
	assert.deepEqual(first.include, ["reasoning.encrypted_content"]);
	assert.deepEqual(first.input.slice(0, 2), payload.input.slice(0, 2));
	assert.match(first.input[2].content, /<persistent_mode>\nWork carefully\./);
	assert.match(first.input[3].content, /Finish by 2026-12-22 00:00:00 UTC/);
	assert.deepEqual(first.input[4], payload.input[2]);
	assert.match(first.input[5].content, /It is 2026-12-21 00:00:01 UTC/);
	assert.deepEqual(payload, original);
	assert.deepEqual(window.payload(payload, start + 4000), first, "retry reuses the same reminder");
	const next = window.payload({ ...payload, input: [...payload.input, ...tool("a")] }, start + hour)!;
	assert.deepEqual(next.input.slice(0, first.input.length), first.input);
	assert.deepEqual(next.input.slice(first.input.length, -1), tool("a"));
	assert.match(next.input.at(-1).content, /It is 2026-12-21 01:00:00 UTC/);
	assert.equal(window.payload({ ...payload, model: "other" }), undefined);
	assert.equal(window.payload({ model: model.id }), undefined);
});

test("refresh once at the catalog interval, not on tool calls or steering; new tasks get new budgets", () => {
	const window = new PersistentWindow(profile);
	window.begin(start);
	window.payload(payload, start);
	const input = [...payload.input, ...tool("a"), { role: "user", content: "steer" }];
	const before = window.payload({ ...payload, input }, start + 12 * hour - 1000)!;
	assert.equal(before.input.filter(item => item.content?.includes("Finish by")).length, 1);
	input.push(...tool("b"));
	const renewal = window.payload({ ...payload, input }, start + 12 * hour)!;
	assert.deepEqual(renewal.input.slice(0, before.input.length), before.input);
	assert.match(renewal.input.at(-2).content, /Finish by 2026-12-22 12:00:00 UTC. This replaces/);
	input.push(...tool("c"));
	const delayed = window.payload({ ...payload, input }, start + 39 * hour)!;
	assert.match(delayed.input.at(-2).content, /Finish by 2026-12-23 15:00:00 UTC/);
	assert.equal(delayed.input.filter(item => item.content?.includes("This replaces")).length, 2);
	window.begin(start + 40 * hour);
	input.push({ role: "user", content: "another task" });
	const fresh = window.payload({ ...payload, input }, start + 40 * hour)!;
	assert.deepEqual(fresh.input.slice(0, delayed.input.length), delayed.input);
	assert.match(fresh.input.at(-3).content, /Check results.*\n\nFinish by 2026-12-23 16:00:00 UTC/);
	window.compact();
	const compacted = window.payload(payload, start + 42 * hour)!;
	assert.equal(compacted.input.length, 6);
	assert.match(compacted.input[3].content, /Finish by 2026-12-23 16:00:00 UTC/);
});

test("read only the matching model, adapt Codex tool references and reject unsafe or invalid caches", t => {
	const home = mkdtempSync(join(tmpdir(), "pi-astra-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const path = join(home, "models_cache.json");
	assert.equal(readProfile(home).budget, undefined);
	writeFileSync(path, "{broken");
	assert.equal(readProfile(home).budget, undefined);
	const budget = { budget_seconds: 3600, refresh_interval_seconds: 0, instructions: "Use clock.curr_time.", deadline_template: "Until {{ deadline }}" };
	const messages = { persistent_instructions: "Verify.\nCall `update_up_next` before sleep.\nUse {{ async_message_tool }}.", persistent_turn_budget: budget };
	const save = () => writeFileSync(path, JSON.stringify({ models: [{ slug: "other" }, { slug: model.id, use_responses_lite: false, model_messages: messages }] }));
	save();
	const loaded = readProfile(home);
	assert.match(loaded.instructions, /Verify\.[\s\S]*Use commentary/);
	assert.doesNotMatch(loaded.instructions, /update_up_next/);
	assert.equal(loaded.budget?.duration, hour);
	assert.equal(loaded.budget?.refresh, undefined);
	assert.doesNotMatch(loaded.budget!.instructions, /clock.curr_time/);
	const window = new PersistentWindow(loaded);
	assert.deepEqual(window.payload(payload, start)!.reasoning, { effort: "disabled" });
	assert.doesNotMatch(JSON.stringify(window.payload(payload, start + 4 * hour)), /This replaces/);
	chmodSync(path, 0o666);
	assert.equal(readProfile(home).budget, undefined);
	chmodSync(path, 0o600);
	budget.budget_seconds = -1;
	save();
	assert.equal(readProfile(home).budget, undefined);
});

test("launcher extension only affects the matching OAuth model and toggles without changing settings", async t => {
	const home = mkdtempSync(join(tmpdir(), "pi-astra-"));
	const old = process.env.CODEX_HOME;
	process.env.CODEX_HOME = home;
	t.after(() => {
		if (old === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = old;
		rmSync(home, { recursive: true, force: true });
	});
	const events: Record<string, Function> = {};
	let command: any;
	let status: string | undefined;
	let oauth = true;
	const ctx = { model: { ...model }, modelRegistry: { isUsingOAuth: () => oauth },
		ui: { setStatus: (_: string, value?: string) => { status = value; }, notify() {} } };
	astraExp({ on: (name: string, fn: Function) => { events[name] = fn; },
		registerCommand: (_: string, cmd: any) => { command = cmd; } } as any);
	const send = () => events.before_provider_request({ payload }, ctx);
	events.session_start({}, ctx);
	events.before_agent_start({}, ctx);
	assert.match(status!, /Persistent/);
	assert.equal(send().reasoning.effort, "disabled");
	assert.doesNotMatch(JSON.stringify(send()), /deadline/);
	await command.handler("", ctx);
	assert.equal(send(), undefined);
	assert.equal(status, undefined);
	await command.handler("", ctx);
	assert.ok(send());
	ctx.model.provider = "other";
	events.model_select({}, ctx);
	assert.equal(send(), undefined);
	ctx.model.provider = "openai";
	oauth = false;
	assert.equal(send(), undefined);
});
