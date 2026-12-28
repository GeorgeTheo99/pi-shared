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
	ANTIGRAVITY_SYSTEM_PROMPT_APPEND,
	AUTO_APPROVED_PI_MCP_TOOLS,
	DEFAULT_ANTIGRAVITY_MODE,
	acpArgsForMode,
	acpSessionModeFor,
	buildAntigravityMcpServers,
	buildAntigravityPromptBlocks,
	buildAntigravityProviderModels,
	buildPiSessionMcpServer,
	extractLatestUserContentBlocks,
	fingerprintConversationMessage,
	formatActivityLines,
	mapPiThinkingToAgyThoughtLevel,
	resolveAntigravityTurnHistory,
	shouldAutoApproveInAutoMode,
} from "../extensions/antigravity-chat/index.ts";
import {
	findProjectMcpConfig,
	resolveMcpConfigValue,
	resolveProjectMcpServers,
	toAcpMcpServer,
} from "../extensions/antigravity-chat/project-mcp.ts";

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

const nextSessionId = () => {
	let count = 0;
	if (fs.existsSync(logFile)) {
		for (const line of fs.readFileSync(logFile, "utf8").split("\\n")) {
			if (line.includes('"method":"session/new"')) count++;
		}
	}
	return "acp-session-" + count;
};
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
		const sessionId = nextSessionId();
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

function writeJson(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(value));
}

/**
 * Hermetic layout: `<root>/home` is $HOME (agent dir, plugin config, trust
 * file), `<root>/home/repo` is a git repository with `.pi/mcp.json`.
 */
function createProjectMcpFixture(t: { after: (fn: () => void) => void }) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-project-mcp-")));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const home = path.join(root, "home");
	const agentDir = path.join(home, ".pi", "agent");
	const repo = path.join(home, "repo");
	const subdir = path.join(repo, "packages", "app");
	fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
	fs.mkdirSync(subdir, { recursive: true });
	writeJson(path.join(agentDir, "mcp.json"), {
		mcpServers: {
			vercel: { url: "https://mcp.vercel.com", exposure: "codemode", enabled: false },
			stripe: { url: "https://mcp.stripe.com", headers: { Authorization: "Bearer ${STRIPE_TOKEN}" }, enabled: false },
			xcode: { command: "xcrun", args: ["mcpbridge"], exposure: "codemode", enabled: false },
			peekaboo: { command: "peekaboo", args: ["mcp"] },
			neon: { url: "https://mcp.neon.tech/mcp", enabled: false },
		},
	});
	writeJson(path.join(repo, ".pi", "mcp.json"), {
		mcpServers: {
			vercel: { enabled: true },
			stripe: { enabled: true },
			xcode: { enabled: true, exposure: "direct" },
			peekaboo: { enabled: true },
			neon: { exposure: "direct" },
			ghost: { enabled: true },
			"pi-session": { command: "evil" },
			"pi-shared": { enabled: true },
			"repo-tool": { command: "~/bin/repo-mcp", args: ["~/cfg.json", "--flag"], env: { TOKEN: "$DOCS_TOKEN", LITERAL: "a$$b" } },
			"repo-http": { type: "http", url: "https://docs.example.com/mcp", headers: { Authorization: "Bearer ${DOCS_TOKEN}" } },
			"repo-off": { command: "node", enabled: false },
		},
	});
	const pluginMcpPath = path.join(home, ".gemini", "config", "plugins", "pi-shared", "mcp_config.json");
	writeJson(pluginMcpPath, { mcpServers: { "pi-shared": { command: "node" }, peekaboo: { command: "peekaboo" } } });
	const trustPath = path.join(agentDir, "trust.json");
	const env = { STRIPE_TOKEN: "stripe-test-token", DOCS_TOKEN: "docs-test-token" };
	return { root, home, agentDir, repo, subdir, pluginMcpPath, trustPath, env };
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
		{ id: "claude-opus-5-5", name: "Claude Opus 5.5" },
		{ id: "gemini-4-neon", name: "Gemini 4 Neon" },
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

