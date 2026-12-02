import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	ANTIGRAVITY_READ_ONLY_SETTINGS,
	antigravityArgs,
	antigravityBinary,
	antigravityEffort,
	antigravityPrompt,
	isReadOnlyAgent,
	parseAntigravityModel,
	parseAntigravityModelList,
} from "../extensions/_shared/antigravity.ts";
import { createInteractivePiAgent, getFinalAssistantOutput, runPiAgent } from "../extensions/_shared/pi-agent-runner.ts";
import { loadSubagentConfig } from "../extensions/_shared/subagent-config.ts";
import { createSubagentExecutionGroup } from "../extensions/_shared/subagent-scheduler.ts";

const posixOnly = { skip: process.platform === "win32" };
const fakeAgy = path.join(import.meta.dirname, "fixtures", "fake_agy.mjs");

test("antigravity models parse with an optional slug and thinking suffix", () => {
	assert.deepEqual(parseAntigravityModel("antigravity"), { thinking: undefined });
	assert.deepEqual(parseAntigravityModel("antigravity/gemini-4-neon-high"), { slug: "gemini-4-neon-high", thinking: undefined });
	assert.deepEqual(parseAntigravityModel(" antigravity/gemini-4-neon:xhigh "), { slug: "gemini-4-neon", thinking: "xhigh" });
	assert.equal(parseAntigravityModel("google/gemini-4-neon"), undefined);
	assert.equal(parseAntigravityModel("antigravity-acp/gemini-4-neon"), undefined);
	assert.equal(parseAntigravityModel(undefined), undefined);
	assert.throws(() => parseAntigravityModel("antigravity/--dangerously-skip-permissions"), /Invalid Antigravity model slug/);
});

test("thinking maps to agy effort unless the slug already names one", () => {
	assert.equal(antigravityEffort("gemini-4-neon-low", "high"), undefined);
	assert.equal(antigravityEffort("gemini-4-neon", "high"), "high");
	assert.equal(antigravityEffort(undefined, "minimal"), "low");
	assert.equal(antigravityEffort(undefined, "off"), "low");
	assert.equal(antigravityEffort("gemini-4-neon", undefined), undefined);
});

test("read-only agents are those whose tool allowlist omits write and edit", () => {
	assert.equal(isReadOnlyAgent(["read", "grep", "find", "ls", "bash"]), true);
	assert.equal(isReadOnlyAgent(["read", "write", "edit", "bash"]), false);
	assert.equal(isReadOnlyAgent(undefined), false);
	assert.equal(isReadOnlyAgent([]), false);
});

test("agy args never bypass agy's permissions and keep slash commands off", () => {
	const args = antigravityArgs({ slug: "gemini-4-neon", effort: "high", readOnly: true });
	assert.deepEqual(args, [
		"--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
		"--model", "gemini-4-neon", "--effort", "high", "--settings", ANTIGRAVITY_READ_ONLY_SETTINGS,
	]);
	assert.deepEqual(JSON.parse(ANTIGRAVITY_READ_ONLY_SETTINGS), { permissions: { deny: ["write_file(*)"] } });
	assert.equal(antigravityArgs({ readOnly: false }).some((arg) => /dangerously|--mode/.test(arg)), false);
});

test("the agent role travels in the user message with the task", () => {
	const prompt = antigravityPrompt("You are a scout.", "map the parser", true);
	assert.match(prompt, /^Role for this task, from the agent delegating it to you:\nYou are a scout\./);
	assert.match(prompt, /read-only: do not create, edit, or delete files/);
	assert.match(prompt, /Task: map the parser$/);
	assert.equal(antigravityPrompt("", "x", false), "Task: x");
});

