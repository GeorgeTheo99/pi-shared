// Minimal headless host that loads an unmodified Pi extension and runs one of
// its registered tools, so MCP tools reuse the exact extension code paths
// (argument validation, safety checks, formatting) instead of duplicating them.

import crypto from "node:crypto";
import { importRepoModule, installResolveHooks } from "./sdk.mjs";

const SESSION_ID = crypto.randomUUID();
const hosts = new Map();

/** Stable per-process session identity reported to extensions (for example app_test contexts). */
export const HOST_SESSION_ID = SESSION_ID;

function noop() {}

function createUi(notices) {
	return {
		notify(message) { notices.push(String(message)); },
		confirm: async () => false,
		select: async () => undefined,
		input: async () => undefined,
		editor: async () => undefined,
		setWidget: noop,
		setStatus: noop,
		setFooter: noop,
		setTitle: noop,
		setWorkingMessage: noop,
	};
}

/** A non-interactive extension context: no UI, so every confirmation fails closed. */
export function createContext({ cwd, signal, projectTrusted = false, notices = [] }) {
	return {
		cwd,
		hasUI: false,
		ui: createUi(notices),
		signal,
		model: undefined,
		modelRegistry: { getAvailable: () => [], getAll: () => [], find: () => undefined },
		sessionManager: {
			getSessionId: () => SESSION_ID,
			getSessionFile: () => undefined,
			getSessionName: () => undefined,
			getEntries: () => [],
			getBranch: () => [],
			getCwd: () => cwd,
		},
		isIdle: () => true,
		isProjectTrusted: () => projectTrusted,
		abort: noop,
		hasPendingMessages: () => false,
		getContextUsage: () => undefined,
	};
}

function createApi(state) {
	const known = {
		registerTool(tool) { state.tools.set(tool.name, tool); },
		on(event, handler) {
			const list = state.handlers.get(event) ?? [];
			list.push(handler);
			state.handlers.set(event, list);
			return () => state.handlers.set(event, (state.handlers.get(event) ?? []).filter((item) => item !== handler));
		},
		events: { on: () => noop, emit: noop },
		getFlag: (name) => state.flags[name],
		getAllTools: () => [...state.tools.values()].map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
		getActiveTools: () => [...state.tools.keys()],
	};
	// Registration-only APIs (commands, renderers, flags, messages) are irrelevant headless.
	return new Proxy(known, { get: (target, key) => (key in target ? target[key] : noop) });
}

async function emit(state, event, ctx) {
	for (const handler of state.handlers.get(event) ?? []) await handler({ type: event }, ctx);
}

const MISSING_RETRY_MS = 30_000;
const missingSince = new Map();

/**
 * Load (once per process) the extension at `modulePath` (repo-relative) and return its host.
 * If an extension registered none of `expectedTools` (for example browser-worker was down),
 * cache the empty host briefly so repeated calls do not re-register listeners in a loop,
 * while still allowing recovery once the service comes up.
 */
export async function loadExtension(modulePath, { expectedTools = [], flags = {} } = {}) {
	const cached = hosts.get(modulePath);
	if (cached) {
		const missingAt = missingSince.get(modulePath);
		if (missingAt === undefined || Date.now() - missingAt < MISSING_RETRY_MS) {
			cached.state.flags = flags;
			return cached;
		}
		hosts.delete(modulePath);
		missingSince.delete(modulePath);
	}
	installResolveHooks();
	const mod = await importRepoModule(modulePath);
	const state = { modulePath, tools: new Map(), handlers: new Map(), flags };
	await mod.default(createApi(state));
	const host = {
		state,
		tool: (name) => state.tools.get(name),
		emit: (event, ctx) => emit(state, event, ctx),
	};
	hosts.set(modulePath, host);
	if (expectedTools.some((name) => state.tools.has(name))) missingSince.delete(modulePath);
	else missingSince.set(modulePath, Date.now());
	return host;
}

/** Warnings an extension would show at session start (for example why it registered no tools). */
async function startupWarnings(host, cwd) {
	const notices = [];
	const original = console.error;
	console.error = (...args) => notices.push(args.join(" ").replace(/^WARN:\s*/, ""));
	try {
		await host.emit("session_start", { ...createContext({ cwd, notices }), hasUI: true });
	} catch {
		// Warnings are best effort.
	} finally {
		console.error = original;
	}
	return notices;
}

/**
 * Validate arguments exactly as Pi does before execution: the tool's own
 * `prepareArguments`, then pi-ai's schema validation.
 */
async function prepareArguments(tool, args) {
	const prepared = typeof tool.prepareArguments === "function" ? tool.prepareArguments(args) : args;
	const { validateToolArguments } = await import("@earendil-works/pi-ai");
	return validateToolArguments(tool, { type: "toolCall", id: `mcp-${crypto.randomUUID()}`, name: tool.name, arguments: prepared });
}

/**
 * Run `toolName` from the extension at `modulePath`.
 * Returns `{ result, tool }` where `result` is the extension's AgentToolResult.
 */
export async function runExtensionTool(modulePath, toolName, args, {
	cwd,
	signal,
	projectTrusted = false,
	flags = {},
	unavailable,
	beforeExecute,
} = {}) {
	const host = await loadExtension(modulePath, { expectedTools: [toolName], flags });
	const tool = host.tool(toolName);
	if (!tool) {
		const warnings = await startupWarnings(host, cwd);
		const reason = warnings.join(" ").trim();
		throw new Error(reason || unavailable || `${toolName} is not available in this environment.`);
	}
	const ctx = createContext({ cwd, signal, projectTrusted });
	if (beforeExecute) await beforeExecute(host, ctx);
	const params = await prepareArguments(tool, args);
	const result = await tool.execute(`mcp-${crypto.randomUUID()}`, params, signal, undefined, ctx);
	return { result, tool };
}

/** Run every loaded extension's `session_shutdown` handlers (browsers, LSP servers, engines). */
export async function shutdownExtensions(cwd = process.cwd()) {
	const ctx = createContext({ cwd });
	await Promise.allSettled([...hosts.values()].map((host) => host.emit("session_shutdown", ctx)));
	hosts.clear();
}
