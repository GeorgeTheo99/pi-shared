import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
	ANTIGRAVITY_NO_NEST_ENV,
	isAntigravityNestingBlocked,
	resetAntigravityModelCache,
} from "../extensions/_shared/antigravity.ts";
import { runPiAgent } from "../extensions/_shared/pi-agent-runner.ts";
import { loadSubagentConfig } from "../extensions/_shared/subagent-config.ts";
import { createSubagentExecutionGroup } from "../extensions/_shared/subagent-scheduler.ts";
import { AcpClient, type AcpSessionUpdate } from "../extensions/antigravity-chat/acp-client.ts";
import antigravityChatExtension, {
	ANTIGRAVITY_ACTIVITY_ENTRY,
	ANTIGRAVITY_MODES,
	ANTIGRAVITY_SESSION_ENTRY,
	DEFAULT_ANTIGRAVITY_MODE,
	acpArgsForMode,
	acpSessionModeFor,
	buildAntigravityProviderModels,
	extractLatestUserContentBlocks,
	formatActivityLines,
	mapPiThinkingToAgyThoughtLevel,
} from "../extensions/antigravity-chat/index.ts";

const posixOnly = { skip: process.platform === "win32" };
const mcpServerPath = fileURLToPath(new URL("../extensions/antigravity-chat/mcp-server.mjs", import.meta.url));

function writeExecutableScript(dir: string, name: string, source: string): string {
	const file = path.join(dir, name);
	fs.writeFileSync(file, `#!/usr/bin/env node\n${source}`, { mode: 0o755 });
	return file;
}

/**
 * Fake `agy` binary supporting:
 * - `agy models`
 * - `agy acp` (stdio JSON-RPC 2.0 server recording every call and exercising
 *   streaming chunks, tool_call/update_steps, usage_update, session_info_update,
 *   request_permission allow/deny, session/cancel, and session/resume)
 */
function createFakeAgyBinary(dir: string, logFile: string): string {
	const source = `
import fs from "node:fs";
import { createInterface } from "node:readline";

const logFile = ${JSON.stringify(logFile)};
const record = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");

if (process.argv[2] === "models") {
	process.stdout.write([
		"claude-opus-5-5-high\\tClaude Opus 5.5 (High)",
		"gemini-4-neon-low\\tGemini 4 Neon (Low)",
		"gemini-4-neon-high\\tGemini 4 Neon (High)",
		"claude-opus-5-5-low\\tClaude Opus 5.5 (Low)",
	].join("\\n") + "\\n");
	process.exit(0);
}

if (process.argv[2] !== "acp") {
	process.stderr.write("Unexpected args: " + process.argv.slice(2).join(" ") + "\\n");
	process.exit(2);
}

record({ dir: "spawn", argv: process.argv.slice(2) });

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");

let sessionSeq = 1;
let pendingPermissionResolve = null;
let pendingPrompt = null;

createInterface({ input: process.stdin }).on("line", async (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	const msg = JSON.parse(trimmed);
	record({ dir: "in", msg });

	// Client response to our server->client request_permission
	if (msg.id !== undefined && msg.method === undefined) {
		if (pendingPermissionResolve) {
			const fn = pendingPermissionResolve;
			pendingPermissionResolve = null;
			fn(msg.result);
		}
		return;
	}

	const { id, method, params } = msg;

	if (method === "initialize") {
		send({
			id,
			result: {
				protocolVersion: 1,
				agentCapabilities: {
					promptCapabilities: { image: true },
					sessionCapabilities: { resume: {} },
					_meta: { antigravity: { systemPrompt: { append: true } } },
				},
				agentInfo: { name: "Fake Antigravity ACP", version: "1.0.0" },
			},
		});
		return;
	}

	if (method === "session/new") {
		const sessionId = "acp-session-" + (sessionSeq++);
		send({ id, result: { sessionId, modes: { currentModeId: "default" } } });
		return;
	}

	if (method === "session/resume") {
		send({ id, result: { sessionId: params.sessionId } });
		return;
	}

	if (method === "session/set_config_option") {
		send({ id, result: { configOptions: [{ id: params.configId, currentValue: params.value }] } });
		return;
	}

	if (method === "session/set_mode") {
		send({ id, result: {} });
		send({
			method: "session/update",
			params: { sessionId: params.sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: params.modeId } },
		});
		return;
	}

	if (method === "session/cancel") {
		if (pendingPrompt && pendingPrompt.sessionId === params.sessionId) {
			const p = pendingPrompt;
			pendingPrompt = null;
			clearTimeout(p.timer);
			send({ id: p.id, result: { stopReason: "cancelled" } });
		}
		return;
	}

	if (method === "session/prompt") {
		const sessionId = params.sessionId;
		const promptText = (params.prompt || []).filter((b) => b.type === "text").map((b) => b.text).join("\\n");

		if (promptText.includes("__HOLD_FOR_CANCEL__")) {
			send({
				method: "session/update",
				params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial " } } },
			});
			const timer = setTimeout(() => {
				if (pendingPrompt?.id === id) {
					pendingPrompt = null;
					send({ id, result: { stopReason: "end_turn" } });
				}
			}, 10_000);
			pendingPrompt = { id, sessionId, timer };
			return;
		}

		send({
			method: "session/update",
			params: { sessionId, update: { sessionUpdate: "session_info_update", title: "Fake Session Title" } },
		});
		send({
			method: "session/update",
			params: { sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking carefully." } } },
		});
		send({
			method: "session/update",
			params: {
				sessionId,
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "steps-1",
					title: "update_steps",
					status: "completed",
					rawInput: {
						steps: [
							{ title: "Inspect files", status: "done" },
							{ title: "Write answer", status: "in_progress" },
						],
					},
				},
			},
		});
		send({
			method: "session/update",
			params: {
				sessionId,
				update: {
					sessionUpdate: "tool_call",
					toolCallId: "tc-1",
					title: "Read README.md",
					kind: "read",
					status: "in_progress",
				},
			},
		});

		let permissionOutcome = null;
		const commandMatch = promptText.match(/__ASK_COMMAND_PERMISSION__:(.*)$/);
		if (promptText.includes("__ASK_PERMISSION__") || promptText.includes("__ASK_PI_MCP_PERMISSION__") || commandMatch) {
			const permPromise = new Promise((resolve) => { pendingPermissionResolve = resolve; });
			const toolCall = promptText.includes("__ASK_PI_MCP_PERMISSION__")
				? { toolCallId: "tc-mcp", name: "mcp_pi-session_memory_read", title: "Run mcp_pi-session_memory_read", kind: "other" }
				: commandMatch
					? { toolCallId: "tc-cmd", title: "Run command", kind: "execute", rawInput: { BypassSandbox: true, CommandLine: commandMatch[1] } }
					: { toolCallId: "tc-2", title: "Run npm test", kind: "execute" };
			send({
				id: 9001,
				method: "session/request_permission",
				params: {
					sessionId,
					toolCall,
					options: [
						{ optionId: "allow_once", name: "Allow once", kind: "allow_once" },
						{ optionId: "reject_once", name: "Reject once", kind: "reject_once" },
					],
				},
			});
			permissionOutcome = await permPromise;
			record({ dir: "permission_result", permissionOutcome });
		}

		send({
			method: "session/update",
			params: {
				sessionId,
				update: {
					sessionUpdate: "tool_call_update",
					toolCallId: "tc-1",
					status: "completed",
					rawOutput: "README contents ok",
				},
			},
		});
		send({
			method: "session/update",
			params: {
				sessionId,
				update: {
					sessionUpdate: "usage_update",
					usage: { inputTokens: 210, outputTokens: 45, cachedReadTokens: 100, thoughtTokens: 12, totalTokens: 355 },
					used: 180,
					size: 1048576,
				},
			},
		});
		const suffix = permissionOutcome ? " perm=" + JSON.stringify(permissionOutcome.outcome) : "";
		send({
			method: "session/update",
			params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } } },
		});
		send({
			method: "session/update",
			params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "from agy" + suffix } } },
		});
		send({
			id,
			result: {
				stopReason: "end_turn",
				usage: { inputTokens: 210, outputTokens: 45, cachedReadTokens: 100, thoughtTokens: 12, totalTokens: 355 },
			},
		});
		return;
	}

	send({ id, error: { code: -32601, message: "Unknown method: " + method } });
});
`;
	return writeExecutableScript(dir, "fake-agy.mjs", source);
}

