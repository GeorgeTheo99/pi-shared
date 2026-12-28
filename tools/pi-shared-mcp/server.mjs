#!/usr/bin/env node
// Zero-dependency stdio JSON-RPC 2.0 MCP server exposing pi-shared tools to any
// MCP client (Antigravity `agy`, standalone Codex/Claude, ...).
//
//   node tools/pi-shared-mcp/server.mjs [--profile=global|antigravity|session|all]
//
// global:      stateless research/browser/knowledge/dev tools for generic MCP clients.
// antigravity: curated global subset for `agy` (uses native `search_web` / `research`).
// session:     project memory, ask_pi_model and peer coordination for one project,
//              configured with PI_SHARED_MCP_CWD (or PI_ANTIGRAVITY_CWD).
// all:         all session + global tools (default).

import { createInterface } from "node:readline";
import { installResolveHooks } from "./sdk.mjs";
import { callTool, listTools, parseProfile, shutdownTools } from "./tools.mjs";

const SERVER_VERSION = "0.1.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

function profileFromArgv(argv, env) {
	let value = env.PI_SHARED_MCP_PROFILE?.trim() || undefined;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg.startsWith("--profile=")) value = arg.slice("--profile=".length);
		else if (arg === "--profile") value = argv[++i];
		else throw new Error(`Unknown argument: ${arg}. Usage: server.mjs [--profile=global|antigravity|session|all]`);
	}
	return parseProfile(value);
}

let profile;
try {
	profile = profileFromArgv(process.argv.slice(2), process.env);
	installResolveHooks();
} catch (error) {
	process.stderr.write(`pi-shared MCP: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(2);
}

// Consume the host channel before any tool can spawn an inheriting child.
const peerReplyChannel = profile === "session" ? process.env.PI_SHARED_MCP_PEER_REPLY : undefined;
delete process.env.PI_SHARED_MCP_PEER_REPLY;

const inflight = new Map();
const pending = new Set();

function send(message) {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

async function handleRequest(message) {
	if (!message || typeof message !== "object" || Array.isArray(message)) {
		send({ id: null, error: { code: -32600, message: "Invalid Request" } });
		return;
	}
	const { id, method, params } = message;

	if (id === undefined || id === null) {
		// Notifications never get a response.
		if (method === "notifications/cancelled") inflight.get(params?.requestId)?.abort();
		return;
	}

	if (method === "initialize") {
		send({
			id,
			result: {
				protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION,
				capabilities: { tools: {} },
				serverInfo: { name: profile === "session" ? "pi-session" : "pi-shared", version: SERVER_VERSION },
			},
		});
		return;
	}
	if (method === "ping") {
		send({ id, result: {} });
		return;
	}
	if (method === "tools/list") {
		send({ id, result: { tools: listTools(profile) } });
		return;
	}
	if (method === "tools/call") {
		const controller = new AbortController();
		inflight.set(id, controller);
		try {
			const result = await callTool(params?.name, params?.arguments, { profile, signal: controller.signal, peerReplyChannel });
			send({ id, result });
		} finally {
			inflight.delete(id);
		}
		return;
	}
	send({ id, error: { code: -32601, message: `Method not found: ${String(method)}` } });
}

let shuttingDown = false;
async function shutdown() {
	if (shuttingDown) return;
	shuttingDown = true;
	for (const controller of inflight.values()) controller.abort();
	const timer = setTimeout(() => process.exit(0), 5_000);
	timer.unref();
	await shutdownTools().catch(() => undefined);
	await new Promise((resolve) => process.stdout.write("", resolve));
	process.exit(0);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (rawLine) => {
	const line = rawLine.trim();
	if (!line) return;
	let parsed;
	try {
		parsed = JSON.parse(line);
	} catch {
		send({ id: null, error: { code: -32700, message: "Parse error" } });
		return;
	}
	const task = handleRequest(parsed).catch((error) => {
		if (parsed && parsed.id !== undefined && parsed.id !== null) {
			send({ id: parsed.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
		}
	});
	pending.add(task);
	void task.finally(() => pending.delete(task));
});
// End of input: let in-flight calls answer, then release extension resources.
rl.on("close", () => void Promise.allSettled([...pending]).then(shutdown));
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
