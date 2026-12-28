// Tests for the client-agnostic pi-shared MCP server (tools/pi-shared-mcp).
// Runs under plain `node --test` with no loader: the server must work outside Pi.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const serverPath = path.join(root, "tools", "pi-shared-mcp", "server.mjs");
const posixOnly = { skip: process.platform === "win32" ? "POSIX-only fixtures" : false };

// In-process isolation must be in place before any handler touches shared state.
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-shared-mcp-test-")));
const coordinatorDir = path.join(scratch, "coordinator");
const agentDir = path.join(scratch, "agent");
const project = path.join(scratch, "project");
fs.mkdirSync(agentDir, { recursive: true });
fs.mkdirSync(project, { recursive: true });
process.env.PI_SESSION_COORDINATOR_DIR = coordinatorDir;
process.env.PI_MEMORY_DIR = path.join(scratch, "memory");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_SOFTWARE_KB_ROOT = path.join(root, "knowledge", "software-engineering");
process.env.PI_SHARED_MCP_CWD = project;
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const tools: any = await import("../tools/pi-shared-mcp/tools.mjs");
const session: any = await import("../tools/pi-shared-mcp/handlers/session.mjs");
const sdk: any = await import("../tools/pi-shared-mcp/sdk.mjs");
const SDK_DIR: string | undefined = sdk.sdkRoot();
const needsSdk = { skip: SDK_DIR ? false : "Pi runtime SDK (@earendil-works/pi-coding-agent) not installed" };

const SESSION_TOOLS = ["memory_read", "memory_write", "ask_pi_model", "pi_peers"];
const ANTIGRAVITY_TOOLS = ["web_fetch", "browser_fetch", "browser_inspect", "pi_kb", "pi_jobs", "pi_app"];
const GLOBAL_TOOLS = [
	"web_search", "web_fetch", "deep_research", "browser_fetch", "browser_inspect", "pi_kb", "pi_jobs",
	"pi_app", "pi_dev_doctor", "pi_panel",
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const INHERITED_BLOCKLIST = /^(?:PI_JOBS_|PI_SHARED_MCP_|PI_ANTIGRAVITY_|BROWSER_WORKER_|PI_WEBSEARCH_|SEARCH_MCP_URL$|WEBSEARCH_MCP_URL$|PI_SUBAGENT_DEPTH$|PI_LAUNCHER_CONFIG$|PI_VERIFICATION)/;

function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) if (!INHERITED_BLOCKLIST.test(key)) env[key] = value;
	if (SDK_DIR) env.PI_SHARED_MCP_SDK_DIR = SDK_DIR;
	for (const [key, value] of Object.entries(extra)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
	return env;
}

function tempDir(t: any, prefix: string): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function writeExecutable(dir: string, name: string, body: string): string {
	const file = path.join(dir, name);
	fs.writeFileSync(file, `#!${process.execPath}\n${body}`);
	fs.chmodSync(file, 0o755);
	return file;
}

function readJsonLines(file: string): any[] {
	if (!fs.existsSync(file)) return [];
	return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

type Server = {
	rpc(method: string, params?: Record<string, unknown>): Promise<any>;
	call(name: string, args?: Record<string, unknown>): Promise<any>;
	write(raw: string): void;
	messages: any[];
	stderr(): string;
	close(): Promise<number | null>;
};

/** Spawn the server under plain `node` (no flags, no loader) and speak newline-delimited JSON-RPC. */
function startServer(t: any, { profile, env = {}, cwd = project }: { profile?: string; env?: Record<string, string | undefined>; cwd?: string } = {}): Server {
	const args = [serverPath, ...(profile ? [`--profile=${profile}`] : [])];
	const child = spawn(process.execPath, args, { cwd, stdio: ["pipe", "pipe", "pipe"], env: cleanEnv(env) });
	let stderr = "";
	child.stderr.on("data", (chunk) => { stderr += String(chunk); });
	const pending = new Map<unknown, { resolve: (msg: any) => void; reject: (error: Error) => void }>();
	const messages: any[] = [];
	const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => {
		for (const [, entry] of pending) entry.reject(new Error(`server exited (code=${code}): ${stderr}`));
		pending.clear();
		resolve(code);
	}));
	const rl = createInterface({ input: child.stdout });
	rl.on("line", (line) => {
		const message = JSON.parse(line);
		messages.push(message);
		const entry = pending.get(message.id);
		if (entry) {
			pending.delete(message.id);
			entry.resolve(message);
		}
	});
	t.after(() => {
		rl.close();
		if (child.exitCode === null) child.kill("SIGKILL");
	});
	let nextId = 1;
	const rpc = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((resolve, reject) => {
		const id = nextId++;
		pending.set(id, { resolve, reject });
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
	});
	return {
		rpc,
		call: async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).result,
		write: (raw) => child.stdin.write(raw),
		messages,
		stderr: () => stderr,
		close: async () => {
			child.stdin.end();
			return exited;
		},
	};
}

const text = (result: any) => result.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");

function listen(t: any, handler: http.RequestListener): Promise<string> {
	const server = http.createServer(handler);
	t.after(() => new Promise((resolve) => server.close(resolve)));
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
		const { port } = server.address() as { port: number };
		resolve(`http://127.0.0.1:${port}`);
	}));
}

async function body(req: http.IncomingMessage): Promise<string> {
	let data = "";
	for await (const chunk of req) data += chunk;
	return data;
}

// ---------------------------------------------------------------------------
// Inventory and protocol
// ---------------------------------------------------------------------------

test("profiles expose the exact tool inventory with compact strict schemas", () => {
	assert.deepEqual(tools.listTools("session").map((tool: any) => tool.name), SESSION_TOOLS);
	assert.deepEqual(tools.listTools("antigravity").map((tool: any) => tool.name), ANTIGRAVITY_TOOLS);
	assert.deepEqual(tools.listTools("global").map((tool: any) => tool.name), GLOBAL_TOOLS);
	assert.deepEqual(tools.listTools("all").map((tool: any) => tool.name), [...SESSION_TOOLS, ...GLOBAL_TOOLS]);
	for (const tool of tools.listTools("all")) {
		assert.equal(tool.inputSchema.type, "object", tool.name);
		assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
		assert.ok(tool.description.length <= 220, `${tool.name} description is too long`);
	}
	// tools/list goes to the client every session; keep it lightweight.
	assert.ok(JSON.stringify(tools.listTools("all")).length < 12_000);
	assert.ok(JSON.stringify(tools.listTools("session")).length < 3_500);
	assert.equal(tools.parseProfile(undefined), "all");
	assert.throws(() => tools.parseProfile("everything"), /Unknown profile/);
});

