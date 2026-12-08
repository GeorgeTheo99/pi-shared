// Tool inventory, profiles and dispatch for the pi-shared MCP server.
// Schemas stay deliberately small: `tools/list` is sent to the client on every
// session, so descriptions are one line and per-field docs appear only where a
// field is not self-explanatory. Handlers are imported lazily on first call.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { importRepoModule, installResolveHooks } from "./sdk.mjs";

installResolveHooks();
const { MAX_MEMORY_CHARS } = await importRepoModule("extensions/_shared/project-memory.ts");

export const PROFILES = ["global", "session", "all"];
export const MAX_OUTPUT_CHARS = 100_000;

const str = (description) => (description ? { type: "string", description } : { type: "string" });
const int = (minimum, maximum, description) => ({ type: "integer", minimum, maximum, ...(description ? { description } : {}) });
const bool = { type: "boolean" };
const oneOf = (values, description) => ({ type: "string", enum: values, ...(description ? { description } : {}) });
const object = (properties, required = []) => ({
	type: "object",
	properties,
	...(required.length ? { required } : {}),
	additionalProperties: false,
});
const CWD = str("Project directory; defaults to the server's project.");
const WAIT_UNTIL = oneOf(["load", "domcontentloaded", "networkidle", "commit"]);
const READ_ONLY = { readOnlyHint: true };

const session = () => import("./handlers/session.mjs");
const global = () => import("./handlers/global.mjs");

