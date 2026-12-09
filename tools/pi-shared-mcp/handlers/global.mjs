// Global-profile handlers. Each one runs the unmodified pi-shared extension tool
// through the headless host (host.mjs), so validation, safety checks and output
// formatting are exactly Pi's. MCP-only guards are documented inline.

import { runExtensionTool } from "../host.mjs";

const MODULES = {
	websearch: "extensions/websearch/index.ts",
	research: "extensions/deep-research/index.ts",
	browser: "extensions/pi-browser-capture/src/browser-worker.ts",
	appInspect: "extensions/pi-browser-capture/src/app-testing.ts",
	appTest: "extensions/pi-browser-capture/src/app-test.ts",
	kb: "extensions/software-kb/index.ts",
	jobs: "extensions/pi-jobs/index.ts",
	doctor: "extensions/dev-doctor/index.ts",
	panel: "extensions/panel/index.ts",
};

/** Copy only the listed keys that are present, so foreign fields never reach the extension. */
function pick(args, keys) {
	const out = {};
	for (const key of keys) if (args?.[key] !== undefined) out[key] = args[key];
	return out;
}

function requireAction(args, actions, tool) {
	const action = args?.action;
	if (!actions.includes(action)) throw new Error(`${tool} action must be one of: ${actions.join(", ")}.`);
	return action;
}

const run = (modulePath, toolName, params, options) => runExtensionTool(modulePath, toolName, params, options);

export function webSearch(args, options) {
	return run(MODULES.websearch, "web_search", pick(args, ["query", "objective", "num_results"]), {
		...options,
		unavailable: "web_search is disabled (webSearchEnabled is false in ~/.pi/research/config.json).",
	});
}

export function webFetch(args, options) {
	return run(MODULES.websearch, "web_fetch", pick(args, ["url", "max_chars"]), {
		...options,
		unavailable: "web_fetch is disabled (webSearchEnabled is false in ~/.pi/research/config.json).",
	});
}

export function deepResearch(args, options) {
	return run(MODULES.research, "deep_research", pick(args, ["question", "mode", "depth", "max_sources", "fetch_count"]), {
		...options,
		unavailable: "deep_research is disabled (webSearchEnabled is false in ~/.pi/research/config.json).",
	});
}

const BROWSER_UNAVAILABLE = "browser-worker is unavailable. Run pi-shared/bin/pi-browser-check and see extensions/pi-browser-capture/README.md.";

export function browserFetch(args, options) {
	return run(MODULES.browser, "browser_fetch",
		pick(args, ["url", "max_chars", "wait_until", "timeout_ms", "include_links", "include_screenshot"]),
		{ ...options, unavailable: BROWSER_UNAVAILABLE });
}

export const BROWSER_INSPECT_KEYS = [
	"action", "session_id", "scope_id", "url", "selector", "text", "tab_index", "timeout_ms", "wait_until", "state",
	"url_contains", "max_chars", "limit", "clear", "submit", "full_page", "format", "landscape", "print_background", "script", "arg",
];

export function browserInspect(args, options) {
	return run(MODULES.browser, "browser_inspect", pick(args, BROWSER_INSPECT_KEYS), { ...options, unavailable: BROWSER_UNAVAILABLE });
}

export function piKb(args, options) {
	const action = requireAction(args, ["search", "read", "sources"], "pi_kb");
	const spec = {
		search: ["kb_search", ["query", "limit", "content_only", "mode", "source_id"]],
		read: ["kb_read", ["source_id", "page", "file", "max_chars"]],
		sources: ["kb_sources", ["access", "tag"]],
	}[action];
	return run(MODULES.kb, spec[0], pick(args, spec[1]), options);
}

// MCP callers are unattended: pi-jobs changes (create/update/run/approve/ship)
// require Pi's interactive confirmation and are deliberately not exposed.
export const PI_JOBS_READ_ACTIONS = ["list", "runs"];
const PI_JOBS_MUTATING = new Set(["create", "update", "run", "approve", "dismiss", "ship", "release", "delete", "pause", "resume"]);

export function piJobs(args, options) {
	const action = args?.action;
	if (PI_JOBS_MUTATING.has(action)) {
		throw new Error(`pi_jobs ${action} is not available over MCP: creating, updating, running, approving and shipping pi-jobs jobs need the user's interactive confirmation. Use the jobs_* tools in an interactive Pi session or the pi-jobs web UI. Over MCP, pi_jobs is read-only (list, runs).`);
	}
	requireAction(args, PI_JOBS_READ_ACTIONS, "pi_jobs");
	const [toolName, keys] = action === "list" ? ["jobs_list", ["jobId"]] : ["jobs_runs", ["jobId", "runId", "limit", "logChars"]];
	return run(MODULES.jobs, toolName, pick(args, keys), {
		...options,
		unavailable: process.env.PI_JOBS_RUN_ID
			? "pi-jobs tools are unavailable inside a pi-jobs run."
			: "pi-jobs is not configured. Save a server URL and token with `pi-jobs client-config <url>` (writes ~/.config/pi-jobs/client.json), or set PI_JOBS_URL and PI_JOBS_TOKEN.",
	});
}

export function piApp(args, options) {
	const action = requireAction(args, ["inspect", "test"], "pi_app");
	const params = args.params ?? {};
	if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("pi_app params must be an object.");
	return action === "inspect"
		? run(MODULES.appInspect, "app_inspect", params, options)
		: run(MODULES.appTest, "app_test", params, options);
}

// probeImports executes profile extension initializers; it is not exposed to unattended MCP callers.
export function piDevDoctor(args, options) {
	if (args?.probeImports) throw new Error("probeImports runs profile extension code and is only available through dev_doctor in an interactive Pi session.");
	return run(MODULES.doctor, "dev_doctor", pick(args, ["agentDir", "probeBrowser", "probeDeps", "timeoutSeconds"]), options);
}

export function piPanel(args, options) {
	const action = requireAction(args, ["models", "select"], "pi_panel");
	return action === "models"
		? run(MODULES.panel, "panel_models", pick(args, ["search"]), options)
		: run(MODULES.panel, "panel_select", pick(args, ["mode", "currentModel", "models", "count", "requiresImages"]), options);
}