test("toMcpResult bounds text, keeps images, and flags web broker failures", () => {
	const long = tools.toMcpResult("pi_kb", { result: { content: [{ type: "text", text: "x".repeat(tools.MAX_OUTPUT_CHARS + 10) }] } });
	assert.match(long.content[0].text, /Output truncated at 100000 characters/);
	assert.ok(long.content[0].text.length < tools.MAX_OUTPUT_CHARS + 100);
	const image = tools.toMcpResult("pi_app", { result: { content: [{ type: "text", text: "shot" }, { type: "image", data: "AAAA", mimeType: "image/png" }] } });
	assert.deepEqual(image.content[1], { type: "image", data: "AAAA", mimeType: "image/png" });
	assert.equal(image.isError, undefined);
	assert.equal(tools.toMcpResult("web_search", { result: { content: [{ type: "text", text: "Search error" }], details: { error: true } } }).isError, true);
	assert.equal(tools.toMcpResult("pi_kb", { result: { content: [], isError: true } }).isError, true);
	assert.equal(tools.toMcpResult("memory_read", "plain").content[0].text, "plain");
});

test("callTool never throws: unknown tools, profile scoping, bad cwd and handler errors become isError results", async () => {
	assert.match(text(await tools.callTool("nope", {})), /Unknown tool: nope/);
	const scoped = await tools.callTool("web_search", { query: "x" }, { profile: "session" });
	assert.equal(scoped.isError, true);
	assert.match(text(scoped), /not in the session profile/);
	for (const omitted of ["web_search", "deep_research", "pi_panel", "pi_dev_doctor"]) {
		const agyScoped = await tools.callTool(omitted, {}, { profile: "antigravity" });
		assert.equal(agyScoped.isError, true, omitted);
		assert.match(text(agyScoped), /not in the antigravity profile/);
	}
	const badCwd = await tools.callTool("pi_kb", { action: "sources", cwd: path.join(scratch, "missing") });
	assert.equal(badCwd.isError, true);
	assert.match(text(badCwd), /cwd does not exist/);
	const badAction = await tools.callTool("pi_kb", { action: "write" });
	assert.equal(badAction.isError, true);
	assert.match(text(badAction), /pi_kb action must be one of: search, read, sources/);
});

for (const profile of ["global", "antigravity", "session", "all"]) {
	test(`stdio server (--profile=${profile}) answers MCP lifecycle methods under plain node`, posixOnly, async (t) => {
		const server = startServer(t, { profile });
		const init = await server.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test" } });
		assert.equal(init.result.protocolVersion, "2025-06-18");
		assert.deepEqual(init.result.capabilities, { tools: {} });
		assert.equal(init.result.serverInfo.name, profile === "session" ? "pi-session" : "pi-shared");
		server.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
		assert.deepEqual((await server.rpc("ping")).result, {});
		const expected = profile === "session"
			? SESSION_TOOLS
			: profile === "antigravity"
				? ANTIGRAVITY_TOOLS
				: profile === "global"
					? GLOBAL_TOOLS
					: [...SESSION_TOOLS, ...GLOBAL_TOOLS];
		assert.deepEqual((await server.rpc("tools/list")).result.tools.map((tool: any) => tool.name), expected);
		// agy probes `server/discover`; unknown methods must be JSON-RPC -32601, not a crash.
		const discover = await server.rpc("server/discover");
		assert.equal(discover.error.code, -32601);
		server.write("{not json\n");
		const outsider = await server.call(profile === "global" ? "memory_read" : profile === "antigravity" ? "web_search" : "pi_nope", {});
		assert.equal(outsider.isError, true);
		assert.deepEqual((await server.rpc("ping")).result, {});
		assert.equal(server.messages.filter((message) => message.id === undefined).length, 0, "notifications must not be answered");
		assert.equal(server.messages.find((message) => message.id === null)?.error.code, -32700);
		assert.equal(await server.close(), 0);
		assert.equal(server.stderr(), "", "no warnings or errors on stderr");
	});
}

test("server rejects unknown profiles and arguments with exit code 2", posixOnly, async (t) => {
	for (const args of [["--profile=bogus"], ["--verbose"]]) {
		const child = spawn(process.execPath, [serverPath, ...args], { stdio: ["ignore", "ignore", "pipe"], env: cleanEnv() });
		let stderr = "";
		child.stderr.on("data", (chunk) => { stderr += String(chunk); });
		const code = await new Promise((resolve) => child.on("exit", resolve));
		assert.equal(code, 2, args.join(" "));
		assert.match(stderr, /pi-shared MCP:/);
	}
});

test("without the Pi SDK, memory tools still work and SDK-backed tools explain how to fix it", posixOnly, async (t) => {
	const dir = tempDir(t, "pi-shared-mcp-nosdk-");
	const server = startServer(t, { env: { PI_SHARED_MCP_SDK_DIR: path.join(dir, "missing-sdk"), PI_MEMORY_DIR: path.join(dir, "mem") } });
	const memory = await server.call("memory_read");
	assert.equal(memory.isError, undefined, text(memory));
	for (const [name, args] of [["web_search", { query: "x" }], ["pi_peers", { action: "sessions" }], ["pi_panel", { action: "models" }]] as const) {
		const result = await server.call(name, args);
		assert.equal(result.isError, true, name);
		assert.match(text(result), /Pi runtime SDK \(@earendil-works\/pi-coding-agent\) was not found.*PI_SHARED_MCP_SDK_DIR/);
	}
	assert.equal(await server.close(), 0);
});

// ---------------------------------------------------------------------------
// Session profile
// ---------------------------------------------------------------------------

test("memory_read / memory_write edit machine-local project memory over stdio", posixOnly, async (t) => {
	const dir = tempDir(t, "pi-shared-mcp-memory-");
	const projectDir = path.join(dir, "project");
	fs.mkdirSync(projectDir);
	const server = startServer(t, { profile: "session", cwd: projectDir, env: { PI_MEMORY_DIR: path.join(dir, "mem"), PI_ANTIGRAVITY_CWD: projectDir } });

	assert.match(text(await server.call("memory_read")), /\(empty\)/);
	const set = await server.call("memory_write", { action: "set_section", section: "Ports", content: "- Web on 4321." });
	assert.equal(set.isError, undefined);
	assert.match(text(set), /Added section "Ports"/);
	assert.equal((await server.call("memory_write", { action: "replace", old_text: "4321", new_text: "4322" })).isError, undefined);
	assert.match(text(await server.call("memory_read", { path: projectDir })), /Web on 4322/);
	const secret = await server.call("memory_write", { action: "set_section", section: "Auth", content: "api_key = supersecret123" });
	assert.equal(secret.isError, true);
	assert.match(text(secret), /looks like a secret/);
	assert.doesNotMatch(text(await server.call("memory_read")), /supersecret123/);
});