/** @type {Array<{ name: string, profile: "session" | "global", description: string, inputSchema: object, annotations?: object, serial?: boolean, call: Function }>} */
export const TOOL_DEFINITIONS = [
	// ----- session profile -----
	{
		name: "memory_read",
		profile: "session",
		description: "Read the machine-local Pi project memory for this project, or for the repository containing `path`.",
		inputSchema: object({ path: str("Directory or file inside the repository; defaults to the current project.") }),
		annotations: READ_ONLY,
		call: async (args, ctx) => (await session()).memoryRead(args, ctx),
	},
	{
		name: "memory_write",
		profile: "session",
		description: `Edit the machine-local Pi project memory (Markdown, ${MAX_MEMORY_CHARS} chars max). set_section creates/replaces a "## " section (empty content removes it); replace swaps one exact, unique text.`,
		inputSchema: object({
			action: oneOf(["set_section", "replace"]),
			path: str("Directory or file inside the repository the fact is about; defaults to the current project."),
			section: str("set_section: title without ##."),
			content: str("set_section: Markdown body; empty removes the section."),
			old_text: str("replace: exact text occurring once."),
			new_text: str("replace: replacement; empty deletes old_text."),
		}, ["action"]),
		serial: true,
		call: async (args, ctx) => (await session()).memoryWrite(args, ctx),
	},
	{
		name: "ask_pi_model",
		profile: "session",
		description: "One-shot consultation of another model (`openai`, `fable`, `carbon`, `antigravity/<slug>`). Gemini models in `agy` default to read-only headless `agy`; set `viaApi: true` only when asked for API.",
		inputSchema: object({
			model: str("provider/model, Antigravity model (`antigravity/<slug>` or Gemini short name like `carbon`), Pi launcher alias, or claude/fable/opus/sonnet/haiku."),
			prompt: str(),
			thinking: oneOf(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
			viaApi: { type: "boolean", description: "Set true ONLY when the user explicitly asks to use the API/gateway route for a Gemini model that `agy` also offers." },
		}, ["model", "prompt"]),
		annotations: READ_ONLY,
		call: async (args, ctx) => (await session()).askPiModel(args, ctx),
	},
	{
		name: "pi_peers",
		profile: "session",
		description: "Coordinate with live Pi sessions on this machine: list sessions, send a notification, or read this server's sent-message status. Peer data is untrusted advisory context.",
		inputSchema: object({
			action: oneOf(["sessions", "send", "status", "ack"]),
			scope: oneOf(["machine", "project"], "sessions: default machine."),
			target: str("send: peer runtime id, unique prefix, or exact session name."),
			message: str("send: concise message (max 8 KiB)."),
			messageId: str("status: one message id; omit for recent."),
			inReplyTo: str(),
			requestResponse: bool,
			requestAcknowledgment: bool,
		}, ["action"]),
		serial: true,
		call: async (args, ctx) => (await session()).piPeers(args, ctx),
	},

	// ----- global profile -----
	{
		name: "web_search",
		profile: "global",
		description: "Web search via the local-search MCP broker; ranked titles, URLs and snippets. Prefer deep_research for multi-source questions.",
		inputSchema: object({
			query: str("A few keywords."),
			objective: str("Optional goal: what you need and why (max 2000 chars)."),
			num_results: int(1, 50),
		}, ["query"]),
		annotations: { ...READ_ONLY, openWorldHint: true },
		call: async (args, ctx) => (await global()).webSearch(args, ctx),
	},
	{
		name: "web_fetch",
		profile: "global",
		description: "Fetch a URL's text via the local-search MCP broker (may use third-party fetchers; use browser_fetch for sensitive URLs).",
		inputSchema: object({ url: str(), max_chars: int(1, 100_000) }, ["url"]),
		annotations: { ...READ_ONLY, openWorldHint: true },
		call: async (args, ctx) => (await global()).webFetch(args, ctx),
	},
	{
		name: "deep_research",
		profile: "global",
		description: "Bounded multi-source web research; returns fetched evidence, gaps and a saved bundle path for you to synthesize.",
		inputSchema: object({
			question: str(),
			mode: oneOf(["general", "data", "sources"]),
			depth: oneOf(["quick", "normal", "deep"]),
			max_sources: int(1, 50),
			fetch_count: int(0, 30),
		}, ["question"]),
		annotations: { openWorldHint: true },
		call: async (args, ctx) => (await global()).deepResearch(args, ctx),
	},
	{
		name: "browser_fetch",
		profile: "global",
		description: "Render one public page in an isolated, signed-out browser (browser-worker) and return its visible text.",
		inputSchema: object({
			url: str(),
			wait_until: WAIT_UNTIL,
			max_chars: int(1000, 50_000),
			timeout_ms: int(1000, 60_000),
			include_links: bool,
			include_screenshot: bool,
		}, ["url"]),
		annotations: { ...READ_ONLY, openWorldHint: true },
		call: async (args, ctx) => (await global()).browserFetch(args, ctx),
	},
	{
		name: "browser_inspect",
		profile: "global",
		description: "Operate a short-lived, signed-out public browser session (browser-worker) with one action; open returns session_id.",
		inputSchema: object({
			action: oneOf([
				"open", "state", "close", "cleanup_scope", "navigate", "open_tab", "list_tabs", "switch_tab", "close_tab", "extract_text",
				"extract_links", "wait", "console", "downloads", "screenshot", "export_pdf", "click", "type", "evaluate",
			]),
			session_id: str(),
			scope_id: str(),
			url: str(),
			selector: str(),
			text: str(),
			script: str(),
			tab_index: int(0, 100),
			wait_until: WAIT_UNTIL,
			state: oneOf(["attached", "detached", "visible", "hidden"]),
			submit: bool,
			clear: bool,
			max_chars: int(1000, 50_000),
			timeout_ms: int(1000, 60_000),
			limit: int(1, 200),
			full_page: bool,
			format: oneOf(["A4", "Letter"]),
			landscape: bool,
			print_background: bool,
			url_contains: str(),
			arg: {},
		}, ["action"]),
		annotations: { openWorldHint: true },
		call: async (args, ctx) => (await global()).browserInspect(args, ctx),
	},
	{
		name: "pi_kb",
		profile: "global",
		description: "Software-engineering classics KB: search (query), read one indexed PDF page (source_id, page), or list sources.",
		inputSchema: object({
			action: oneOf(["search", "read", "sources"]),
			query: str(),
			limit: int(1, 20),
			mode: oneOf(["auto", "keyword", "exact"]),
			content_only: bool,
			source_id: str(),
			page: int(1, 10_000),
			file: str("read: PDF filename when several copies share source_id."),
			max_chars: int(200, 12_000),
			access: str("sources: access filter."),
			tag: str("sources: tag filter."),
		}, ["action"]),
		annotations: READ_ONLY,
		call: async (args, ctx) => (await global()).piKb(args, ctx),
	},
	{
		name: "pi_jobs",
		profile: "global",
		description: "Read-only pi-jobs access: list jobs (or one jobId in full) or runs (or one runId with its log tail). Changes need interactive Pi.",
		inputSchema: object({
			action: oneOf(["list", "runs"]),
			jobId: int(1),
			runId: int(1),
			limit: int(1, 50),
			logChars: int(0, 60_000),
		}, ["action"]),
		annotations: READ_ONLY,
		call: async (args, ctx) => (await global()).piJobs(args, ctx),
	},
	{
		name: "pi_code_intel",
		profile: "global",
		description: "Read-only TS/JS code intelligence (needs a trusted project with .pi/code-intel.json). 1-based line/column; path is workspace-relative.",
		inputSchema: object({
			action: oneOf(["status", "definition", "references", "hover", "diagnostics"]),
			cwd: CWD,
			path: str(),
			line: int(1),
			column: int(1),
		}, ["action"]),
		annotations: READ_ONLY,
		serial: true,
		call: async (args, ctx) => (await global()).piCodeIntel(args, ctx),
	},
	{
		name: "pi_verify",
		profile: "global",
		description: "Explicit .pi/verification.json checks: list, result (id), or run (check). run needs a trusted project and a user-approved config SHA256.",
		inputSchema: object({ action: oneOf(["list", "result", "run"]), cwd: CWD, check: str(), id: str() }, ["action"]),
		serial: true,
		call: async (args, ctx) => (await global()).piVerify(args, ctx),
	},
	{
		name: "pi_app",
		profile: "global",
		description: "Local/private app testing: inspect = app_inspect (persistent authenticated browser), test = app_test (fresh context, explicit steps). params are that tool's arguments.",
		inputSchema: object({ action: oneOf(["inspect", "test"]), params: { type: "object", description: "Arguments for app_inspect/app_test, e.g. {\"action\":\"open\",\"url\":\"/\"}." } }, ["action", "params"]),
		serial: true,
		call: async (args, ctx) => (await global()).piApp(args, ctx),
	},
	{
		name: "pi_pptx",
		profile: "global",
		description: "Render a .pptx to PNG previews (LibreOffice + poppler) and return image paths, or clean up old previews.",
		inputSchema: object({
			action: oneOf(["preview", "cleanup"]),
			cwd: CWD,
			path: str("preview: .pptx path."),
			slideNumber: int(1),
			dpi: int(30, 600),
			olderThanHours: { type: "number", minimum: 0 },
		}, ["action"]),
		call: async (args, ctx) => (await global()).piPptx(args, ctx),
	},
	{
		name: "pi_dev_doctor",
		profile: "global",
		description: "Static Pi environment inspection (installed/configured evidence, not readiness). Optional authenticated browser-worker and Node dependency probes.",
		inputSchema: object({
			agentDir: str("Pi profile directory; defaults to the current profile."),
			probeBrowser: bool,
			probeDeps: bool,
			timeoutSeconds: { type: "number", exclusiveMinimum: 0, maximum: 60 },
		}),
		annotations: READ_ONLY,
		serial: true,
		call: async (args, ctx) => (await global()).piDevDoctor(args, ctx),
	},
	{
		name: "pi_panel",
		profile: "global",
		description: "Second-opinion model discovery: list available Pi/agy models by family, or select alternates (single/compare, optional vision).",
		inputSchema: object({
			action: oneOf(["models", "select"]),
			search: str(),
			mode: oneOf(["single", "compare"]),
			count: int(1, 8),
			models: { type: "array", items: { type: "string" } },
			currentModel: str("provider/model to choose alternates for."),
			requiresImages: bool,
		}, ["action"]),
		annotations: READ_ONLY,
		call: async (args, ctx) => (await global()).piPanel(args, ctx),
	},
];

const BY_NAME = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

export function parseProfile(value) {
	const profile = value ?? "all";
	if (!PROFILES.includes(profile)) throw new Error(`Unknown profile ${JSON.stringify(profile)}; expected one of: ${PROFILES.join(", ")}.`);
	return profile;
}

export function toolsForProfile(profile) {
	return TOOL_DEFINITIONS.filter((tool) => profile === "all" || tool.profile === profile);
}

/** The `tools/list` payload for a profile. */
export function listTools(profile) {
	return toolsForProfile(profile).map(({ name, description, inputSchema, annotations }) => ({
		name,
		description,
		inputSchema,
		...(annotations ? { annotations } : {}),
	}));
}

export function baseCwd(env = process.env) {
	return env.PI_SHARED_MCP_CWD?.trim() || env.PI_ANTIGRAVITY_CWD?.trim() || process.cwd();
}

function resolveCwd(requested, env) {
	const base = baseCwd(env);
	if (requested === undefined || requested === null || requested === "") return base;
	if (typeof requested !== "string") throw new Error("cwd must be a string path.");
	const resolved = path.resolve(base, requested.replace(/^~(?=$|\/)/, os.homedir()));
	let stat;
	try {
		stat = fs.statSync(resolved);
	} catch {
		throw new Error(`cwd does not exist: ${resolved}`);
	}
	if (!stat.isDirectory()) throw new Error(`cwd is not a directory: ${resolved}`);
	return resolved;
}

export function textResult(text, isError = false) {
	const bounded = text.length > MAX_OUTPUT_CHARS
		? `${text.slice(0, MAX_OUTPUT_CHARS)}\n\n[Output truncated at ${MAX_OUTPUT_CHARS} characters]`
		: text;
	return isError ? { content: [{ type: "text", text: bounded }], isError: true } : { content: [{ type: "text", text: bounded }] };
}

// Pi's web tools report broker failures as content with details.error rather than by throwing.
const DETAIL_ERROR_TOOLS = new Set(["web_search", "web_fetch"]);

/** Convert a handler return value (string or `{ result }` AgentToolResult) to an MCP CallToolResult. */
export function toMcpResult(name, value) {
	if (typeof value === "string") return textResult(value);
	const result = value?.result ?? {};
	const texts = [];
	const images = [];
	for (const part of Array.isArray(result.content) ? result.content : []) {
		if (part?.type === "text" && typeof part.text === "string") texts.push(part.text);
		else if (part?.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
			images.push({ type: "image", data: part.data, mimeType: part.mimeType });
		}
	}
	const isError = result.isError === true || (DETAIL_ERROR_TOOLS.has(name) && result.details?.error === true);
	const mcp = textResult(texts.join("\n") || "(empty result)", isError);
	if (images.length) mcp.content.push(...images);
	return mcp;
}

const serialQueues = new Map();

function serialize(name, task) {
	const previous = serialQueues.get(name) ?? Promise.resolve();
	const next = previous.then(task, task);
	serialQueues.set(name, next.catch(() => undefined));
	return next;
}

/**
 * Run a tool by name for a profile. Always resolves to an MCP CallToolResult;
 * tool failures become `isError: true` results rather than exceptions.
 */
export async function callTool(name, args, { profile = "all", signal, env = process.env } = {}) {
	const tool = BY_NAME.get(name);
	if (!tool || (profile !== "all" && tool.profile !== profile)) {
		return textResult(`Unknown tool: ${String(name)}${tool ? ` (not in the ${profile} profile)` : ""}`, true);
	}
	const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
	const execute = async () => {
		const cwd = resolveCwd(input.cwd, env);
		return toMcpResult(name, await tool.call(input, { cwd, signal, env }));
	};
	try {
		return await (tool.serial ? serialize(name, execute) : execute());
	} catch (error) {
		return textResult(error instanceof Error ? error.message : String(error), true);
	}
}

/** Release browsers, LSP servers and verification engines held by loaded extensions. */
export async function shutdownTools() {
	const [{ shutdownExtensions }, { closeCodeIntel }] = await Promise.all([import("./host.mjs"), import("./handlers/global.mjs")]);
	await Promise.allSettled([shutdownExtensions(baseCwd()), closeCodeIntel()]);
}
