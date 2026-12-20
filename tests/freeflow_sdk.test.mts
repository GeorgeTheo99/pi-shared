import assert from "node:assert/strict";
import crypto from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	createAgentSession,
	createCodemodeExtension,
	createMcpExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, getCurrentTools, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { savePairing } from "../lib/pi_freeflow.mjs";

const cliBin = fileURLToPath(new URL("../bin/pi-freeflow", import.meta.url));
const posixOnly = { skip: process.platform === "win32" ? "POSIX-only permission fixtures" : false };

test("real SDK: pi-freeflow MCP boots unpaired in codemode and works mid-session after pairing", { timeout: 30000, ...posixOnly }, async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "freeflow-sdk-")));
	const stateDir = join(dir, "state");
	const fakeBin = join(dir, "fake-freeflow");
	let pollCount = 0;
	writeFileSync(
		fakeBin,
		`#!${process.execPath}
const fs = require("node:fs");
const countPath = ${JSON.stringify(join(dir, "polls.txt"))};
const [, , , , method, rawArgs] = process.argv;
const args = JSON.parse(rawArgs || "{}");
if (method === "permissions") {
	process.stdout.write(JSON.stringify({ status: "ok", mode: "Delegate", scope: "desktop", pixels: false }) + "\\n");
} else if (method === "run") {
	process.stdout.write(JSON.stringify({ id: "task-123", status: "running", requests: 0, receipts: [] }) + "\\n");
} else if (method === "status") {
	const n = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, "utf8")) + 1 : 1;
	fs.writeFileSync(countPath, String(n));
	process.stdout.write(JSON.stringify({ id: args.id, status: n < 2 ? "running" : "passed", requests: n, summary: "Opened Safari" }) + "\\n");
} else {
	process.stdout.write(JSON.stringify({ status: "ok" }) + "\\n");
}
`,
		{ mode: 0o755 },
	);
	chmodSync(fakeBin, 0o755);

	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	let session: any;
	try {
		process.env.PI_CODING_AGENT_DIR = dir;
		writeFileSync(
			join(dir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					freeflow: {
						command: cliBin,
						args: ["mcp"],
						timeout: 630,
						exposure: "codemode",
						env: {
							PI_FREEFLOW_STATE_DIR: stateDir,
							PI_FREEFLOW_ALLOW_CUSTOM_TOKEN_DIR: "1",
							PI_FREEFLOW_BIN: fakeBin,
						},
					},
				},
			}),
		);

		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
		const loader = new DefaultResourceLoader({
			cwd: dir,
			agentDir: dir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [createCodemodeExtension(), createMcpExtension()],
		});
		await loader.reload();
		const runtime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: join(dir, "models.json"),
			modelsStorePath: join(dir, "models-store.json"),
			allowModelNetwork: false,
		});
		const model = runtime.getModel("openai", "gpt-4o");
		assert(model);
		await runtime.setRuntimeApiKey("openai", "local-fixture-not-a-real-key");
		({ session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			modelRuntime: runtime,
			model,
			resourceLoader: loader,
			settingsManager,
			sessionManager: SessionManager.inMemory(dir),
		}));
		const errors: any[] = [];
		await session.bindExtensions({ onError: (e: any) => errors.push(e) });

		// Pair AFTER Pi and its MCP server have already started!
		const pairDir = join(dir, `freeflow-pair-${crypto.randomUUID()}`);
		mkdirSync(pairDir, { mode: 0o700 });
		chmodSync(pairDir, 0o700);
		const tokenFile = join(pairDir, "client.token");
		writeFileSync(tokenFile, `${crypto.randomUUID()}${crypto.randomUUID()}`, { mode: 0o600 });
		chmodSync(tokenFile, 0o600);
		savePairing(tokenFile, {
			env: { PI_FREEFLOW_STATE_DIR: stateDir, PI_FREEFLOW_ALLOW_CUSTOM_TOKEN_DIR: "1" },
			home: dir,
		});

		const seenTools: string[][] = [];
		const results: Record<string, string> = {};
		session.subscribe((event: any) => {
			if (event.type === "tool_execution_end") {
				results[event.toolCallId] = event.result.content.map((c: any) => c.text ?? "").join("");
			}
		});

		const script = [
			"const perms = await tools.mcp__freeflow__permissions({});",
			"const started = await tools.mcp__freeflow__run({ task: 'Open Safari' });",
			"const job = JSON.parse(started.content[0].text);",
			"const done = await tools.mcp__freeflow__wait({ id: job.id, timeout: 10 });",
			"return JSON.stringify({ perms: JSON.parse(perms.content[0].text), done: JSON.parse(done.content[0].text) });",
		].join("\n");
		const calls = [{ id: "ff-1", name: "codemode", arguments: { code: script } }];
		session.agent.streamFunction = (selected: any, context: any) => {
			seenTools.push(getCurrentTools(context.messages).map((t: any) => t.name));
			const call = calls[pollCount++];
			const message: any = {
				role: "assistant",
				api: selected.api,
				provider: selected.provider,
				model: selected.id,
				timestamp: Date.now(),
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: call ? "toolUse" : "stop",
				content: call ? [{ type: "toolCall", ...call }] : [{ type: "text", text: "done" }],
			};
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: message.stopReason, message });
			stream.end();
			return stream;
		};
		await session.prompt("Run a delegated Freeflow task.");

		assert.deepEqual(errors, []);
		assert(seenTools[0].includes("codemode"));
		assert(!seenTools[0].includes("mcp__freeflow__run"), "codemode exposure keeps direct tool list lean");
		assert.match(results["ff-1"], /"mode":"Delegate"/);
		assert.match(results["ff-1"], /"status":"passed"/);
		assert.match(results["ff-1"], /"summary":"Opened Safari"/);
	} finally {
		await session?.extensionRunner.emit({ type: "session_shutdown", reason: "exit" });
		session?.dispose();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(dir, { recursive: true, force: true });
	}
});