test("PI_SHARED_MCP_CWD takes precedence over PI_ANTIGRAVITY_CWD for the session project", () => {
	assert.equal(tools.baseCwd({ PI_SHARED_MCP_CWD: "/a", PI_ANTIGRAVITY_CWD: "/b" }), "/a");
	assert.equal(tools.baseCwd({ PI_ANTIGRAVITY_CWD: "/b" }), "/b");
});

test("ask_pi_model validation, Antigravity-first Gemini routing, viaApi opt-in, and Claude-bridge routing", (t) => {
	const dir = tempDir(t, "pi-shared-mcp-ask-");
	assert.throws(() => session.validateAskPiModelArgs({ model: "--model", prompt: "hi" }), /Invalid model identifier/);
	assert.throws(() => session.validateAskPiModelArgs({ model: "antigravity/--dangerously-skip-permissions", prompt: "hi" }), /Invalid Antigravity model slug/);
	assert.throws(() => session.validateAskPiModelArgs({ model: "antigravity/gemini-4-carbon", prompt: "hi", viaApi: true }), /Cannot combine viaApi: true/);
	assert.throws(() => session.validateAskPiModelArgs({ model: "openai", prompt: "hi", viaApi: "yes" }), /`viaApi` must be a boolean/);
	assert.throws(() => session.validateAskPiModelArgs({ model: "openai", prompt: "  " }), /non-empty `prompt`/);
	assert.throws(() => session.validateAskPiModelArgs({ model: "openai", prompt: "x", thinking: "ultra" }), /Invalid thinking level/);

	const bridgeDir = path.join(dir, "bridge-agent");
	const plainDir = path.join(dir, "plain-agent");
	const launcherConfig = path.join(dir, "launcher.json");
	fs.mkdirSync(bridgeDir);
	fs.mkdirSync(plainDir);
	fs.writeFileSync(path.join(bridgeDir, "settings.json"), JSON.stringify({ packages: [{ source: "npm:pi-claude-bridge@0.11.0" }] }));
	fs.writeFileSync(path.join(bridgeDir, "auth.json"), JSON.stringify({ openai: { type: "oauth" } }));
	fs.writeFileSync(launcherConfig, JSON.stringify({
		version: 1,
		routes: {
			openai: { provider: "openai", model: null },
			gemini: { provider: "ls99-models", model: "google/gemini-4-carbon" },
			gemini4: { provider: "ls99-models", model: "google/gemini-4-argon" },
		},
	}));

	const agyModels = [
		{ slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
		{ slug: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
		{ slug: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
		{ slug: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
		{ slug: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
		{ slug: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
	];
	const baseEnv = { PI_CODING_AGENT_DIR: bridgeDir, PI_LAUNCHER_CONFIG: launcherConfig, HOME: dir };

	// Explicit antigravity models resolve to direct headless agy and prefer -high for base slugs.
	const agyExplicit = session.resolveAskTarget({ model: "antigravity/gemini-4-carbon", prompt: "p" }, baseEnv, agyModels);
	assert.equal(agyExplicit.kind, "antigravity");
	assert.equal(agyExplicit.slug, "gemini-4-carbon-high");
	assert.equal(agyExplicit.effort, undefined);
	assert.equal(agyExplicit.env.PI_ANTIGRAVITY_NO_NEST, "1");

	const agyLow = session.resolveAskTarget({ model: "antigravity/gemini-4-carbon", prompt: "p", thinking: "low" }, baseEnv, agyModels);
	assert.equal(agyLow.kind, "antigravity");
	assert.equal(agyLow.slug, "gemini-4-carbon");
	assert.equal(agyLow.effort, "low");

	// Gemini models covered by agy default to Antigravity across provider IDs, launcher aliases, and short names.
	for (const input of ["ls99-models/google/gemini-4-carbon", "google/gemini-4-carbon", "gemini", "carbon"]) {
		const target = session.resolveAskTarget({ model: input, prompt: "p" }, baseEnv, agyModels);
		assert.equal(target.kind, "antigravity", input);
		assert.equal(target.slug, "gemini-4-carbon-high", input);
	}
	const neonShort = session.resolveAskTarget({ model: "neon", prompt: "p" }, baseEnv, agyModels);
	assert.equal(neonShort.kind, "antigravity");
	assert.equal(neonShort.slug, "gemini-4-neon-high");

	// A failed discovery must never send a Gemini consultation to the gateway by default.
	for (const model of ["ls99-models/google/gemini-4-carbon", "google/gemini-4-carbon:high", "gemini", "gemini4"]) {
		for (const catalog of [[], agyModels.filter((entry) => entry.slug.startsWith("claude-"))]) {
			assert.throws(() => session.resolveAskTarget({ model, prompt: "p" }, baseEnv, catalog), /do not retry with viaApi: true/);
			assert.equal(session.resolveAskTarget({ model, prompt: "p", viaApi: true }, baseEnv, catalog).kind, "pi");
		}
	}
	assert.equal(session.resolveAskTarget({ model: "openai", prompt: "p" }, baseEnv, []).kind, "pi");

	// viaApi: true opts into the API/gateway route.
	const apiCarbon = session.resolveAskTarget({ model: "ls99-models/google/gemini-4-carbon", prompt: "p", viaApi: true }, baseEnv, agyModels);
	assert.equal(apiCarbon.kind, "pi");
	assert.deepEqual(apiCarbon.argv, ["-p", "--no-session", "--no-tools", "--no-context-files", "--model", "ls99-models/google/gemini-4-carbon", "p"]);

	const apiGeminiAlias = session.resolveAskTarget({ model: "gemini", prompt: "p", viaApi: true }, baseEnv, agyModels);
	assert.equal(apiGeminiAlias.kind, "pi");
	assert.deepEqual(apiGeminiAlias.argv, ["gemini", "-p", "--no-session", "--no-tools", "--no-context-files", "p"]);

	// Gemini models NOT offered by agy (e.g. argon via gemini4) stay on Pi/gateway.
	const argonAlias = session.resolveAskTarget({ model: "gemini4", prompt: "p" }, baseEnv, agyModels);
	assert.equal(argonAlias.kind, "pi");
	assert.deepEqual(argonAlias.argv, ["gemini4", "-p", "--no-session", "--no-tools", "--no-context-files", "p"]);

	// Claude stays on claude-bridge (never hijacked to agy).
	const claudeTarget = session.resolveAskTarget({ model: "anthropic/claude-opus-5-5", prompt: "p" }, baseEnv, agyModels);
	assert.equal(claudeTarget.kind, "pi");
	assert.equal(claudeTarget.resolvedModel, "claude-bridge/claude-opus-5-5");

	const routed = session.resolvePiInvocation({ model: "anthropic/claude-opus-5-5", prompt: "p" }, { PI_CODING_AGENT_DIR: bridgeDir, PI_LAUNCHER_CONFIG: path.join(dir, "none.json") });
	assert.equal(routed.resolvedModel, "claude-bridge/claude-opus-5-5");
	assert.equal(routed.env.PI_ANTIGRAVITY_NO_NEST, "1");
	assert.deepEqual(routed.argv, ["-p", "--no-session", "--no-tools", "--no-context-files", "--model", "claude-bridge/claude-opus-5-5", "p"]);

	// Without a launcher config an alias still fails closed through --model.
	const noLauncher = session.resolvePiInvocation({ model: "qwen", prompt: "p", thinking: "low" }, { PI_CODING_AGENT_DIR: plainDir, PI_LAUNCHER_CONFIG: path.join(dir, "none.json"), HOME: dir });
	assert.deepEqual(noLauncher.argv, ["-p", "--no-session", "--no-tools", "--no-context-files", "--model", "qwen", "--thinking", "low", "p"]);
});

test("ask_pi_model uses the ChatGPT catalog for aliases, not for authorization", (t) => {
	const dir = tempDir(t, "pi-shared-mcp-chatgpt-");
	const env = {
		PI_CODING_AGENT_DIR: dir, PI_LAUNCHER_CONFIG: path.join(dir, "launcher.json"),
		OPENAI_API_KEY: "fixture", OPENAI_BASE_URL: "https://invalid.example",
	};
	fs.writeFileSync(env.PI_LAUNCHER_CONFIG, JSON.stringify({ routes: {
		openai: { provider: "openai" }, stale: { provider: "openai-codex" },
		configured: { provider: "openai", model: "gpt-6-sol" },
		gateway: { provider: "ls99-models", gateway: true, model: "gpt-6-sol" },
	} }));
	fs.writeFileSync(path.join(dir, "models-store.json"), JSON.stringify({
		"openai-codex": { models: [{ id: "gpt-6-sol", type: "chat" }] },
	}));
	fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify({ providers: {
		"openai-codex": { models: [{ id: "gpt-6-obsolete" }] },
		openai: { models: [{ id: "gpt-6-custom" }] },
	} }));
	const invoke = (model: string) => session.resolvePiInvocation({ model, prompt: "p" }, env);
	const auth = (credentials: object) => fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify(credentials));
	assert.throws(() => invoke("sol"), /Sign in with ChatGPT/);
	auth({ "openai-codex": { type: "oauth" } });
	for (const model of ["openai", "sol", "sol6", "configured", "openai/gpt-6-sol"]) {
		assert.throws(() => invoke(model), /Sign in with ChatGPT/);
	}
	for (const model of ["openai", "sol6", "gpt-6-sol:high"]) {
		const noLauncher = { ...env, PI_LAUNCHER_CONFIG: path.join(dir, "none.json") };
		assert.throws(() => session.resolvePiInvocation({ model, prompt: "p" }, noLauncher), /Sign in with ChatGPT/);
	}
	for (const model of ["gateway", "ls99-models/openai/gpt-6-sol"]) {
		assert.equal(invoke(model).resolvedModel, model);
		assert.equal(invoke(model).env.OPENAI_API_KEY, "fixture");
	}
	auth({ openai: { type: "api_key" } });
	assert.equal(invoke("openai/gpt-6-sol").env.OPENAI_API_KEY, "fixture");
	assert.equal(invoke("configured").env.OPENAI_API_KEY, "fixture");
	assert.throws(() => invoke("sol"), /Sign in with ChatGPT/);
	auth({ openai: { type: "oauth" } });
	for (const model of ["openai", "sol", "sol6", "custom", "openai/gpt-6-sol"]) {
		const result = invoke(model);
		assert.equal(result.resolvedModel, model);
		assert.equal(result.env.OPENAI_API_KEY, undefined);
		assert.equal(result.env.OPENAI_BASE_URL, undefined);
	}
	assert.throws(() => invoke("obsolete"), /Unknown Pi alias/);
	for (const model of ["stale", "openai-codex/gpt-6-sol"]) assert.throws(() => invoke(model), /\/login openai\b/);
});

test("ask_pi_model and the real launcher fail closed without the bridge or agy discovery", posixOnly, async (t) => {
	const home = tempDir(t, "pi-shared-routing-");
	const launcher = path.join(root, "bin", "pi-launch");
	const env = {
		PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: path.join(home, ".pi", "agent"),
		PI_LAUNCHER_CONFIG: path.join(home, ".pi", "launcher.json"), PI_SHARED_MCP_PI_BIN: launcher,
		PI_ANTIGRAVITY_BIN: "/usr/bin/false", PI_UPSTREAM_BIN: "/bin/echo",
	};
	fs.mkdirSync(env.PI_CODING_AGENT_DIR, { recursive: true });
	execFileSync(launcher, ["--launcher-init-direct"], { env });
	const ask = (model: string, viaApi = false) => session.askPiModel({ model, prompt: "fixture", viaApi }, { cwd: home, env });
	for (const alias of ["fable52", "opus55", "sonnet46", "haiku45"]) {
		await assert.rejects(ask(alias), /pi claude setup/);
	}
	const gemini = "ls99-models/google/gemini-4-carbon";
	await assert.rejects(ask(gemini), /do not retry with viaApi: true/);
	assert.ok((await ask(gemini, true)).endsWith(`--model ${gemini} fixture`));
});

test("ask_pi_model runs headless Pi and read-only headless agy with PI_ANTIGRAVITY_NO_NEST=1 over stdio", posixOnly, async (t) => {
	const dir = tempDir(t, "pi-shared-mcp-askpi-");
	const projectDir = path.join(dir, "project");
	const piAgent = path.join(dir, "agent");
	fs.mkdirSync(projectDir);
	fs.mkdirSync(piAgent);
	fs.writeFileSync(path.join(piAgent, "settings.json"), JSON.stringify({ packages: ["npm:pi-claude-bridge@0.11.0"] }));
	fs.writeFileSync(path.join(piAgent, "auth.json"), JSON.stringify({ openai: { type: "oauth" } }));
	fs.writeFileSync(path.join(piAgent, "models-store.json"), JSON.stringify({
		"openai-codex": {
			models: [
				{ id: "gpt-6-astra", contextWindow: 272000, type: "chat" },
				{ id: "gpt-6.2-astra", contextWindow: 272000, type: "chat" },
				{ id: "gpt-6.2-sol", contextWindow: 272000, type: "chat" },
			],
		},
	}));
	const launcherConfig = path.join(dir, "launcher.json");
	fs.writeFileSync(launcherConfig, JSON.stringify({
		version: 1,
		routes: {
			openai: { provider: "openai", gateway: false },
			gemini: { provider: "ls99-models", model: "google/gemini-4-carbon", gateway: true },
			antigravity: {},
		},
	}));
	const piRecord = path.join(dir, "pi-calls.jsonl");
	const agyRecord = path.join(dir, "agy-calls.jsonl");
	const fakePi = writeExecutable(dir, "fake-pi.mjs", `
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(piRecord)}, JSON.stringify({ argv: process.argv.slice(2), noNest: process.env.PI_ANTIGRAVITY_NO_NEST, cwd: process.cwd() }) + "\\n");
if (process.argv.includes("fail")) { process.stderr.write("boom"); process.exit(3); }
process.stdout.write("answer:" + process.argv.slice(2).join("|") + "\\n");
`);
	const fakeAgy = writeExecutable(dir, "fake-agy.mjs", `
import fs from "node:fs";
const argv = process.argv.slice(2);
if (argv[0] === "models") {
	process.stdout.write("gemini-4-carbon-medium\\tGemini 4 Carbon (Medium)\\ngemini-4-carbon-high\\tGemini 4 Carbon (High)\\ngemini-4-neon-high\\tGemini 4 Neon (High)\\n");
	process.exit(0);
}
if (argv[0] === "usage" && argv.includes("--json")) {
	process.stdout.write(JSON.stringify({
		status: "SUCCESS",
		response: "Gemini Models\\tWeekly Limit Remaining\\t65%\\t2026-12-12T22:19:43Z\\nGemini Models\\tFive Hour Limit Remaining\\t0%\\t2026-12-08T19:47:16Z\\n",
	}) + "\\n");
	process.exit(0);
}
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
	fs.appendFileSync(${JSON.stringify(agyRecord)}, JSON.stringify({ argv, noNest: process.env.PI_ANTIGRAVITY_NO_NEST, cwd: process.cwd(), input }) + "\\n");
	if (input.includes("trigger-quota")) {
		process.stdout.write(JSON.stringify({ event: "result", result: { status: "ERROR", response: "", error: "Quota limit reached (429)" } }) + "\\n");
		process.exit(1);
	}
	const modelIdx = argv.indexOf("--model");
	const model = modelIdx >= 0 ? argv[modelIdx + 1] : "default";
	process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "agy:" + model } }) + "\\n");
});
`);
	const server = startServer(t, {
		profile: "session",
		cwd: projectDir,
		env: {
			PI_SHARED_MCP_CWD: projectDir,
			PI_SHARED_MCP_PI_BIN: fakePi,
			PI_ANTIGRAVITY_BIN: fakeAgy,
			PI_CODING_AGENT_DIR: piAgent,
			PI_LAUNCHER_CONFIG: launcherConfig,
		},
	});

	// Antigravity explicit, gateway Gemini ID, and short alias all route to read-only headless agy.
	const agyDirect = await server.call("ask_pi_model", { model: "antigravity/gemini-4-neon", prompt: "hi" });
	assert.equal(agyDirect.isError, undefined, text(agyDirect));
	assert.equal(text(agyDirect), "agy:gemini-4-neon-high");

	const carbonDefault = await server.call("ask_pi_model", { model: "ls99-models/google/gemini-4-carbon", prompt: "review" });
	assert.equal(carbonDefault.isError, undefined, text(carbonDefault));
	assert.equal(text(carbonDefault), "agy:gemini-4-carbon-high");

	const carbonShort = await server.call("ask_pi_model", { model: "carbon", prompt: "review short" });
	assert.equal(carbonShort.isError, undefined, text(carbonShort));
	assert.equal(text(carbonShort), "agy:gemini-4-carbon-high");

	// Quota error fails loudly with usage reset info and forbids silent API fallback.
	const quotaFail = await server.call("ask_pi_model", { model: "carbon", prompt: "trigger-quota" });
	assert.equal(quotaFail.isError, true);
	assert.match(text(quotaFail), /Quota limit reached/);
	assert.match(text(quotaFail), /Quota \(Gemini Models\): .*Five Hour Limit Remaining 0% \(resets 2026-12-08T19:47:16Z\)/);
	assert.match(text(quotaFail), /do not retry with viaApi: true/);

	// Explicit viaApi: true routes Gemini through headless Pi instead of agy.
	const carbonApi = await server.call("ask_pi_model", { model: "ls99-models/google/gemini-4-carbon", prompt: "via api", viaApi: true });
	assert.equal(carbonApi.isError, undefined, text(carbonApi));
	assert.equal(text(carbonApi), "answer:-p|--no-session|--no-tools|--no-context-files|--model|ls99-models/google/gemini-4-carbon|via api");

	const explicit = await server.call("ask_pi_model", { model: "openai/gpt-5.4", thinking: "high", prompt: "say hello" });
	assert.equal(text(explicit), "answer:-p|--no-session|--no-tools|--no-context-files|--model|openai/gpt-5.4|--thinking|high|say hello");
	const alias = await server.call("ask_pi_model", { model: "openai", prompt: "check alias" });
	assert.equal(text(alias), "answer:openai|-p|--no-session|--no-tools|--no-context-files|check alias");
	const claude = await server.call("ask_pi_model", { model: "claude", prompt: "check claude" });
	assert.equal(text(claude), "answer:claude|-p|--no-session|--no-tools|--no-context-files|check claude");
	const fable = await server.call("ask_pi_model", { model: "Fable", prompt: "check family" });
	assert.equal(text(fable), "answer:fable|-p|--no-session|--no-tools|--no-context-files|check family");
	const fable52 = await server.call("ask_pi_model", { model: "fable52", prompt: "check versioned claude" });
	assert.equal(text(fable52), "answer:fable52|-p|--no-session|--no-tools|--no-context-files|check versioned claude");
	const astra = await server.call("ask_pi_model", { model: "astra", prompt: "check openai family" });
	assert.equal(text(astra), "answer:astra|-p|--no-session|--no-tools|--no-context-files|check openai family");
	const astra62 = await server.call("ask_pi_model", { model: "astra62", prompt: "check openai versioned" });
	assert.equal(text(astra62), "answer:astra62|-p|--no-session|--no-tools|--no-context-files|check openai versioned");
	const bridged = await server.call("ask_pi_model", { model: "anthropic/claude-opus-5-5", prompt: "check bridge" });
	assert.equal(text(bridged), "answer:-p|--no-session|--no-tools|--no-context-files|--model|claude-bridge/claude-opus-5-5|check bridge");

	const unknown = await server.call("ask_pi_model", { model: "bogusmodel99", prompt: "should not fall back" });
	assert.equal(unknown.isError, true);
	assert.match(text(unknown), /Unknown Pi alias "bogusmodel99"/);
	assert.doesNotMatch(text(unknown), /antigravity,/, "the antigravity route is never suggested");

	const failed = await server.call("ask_pi_model", { model: "openai", prompt: "fail" });
	assert.equal(failed.isError, true);
	assert.match(text(failed), /Pi \(openai\) failed \(exit code 3\): boom/);

	const piCalls = readJsonLines(piRecord);
	assert.equal(piCalls.length, 10);
	assert.ok(piCalls.every((call) => call.noNest === "1" && call.cwd === projectDir));

	const agyCalls = readJsonLines(agyRecord);
	assert.equal(agyCalls.length, 4);
	assert.ok(agyCalls.every((call) => call.noNest === "1" && call.argv.includes("--disable-slash-commands") && call.argv.includes("--settings")));
});

test("pi-session authenticates the private reply channel and never degrades a rejected reply to a notification", needsSdk, async (t) => {
	const { openPeerReplyBridge, sendHostPeerReply } = await import("../extensions/_shared/peer-reply-bridge.ts");
	const accepted: string[] = [];
	const bridge = await openPeerReplyBridge(async ({ inReplyTo }) => {
		accepted.push(inReplyTo);
		return "PEER REPLY QUEUED";
	});
	t.after(() => bridge.close());
	const { path: socketPath } = JSON.parse(bridge.channel);
	const inReplyTo = crypto.randomUUID();
	const answer = { action: "send", inReplyTo, message: "Ready." };
	const env = { PI_SESSION_ID: "cannot-grant-reply-authority", PI_SHARED_MCP_PEER_REPLY: bridge.channel };
	const all = startServer(t, { profile: "all", env });
	const generic = await all.call("pi_peers", answer);
	assert.equal(generic.isError, true);
	assert.equal(await all.close(), 0);
	const hosted = startServer(t, { profile: "session", env });
	for (const bad of [{ requestResponse: true }, { requestAcknowledgment: true }, { priority: true },
		{ inReplyTo: "" }, { target: null }, { target: "  " }]) {
		const result = await hosted.call("pi_peers", { ...answer, ...bad });
		assert.equal(result.isError, true);
	}
	const forged = JSON.stringify({ path: socketPath, nonce: crypto.randomUUID() });
	await assert.rejects(sendHostPeerReply(forged, answer), /channel unavailable/);
	assert.equal(accepted.length, 0);
	const result = await hosted.call("pi_peers", answer);
	assert.match(text(result), /PEER REPLY QUEUED/);
	assert.deepEqual(accepted, [inReplyTo]);
	bridge.close();
	const closed = await hosted.call("pi_peers", answer);
	assert.equal(closed.isError, true);
	assert.match(text(closed), /outcome uncertain/);
	assert.ok(!JSON.stringify(hosted.messages).includes(socketPath));
	assert.equal(await hosted.close(), 0);
	if (process.platform !== "win32") assert.equal(fs.existsSync(path.dirname(socketPath)), false);
});

test("MCP cancellation revokes a connected host reply before publication", { timeout: 10000 }, async (t) => {
	const { openPeerReplyBridge } = await import("../extensions/_shared/peer-reply-bridge.ts");
	const connected = Promise.withResolvers<AbortSignal>();
	const revoked = Promise.withResolvers<void>();
	const bridge = await openPeerReplyBridge(async (_args, signal) => {
		connected.resolve(signal);
		signal.addEventListener("abort", () => revoked.resolve(), { once: true });
		await revoked.promise;
		signal.throwIfAborted();
		return "Should not publish";
	});
	t.after(() => bridge.close());
	const server = startServer(t, { profile: "session", env: { PI_SHARED_MCP_PEER_REPLY: bridge.channel } });
	const result = server.call("pi_peers", { action: "send", message: "Cancelled", inReplyTo: crypto.randomUUID() });
	const signal = await connected.promise;
	assert.equal(signal.aborted, false);
	server.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }) + "\n");
	assert.equal((await result).isError, true);
	await revoked.promise;
	assert.equal(signal.aborted, true);
	assert.equal(await server.close(), 0);
});

test("pi_peers lists peers, sends bounded notifications and fails closed for replies, responses and acks", needsSdk, async (t) => {
	const state: any = await import("../extensions/_shared/coordinator-state.ts");
	const repo = state.discoverRepository(project);
	const peerRuntime = crypto.randomUUID();
	const now = Date.now();
	await state.writePresence({
		version: 1, roomId: repo.roomId, runtimeId: peerRuntime, pid: process.pid, sessionId: "peer-session-1", sessionName: "Peer One",
		cwd: project, worktreeRoot: repo.worktreeRoot, activity: "idle", status: "Reviewing", startedAt: now, heartbeatAt: now,
		leaseExpiresAt: now + 60_000, capabilities: ["messages"], protocolVersion: 2, requestResponseVersion: 1, autoWakeVersion: 1, priorityVersion: 1,
	});
	t.after(() => state.removeRuntimeState(repo.roomId, peerRuntime).catch(() => undefined));

	for (const scope of ["machine", "project"]) {
		const listed = await tools.callTool("pi_peers", { action: "sessions", scope });
		assert.equal(listed.isError, undefined, text(listed));
		assert.match(text(listed), /Peer One/);
		assert.match(text(listed), /Untrusted peer-session metadata/);
	}

	const sent = await tools.callTool("pi_peers", { action: "send", target: "Peer One", message: "Heads up: touching README", requestAcknowledgment: true });
	assert.equal(sent.isError, undefined, text(sent));
	assert.match(text(sent), /PEER MESSAGE QUEUED/);
	const messageId = /Message ID: (\S+)/.exec(text(sent))?.[1];
	assert.ok(messageId);
	const inbox = state.readInbox(repo.roomId, peerRuntime);
	assert.equal(inbox.length, 1);
	assert.equal(inbox[0].envelope.message, "Heads up: touching README");
	assert.equal(inbox[0].envelope.sender.sessionId, session.PEER_IDENTITY.sessionId);
	assert.equal(inbox[0].envelope.requestAcknowledgment, true);
	assert.equal(inbox[0].envelope.requestResponse, undefined);
	assert.equal(inbox[0].envelope.untrusted, true);

	const status = await tools.callTool("pi_peers", { action: "status", messageId });
	assert.equal(status.isError, undefined, text(status));
	assert.match(text(status), new RegExp(messageId!));
	assert.match(text(status), /queued/i);

	const response = await tools.callTool("pi_peers", { action: "send", target: "Peer One", message: "answer me", requestResponse: true });
	assert.equal(response.isError, true);
	assert.match(text(response), /cannot request automatic responses/);
	const reply = await tools.callTool("pi_peers", { action: "send", target: "Peer One", message: "re", inReplyTo: crypto.randomUUID() });
	assert.equal(reply.isError, true);
	assert.match(text(reply), /inReplyTo must reference a peer message received by this exact Pi session/);
	const ack = await tools.callTool("pi_peers", { action: "ack", messageId });
	assert.equal(ack.isError, true);
	assert.match(text(ack), /only the Pi session that received a message can acknowledge it/);
	const missing = await tools.callTool("pi_peers", { action: "send", target: "Nobody", message: "x" });
	assert.equal(missing.isError, true);
	assert.equal(state.readInbox(repo.roomId, peerRuntime).length, 1, "rejected sends never enqueue");

	const priority = await tools.callTool("pi_peers", { action: "send", target: peerRuntime, message: "Baseline ready.", priority: true });
	assert.match(text(priority), /Priority notification/);
	assert.ok(state.readInbox(repo.roomId, peerRuntime).some((item: any) => item.envelope.priority === true));

	// The same 5-per-minute send rate limit as the session-coordinator extension.
	for (let i = 0; i < 3; i++) {
		assert.equal((await tools.callTool("pi_peers", { action: "send", target: peerRuntime, message: `n${i}` })).isError, undefined);
	}
	const limited = await tools.callTool("pi_peers", { action: "send", target: peerRuntime, message: "one too many" });
	assert.equal(limited.isError, true);
	assert.match(text(limited), /rate limit/);
});

// ---------------------------------------------------------------------------
// Global profile
// ---------------------------------------------------------------------------

test("pi_jobs is read-only over MCP and never reaches the server for mutating actions", { ...posixOnly, ...needsSdk }, async (t) => {
	const requests: Array<{ method: string; url: string; auth?: string }> = [];
	const run = { id: 7, jobId: 3, trigger: "manual", status: "succeeded", agent: "pi", mode: "change", branch: "pi-jobs/7", commits: 1, checkStatus: "passed", pushedTo: null, error: null, createdAt: "2026-12-01T00:00:00Z", startedAt: null, finishedAt: null };
	const job = { id: 3, name: "Nightly check", repoPath: "/repo", baseRef: "main", prompt: "Check things", agent: null, effectiveAgent: "pi", schedule: "0 6 * * *", nextRunAt: null, webhookToken: null, webhookPath: "/hooks/3", timeoutMinutes: 30, checkCommand: "npm test", pushBranch: false, enabled: true, lastRun: run };
	const url = await listen(t, (req, res) => {
		requests.push({ method: req.method!, url: req.url!, auth: req.headers.authorization });
		const reply = (status: number, value: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(value));
		};
		if (req.method !== "GET") return reply(500, { error: "mutation reached the server" });
		if (req.url === "/api/health") return reply(200, { apiVersion: 1 });
		if (req.url === "/api/jobs") return reply(200, [job]);
		if (req.url === "/api/jobs/3") return reply(200, job);
		if (req.url === "/api/pi-models") return reply(200, { models: [{ alias: "claude" }] });
		if (req.url?.startsWith("/api/runs?")) return reply(200, [run]);
		if (req.url === "/api/runs/7") return reply(200, run);
		if (req.url?.startsWith("/api/runs/7/log")) return reply(200, { text: "log tail line" });
		return reply(404, { error: "not found" });
	});
	const home = tempDir(t, "pi-shared-mcp-jobs-home-");
	const server = startServer(t, { profile: "global", env: { HOME: home, PI_JOBS_URL: url, PI_JOBS_TOKEN: "test-token-value" } });

	for (const action of ["create", "update", "run", "approve", "ship"]) {
		const refused = await server.call("pi_jobs", { action, jobId: 3, runId: 7 });
		assert.equal(refused.isError, true, action);
		assert.match(text(refused), new RegExp(`pi_jobs ${action} is not available over MCP: .*interactive confirmation`));
	}
	assert.equal(requests.length, 0, "mutating actions never contact pi-jobs");

	const list = await server.call("pi_jobs", { action: "list" });
	assert.equal(list.isError, undefined, text(list));
	assert.match(text(list), /#3 Nightly check/);
	assert.match(text(list), /untrusted job settings/);
	assert.match(text(list), /pi:<alias>"\): claude/);
	const detail = await server.call("pi_jobs", { action: "list", jobId: 3 });
	assert.match(text(detail), /Instructions:\nCheck things/);
	const runs = await server.call("pi_jobs", { action: "runs", limit: 5, jobId: 3 });
	assert.match(text(runs), /Run #7 of job #3/);
	const one = await server.call("pi_jobs", { action: "runs", runId: 7, logChars: 100 });
	assert.match(text(one), /log tail line/);
	const invalid = await server.call("pi_jobs", { action: "runs", limit: 500 });
	assert.equal(invalid.isError, true, "Pi's schema validation still applies");

	assert.ok(requests.every((request) => request.method === "GET"));
	assert.ok(requests.every((request) => request.auth === "Bearer test-token-value"));
	assert.ok(requests.some((request) => request.url === "/api/runs?limit=5&jobId=3"));
	assert.ok(requests.some((request) => request.url === "/api/runs/7/log?tail=100"));
	assert.doesNotMatch(JSON.stringify(server.messages), /test-token-value/, "the token never appears in tool output");
});

test("unconfigured optional services return actionable errors instead of crashing", { ...posixOnly, ...needsSdk }, async (t) => {
	const home = tempDir(t, "pi-shared-mcp-unconfigured-");
	fs.mkdirSync(path.join(home, ".pi", "research"), { recursive: true });
	fs.writeFileSync(path.join(home, ".pi", "research", "config.json"), JSON.stringify({ webSearchEnabled: false }));
	const server = startServer(t, {
		profile: "global",
		env: { HOME: home, BROWSER_WORKER_MCP_URL: "http://127.0.0.1:9/mcp", BROWSER_WORKER_MCP_TOKEN_FILE: path.join(home, "missing-token") },
	});

	const jobs = await server.call("pi_jobs", { action: "list" });
	assert.equal(jobs.isError, true);
	assert.match(text(jobs), /pi-jobs is not configured.*pi-jobs client-config/);
	for (const [name, args] of [["web_search", { query: "x" }], ["web_fetch", { url: "https://example.com" }], ["deep_research", { question: "x" }]] as const) {
		const result = await server.call(name, args);
		assert.equal(result.isError, true, name);
		assert.match(text(result), new RegExp(`${name} is disabled \\(webSearchEnabled is false`));
	}
	const browser = await server.call("browser_fetch", { url: "https://example.com" });
	assert.equal(browser.isError, true);
	assert.match(text(browser), /browser-worker token file is missing or unreadable/);
	assert.match(text(browser), /pi-browser-check/);
	assert.deepEqual((await server.rpc("ping")).result, {}, "server keeps serving after failures");

	const silentServer = startServer(t, {
		profile: "global",
		env: { HOME: home, BROWSER_WORKER_MCP_URL: undefined, BROWSER_WORKER_MCP_TOKEN_FILE: undefined },
	});
	const unconfiguredBrowser = await silentServer.call("browser_fetch", { url: "https://example.com" });
	assert.equal(unconfiguredBrowser.isError, true);
	assert.match(text(unconfiguredBrowser), /browser-worker is unavailable.*pi-browser-check/);
});

test("web_search and web_fetch reuse the websearch extension against the local-search broker", { ...posixOnly, ...needsSdk }, async (t) => {
	const calls: any[] = [];
	const url = await listen(t, async (req, res) => {
		const payload = JSON.parse(await body(req));
		calls.push(payload.params);
		const { name, arguments: args } = payload.params;
		const textValue = name === "web_search"
			? JSON.stringify({ query: args.query, results: [{ rank: 1, title: "Node module hooks", url: "https://nodejs.org/api/module.html", domain: "nodejs.org", snippet: "registerHooks", engine: null }] })
			: `Fetched ${args.url} (${args.max_chars} chars max)`;
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ jsonrpc: "2.0", id: payload.id, result: { content: [{ type: "text", text: textValue }] } }));
	});
	const home = tempDir(t, "pi-shared-mcp-search-home-");
	const server = startServer(t, { profile: "global", env: { HOME: home, PI_WEBSEARCH_MCP_URL: `${url}/mcp` } });

	const search = await server.call("web_search", { query: "node hooks", objective: "find the registerHooks docs", num_results: 3 });
	assert.equal(search.isError, undefined, text(search));
	assert.equal(text(search), "1. Node module hooks\nhttps://nodejs.org/api/module.html\nregisterHooks");
	assert.deepEqual(calls[0], { name: "web_search", arguments: { query: "node hooks", num_results: 3, objective: "find the registerHooks docs" } });
	const fetched = await server.call("web_fetch", { url: "https://example.com", max_chars: 5000 });
	assert.equal(text(fetched), "Fetched https://example.com (5000 chars max)");
});