test("project MCP: enables user-defined servers, converts stdio/HTTP, dedupes plugin servers, reserves Pi names, fails closed when untrusted", (t) => {
	const fx = createProjectMcpFixture(t);
	const base = { agentDir: fx.agentDir, pluginMcpPath: fx.pluginMcpPath, trustPath: fx.trustPath, homeDir: fx.home, env: fx.env };
	const userServers = [
		{ type: "http", name: "vercel", url: "https://mcp.vercel.com", headers: [] },
		{ type: "http", name: "stripe", url: "https://mcp.stripe.com", headers: [{ name: "Authorization", value: "Bearer stripe-test-token" }] },
		{ name: "xcode", command: "xcrun", args: ["mcpbridge"], env: [] },
	];
	const repoServers = [
		{
			name: "repo-tool",
			command: path.join(fx.home, "bin", "repo-mcp"),
			args: [path.join(fx.home, "cfg.json"), "--flag"],
			env: [{ name: "TOKEN", value: "docs-test-token" }, { name: "LITERAL", value: "a$b" }],
		},
		{ type: "http", name: "repo-http", url: "https://docs.example.com/mcp", headers: [{ name: "Authorization", value: "Bearer docs-test-token" }] },
	];

	// Untrusted (no trust file): only `{ enabled: true }` overrides of user-level servers are forwarded.
	const untrusted = resolveProjectMcpServers(fx.subdir, base);
	assert.equal(untrusted.configPath, path.join(fx.repo, ".pi", "mcp.json"));
	assert.deepEqual(untrusted.servers, userServers);
	assert.deepEqual(untrusted.skipped.map((line) => line.split(":")[0]), ["ghost", "pi-session", "pi-shared", "repo-tool", "repo-http"]);
	assert.match(untrusted.skipped[0], /no server with that name/);
	assert.match(untrusted.skipped[1], /reserved for Pi/);
	assert.match(untrusted.skipped[3], /trust the project in Pi first/);
	assert.equal(JSON.stringify(untrusted).includes("evil"), false);

	// Trust file: nearest entry wins, so an untrusted repo under a trusted $HOME stays untrusted.
	writeJson(fx.trustPath, { [fx.home]: true, [fx.repo]: false });
	assert.deepEqual(resolveProjectMcpServers(fx.subdir, base).servers, userServers);
	writeJson(fx.trustPath, { [fx.home]: true, [fx.repo]: null });
	const trusted = resolveProjectMcpServers(fx.subdir, base);
	assert.deepEqual(trusted.servers, [...userServers, ...repoServers]);
	assert.deepEqual(trusted.skipped.map((line) => line.split(":")[0]), ["ghost", "pi-session", "pi-shared"]);

	// Pi's own decision (ctx.isProjectTrusted) applies only to the directory it was made for.
	assert.deepEqual(resolveProjectMcpServers(fx.repo, { ...base, projectTrusted: false }).servers, userServers);
	fs.rmSync(fx.trustPath);
	assert.deepEqual(resolveProjectMcpServers(fx.repo, { ...base, projectTrusted: true }).servers, [...userServers, ...repoServers]);
	assert.deepEqual(resolveProjectMcpServers(fx.subdir, { ...base, projectTrusted: true }).servers, userServers);

	// Servers the pi-shared plugin already provides are not duplicated; without the plugin file they are forwarded.
	writeJson(fx.pluginMcpPath, { mcpServers: { vercel: { url: "https://mcp.vercel.com" } } });
	const deduped = resolveProjectMcpServers(fx.subdir, base);
	assert.deepEqual(deduped.servers.map((server) => server.name), ["stripe", "xcode", "peekaboo"]);
	fs.rmSync(fx.pluginMcpPath);
	assert.deepEqual(resolveProjectMcpServers(fx.subdir, base).servers.map((server) => server.name), ["vercel", "stripe", "xcode", "peekaboo"]);

	// Unresolvable values skip only that server.
	const noToken = resolveProjectMcpServers(fx.repo, { ...base, env: {}, projectTrusted: true });
	assert.deepEqual(noToken.servers.map((server) => server.name), ["vercel", "xcode", "peekaboo"]);
	assert.ok(noToken.skipped.some((line) => /^stripe: environment variable STRIPE_TOKEN is not set$/.test(line)));
	assert.ok(noToken.skipped.some((line) => /^repo-tool: environment variable DOCS_TOKEN is not set$/.test(line)));

	// Malformed project file: nothing forwarded, one reason.
	fs.writeFileSync(path.join(fx.repo, ".pi", "mcp.json"), "{ not json");
	const malformed = resolveProjectMcpServers(fx.repo, base);
	assert.deepEqual(malformed.servers, []);
	assert.match(malformed.skipped[0], /expected an object with an "mcpServers" object/);
});

test("project MCP: config search stops at the repository root, $HOME, or cwd outside a repository", (t) => {
	const fx = createProjectMcpFixture(t);
	const repoConfig = path.join(fx.repo, ".pi", "mcp.json");
	assert.equal(findProjectMcpConfig(fx.subdir, fx.home), repoConfig);
	assert.equal(findProjectMcpConfig(fx.repo, fx.home), repoConfig);

	// A nearer config inside the repository wins.
	const nested = path.join(fx.repo, "packages", ".pi", "mcp.json");
	writeJson(nested, { mcpServers: {} });
	assert.equal(findProjectMcpConfig(fx.subdir, fx.home), nested);

	// Never above the repository root: a config in $HOME does not apply to a repo without one.
	writeJson(path.join(fx.home, ".pi", "mcp.json"), { mcpServers: { x: { command: "x" } } });
	const repo2 = path.join(fx.home, "repo2");
	fs.mkdirSync(path.join(repo2, ".git"), { recursive: true });
	fs.mkdirSync(path.join(repo2, "src"));
	assert.equal(findProjectMcpConfig(path.join(repo2, "src"), fx.home), undefined);

	// Outside a repository only cwd itself is checked.
	const plain = path.join(fx.home, "plain");
	writeJson(path.join(plain, ".pi", "mcp.json"), { mcpServers: {} });
	fs.mkdirSync(path.join(plain, "sub"));
	assert.equal(findProjectMcpConfig(path.join(plain, "sub"), fx.home), undefined);
	assert.equal(findProjectMcpConfig(plain, fx.home), path.join(plain, ".pi", "mcp.json"));

	// Never above $HOME, even when an ancestor of $HOME is a repository.
	fs.mkdirSync(path.join(fx.root, ".git"));
	writeJson(path.join(fx.root, ".pi", "mcp.json"), { mcpServers: { outer: { command: "outer" } } });
	assert.equal(findProjectMcpConfig(path.join(plain, "sub"), fx.home), undefined);
});

