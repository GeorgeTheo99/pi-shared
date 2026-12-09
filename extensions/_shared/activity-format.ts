import { isAbsolute, relative, resolve, sep } from "node:path";

export type ActivityToolKind = "execute" | "read" | "edit" | "search" | "agent" | "browser" | "tool";

const DEFAULT_MAX_TITLE_CHARS = 100;
const MAX_JOINED_HEADINGS = 3;

export function collapseLine(value: string, maxChars = DEFAULT_MAX_TITLE_CHARS): string {
	const cleaned = value.replace(/\s+/g, " ").trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function firstMeaningfulLine(value: string): string {
	for (const line of value.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		return trimmed;
	}
	return value.split(/\r?\n/)[0]?.trim() ?? "";
}

function formatRelativePath(rawPath: string, cwd?: string): string {
	const trimmed = rawPath.trim();
	if (!trimmed) return "";
	if (!cwd || !isAbsolute(trimmed)) return trimmed;
	const rel = relative(resolve(cwd), resolve(trimmed));
	if (!rel) return ".";
	if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
		return rel;
	}
	return trimmed;
}

function stringArg(args: Record<string, unknown>, ...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function numberArg(args: Record<string, unknown>, key: string): number | undefined {
	const value = args[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function classifyToolKind(toolName: string): ActivityToolKind {
	const name = toolName.trim().toLowerCase();
	if (
		name === "bash" ||
		name === "powershell" ||
		name === "run_command" ||
		name === "codemode" ||
		name.startsWith("command_") ||
		name === "jobs_run" ||
		name === "jobs_ship"
	) {
		return "execute";
	}
	if (
		name === "read" ||
		name === "read_file" ||
		name === "ls" ||
		name === "web_fetch" ||
		name === "memory_read" ||
		name === "tool_result_recall" ||
		name === "jobs_list" ||
		name === "jobs_get"
	) {
		return "read";
	}
	if (
		name === "edit" ||
		name === "edit_file" ||
		name === "write" ||
		name === "write_file" ||
		name === "memory_write" ||
		name === "jobs_create" ||
		name === "jobs_update"
	) {
		return "edit";
	}
	if (
		name === "grep" ||
		name === "find" ||
		name === "web_search" ||
		name === "search_web" ||
		name === "deep_research" ||
		name === "tool_search" ||
		name.startsWith("software_kb") ||
		name.startsWith("kb_")
	) {
		return "search";
	}
	if (
		name.startsWith("subagent_") ||
		name.startsWith("panel_") ||
		name.startsWith("models.") ||
		name === "send_to_session" ||
		name === "list_sessions" ||
		name.startsWith("peer_") ||
		name.startsWith("wait_for")
	) {
		return "agent";
	}
	if (name.startsWith("browser_") || name.startsWith("app_") || name.startsWith("peekaboo")) {
		return "browser";
	}
	return "tool";
}

const CODEMODE_MODEL_HELPERS = new Set([
	"models.getModelsOfType",
	"models.getAvailableOfType",
	"models.getModelOfType",
]);

export function summarizeCodemodeScript(code: string, maxChars = 72): string {
	const cleaned = code.replace(/\r/g, "").trim();
	if (!cleaned) return "";

	const invoked: string[] = [];
	const seen = new Set<string>();
	for (const match of cleaned.matchAll(/\b(?:tools|models)\.([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)) {
		const full = match[0].startsWith("models.") ? `models.${match[1]}` : match[1];
		if (CODEMODE_MODEL_HELPERS.has(full)) continue;
		if (!seen.has(full)) {
			seen.add(full);
			invoked.push(full);
		}
	}
	if (invoked.length > 0) {
		const shown = invoked.slice(0, 3).join(", ");
		const extra = invoked.length > 3 ? ` (+${invoked.length - 3})` : "";
		return collapseLine(`${shown}${extra}`, maxChars);
	}

	const discovery = cleaned.match(/\b(searchTools|describeTool|describeNamespace)\s*\(([^)\n]{0,64})\)/);
	if (discovery) {
		const fn = discovery[1];
		const arg = discovery[2].replace(/\s+/g, " ").trim();
		return collapseLine(arg ? `${fn}(${arg})` : `${fn}()`, maxChars);
	}

	for (const rawLine of cleaned.split("\n")) {
		const trimmed = rawLine.trim();
		if (!trimmed || /^\/\/\s*@options\b/i.test(trimmed)) continue;
		if (/^(?:\{|\}|try\s*\{|\(?\s*async\b.*=>\s*\{?)$/.test(trimmed)) continue;
		const uncommented = trimmed.startsWith("//") ? trimmed.replace(/^\/\/+\s*/, "") : trimmed;
		if (uncommented) return collapseLine(uncommented, maxChars);
	}
	return "";
}

const TRUNCATED_JSON_STRING_KEYS = [
	"toolSummary",
	"title",
	"command",
	"CommandLine",
	"path",
	"Path",
	"file_path",
	"file",
	"url",
	"query",
	"question",
	"objective",
	"pattern",
	"action",
	"section",
	"agent",
	"role",
	"panelist",
	"task",
	"prompt",
	"name",
	"id",
];

const TRUNCATED_JSON_NUMBER_KEYS = ["offset", "limit", "StartLine", "EndLine"];

function extractTruncatedJsonArgs(raw: string): Record<string, unknown> | undefined {
	const extracted: Record<string, unknown> = {};
	let found = false;
	for (const key of TRUNCATED_JSON_STRING_KEYS) {
		const match = raw.match(new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`));
		if (match) {
			extracted[key] = match[1].replace(/\\(["\\/bfnrt])/g, (_m, ch: string) => {
				if (ch === "n") return "\n";
				if (ch === "r") return "\r";
				if (ch === "t") return "\t";
				return ch;
			});
			found = true;
		}
	}
	for (const key of TRUNCATED_JSON_NUMBER_KEYS) {
		const match = raw.match(new RegExp(`"${key}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`));
		if (match) {
			const num = Number(match[1]);
			if (Number.isFinite(num)) {
				extracted[key] = num;
				found = true;
			}
		}
	}
	return found ? extracted : undefined;
}

export function formatCodemodeCallTitle(toolName: string, rawArgsText: string | undefined, cwd?: string): string {
	const name = toolName.trim() || "tool";
	const trimmed = rawArgsText?.trim() ?? "";
	if (!trimmed || trimmed === "{}") {
		return formatToolTitle(name, {}, cwd);
	}
	if (trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return formatToolTitle(name, parsed, cwd);
			}
		} catch {
			const recovered = extractTruncatedJsonArgs(trimmed);
			if (recovered) {
				return formatToolTitle(name, recovered, cwd);
			}
		}
	}
	return collapseLine(`${name}: ${firstMeaningfulLine(trimmed)}`);
}

export function formatDurationCompact(durationMs?: number): string {
	if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return "";
	if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
	if (durationMs < 10_000) {
		const tenths = (durationMs / 1000).toFixed(1).replace(/\.0$/, "");
		return `${tenths}s`;
	}
	return formatElapsedCompact(0, durationMs);
}

export function formatToolTitle(toolName: string, rawArgs: unknown, cwd?: string): string {
	const name = toolName.trim() || "tool";
	const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
		? (rawArgs as Record<string, unknown>)
		: {};

	switch (name.toLowerCase()) {
		case "bash":
		case "powershell":
		case "run_command": {
			const cmd = stringArg(args, "command", "CommandLine");
			return cmd ? collapseLine(firstMeaningfulLine(cmd)) : name;
		}
		case "read":
		case "read_file": {
			const rawPath = stringArg(args, "path", "Path", "file_path", "file");
			if (!rawPath) return name;
			const displayPath = formatRelativePath(rawPath, cwd);
			const offset = numberArg(args, "offset") ?? numberArg(args, "StartLine");
			const limit = numberArg(args, "limit");
			const endLine = numberArg(args, "EndLine");
			if (offset !== undefined && limit !== undefined) {
				return collapseLine(`${displayPath}:${offset}-${offset + Math.max(0, limit - 1)}`);
			}
			if (offset !== undefined && endLine !== undefined) {
				return collapseLine(`${displayPath}:${offset}-${endLine}`);
			}
			if (offset !== undefined) return collapseLine(`${displayPath}:${offset}+`);
			return collapseLine(displayPath);
		}
		case "edit":
		case "edit_file":
		case "write":
		case "write_file": {
			const rawPath = stringArg(args, "path", "Path", "file_path", "file");
			return rawPath ? collapseLine(formatRelativePath(rawPath, cwd)) : name;
		}
		case "ls": {
			const rawPath = stringArg(args, "path");
			return rawPath ? collapseLine(formatRelativePath(rawPath, cwd)) : ".";
		}
		case "grep": {
			const pattern = stringArg(args, "pattern", "query");
			const rawPath = stringArg(args, "path");
			const scope = rawPath ? ` in ${formatRelativePath(rawPath, cwd)}` : "";
			return pattern ? collapseLine(`/${pattern}/${scope}`) : collapseLine(`grep${scope}`);
		}
		case "find": {
			const pattern = stringArg(args, "pattern");
			const rawPath = stringArg(args, "path");
			const scope = rawPath ? ` in ${formatRelativePath(rawPath, cwd)}` : "";
			return pattern ? collapseLine(`${pattern}${scope}`) : collapseLine(`find${scope}`);
		}
		case "web_search":
		case "search_web":
		case "deep_research": {
			const query = stringArg(args, "query", "question", "objective");
			return query ? collapseLine(query) : name;
		}
		case "subagent_run":
		case "subagent_interactive": {
			const role = stringArg(args, "agent", "role", "panelist");
			const task = stringArg(args, "task", "prompt");
			if (role && task) return collapseLine(`${role}: ${firstMeaningfulLine(task)}`);
			if (task) return collapseLine(firstMeaningfulLine(task));
			return role ? collapseLine(`${name} (${role})`) : name;
		}
		case "subagent_parallel":
		case "subagent_chain": {
			const list = Array.isArray(args.tasks)
				? args.tasks
				: Array.isArray(args.chain)
					? args.chain
					: Array.isArray(args.steps)
						? args.steps
						: undefined;
			if (list && list.length > 0) return `${name} (${list.length} tasks)`;
			return name;
		}
		case "codemode": {
			const code = stringArg(args, "code");
			if (!code) return "codemode";
			const summary = summarizeCodemodeScript(code);
			return summary ? collapseLine(`codemode: ${summary}`) : "codemode";
		}
		case "memory_read":
		case "memory_write": {
			const action = stringArg(args, "action");
			const section = stringArg(args, "section");
			const detail = [action, section].filter(Boolean).join(" ");
			return detail ? collapseLine(`${name}: ${detail}`) : name;
		}
		default: {
			const detail = stringArg(
				args,
				"toolSummary",
				"title",
				"command",
				"path",
				"file_path",
				"url",
				"query",
				"action",
				"name",
				"task",
				"id",
			);
			if (!detail) return collapseLine(name);
			const formattedDetail = detail.includes("/") && isAbsolute(detail)
				? formatRelativePath(detail, cwd)
				: firstMeaningfulLine(detail);
			return collapseLine(`${name}: ${formattedDetail}`);
		}
	}
}

export function shortModelLabel(model?: string): string {
	if (!model) return "";
	const trimmed = model.trim();
	if (!trimmed) return "";
	const parts = trimmed.split("/").filter(Boolean);
	return parts[parts.length - 1] ?? trimmed;
}

function cleanHeadlineText(raw: string): string {
	return raw
		.replace(/^#{1,6}\s+/, "")
		.replace(/^[-*+>•]+\s+/, "")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/__([^_]+)__/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Extracts standalone thinking headings (e.g. Gemini's `**Launching Parallel Workers**`
 * or `# Heading` lines) in order of appearance, deduplicating consecutive repeats.
 */
export function extractThinkingHeadlines(thinking: string): string[] {
	const headings: string[] = [];
	for (const rawLine of thinking.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		let match: RegExpMatchArray | null = null;
		if ((match = line.match(/^\*\*([^*\n]{2,140})\*\*:?$/))) {
			const text = cleanHeadlineText(match[1]);
			if (text && headings[headings.length - 1] !== text) headings.push(text);
		} else if ((match = line.match(/^#{1,6}\s+(.{2,140})$/))) {
			const text = cleanHeadlineText(match[1]);
			if (text && headings[headings.length - 1] !== text) headings.push(text);
		}
	}
	return headings;
}

/**
 * Extracts a concise single-line headline from a thinking block.
 * - Uses standalone bold/markdown headings when present (Gemini-style).
 * - Falls back to the first sentence / line for prose thinking (Claude/GPT/etc.).
 */
export function extractThinkingHeadline(
	thinking: string,
	maxChars = 110,
	options?: { latest?: boolean },
): string {
	const trimmed = thinking.trim();
	if (!trimmed) return "";

	const headings = extractThinkingHeadlines(trimmed);
	if (headings.length > 0) {
		if (options?.latest) {
			return collapseLine(headings[headings.length - 1], maxChars);
		}
		if (headings.length <= MAX_JOINED_HEADINGS) {
			return collapseLine(headings.join(" › "), maxChars);
		}
		const shown = headings.slice(0, MAX_JOINED_HEADINGS).join(" › ");
		const extra = ` (+${headings.length - MAX_JOINED_HEADINGS})`;
		return `${collapseLine(shown, Math.max(12, maxChars - extra.length))}${extra}`;
	}

	const firstLine = trimmed
		.split(/\r?\n/)
		.map((line) => cleanHeadlineText(line))
		.find((line) => line.length > 0);
	if (!firstLine) return "";

	const sentenceMatch = firstLine.match(/^(.{12,}?[.!?])(?:\s|$)/);
	const candidate = sentenceMatch ? sentenceMatch[1] : firstLine;
	return collapseLine(candidate, maxChars);
}

export function formatElapsedCompact(
	startedAt?: string | number,
	completedAt?: string | number,
	nowMs = Date.now(),
): string {
	if (startedAt === undefined) return "";
	const startMs = typeof startedAt === "number" ? startedAt : Date.parse(startedAt);
	if (!Number.isFinite(startMs)) return "";
	const endMs = completedAt === undefined
		? nowMs
		: typeof completedAt === "number"
			? completedAt
			: Date.parse(completedAt);
	if (!Number.isFinite(endMs)) return "";
	const totalSeconds = Math.max(0, Math.floor((endMs - startMs) / 1000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes < 60) return `${minutes}m${seconds > 0 ? `${String(seconds).padStart(2, "0")}s` : ""}`;
	const hours = Math.floor(minutes / 60);
	const remMinutes = minutes % 60;
	return `${hours}h${String(remMinutes).padStart(2, "0")}m`;
}