test("pi_kb searches, reads and lists the software KB through the extension", needsSdk, async () => {
	const sources = await tools.callTool("pi_kb", { action: "sources" });
	assert.equal(sources.isError, undefined, text(sources));
	assert.match(text(sources), /refactoring/i);
	const search = await tools.callTool("pi_kb", { action: "search", query: "refactoring", limit: 3 });
	assert.equal(search.isError, undefined, text(search));
	assert.match(text(search), /source_id: refactoring/);
	const missing = await tools.callTool("pi_kb", { action: "read", source_id: "no-such-book", page: 1 });
	assert.equal(missing.isError, true);
	assert.match(text(missing), /No current indexed copy for this source/);
	const invalid = await tools.callTool("pi_kb", { action: "search" });
	assert.equal(invalid.isError, true, "Pi's schema validation rejects a missing query");
});

test("pi_panel lists and selects models from profiles and agy without a Pi session", { ...posixOnly, ...needsSdk }, async (t) => {
	const home = tempDir(t, "pi-shared-mcp-panel-");
	const agy = writeExecutable(home, "agy", `
if (process.argv[2] === "models") process.stdout.write("gemini-4-neon-high\\tGemini 4 Neon (High)\\nclaude-opus-5-5-high\\tClaude Opus 5.5 (High)\\n");
`);
	const server = startServer(t, { profile: "global", env: { HOME: home, PI_ANTIGRAVITY_BIN: agy, PI_CODING_AGENT_DIR: path.join(home, "agent") } });

	const models = await server.call("pi_panel", { action: "models" });
	assert.equal(models.isError, undefined, text(models));
	assert.match(text(models), /Available panel models: 2/);
	assert.match(text(models), /antigravity\/gemini-4-neon-high \(gemini/);
	assert.match(text(await server.call("pi_panel", { action: "models", search: "claude" })), /Available panel models: 1/);

	const compare = await server.call("pi_panel", { action: "select", mode: "compare", count: 2 });
	assert.match(text(compare), /Panel mode: compare/);
	assert.match(text(compare), /antigravity\/claude-opus-5-5-high/);
	assert.match(text(compare), /antigravity\/gemini-4-neon-high/);
	const explicit = await server.call("pi_panel", { action: "select", models: ["claude-opus-5-5-high"] });
	assert.match(text(explicit), /Selected model\(s\):\n- antigravity\/claude-opus-5-5-high/);
	const vision = await server.call("pi_panel", { action: "select", requiresImages: true });
	assert.match(text(vision), /No available models matched the panel selection criteria with vision capability/);
});

test("unattended-unsafe options and malformed arguments are refused", needsSdk, async () => {
	const doctor = await tools.callTool("pi_dev_doctor", { probeImports: true });
	assert.equal(doctor.isError, true);
	assert.match(text(doctor), /probeImports runs profile extension code/);
	const appParams = await tools.callTool("pi_app", { action: "test", params: ["create"] });
	assert.equal(appParams.isError, true);
	assert.match(text(appParams), /params must be an object/);
	const appInvalid = await tools.callTool("pi_app", { action: "test", params: { action: "explode" } });
	assert.equal(appInvalid.isError, true, "app_test schema validation still applies");
});