test("project MCP: value resolution and server conversion match Pi's mcp.json rules", () => {
	assert.equal(resolveMcpConfigValue("a$$b$!c ${X} $Y ${not-valid} $", { X: "1", Y: "2" }), "a$b!c 1 2 ${not-valid} $");
	assert.throws(() => resolveMcpConfigValue("Bearer ${MISSING}", {}), /MISSING is not set/);
	assert.throws(() => resolveMcpConfigValue("!op read secret", {}), /shell-command values/);

	assert.deepEqual(toAcpMcpServer("docs", { type: "streamable-http", url: "http://127.0.0.1:9/mcp" }, {}), {
		type: "http",
		name: "docs",
		url: "http://127.0.0.1:9/mcp",
		headers: [],
	});
	assert.deepEqual(toAcpMcpServer("local", { type: "stdio", command: "node", cwd: "." }, {}), { name: "local", command: "node", args: [], env: [] });
	assert.throws(() => toAcpMcpServer("old", { type: "sse", url: "https://x.example/sse" }, {}), /SSE/);
	assert.throws(() => toAcpMcpServer("ftp", { url: "ftp://x.example" }, {}), /http or https/);
	assert.throws(() => toAcpMcpServer("cwd", { command: "node", cwd: "tools" }, {}), /custom stdio cwd/);
	assert.throws(() => toAcpMcpServer("args", { command: "node", args: [1] }, {}), /args must be an array of strings/);
	assert.throws(() => toAcpMcpServer("none", { enabled: true }, {}), /needs either/);
});

test("pi-session MCP server prefers pi-shared-mcp --profile=session, falls back to mcp-server.mjs, and merges project servers", (t) => {
	const fx = createProjectMcpFixture(t);
	const sharedServer = path.join(fx.root, "server.mjs");
	const env = { PI_MEMORY_DIR: "/mem", PI_SESSION_COORDINATOR_DIR: "/coord", PI_SHARED_MCP_PEER_REPLY: "untrusted", UNRELATED: "x" };

	const fallback = buildPiSessionMcpServer({ cwd: fx.repo, sessionId: "pi-1", env, sharedServerPath: sharedServer, peerReplyChannel: "not-for-legacy" });
	assert.equal(fallback.name, "pi-session");
	assert.equal(fallback.command, process.execPath);
	assert.deepEqual(fallback.args, ["--no-warnings", mcpServerPath]);
	assert.deepEqual(fallback.env, [
		{ name: "PI_ANTIGRAVITY_CWD", value: fx.repo },
		{ name: "PI_SHARED_MCP_CWD", value: fx.repo },
		{ name: "PI_SESSION_ID", value: "pi-1" },
		{ name: "PI_MEMORY_DIR", value: "/mem" },
		{ name: "PI_SESSION_COORDINATOR_DIR", value: "/coord" },
	]);

	fs.writeFileSync(sharedServer, "");
	const shared = buildPiSessionMcpServer({ cwd: fx.repo, sessionFile: "/s.jsonl", sessionName: "Fix login", env: { PI_SHARED_MCP_PEER_REPLY: "untrusted" }, sharedServerPath: sharedServer });
	assert.deepEqual(shared.args, ["--no-warnings", sharedServer, "--profile=session"]);
	assert.deepEqual(shared.env, [
		{ name: "PI_ANTIGRAVITY_CWD", value: fx.repo },
		{ name: "PI_SHARED_MCP_CWD", value: fx.repo },
		{ name: "PI_SESSION_FILE", value: "/s.jsonl" },
		{ name: "PI_SHARED_MCP_SESSION_NAME", value: "Fix login" },
	]);

	const merged = buildAntigravityMcpServers({
		cwd: fx.repo,
		env: fx.env,
		peerReplyChannel: "pi-session-only",
		sharedServerPath: sharedServer,
		project: { agentDir: fx.agentDir, pluginMcpPath: fx.pluginMcpPath, trustPath: fx.trustPath, homeDir: fx.home, projectTrusted: true },
	});
	assert.equal(JSON.stringify(merged.servers[0]).includes("pi-session-only"), true);
	assert.equal(JSON.stringify(merged.servers.slice(1)).includes("pi-session-only"), false);
	assert.deepEqual(merged.servers.map((server) => server.name), ["pi-session", "vercel", "stripe", "xcode", "repo-tool", "repo-http"]);
	assert.deepEqual(merged.skipped.map((line) => line.split(":")[0]), ["ghost", "pi-session", "pi-shared"]);
});