test("agy model listings parse slug and name columns", () => {
	const listed = parseAntigravityModelList("Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\n\n");
	assert.deepEqual(listed, [
		{ slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
		{ slug: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
	]);
});

test("PI_ANTIGRAVITY_BIN overrides agy discovery", () => {
	assert.equal(antigravityBinary({ PI_ANTIGRAVITY_BIN: "/opt/agy", PATH: "" }), "/opt/agy");
});

function setup(t: test.TestContext, mode: string, configEnv: Record<string, string> = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-antigravity-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	fs.chmodSync(fakeAgy, 0o755);
	const record = path.join(dir, "record.json");
	const saved = { ...process.env };
	Object.assign(process.env, { PI_ANTIGRAVITY_BIN: fakeAgy, FAKE_AGY_MODE: mode, FAKE_AGY_RECORD: record });
	t.after(() => {
		for (const key of ["PI_ANTIGRAVITY_BIN", "FAKE_AGY_MODE", "FAKE_AGY_RECORD", "FAKE_AGY_TIMELINE", "FAKE_AGY_DELAY_MS"]) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	});
	const config = loadSubagentConfig({
		PI_SUBAGENT_STATE_DIR: path.join(dir, "state"),
		PI_SUBAGENT_MAX_CONCURRENCY: "2",
		PI_SUBAGENT_RUN_TIMEOUT_MS: "20000",
		PI_SUBAGENT_TERM_GRACE_MS: "100",
		PI_SUBAGENT_HEARTBEAT_MS: "1000",
		PI_SUBAGENT_LEASE_MS: "10000",
		...configEnv,
	});
	assert.deepEqual(config.errors, []);
	const agents = [
		{ name: "scout", description: "scout", tools: ["read", "bash"], systemPrompt: "You are a scout.", source: "shared" as const, filePath: fakeAgy },
		{ name: "worker", description: "worker", tools: ["read", "write", "edit", "bash"], systemPrompt: "You are a worker.", source: "shared" as const, filePath: fakeAgy },
	];
	const run = (agentName: string, model: string, extra: Record<string, unknown> = {}) => runPiAgent({
		config,
		group: createSubagentExecutionGroup(config, `antigravity-${mode}`),
		defaultCwd: dir,
		agents,
		agentName,
		task: "find the files",
		model,
		...extra,
	});
	const recorded = () => JSON.parse(fs.readFileSync(record, "utf8"));
	return { dir, config, agents, run, recorded };
}

test("an antigravity subagent runs agy with the task over stdin and returns its answer", posixOnly, async (t) => {
	const { dir, run, recorded } = setup(t, "success");
	const result = await run("scout", "antigravity/gemini-4-neon", { thinking: "high" });

	assert.equal(result.status, "completed", result.errorMessage);
	assert.equal(result.exitCode, 0);
	assert.equal(result.model, "antigravity/gemini-4-neon");
	assert.equal(getFinalAssistantOutput(result.messages), "Found a.txt");
	assert.deepEqual(
		{ input: result.usage.input, output: result.usage.output, cacheRead: result.usage.cacheRead, turns: result.usage.turns },
		{ input: 1200, output: 30, cacheRead: 800, turns: 1 },
	);
	const call = recorded();
	assert.equal(call.cwd, fs.realpathSync(dir));
	assert.deepEqual(call.argv, antigravityArgs({ slug: "gemini-4-neon", effort: "high", readOnly: true }));
	const lines = call.input.trim().split("\n");
	assert.equal(lines.length, 1);
	const message = JSON.parse(lines[0]);
	assert.equal(message.event, "user");
	assert.equal(message.message.content, antigravityPrompt("You are a scout.", "find the files", true));
});

test("Claude slugs stay on agy instead of being rerouted to claude-bridge", posixOnly, async (t) => {
	const { run, recorded } = setup(t, "success");
	const result = await run("worker", "antigravity/claude-opus-5-5-high");
	assert.equal(result.status, "completed", result.errorMessage);
	assert.equal(result.model, "antigravity/claude-opus-5-5-high");
	assert.deepEqual(recorded().argv, antigravityArgs({ slug: "claude-opus-5-5-high", readOnly: false }));
});

test("agy's auto-denied actions are reported with the answer", posixOnly, async (t) => {
	const { run } = setup(t, "denied");
	const result = await run("worker", "antigravity");
	assert.equal(result.status, "completed", result.errorMessage);
	assert.match(getFinalAssistantOutput(result.messages), /^Found a\.txt\n\n\[Antigravity auto-denied write_file: headless agy cannot ask/);
});

test("an empty agy answer fails with the denied actions", posixOnly, async (t) => {
	const { run } = setup(t, "empty");
	const result = await run("worker", "antigravity");
	assert.equal(result.status, "failed");
	assert.match(result.errorMessage ?? "", /Antigravity returned no response\. Antigravity auto-denied command/);
});

test("an agy error fails the subagent with agy's reason", posixOnly, async (t) => {
	const { run } = setup(t, "error");
	const result = await run("worker", "antigravity/gemini-4-neon-low", { thinking: "xhigh" });
	assert.equal(result.status, "failed");
	assert.match(result.errorMessage ?? "", /Antigravity: invalid model selection/);
});

test("a malformed slug or missing agy fails before spawning", async (t) => {
	const { run } = setup(t, "success");
	const malformed = await run("worker", "antigravity/-x");
	assert.equal(malformed.status, "failed");
	assert.match(malformed.errorMessage ?? "", /Invalid Antigravity model slug/);

	process.env.PI_ANTIGRAVITY_BIN = "";
	const savedPath = process.env.PATH;
	const savedHome = process.env.HOME;
	process.env.PATH = "";
	process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pi-antigravity-home-"));
	t.after(() => {
		process.env.PATH = savedPath;
		process.env.HOME = savedHome;
	});
	const missing = await run("worker", "antigravity");
	assert.equal(missing.status, "failed");
	assert.match(missing.errorMessage ?? "", /Antigravity CLI \(agy\) not found/);
});

test("interactive subagents refuse antigravity models", async (t) => {
	const { config, agents, dir } = setup(t, "success");
	await assert.rejects(
		createInteractivePiAgent({ config, defaultCwd: dir, agents, agentName: "worker", task: "x", model: "antigravity" } as any),
		/cannot ask the parent/,
	);
});

test("agy's stderr explains a run that failed before it read the task", posixOnly, async (t) => {
	const { run } = setup(t, "signed-out");
	const result = await run("worker", "antigravity");
	assert.equal(result.status, "failed");
	assert.match(result.errorMessage ?? "", /agy stderr: Error: Please sign in\./);
});

test("every agy run shares the antigravity concurrency limit, with or without a slug", posixOnly, async (t) => {
	const { dir, config, agents } = setup(t, "success", { PI_SUBAGENT_RESOURCE_LIMITS: JSON.stringify({ antigravity: 1 }) });
	const timeline = path.join(dir, "timeline");
	process.env.FAKE_AGY_TIMELINE = timeline;
	process.env.FAKE_AGY_DELAY_MS = "300";
	const group = createSubagentExecutionGroup(config, "antigravity-limit");
	const launch = (model: string) => runPiAgent({ config, group, defaultCwd: dir, agents, agentName: "worker", task: "x", model });
	const results = await Promise.all([launch("antigravity"), launch("antigravity/gemini-4-neon-high")]);
	assert.deepEqual(results.map((result) => result.status), ["completed", "completed"]);
	const events = fs.readFileSync(timeline, "utf8").trim().split("\n").map((line) => line.split(" ")[0]);
	assert.deepEqual(events, ["start", "end", "start", "end"]);
});