function readJsonLines(file: string): any[] {
	if (!fs.existsSync(file)) return [];
	return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("recursion guard detects PI_ANTIGRAVITY_NO_NEST and blocks antigravity subagents", async (t) => {
	assert.equal(ANTIGRAVITY_NO_NEST_ENV, "PI_ANTIGRAVITY_NO_NEST");
	assert.equal(isAntigravityNestingBlocked({}), false);
	assert.equal(isAntigravityNestingBlocked({ PI_ANTIGRAVITY_NO_NEST: "0" }), false);
	assert.equal(isAntigravityNestingBlocked({ PI_ANTIGRAVITY_NO_NEST: "false" }), false);
	assert.equal(isAntigravityNestingBlocked({ PI_ANTIGRAVITY_NO_NEST: "1" }), true);
	assert.equal(isAntigravityNestingBlocked({ PI_ANTIGRAVITY_NO_NEST: "true" }), true);
	assert.equal(isAntigravityNestingBlocked({ PI_ANTIGRAVITY_NO_NEST: " TRUE " }), true);

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-nest-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const saved = process.env[ANTIGRAVITY_NO_NEST_ENV];
	process.env[ANTIGRAVITY_NO_NEST_ENV] = "1";
	t.after(() => {
		if (saved === undefined) delete process.env[ANTIGRAVITY_NO_NEST_ENV];
		else process.env[ANTIGRAVITY_NO_NEST_ENV] = saved;
	});

	const config = loadSubagentConfig({ PI_SUBAGENT_STATE_DIR: path.join(dir, "state") });
	const result = await runPiAgent({
		config,
		group: createSubagentExecutionGroup(config, "nest-guard"),
		defaultCwd: dir,
		agents: [{ name: "worker", description: "worker", systemPrompt: "worker", source: "shared", filePath: dir }],
		agentName: "worker",
		task: "do work",
		model: "antigravity/gemini-4-neon",
	});
	assert.equal(result.status, "failed");
	assert.match(result.errorMessage ?? "", /PI_ANTIGRAVITY_NO_NEST/);
});

test("pure helpers: model collapsing, thinking mapping, latest user block extraction, activity formatting", () => {
	const models = buildAntigravityProviderModels([
		{ slug: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
		{ slug: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
		{ slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
		{ slug: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
	]);
	assert.deepEqual(models.map((m) => ({ id: m.id, name: m.name })), [
		{ id: "gemini-4-neon", name: "Gemini 4 Neon" },
		{ id: "claude-opus-5-5", name: "Claude Opus 5.5" },
	]);
	assert.equal((models[0] as any).contextWindow, 1_048_576);
	assert.equal((models[0] as any).reasoning, true);
	assert.deepEqual(models[0].input, ["text", "image"]);
	assert.deepEqual(models[0].cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

	const fallback = buildAntigravityProviderModels([]);
	assert.deepEqual(fallback.map((m) => m.id), ["gemini-4-neon"]);

	assert.equal(mapPiThinkingToAgyThoughtLevel("off"), "low");
	assert.equal(mapPiThinkingToAgyThoughtLevel("minimal"), "low");
	assert.equal(mapPiThinkingToAgyThoughtLevel("low"), "low");
	assert.equal(mapPiThinkingToAgyThoughtLevel("medium"), "medium");
	assert.equal(mapPiThinkingToAgyThoughtLevel("high"), "high");
	assert.equal(mapPiThinkingToAgyThoughtLevel("xhigh"), "xhigh");
	assert.equal(mapPiThinkingToAgyThoughtLevel("max"), "xhigh");
	assert.equal(mapPiThinkingToAgyThoughtLevel(undefined), undefined);

	assert.equal(DEFAULT_ANTIGRAVITY_MODE, "bypass");
	assert.equal(ANTIGRAVITY_MODES[0], "bypass");
	assert.deepEqual(acpArgsForMode("bypass"), ["acp", "--dangerously-skip-permissions"]);
	assert.deepEqual(acpArgsForMode("auto"), ["acp"]);
	assert.deepEqual(acpArgsForMode("plan"), ["acp"]);
	assert.equal(acpSessionModeFor("bypass"), "default");
	assert.equal(acpSessionModeFor("auto"), "auto");
	assert.equal(acpSessionModeFor("plan"), "plan");

	const blocks = extractLatestUserContentBlocks([
		{ role: "system", content: "SECRET PI SYSTEM PROMPT", timestamp: 1 } as any,
		{ role: "user", content: "first turn", timestamp: 2 },
		{ role: "assistant", content: [{ type: "text", text: "first reply" }], api: "x", provider: "x", model: "x", usage: {} as any, stopReason: "stop", timestamp: 3 },
		{
			role: "user",
			content: [
				{ type: "text", text: "latest prompt" },
				{ type: "image", data: "YWJj", mimeType: "image/png" },
			],
			timestamp: 4,
		},
	]);
	assert.deepEqual(blocks, [
		{ type: "text", text: "latest prompt" },
		{ type: "image", data: "YWJj", mimeType: "image/png" },
	]);

	const collapsed = formatActivityLines(
		{ steps: [{ title: "Step 1", status: "done" }], tools: [{ id: "1", title: "Read a.ts", status: "completed" }] },
		false,
		"ctrl+o to expand",
	);
	assert.deepEqual(collapsed, ["Antigravity activity: 1 tool, 1/1 steps done (ctrl+o to expand)"]);
	const expanded = formatActivityLines(
		{ steps: [{ title: "Step 1", status: "done" }], tools: [{ id: "1", title: "Read a.ts", kind: "read", status: "completed", summary: "ok" }] },
		true,
	);
	assert.equal(expanded.length, 5);
	assert.match(expanded.join("\n"), /✓ Step 1/);
	assert.match(expanded.join("\n"), /✓ \[read\] Read a\.ts — ok/);
});

test("AcpClient handles initialize, session/new, streaming, tool updates, permissions, cancel, and resume", posixOnly, async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-acp-client-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const logFile = path.join(dir, "acp-log.jsonl");
	const fakeAgy = createFakeAgyBinary(dir, logFile);

	const client = new AcpClient({ cwd: dir, binary: fakeAgy });
	t.after(() => client.close());

	const init = await client.initialize();
	assert.equal(init.protocolVersion, 1);

	const session = await client.newSession({
		cwd: dir,
		mcpServers: [{ name: "pi-session", command: process.execPath, args: [mcpServerPath], env: [{ name: "PI_ANTIGRAVITY_CWD", value: dir }] }],
		systemPromptAppend: "Use pi-session MCP.",
	});
	assert.equal(session.sessionId, "acp-session-1");

	await client.setConfigOption(session.sessionId, "model", "gemini-4-neon");
	await client.setMode(session.sessionId, "auto");

	// Turn 1: streaming + tool_call + update_steps + permission ALLOW
	const updates: AcpSessionUpdate[] = [];
	const prompt1 = await client.prompt(
		session.sessionId,
		[{ type: "text", text: "Hello __ASK_PERMISSION__" }],
		{
			onUpdate: (u) => updates.push(u),
			onPermission: async (req) => {
				assert.equal(req.toolCall?.title, "Run npm test");
				return { outcome: "selected", optionId: "allow_once" };
			},
		},
	);
	assert.equal(prompt1.stopReason, "end_turn");
	assert.equal(updates.some((u) => u.sessionUpdate === "agent_thought_chunk"), true);
	assert.equal(updates.some((u) => u.sessionUpdate === "tool_call" && u.title === "update_steps"), true);
	const messageText = updates
		.filter((u) => u.sessionUpdate === "agent_message_chunk")
		.map((u) => (u.content as any)?.text ?? "")
		.join("");
	assert.match(messageText, /Hello from agy perm=\{"outcome":"selected","optionId":"allow_once"\}/);

	// Turn 2: permission CANCELLED / DENY
	const updates2: AcpSessionUpdate[] = [];
	await client.prompt(
		session.sessionId,
		[{ type: "text", text: "Again __ASK_PERMISSION__" }],
		{
			onUpdate: (u) => updates2.push(u),
			onPermission: async () => ({ outcome: "cancelled" }),
		},
	);
	const text2 = updates2
		.filter((u) => u.sessionUpdate === "agent_message_chunk")
		.map((u) => (u.content as any)?.text ?? "")
		.join("");
	assert.match(text2, /perm=\{"outcome":"cancelled"\}/);

	// Turn 3: session/cancel via AbortSignal
	const ac = new AbortController();
	const cancelPromise = client.prompt(
		session.sessionId,
		[{ type: "text", text: "__HOLD_FOR_CANCEL__" }],
		{
			signal: ac.signal,
			onUpdate: (u) => {
				if (u.sessionUpdate === "agent_message_chunk") ac.abort();
			},
		},
	);
	const cancelResult = await cancelPromise;
	assert.equal(cancelResult.stopReason, "cancelled");

	// Resume session
	const resumed = await client.resumeSession({ sessionId: session.sessionId, cwd: dir, mcpServers: [] });
	assert.equal(resumed.sessionId, session.sessionId);

	const log = readJsonLines(logFile);
	const newReq = log.find((e) => e.dir === "in" && e.msg.method === "session/new")?.msg;
	assert.equal(newReq.params.mcpServers[0].name, "pi-session");
	assert.equal(newReq.params._meta.antigravity.systemPrompt.append, "Use pi-session MCP.");
	assert.ok(log.some((e) => e.dir === "in" && e.msg.method === "session/cancel"));
	assert.ok(log.some((e) => e.dir === "in" && e.msg.method === "session/resume"));

	await client.close();
	assert.equal(client.isAlive(), false);
});

test("mcp-server.mjs serves memory_read, memory_write, and ask_pi_model with anti-recursion guard", posixOnly, async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mcp-server-test-"));
	const memoryDir = path.join(dir, "mem");
	const projectDir = path.join(dir, "project");
	const agentDir = path.join(dir, "agent");
	const launcherConfig = path.join(dir, "launcher.json");
	fs.mkdirSync(projectDir, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-claude-bridge@0.11.0"] }));
	fs.writeFileSync(launcherConfig, JSON.stringify({ version: 1, routes: { openai: { provider: "openai", model: null, profile: null, gateway: false } } }));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	const fakePiRecord = path.join(dir, "pi-calls.jsonl");
	const fakePi = writeExecutableScript(dir, "fake-pi.mjs", `
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(fakePiRecord)}, JSON.stringify({
	argv: process.argv.slice(2),
	noNest: process.env.PI_ANTIGRAVITY_NO_NEST,
	agentDir: process.env.PI_CODING_AGENT_DIR,
	cwd: process.cwd(),
}) + "\\n");
process.stdout.write("answer:" + process.argv.slice(2).join("|") + "\\n");
`);

	const child = spawn(process.execPath, ["--no-warnings", mcpServerPath], {
		cwd: projectDir,
		stdio: ["pipe", "pipe", "pipe"],
		env: {
			...process.env,
			PI_MEMORY_DIR: memoryDir,
			PI_ANTIGRAVITY_CWD: projectDir,
			PI_ANTIGRAVITY_PI_BIN: fakePi,
			PI_CODING_AGENT_DIR: agentDir,
			PI_LAUNCHER_CONFIG: launcherConfig,
		},
	});
	let stderr = "";
	child.stderr.on("data", (chunk) => { stderr += String(chunk); });
	const pending = new Map<number, { resolve: (msg: any) => void; reject: (err: Error) => void }>();
	child.on("exit", (code, signal) => {
		for (const [, p] of pending) {
			p.reject(new Error(`mcp-server exited early (code=${code}, signal=${signal}): ${stderr}`));
		}
		pending.clear();
	});
	const rl = createInterface({ input: child.stdout });
	t.after(() => {
		rl.close();
		child.kill("SIGTERM");
	});
	rl.on("line", (line) => {
		const msg = JSON.parse(line);
		const entry = pending.get(msg.id);
		if (entry) {
			pending.delete(msg.id);
			entry.resolve(msg);
		}
	});
	let nextId = 1;
	const rpc = (method: string, params: Record<string, unknown> = {}) =>
		new Promise<any>((resolve, reject) => {
			const id = nextId++;
			pending.set(id, { resolve, reject });
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});

	const initRes = await rpc("initialize", { protocolVersion: "2024-11-05" });
	assert.equal(initRes.result.serverInfo.name, "pi-session");

	const listRes = await rpc("tools/list");
	assert.deepEqual(listRes.result.tools.map((tool: any) => tool.name), ["memory_read", "memory_write", "ask_pi_model"]);

	// memory_read (initially empty)
	const readEmpty = await rpc("tools/call", { name: "memory_read", arguments: {} });
	assert.equal(readEmpty.result.isError, undefined);
	assert.match(readEmpty.result.content[0].text, /\(empty\)/);

	// memory_write set_section + replace + secret rejection
	const writeSec = await rpc("tools/call", {
		name: "memory_write",
		arguments: { action: "set_section", section: "Ports", content: "- Web on 4321." },
	});
	assert.equal(writeSec.result.isError, undefined);
	assert.match(writeSec.result.content[0].text, /Added section "Ports"/);

	const replaceRes = await rpc("tools/call", {
		name: "memory_write",
		arguments: { action: "replace", old_text: "4321", new_text: "4322" },
	});
	assert.equal(replaceRes.result.isError, undefined);
	const readAfter = await rpc("tools/call", { name: "memory_read", arguments: {} });
	assert.match(readAfter.result.content[0].text, /Web on 4322/);

	const secretRes = await rpc("tools/call", {
		name: "memory_write",
		arguments: { action: "set_section", section: "Auth", content: "api_key = supersecret123" },
	});
	assert.equal(secretRes.result.isError, true);
	assert.match(secretRes.result.content[0].text, /looks like a secret/);

	// ask_pi_model blocks antigravity models (case-insensitive)
	for (const blocked of ["antigravity", "ANTIGRAVITY", "antigravity/gemini-4-neon", "Antigravity/claude-opus-5-5", "antigravity:high"]) {
		const res = await rpc("tools/call", {
			name: "ask_pi_model",
			arguments: { model: blocked, prompt: "hi" },
		});
		assert.equal(res.result.isError, true, blocked);
		assert.match(res.result.content[0].text, /Refusing to invoke Antigravity model/i);
	}

	// ask_pi_model with provider/model (contains /)
	const modelCall = await rpc("tools/call", {
		name: "ask_pi_model",
		arguments: { model: "openai/gpt-5.4", thinking: "high", prompt: "say hello" },
	});
	assert.equal(modelCall.result.isError, undefined);
	assert.match(modelCall.result.content[0].text, /^answer:-p\|--no-session\|--no-tools\|--no-context-files\|--model\|openai\/gpt-5\.4\|--thinking\|high\|say hello$/);

	// ask_pi_model with configured launcher alias (no /)
	const aliasCall = await rpc("tools/call", {
		name: "ask_pi_model",
		arguments: { model: "openai", prompt: "check alias" },
	});
	assert.equal(aliasCall.result.isError, undefined);
	assert.match(aliasCall.result.content[0].text, /^answer:openai\|-p\|--no-session\|--no-tools\|--no-context-files\|check alias$/);

	// ask_pi_model with `claude` shortcut passes through to `pi claude`
	const claudeAlias = await rpc("tools/call", {
		name: "ask_pi_model",
		arguments: { model: "claude", prompt: "check claude" },
	});
	assert.equal(claudeAlias.result.isError, undefined);
	assert.match(claudeAlias.result.content[0].text, /^answer:claude\|-p\|--no-session\|--no-tools\|--no-context-files\|check claude$/);

	// ask_pi_model auto-routes anthropic/claude-* to claude-bridge/* when pi-claude-bridge is loaded
	const claudeBridgeRoute = await rpc("tools/call", {
		name: "ask_pi_model",
		arguments: { model: "anthropic/claude-opus-5-5", prompt: "check bridge" },
	});
	assert.equal(claudeBridgeRoute.result.isError, undefined);
	assert.match(claudeBridgeRoute.result.content[0].text, /^answer:-p\|--no-session\|--no-tools\|--no-context-files\|--model\|claude-bridge\/claude-opus-5-5\|check bridge$/);

	// ask_pi_model fails closed on unrecognized aliases instead of falling back to default model
	const unknownAlias = await rpc("tools/call", {
		name: "ask_pi_model",
		arguments: { model: "opus55", prompt: "should not fall back" },
	});
	assert.equal(unknownAlias.result.isError, true);
	assert.match(unknownAlias.result.content[0].text, /Unknown Pi alias "opus55"/);
	assert.match(unknownAlias.result.content[0].text, /claude-bridge\/claude-opus-5-5/);

	const piCalls = readJsonLines(fakePiRecord);
	assert.equal(piCalls.length, 4);
	assert.equal(piCalls.every((c) => c.noNest === "1"), true);
});

test("antigravity-chat extension skips registration when PI_ANTIGRAVITY_NO_NEST=1", async (t) => {
	const saved = process.env[ANTIGRAVITY_NO_NEST_ENV];
	process.env[ANTIGRAVITY_NO_NEST_ENV] = "1";
	t.after(() => {
		if (saved === undefined) delete process.env[ANTIGRAVITY_NO_NEST_ENV];
		else process.env[ANTIGRAVITY_NO_NEST_ENV] = saved;
	});

	let registered = false;
	await antigravityChatExtension({
		registerProvider() { registered = true; },
		registerCommand() {},
		registerEntryRenderer() {},
		on() { return () => {}; },
	} as any);
	assert.equal(registered, false);
});

test("antigravity-chat extension lifecycle, streaming, tool hiding, compaction cancel, /agy-mode, and /resume", posixOnly, async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-ext-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const logFile = path.join(dir, "ext-acp-log.jsonl");
	const fakeAgy = createFakeAgyBinary(dir, logFile);

	const savedBin = process.env.PI_ANTIGRAVITY_BIN;
	const savedNoNest = process.env[ANTIGRAVITY_NO_NEST_ENV];
	process.env.PI_ANTIGRAVITY_BIN = fakeAgy;
	delete process.env[ANTIGRAVITY_NO_NEST_ENV];
	resetAntigravityModelCache();
	t.after(() => {
		if (savedBin === undefined) delete process.env.PI_ANTIGRAVITY_BIN;
		else process.env.PI_ANTIGRAVITY_BIN = savedBin;
		if (savedNoNest === undefined) delete process.env[ANTIGRAVITY_NO_NEST_ENV];
		else process.env[ANTIGRAVITY_NO_NEST_ENV] = savedNoNest;
		resetAntigravityModelCache();
	});

	const providers = new Map<string, any>();
	const commands = new Map<string, any>();
	const handlers = new Map<string, any>();
	const renderers = new Map<string, any>();
	const appendedEntries: Array<{ type: "custom"; customType: string; data: any }> = [];
	let activeTools = ["read", "write", "bash"];
	let sessionName: string | undefined;

	const piMock = {
		registerProvider(name: string, config: any) { providers.set(name, config); },
		registerCommand(name: string, opts: any) { commands.set(name, opts); },
		registerEntryRenderer(customType: string, renderer: any) { renderers.set(customType, renderer); },
		on(event: string, handler: any) { handlers.set(event, handler); return () => {}; },
		getActiveTools: () => [...activeTools],
		setActiveTools: (tools: string[]) => { activeTools = [...tools]; },
		appendEntry(customType: string, data: any) { appendedEntries.push({ type: "custom", customType, data }); },
		getSessionName: () => sessionName,
		setSessionName: (name: string) => { sessionName = name; },
	};

	await antigravityChatExtension(piMock as any);

	const provider = providers.get("antigravity");
	assert.ok(provider, "antigravity provider registered");
	assert.equal(provider.api, "antigravity-acp");
	assert.equal(provider.models[0].id, "gemini-4-neon");
	assert.equal(provider.models[1].id, "claude-opus-5-5");

	const widgetHistory: Array<{ key: string; set: boolean }> = [];
	const statusHistory: Array<{ key: string; value: string | undefined }> = [];
	const workingMessages: Array<string | undefined> = [];
	const notifications: string[] = [];
	const selectCalls: Array<{ title: string; options: string[] }> = [];

	const agyModel = { id: "gemini-4-neon", name: "Gemini 4 Neon", api: "antigravity-acp", provider: "antigravity", baseUrl: "acp://antigravity" } as any;
	const otherModel = { id: "gpt-5.4", name: "GPT-5.4", api: "openai-responses", provider: "openai", baseUrl: "https://api.openai.com" } as any;

	const makeCtx = (model: any, hasUI = true) => ({
		cwd: dir,
		hasUI,
		model,
		thinkingLevel: "high",
		sessionManager: { getBranch: () => [...appendedEntries] },
		ui: {
			setWidget(key: string, content: any) { widgetHistory.push({ key, set: content !== undefined }); },
			setStatus(key: string, text: string | undefined) { statusHistory.push({ key, value: text }); },
			setWorkingMessage(msg?: string) { workingMessages.push(msg); },
			notify(msg: string) { notifications.push(msg); },
			async select(title: string, options: string[]) {
				selectCalls.push({ title, options });
				return options[0];
			},
		},
	});

	// session_start with antigravity model hides Pi tools and defaults to bypass mode
	const ctx = makeCtx(agyModel);
	await handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
	assert.deepEqual(activeTools, []);
	assert.equal(statusHistory.at(-1)?.value, "agy:bypass");

	// session_before_compact cancels for antigravity, allows for other providers
	assert.deepEqual(await handlers.get("session_before_compact")({}, ctx), { cancel: true });
	assert.equal(await handlers.get("session_before_compact")({}, makeCtx(otherModel)), undefined);

	// streamSimple in default bypass mode spawns `agy acp --dangerously-skip-permissions`,
	// sends ONLY latest user message, streams only thinking + text, and auto-approves permissions without ui.select
	const observedRawEvents: unknown[] = [];
	let payloadSeen: any;
	const stream = provider.streamSimple(
		agyModel,
		{
			messages: [
				{ role: "system", content: "DO NOT SEND THIS SYSTEM PROMPT", timestamp: 1 },
				{ role: "user", content: "old turn", timestamp: 2 },
				{ role: "user", content: "new turn __ASK_PERMISSION__", timestamp: 3 },
			],
		} as any,
		{
			reasoning: "medium",
			onPayload: (payload: any) => { payloadSeen = payload; return undefined; },
			onProviderStreamEvent: (ev: unknown) => { observedRawEvents.push(ev); },
		},
	);

	const events: any[] = [];
	for await (const ev of stream) events.push(ev);
	const finalMsg = await stream.result();

	assert.equal(finalMsg.stopReason, "stop");
	assert.equal(events[0].type, "start");
	assert.equal(events.some((e) => e.type.startsWith("toolcall_")), false);
	assert.equal(finalMsg.content.some((b: any) => b.type === "thinking" && b.thinking === "Thinking carefully."), true);
	assert.equal(finalMsg.content.some((b: any) => b.type === "text" && b.text.includes("Hello from agy")), true);
	assert.equal(
		finalMsg.content.some((b: any) => b.type === "text" && b.text.includes('perm={"outcome":"selected","optionId":"allow_once"}')),
		true,
	);
	assert.equal(finalMsg.usage.input, 210);
	assert.equal(finalMsg.usage.output, 45);
	assert.equal(finalMsg.usage.cacheRead, 100);
	assert.equal(finalMsg.usage.reasoning, 12);
	// Context occupancy (usage_update.used), not agy's turn-cumulative token sum.
	assert.equal(finalMsg.usage.totalTokens, 180);
	assert.equal(sessionName, "Fake Session Title");
	// Bypass mode never prompts via ui.select, and keeps status as agy:bypass even after ACP reports "default"
	assert.equal(selectCalls.length, 0);
	assert.equal(statusHistory.at(-1)?.value, "agy:bypass");
	assert.equal(observedRawEvents.length > 0, true);
	assert.deepEqual(payloadSeen.prompt, [{ type: "text", text: "new turn __ASK_PERMISSION__" }]);
	// Live widget was shown and cleared after turn
	assert.equal(widgetHistory.some((w) => w.set === true), true);
	assert.equal(widgetHistory.at(-1)?.set, false);
	assert.equal(workingMessages.at(-1), undefined);

	// Persisted entries: antigravity-session during session/new, and antigravity-activity after turn_end
	assert.equal(appendedEntries.find((e) => e.customType === ANTIGRAVITY_ACTIVITY_ENTRY), undefined);
	await handlers.get("turn_end")({ type: "turn_end" }, ctx);
	const sessionEntry = appendedEntries.find((e) => e.customType === ANTIGRAVITY_SESSION_ENTRY);
	const activityEntry = appendedEntries.find((e) => e.customType === ANTIGRAVITY_ACTIVITY_ENTRY);
	assert.equal(sessionEntry?.data.sessionId, "acp-session-1");
	assert.equal(sessionEntry?.data.mode, "bypass");
	assert.equal(activityEntry?.data.tools.length, 1);
	assert.equal(activityEntry?.data.steps.length, 2);

	// Entry renderer works in collapsed and expanded mode
	const renderer = renderers.get(ANTIGRAVITY_ACTIVITY_ENTRY);
	const fakeTheme = { fg: (_c: string, s: string) => s };
	const collapsedComponent = renderer(activityEntry, { expanded: false, keyHint: () => "ctrl+o to expand" }, fakeTheme);
	const expandedComponent = renderer(activityEntry, { expanded: true, keyHint: () => "" }, fakeTheme);
	assert.ok(collapsedComponent);
	assert.ok(expandedComponent);

	// Switching from bypass -> auto restarts agy acp without --dangerously-skip-permissions and resumes the session
	await commands.get("agy-mode").handler("auto", ctx);
	assert.equal(statusHistory.at(-1)?.value, "agy:auto");

	// In auto mode, non-exempt permissions prompt via ui.select
	const autoPromptStream = provider.streamSimple(
		agyModel,
		{ messages: [{ role: "user", content: "run tests __ASK_PERMISSION__", timestamp: 3.5 }] } as any,
		{ reasoning: "low" },
	);
	for await (const _ of autoPromptStream) { /* consume */ }
	assert.equal(selectCalls.length, 1);
	assert.match(selectCalls[0].title, /Run npm test/);

	// In auto mode, pi-session MCP permissions are auto-approved without prompting UI
	const autoMcpStream = provider.streamSimple(
		agyModel,
		{ messages: [{ role: "user", content: "read mem __ASK_PI_MCP_PERMISSION__", timestamp: 4 }] } as any,
		{ reasoning: "low" },
	);
	for await (const _ of autoMcpStream) { /* consume */ }
	const autoMcpMsg = await autoMcpStream.result();
	assert.equal(selectCalls.length, 1);
	assert.equal(
		autoMcpMsg.content.some((b: any) => b.type === "text" && b.text.includes('perm={"outcome":"selected","optionId":"allow_once"}')),
		true,
	);

	// In auto mode, a plain `pi` subagent command is auto-approved; chained commands still prompt
	const runCommandPermission = async (command: string, timestamp: number) => {
		const s = provider.streamSimple(
			agyModel,
			{ messages: [{ role: "user", content: "__ASK_COMMAND_PERMISSION__:" + command, timestamp }] } as any,
			{ reasoning: "low" },
		);
		for await (const _ of s) { /* consume */ }
		return s.result();
	};
	const subagentMsg = await runCommandPermission('pi -p --no-session --model claude-bridge/claude-opus-5-5 @/tmp/worker.md "Follow the attached prompt file."', 4.1);
	assert.equal(selectCalls.length, 1);
	assert.equal(
		subagentMsg.content.some((b: any) => b.type === "text" && b.text.includes('perm={"outcome":"selected","optionId":"allow_once"}')),
		true,
	);
	for (const [i, command] of ["pi -p x; rm -rf /tmp/y", "pi -p x && curl example.com", "pi -p $(cat secret)", "pipx run thing"].entries()) {
		await runCommandPermission(command, 4.2 + i / 100);
		assert.equal(selectCalls.length, 2 + i, command);
	}
	selectCalls.length = 1;

	// /agy-mode updates status and sends session/set_mode (without restarting when staying outside bypass)
	await commands.get("agy-mode").handler("plan", ctx);
	assert.equal(statusHistory.at(-1)?.value, "agy:plan");

	// Outside auto/bypass mode, pi-session MCP permissions prompt via ctx.ui.select
	const planMcpStream = provider.streamSimple(
		agyModel,
		{ messages: [{ role: "user", content: "read mem __ASK_PI_MCP_PERMISSION__", timestamp: 4.5 }] } as any,
		{ reasoning: "low" },
	);
	for await (const _ of planMcpStream) { /* consume */ }
	assert.equal(selectCalls.length, 2);

	// Switching away restores Pi tools; switching back hides them again
	await handlers.get("model_select")({ type: "model_select", model: otherModel, previousModel: agyModel, source: "set" }, makeCtx(otherModel));
	assert.deepEqual(activeTools, ["read", "write", "bash"]);
	assert.equal(statusHistory.at(-1)?.value, undefined);

	await handlers.get("model_select")({ type: "model_select", model: agyModel, previousModel: otherModel, source: "set" }, ctx);
	assert.deepEqual(activeTools, []);

	// Simulate /resume: session_start with reason "resume" closes old client and next turn calls session/resume + reapplies model/thought_level/mode
	await handlers.get("session_start")({ type: "session_start", reason: "resume" }, ctx);
	const resumeStream = provider.streamSimple(
		agyModel,
		{ messages: [{ role: "user", content: "after resume", timestamp: 5 }] } as any,
		{ reasoning: "low" },
	);
	for await (const _ of resumeStream) { /* consume */ }
	assert.equal((await resumeStream.result()).stopReason, "stop");

	// Switching back to bypass restarts agy acp WITH --dangerously-skip-permissions and resumes the session in default ACP mode
	await commands.get("agy-mode").handler("bypass", ctx);
	assert.equal(statusHistory.at(-1)?.value, "agy:bypass");
	const backToBypassStream = provider.streamSimple(
		agyModel,
		{ messages: [{ role: "user", content: "back in bypass __ASK_PERMISSION__", timestamp: 5.5 }] } as any,
		{ reasoning: "low" },
	);
	for await (const _ of backToBypassStream) { /* consume */ }
	assert.equal(selectCalls.length, 2);
	assert.equal(statusHistory.at(-1)?.value, "agy:bypass");

	// Verify ACP log: spawns used --dangerously-skip-permissions only for bypass, NEVER received system prompt,
	// called session/resume, and re-applied model/thought_level/mode
	const log = readJsonLines(logFile);
	const spawns = log.filter((e) => e.dir === "spawn").map((e) => e.argv);
	assert.deepEqual(spawns, [
		["acp", "--dangerously-skip-permissions"],
		["acp"],
		["acp"],
		["acp", "--dangerously-skip-permissions"],
	]);
	const serializedLog = JSON.stringify(log);
	assert.equal(serializedLog.includes("DO NOT SEND THIS SYSTEM PROMPT"), false);
	assert.equal(serializedLog.includes("old turn"), false);
	const resumeIndices = log
		.map((e, idx) => (e.dir === "in" && e.msg.method === "session/resume" && e.msg.params.sessionId === "acp-session-1" ? idx : -1))
		.filter((idx) => idx >= 0);
	assert.equal(resumeIndices.length, 3);
	// Second resume is the explicit /resume while in plan mode
	const planResumeAfter = log.slice(resumeIndices[1] + 1, resumeIndices[2]).filter((e) => e.dir === "in").map((e) => e.msg);
	assert.ok(planResumeAfter.some((m) => m.method === "session/set_config_option" && m.params.configId === "model" && m.params.value === "gemini-4-neon"));
	assert.ok(planResumeAfter.some((m) => m.method === "session/set_config_option" && m.params.configId === "thought_level" && m.params.value === "low"));
	assert.ok(planResumeAfter.some((m) => m.method === "session/set_mode" && m.params.modeId === "plan"));
	// Third resume is switching back from plan -> bypass (resets ACP mode to "default" while running with --dangerously-skip-permissions)
	const bypassResumeAfter = log.slice(resumeIndices[2] + 1).filter((e) => e.dir === "in").map((e) => e.msg);
	assert.ok(bypassResumeAfter.some((m) => m.method === "session/set_mode" && m.params.modeId === "default"));

	// AbortSignal sends session/cancel and emits error with reason "aborted"
	const ac = new AbortController();
	const abortStream = provider.streamSimple(
		agyModel,
		{ messages: [{ role: "user", content: "__HOLD_FOR_CANCEL__", timestamp: 6 }] } as any,
		{ signal: ac.signal },
	);
	const abortEvents: any[] = [];
	for await (const ev of abortStream) {
		abortEvents.push(ev);
		if (ev.type === "text_delta") ac.abort();
	}
	const abortedResult = await abortStream.result();
	assert.equal(abortedResult.stopReason, "aborted");
	assert.equal(abortEvents.at(-1)?.type, "error");
	assert.equal(abortEvents.at(-1)?.reason, "aborted");

	// Clean shutdown
	await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
});