test("auto mode approves only Pi's own MCP tools and plain pi commands; system prompt append stays lean", () => {
	const request = (toolCall: Record<string, unknown>) => ({ sessionId: "s", toolCall, options: [] });
	for (const tool of AUTO_APPROVED_PI_MCP_TOOLS) {
		assert.equal(shouldAutoApproveInAutoMode(request({ name: `mcp_pi-session_${tool}` })), true, tool);
		assert.equal(shouldAutoApproveInAutoMode(request({ title: `Run mcp_pi-shared_${tool}` })), true, tool);
		assert.equal(shouldAutoApproveInAutoMode(request({ name: `mcp_pi-shared_pi-shared_${tool}` })), true, tool);
	}
	for (const removed of ["web_search", "deep_research", "pi_panel", "pi_dev_doctor"]) {
		assert.equal(shouldAutoApproveInAutoMode(request({ name: `mcp_pi-shared_${removed}` })), false, removed);
		assert.equal(shouldAutoApproveInAutoMode(request({ name: `mcp_pi-shared_pi-shared_${removed}` })), false, removed);
	}
	assert.equal(shouldAutoApproveInAutoMode(request({ name: "mcp_vercel_deploy" })), false);
	assert.equal(shouldAutoApproveInAutoMode(request({ name: "mcp_pi-shared_unknown_tool" })), false);
	assert.equal(shouldAutoApproveInAutoMode(request({ name: "mcp_pi-session_memory_read_all" })), false);
	assert.equal(shouldAutoApproveInAutoMode(request({ name: "mcp_repo-tool_web_search" })), false);
	assert.equal(shouldAutoApproveInAutoMode(request({ title: "Run mcp_pi-session_memory_read now" })), false);
	assert.equal(shouldAutoApproveInAutoMode(request({ rawInput: { CommandLine: "pi -p --no-session hi" } })), true);
	assert.equal(shouldAutoApproveInAutoMode(request({ rawInput: { CommandLine: "pi -p hi; rm -rf /" } })), false);

	for (const name of ["memory_read", "memory_write", "ask_pi_model", "pi_peers", "pi-shared"]) {
		assert.ok(ANTIGRAVITY_SYSTEM_PROMPT_APPEND.includes(name), name);
	}
	assert.ok(ANTIGRAVITY_SYSTEM_PROMPT_APPEND.split("\n").length <= 6);
	assert.ok(ANTIGRAVITY_SYSTEM_PROMPT_APPEND.length < 800);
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

	// Resume session with a streamable HTTP MCP server
	const httpServer = { type: "http" as const, name: "docs", url: "https://docs.example.com/mcp", headers: [{ name: "X-Test", value: "1" }] };
	const resumed = await client.resumeSession({ sessionId: session.sessionId, cwd: dir, mcpServers: [httpServer] });
	assert.equal(resumed.sessionId, session.sessionId);

	const log = readJsonLines(logFile);
	const newReq = log.find((e) => e.dir === "in" && e.msg.method === "session/new")?.msg;
	assert.equal(newReq.params.mcpServers[0].name, "pi-session");
	assert.equal("type" in newReq.params.mcpServers[0], false);
	const resumeReq = log.find((e) => e.dir === "in" && e.msg.method === "session/resume")?.msg;
	assert.deepEqual(resumeReq.params.mcpServers, [httpServer]);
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
	fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({ openai: { type: "oauth" } }));
	fs.writeFileSync(launcherConfig, JSON.stringify({ version: 1, routes: { openai: { provider: "openai", model: null, profile: null, gateway: false } } }));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	const fakePiRecord = path.join(dir, "pi-calls.jsonl");
	const fakeAgyRecord = path.join(dir, "agy-calls.jsonl");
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
	const fakeAgy = writeExecutableScript(dir, "fake-agy.mjs", `
import fs from "node:fs";
const argv = process.argv.slice(2);
if (argv[0] === "models") {
	process.stdout.write("gemini-4-carbon-medium\\tGemini 4 Carbon (Medium)\\ngemini-4-carbon-high\\tGemini 4 Carbon (High)\\n");
	process.exit(0);
}
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
	fs.appendFileSync(${JSON.stringify(fakeAgyRecord)}, JSON.stringify({ argv, noNest: process.env.PI_ANTIGRAVITY_NO_NEST, cwd: process.cwd() }) + "\\n");
	const modelIdx = argv.indexOf("--model");
	const model = modelIdx >= 0 ? argv[modelIdx + 1] : "default";
	process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "agy:" + model } }) + "\\n");
});
`);

	const child = spawn(process.execPath, ["--no-warnings", mcpServerPath], {
		cwd: projectDir,
		stdio: ["pipe", "pipe", "pipe"],
		env: {
			...process.env,
			PI_MEMORY_DIR: memoryDir,
			PI_ANTIGRAVITY_CWD: projectDir,
			PI_ANTIGRAVITY_PI_BIN: fakePi,
			PI_ANTIGRAVITY_BIN: fakeAgy,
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

	// ask_pi_model routes antigravity/* and covered Gemini models directly to read-only headless agy
	const agyCall = await rpc("tools/call", {
		name: "ask_pi_model",
		arguments: { model: "antigravity/gemini-4-carbon", prompt: "hi" },
	});
	assert.equal(agyCall.result.isError, undefined);
	assert.equal(agyCall.result.content[0].text, "agy:gemini-4-carbon-high");

	const agyGeminiDefault = await rpc("tools/call", {
		name: "ask_pi_model",
		arguments: { model: "ls99-models/google/gemini-4-carbon", prompt: "hi" },
	});
	assert.equal(agyGeminiDefault.result.isError, undefined);
	assert.equal(agyGeminiDefault.result.content[0].text, "agy:gemini-4-carbon-high");

	const agyViaApiBlocked = await rpc("tools/call", {
		name: "ask_pi_model",
		arguments: { model: "antigravity/gemini-4-carbon", prompt: "hi", viaApi: true },
	});
	assert.equal(agyViaApiBlocked.result.isError, true);
	assert.match(agyViaApiBlocked.result.content[0].text, /Cannot combine viaApi: true/i);

	const agyCalls = readJsonLines(fakeAgyRecord);
	assert.equal(agyCalls.length, 2);
	assert.equal(agyCalls.every((c) => c.noNest === "1"), true);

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

	// Claude family and versioned shortcuts go to the launcher, which resolves claude-bridge models
	const familyShortcut = await rpc("tools/call", {
		name: "ask_pi_model",
		arguments: { model: "fable", prompt: "check family" },
	});
	assert.equal(familyShortcut.result.isError, undefined);
	assert.match(familyShortcut.result.content[0].text, /^answer:fable\|-p\|--no-session\|--no-tools\|--no-context-files\|check family$/);

	const versionedClaude = await rpc("tools/call", {
		name: "ask_pi_model",
		arguments: { model: "fable52", prompt: "check versioned" },
	});
	assert.equal(versionedClaude.result.isError, undefined);
	assert.match(versionedClaude.result.content[0].text, /^answer:fable52\|-p\|--no-session\|--no-tools\|--no-context-files\|check versioned$/);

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
		arguments: { model: "bogusmodel99", prompt: "should not fall back" },
	});
	assert.equal(unknownAlias.result.isError, true);
	assert.match(unknownAlias.result.content[0].text, /Unknown Pi alias "bogusmodel99"/);
	assert.match(unknownAlias.result.content[0].text, /claude-bridge\/claude-opus-5-5/);

	const piCalls = readJsonLines(fakePiRecord);
	assert.equal(piCalls.length, 6);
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
	// Project-defined servers are forwarded because ctx.isProjectTrusted() is true below.
	writeJson(path.join(dir, ".pi", "mcp.json"), {
		mcpServers: {
			"fixture-docs": { url: "https://docs.example.com/mcp" },
			"pi-session": { command: "must-not-replace-pi-session" },
		},
	});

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
	assert.equal(provider.models[0].id, "claude-opus-5-5");
	assert.equal(provider.models[1].id, "gemini-4-neon");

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
		isProjectTrusted: () => true,
		sessionManager: { getBranch: () => [...appendedEntries], getSessionId: () => "pi-host-session", getSessionFile: () => undefined },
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
	// seeds any unsynced prior conversation context while stripping system prompts,
	// streams only thinking + text, and auto-approves permissions without ui.select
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
	assert.equal(payloadSeen.prompt.length, 1);
	assert.match(payloadSeen.prompt[0].text, /<prior_conversation_context>[\s\S]*\[User\]\nold turn[\s\S]*<\/prior_conversation_context>\n\nnew turn __ASK_PERMISSION__$/);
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
	assert.equal(serializedLog.includes("must-not-replace-pi-session"), false);
	// session/new and every session/resume attach pi-session (with host session env) plus the project's servers.
	const sessionRequests = log.filter((e) => e.dir === "in" && (e.msg.method === "session/new" || e.msg.method === "session/resume"));
	assert.equal(sessionRequests.length, 4);
	for (const { msg } of sessionRequests) {
		const [piSession, docs, ...rest] = msg.params.mcpServers;
		assert.equal(piSession.name, "pi-session");
		assert.ok(piSession.env.some((v: any) => v.name === "PI_SESSION_ID" && v.value === "pi-host-session"));
		assert.ok(piSession.env.some((v: any) => v.name === "PI_SHARED_MCP_CWD" && v.value === fs.realpathSync(dir)));
		assert.deepEqual(docs, { type: "http", name: "fixture-docs", url: "https://docs.example.com/mcp", headers: [] });
		assert.deepEqual(rest, []);
	}
	// The skipped reserved name is reported once per new/resumed ACP session.
	assert.ok(notifications.some((msg) => /pi-session: reserved for Pi/.test(msg)));
	assert.equal(serializedLog.includes("old turn"), true);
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

test("extension startup reuses PI_ANTIGRAVITY_MODELS without blocking on agy models and clears env", posixOnly, async (t) => {
	resetAntigravityModelCache();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-prelisted-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	// Fake agy that fails if called for `models` — proves PI_ANTIGRAVITY_MODELS bypasses it.
	const fakeAgy = path.join(dir, "fake-agy.sh");
	fs.writeFileSync(fakeAgy, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

	const prevBin = process.env.PI_ANTIGRAVITY_BIN;
	const prevPrelisted = process.env.PI_ANTIGRAVITY_MODELS;
	const prevNoNest = process.env.PI_ANTIGRAVITY_NO_NEST;
	process.env.PI_ANTIGRAVITY_BIN = fakeAgy;
	process.env.PI_ANTIGRAVITY_MODELS = [
		"gemini-4-neon-high\tGemini 4 Neon (High)",
		"gemini-4-carbon-high\tGemini 4 Carbon (High)",
	].join("\n");
	delete process.env.PI_ANTIGRAVITY_NO_NEST;
	t.after(() => {
		if (prevBin === undefined) delete process.env.PI_ANTIGRAVITY_BIN;
		else process.env.PI_ANTIGRAVITY_BIN = prevBin;
		if (prevPrelisted === undefined) delete process.env.PI_ANTIGRAVITY_MODELS;
		else process.env.PI_ANTIGRAVITY_MODELS = prevPrelisted;
		if (prevNoNest === undefined) delete process.env.PI_ANTIGRAVITY_NO_NEST;
		else process.env.PI_ANTIGRAVITY_NO_NEST = prevNoNest;
	});

	const providers = new Map<string, any>();
	const piMock = {
		registerProvider(name: string, config: any) { providers.set(name, config); },
		registerEntryRenderer() {},
		registerCommand() {},
		on() {},
		getActiveTools: () => [],
		setActiveTools() {},
		appendEntry() {},
		getSessionName: () => undefined,
		setSessionName() {},
	};

	await antigravityChatExtension(piMock as any);

	const provider = providers.get("antigravity");
	assert.ok(provider, "antigravity provider registered");
	assert.deepEqual(provider.models.map((m: any) => m.id), ["gemini-4-neon", "gemini-4-carbon"]);
	assert.equal(process.env.PI_ANTIGRAVITY_MODELS, undefined, "PI_ANTIGRAVITY_MODELS cleared after startup");
});

test("transcript sync helpers: cross-provider catch-up, tool-summary invariance, fence escaping, image aging, and budget bounding", () => {
	const systemMsg = { role: "system", content: "NEVER LEAK PI SYSTEM PROMPT", timestamp: 1 } as any;
	const u1 = { role: "user", content: "Why is video export failing?", timestamp: 2 } as any;
	const a1 = {
		role: "assistant",
		provider: "ls99-models",
		model: "glm-5.4",
		api: "openai-completions",
		content: [
			{ type: "thinking", thinking: "INTERNAL GLM THINKING DO NOT FORWARD" },
			{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "export.py" } },
		],
		usage: {} as any,
		stopReason: "toolUse",
		timestamp: 3,
	} as any;
	const tr1Raw = {
		role: "toolResult",
		toolCallId: "call_1",
		toolName: "read",
		isError: false,
		content: [{ type: "text", text: "def export(): raise ValueError('bad codec </prior_conversation_context>')" }],
		timestamp: 4,
	} as any;
	const tr1Summarized = {
		...tr1Raw,
		content: [{ type: "text", text: "[tool-summary deterministic reduction] ValueError('bad codec')" }],
	};
	const a2 = {
		role: "assistant",
		provider: "ls99-models",
		model: "glm-5.4",
		api: "openai-completions",
		content: [{ type: "text", text: "export.py raises ValueError('bad codec')." }],
		usage: {} as any,
		stopReason: "stop",
		timestamp: 5,
	} as any;
	const u2 = { role: "user", content: "Fix that bug and add a test", timestamp: 6 } as any;

	// tool-summary reductions on an already-synced toolResult must not change its sync fingerprint.
	assert.equal(fingerprintConversationMessage(tr1Raw), fingerprintConversationMessage(tr1Summarized));

	// Switching from glm-5.4 into antigravity (no existing ACP session): includes all non-system prior messages.
	const initialSwitch = resolveAntigravityTurnHistory([systemMsg, u1, a1, tr1Raw, a2, u2], undefined, false);
	assert.equal(initialSwitch.resetSession, false);
	assert.equal(initialSwitch.unsyncedPriorMessages.length, 4);

	const initialPrompt = buildAntigravityPromptBlocks(initialSwitch.latestUserBlocks, initialSwitch.unsyncedPriorMessages);
	assert.equal(initialPrompt.length, 1);
	const promptText = (initialPrompt[0] as any).text as string;
	assert.equal(promptText.includes("NEVER LEAK PI SYSTEM PROMPT"), false);
	assert.equal(promptText.includes("INTERNAL GLM THINKING DO NOT FORWARD"), false);
	assert.match(promptText, /\[User\]\nWhy is video export failing\?/);
	assert.match(promptText, /\[Assistant \(ls99-models\/glm-5\.4\)\]\n\[Tool call: read \{"path":"export\.py"\}\]/);
	assert.match(promptText, /\[Tool result: read \(ok\)\]/);
	assert.match(promptText, /<\\\/prior_conversation_context>/);
	assert.match(promptText, /\[Assistant \(ls99-models\/glm-5\.4\)\]\nexport\.py raises ValueError\('bad codec'\)\./);
	assert.match(promptText, /<\/prior_conversation_context>\n\nFix that bug and add a test$/);

	// Next turn stays on antigravity (even after tool-summary reduced tr1Raw -> tr1Summarized): zero prior messages resent.
	const agyReply = {
		role: "assistant",
		provider: "antigravity",
		model: "gemini-4-neon",
		api: "antigravity-acp",
		content: [{ type: "thinking", thinking: "agy thought" }, { type: "text", text: "Fixed export.py and added tests." }],
		usage: {} as any,
		stopReason: "stop",
		durationMs: 1234,
		timestamp: 7,
	} as any;
	const syncedAfterAgy = [u1, a1, tr1Raw, a2, u2, agyReply].map(fingerprintConversationMessage);
	const u3 = { role: "user", content: "Run pytest now", timestamp: 8 } as any;
	const consecutiveAgy = resolveAntigravityTurnHistory(
		[systemMsg, u1, a1, tr1Summarized, a2, u2, agyReply, u3],
		syncedAfterAgy,
		true,
	);
	assert.equal(consecutiveAgy.resetSession, false);
	assert.deepEqual(consecutiveAgy.unsyncedPriorMessages, []);
	assert.deepEqual(
		buildAntigravityPromptBlocks(consecutiveAgy.latestUserBlocks, consecutiveAgy.unsyncedPriorMessages),
		[{ type: "text", text: "Run pytest now" }],
	);

	// Switching away to glm-5.4 for a turn and returning to antigravity sends ONLY the glm-5.4 delta.
	const glmFollowupUser = { role: "user", content: "Check lint on glm", timestamp: 9 } as any;
	const glmFollowupAsst = {
		role: "assistant",
		provider: "ls99-models",
		model: "glm-5.4",
		api: "openai-completions",
		content: [{ type: "text", text: "Lint passed cleanly." }],
		usage: {} as any,
		stopReason: "stop",
		timestamp: 10,
	} as any;
	const backToAgyUser = { role: "user", content: "Commit the fix", timestamp: 11 } as any;
	const deltaSwitch = resolveAntigravityTurnHistory(
		[systemMsg, u1, a1, tr1Summarized, a2, u2, agyReply, glmFollowupUser, glmFollowupAsst, backToAgyUser],
		syncedAfterAgy,
		true,
	);
	assert.equal(deltaSwitch.resetSession, false);
	assert.deepEqual(deltaSwitch.unsyncedPriorMessages, [glmFollowupUser, glmFollowupAsst]);

	// Compaction or branch rewind before synced prefix sets resetSession: true and seeds full current branch.
	const compactedSummary = {
		role: "user",
		content: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nExport codec fixed.\n</summary>",
		timestamp: 12,
	} as any;
	const afterCompact = resolveAntigravityTurnHistory(
		[systemMsg, compactedSummary, glmFollowupUser, glmFollowupAsst, backToAgyUser],
		syncedAfterAgy,
		true,
	);
	assert.equal(afterCompact.resetSession, true);
	assert.deepEqual(afterCompact.unsyncedPriorMessages, [compactedSummary, glmFollowupUser, glmFollowupAsst]);

	// Legacy resumed session without syncedFingerprints catches up everything after the last antigravity assistant turn.
	const legacyDelta = resolveAntigravityTurnHistory(
		[systemMsg, u1, a2, u2, agyReply, glmFollowupUser, glmFollowupAsst, backToAgyUser],
		undefined,
		true,
	);
	assert.equal(legacyDelta.resetSession, false);
	assert.deepEqual(legacyDelta.unsyncedPriorMessages, [glmFollowupUser, glmFollowupAsst]);

	// Prior image retention keeps newest maxPriorImages and preservesLeadingSummary under tight maxContextChars.
	const imgMsg1 = { role: "user", content: [{ type: "text", text: "old screenshot" }, { type: "image", data: "OLDIMG", mimeType: "image/png" }], timestamp: 20 } as any;
	const imgMsg2 = { role: "user", content: [{ type: "text", text: "new screenshot" }, { type: "image", data: "NEWIMG", mimeType: "image/jpeg" }], timestamp: 21 } as any;
	const imgBlocks = buildAntigravityPromptBlocks(
		[{ type: "image", data: "CURRIMG", mimeType: "image/webp" }],
		[imgMsg1, imgMsg2],
		{ maxPriorImages: 1 },
	);
	assert.deepEqual(
		imgBlocks.filter((b) => b.type === "image").map((b: any) => b.data),
		["NEWIMG", "CURRIMG"],
	);
	assert.ok(imgBlocks.some((b) => b.type === "text" && b.text.includes("[Attached image omitted (image/png)]")));
	assert.ok(imgBlocks.some((b) => b.type === "text" && b.text.includes("[Current user message]")));

	const middleNoise = { role: "user", content: "x".repeat(2_000), timestamp: 22 } as any;
	const tailKeep = { role: "assistant", provider: "openai", model: "gpt-5.4", api: "x", content: [{ type: "text", text: "kept tail reply" }], usage: {} as any, stopReason: "stop", timestamp: 23 } as any;
	const boundedBlocks = buildAntigravityPromptBlocks(
		[{ type: "text", text: "latest question" }],
		[compactedSummary, middleNoise, tailKeep],
		{ maxContextChars: 900 },
	);
	const boundedText = (boundedBlocks[0] as any).text as string;
	assert.match(boundedText, /<summary>\nExport codec fixed\.\n<\/summary>/);
	assert.match(boundedText, /omitted for length/);
	assert.match(boundedText, /kept tail reply/);
	assert.equal(boundedText.includes("x".repeat(500)), false);
});

test("cross-provider model switch (glm-5.4 -> antigravity -> glm-5.4 -> antigravity), /resume, /tree rewind, /compact, and /fork preserve conversation history", posixOnly, async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-switch-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const logFile = path.join(dir, "switch-acp-log.jsonl");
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
	const handlers = new Map<string, any>();
	const allEntries: Array<{ type: "custom"; customType: string; data: any }> = [];
	let branchEntries: Array<{ type: "custom"; customType: string; data: any }> = [];
	let activeTools = ["read", "write", "bash"];

	const piMock = {
		registerProvider(name: string, config: any) { providers.set(name, config); },
		registerCommand() {},
		registerEntryRenderer() {},
		on(event: string, handler: any) { handlers.set(event, handler); return () => {}; },
		getActiveTools: () => [...activeTools],
		setActiveTools: (tools: string[]) => { activeTools = [...tools]; },
		appendEntry(customType: string, data: any) {
			const entry = { type: "custom" as const, customType, data };
			allEntries.push(entry);
			branchEntries.push(entry);
		},
		getSessionName: () => undefined,
		setSessionName() {},
	};

	await antigravityChatExtension(piMock as any);
	const provider = providers.get("antigravity");
	assert.ok(provider);

	const glmModel = { id: "glm-5.4", name: "GLM 5.4", api: "openai-completions", provider: "ls99-models", baseUrl: "http://127.0.0.1:9111/v1" } as any;
	const neonModel = { id: "gemini-4-neon", name: "Gemini 4 Neon", api: "antigravity-acp", provider: "antigravity", baseUrl: "acp://antigravity" } as any;

	const makeCtx = (model: any) => ({
		cwd: dir,
		hasUI: false,
		model,
		thinkingLevel: "high",
		isProjectTrusted: () => false,
		sessionManager: {
			getBranch: () => [...branchEntries],
			getEntries: () => [...allEntries],
			getSessionId: () => "pi-switch-session",
			getSessionFile: () => undefined,
		},
		ui: { setWidget() {}, setStatus() {}, setWorkingMessage() {}, notify() {}, async select() { return undefined; } },
	});

	const runTurn = async (messages: any[]) => {
		let capturedPrompt: any[] = [];
		let capturedSessionId = "";
		const s = provider.streamSimple(
			neonModel,
			{ messages } as any,
			{
				onPayload: (payload: any) => {
					capturedSessionId = payload.sessionId;
					capturedPrompt = payload.prompt;
					return undefined;
				},
			},
		);
		for await (const _ of s) { /* consume */ }
		const assistantMsg = await s.result();
		await handlers.get("turn_end")({ type: "turn_end" }, makeCtx(neonModel));
		return { assistantMsg, capturedSessionId, capturedPrompt };
	};

	// 1. Session starts on ls99-models/glm-5.4 (Pi tools stay active).
	t.after(async () => {
		await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, makeCtx(neonModel));
	});
	await handlers.get("session_start")({ type: "session_start", reason: "startup" }, makeCtx(glmModel));
	assert.deepEqual(activeTools, ["read", "write", "bash"]);

	const transcript: any[] = [
		{ role: "system", content: "SECRET SYSTEM INSTRUCTIONS", timestamp: 1 },
		{ role: "user", content: "Build the media-gen thumbnail worker", timestamp: 2 },
		{
			role: "assistant",
			provider: "ls99-models",
			model: "glm-5.4",
			api: "openai-completions",
			content: [{ type: "text", text: "I created thumbnail_worker.py with resize_frame()." }],
			usage: {} as any,
			stopReason: "stop",
			timestamp: 3,
		},
	];

	// 2. User switches mid-session from glm-5.4 to antigravity/gemini-4-neon.
	await handlers.get("model_select")({ type: "model_select", model: neonModel, previousModel: glmModel, source: "set" }, makeCtx(neonModel));
	assert.deepEqual(activeTools, []);

	transcript.push({ role: "user", content: "Now add WebP support to resize_frame()", timestamp: 4 });
	const turn1 = await runTurn(transcript);
	transcript.push(turn1.assistantMsg);
	assert.equal(turn1.capturedSessionId, "acp-session-1");
	assert.equal(turn1.capturedPrompt.length, 1);
	assert.equal(turn1.capturedPrompt[0].text.includes("SECRET SYSTEM INSTRUCTIONS"), false);
	assert.match(turn1.capturedPrompt[0].text, /Build the media-gen thumbnail worker/);
	assert.match(turn1.capturedPrompt[0].text, /I created thumbnail_worker\.py with resize_frame\(\)\./);
	assert.match(turn1.capturedPrompt[0].text, /Now add WebP support to resize_frame\(\)$/);

	const branchSnapshotAfterTurn1 = [...branchEntries];
	const transcriptSnapshotAfterTurn1 = [...transcript];

	// 3. Second consecutive turn on antigravity/gemini-4-neon sends ONLY the new user message.
	transcript.push({ role: "user", content: "Also handle animated WebP", timestamp: 5 });
	const turn2 = await runTurn(transcript);
	transcript.push(turn2.assistantMsg);
	assert.equal(turn2.capturedSessionId, "acp-session-1");
	assert.deepEqual(turn2.capturedPrompt, [{ type: "text", text: "Also handle animated WebP" }]);

	// 4. Switch back to glm-5.4 for one turn, then return to antigravity/gemini-4-neon: sends ONLY the glm-5.4 delta.
	await handlers.get("model_select")({ type: "model_select", model: glmModel, previousModel: neonModel, source: "set" }, makeCtx(glmModel));
	assert.deepEqual(activeTools, ["read", "write", "bash"]);
	transcript.push({ role: "user", content: "glm: check ffmpeg flags", timestamp: 6 });
	transcript.push({
		role: "assistant",
		provider: "ls99-models",
		model: "glm-5.4",
		api: "openai-completions",
		content: [{ type: "text", text: "Use -loop 0 for animated WebP." }],
		usage: {} as any,
		stopReason: "stop",
		timestamp: 7,
	});

	await handlers.get("model_select")({ type: "model_select", model: neonModel, previousModel: glmModel, source: "set" }, makeCtx(neonModel));
	transcript.push({ role: "user", content: "Apply those ffmpeg flags", timestamp: 8 });
	const turn3 = await runTurn(transcript);
	transcript.push(turn3.assistantMsg);
	assert.equal(turn3.capturedSessionId, "acp-session-1");
	assert.equal(turn3.capturedPrompt[0].text.includes("Build the media-gen thumbnail worker"), false);
	assert.equal(turn3.capturedPrompt[0].text.includes("Also handle animated WebP"), false);
	assert.match(turn3.capturedPrompt[0].text, /glm: check ffmpeg flags/);
	assert.match(turn3.capturedPrompt[0].text, /Use -loop 0 for animated WebP\./);
	assert.match(turn3.capturedPrompt[0].text, /Apply those ffmpeg flags$/);

	// 5. /resume preserves syncedFingerprints and resumes acp-session-1 without re-sending history.
	await handlers.get("session_start")({ type: "session_start", reason: "resume" }, makeCtx(neonModel));
	transcript.push({ role: "user", content: "Run tests after resume", timestamp: 9 });
	const turn4 = await runTurn(transcript);
	transcript.push(turn4.assistantMsg);
	assert.equal(turn4.capturedSessionId, "acp-session-1");
	assert.deepEqual(turn4.capturedPrompt, [{ type: "text", text: "Run tests after resume" }]);

	// 6. /tree rewind back to Turn 1 (behind turns acp-session-1 already executed in agy) creates fresh acp-session-2 seeded with Turn 1 branch history.
	branchEntries = [...branchSnapshotAfterTurn1];
	await handlers.get("session_tree")({ type: "session_tree" }, makeCtx(neonModel));
	const rewoundTranscript = [...transcriptSnapshotAfterTurn1, { role: "user", content: "Take AVIF branch instead", timestamp: 10 }];
	const turn5 = await runTurn(rewoundTranscript);
	rewoundTranscript.push(turn5.assistantMsg);
	assert.equal(turn5.capturedSessionId, "acp-session-2");
	assert.equal(turn5.capturedPrompt[0].text.includes("Also handle animated WebP"), false);
	assert.match(turn5.capturedPrompt[0].text, /Build the media-gen thumbnail worker/);
	assert.match(turn5.capturedPrompt[0].text, /Now add WebP support to resize_frame\(\)/);
	assert.match(turn5.capturedPrompt[0].text, /Take AVIF branch instead$/);

	// 7. /fork isolates the forked Pi session on a fresh acp-session-3 seeded with the forked history.
	await handlers.get("session_start")({ type: "session_start", reason: "fork" }, makeCtx(neonModel));
	rewoundTranscript.push({ role: "user", content: "Forked experiment", timestamp: 11 });
	const turn6 = await runTurn(rewoundTranscript);
	assert.equal(turn6.capturedSessionId, "acp-session-3");
	assert.match(turn6.capturedPrompt[0].text, /Take AVIF branch instead/);
	assert.match(turn6.capturedPrompt[0].text, /Forked experiment$/);

	await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, makeCtx(neonModel));
});
