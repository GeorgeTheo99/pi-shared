import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

export type ActivityToolKind = "execute" | "read" | "edit" | "search" | "agent" | "browser" | "tool";
export type ActivityLabelStyle = "human" | "raw";

const DEFAULT_MAX_TITLE_CHARS = 100;
const MAX_JOINED_HEADINGS = 3;
const GENERIC_PACKAGE_DIRS = new Set(["dist", "build", "lib", "src", "out", "esm", "cjs"]);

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

export function formatDisplayPath(
	rawPath: string,
	cwd?: string,
	style: ActivityLabelStyle = "human",
	homeDir?: string,
): string {
	const trimmed = rawPath.trim();
	if (!trimmed) return "";
	if (style === "raw") {
		return formatRelativePath(trimmed, cwd);
	}

	if (!isAbsolute(trimmed)) {
		return trimmed.startsWith("./") && trimmed.length > 2 ? trimmed.slice(2) : trimmed;
	}

	if (cwd) {
		const rel = relative(resolve(cwd), resolve(trimmed));
		if (!rel) return ".";
		if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
			return rel;
		}
	}

	const normalized = trimmed.replace(/\\/g, "/");
	const nmMarker = "/node_modules/";
	const nmIdx = normalized.lastIndexOf(nmMarker);
	if (nmIdx >= 0) {
		const afterNm = normalized.slice(nmIdx + nmMarker.length);
		const parts = afterNm.split("/").filter(Boolean);
		if (parts.length > 0) {
			const isScoped = parts[0].startsWith("@") && parts.length >= 2;
			const pkgName = isScoped ? parts[1] : parts[0];
			const rest = isScoped ? parts.slice(2) : parts.slice(1);
			if (rest.length === 0) return pkgName;
			const file = rest[rest.length - 1];
			if (/^index\.[^/]+$/i.test(file) && rest.length >= 2) {
				const parent = rest[rest.length - 2];
				if (!GENERIC_PACKAGE_DIRS.has(parent.toLowerCase())) {
					return `${pkgName}/${parent}/${file}`;
				}
			}
			return `${pkgName}/${file}`;
		}
	}

	const resolvedHome = (homeDir ?? process.env.HOME ?? homedir()).replace(/\\/g, "/").replace(/\/+$/, "");
	if (resolvedHome) {
		if (normalized === resolvedHome) return "~";
		if (normalized.startsWith(`${resolvedHome}/`)) {
			const underHome = normalized.slice(resolvedHome.length + 1);
			const homeSegments = underHome.split("/").filter(Boolean);
			const tildePath = `~/${underHome}`;
			if (homeSegments.length <= 3 && tildePath.length <= 44) {
				return tildePath;
			}
			if (homeSegments.length >= 2) {
				return `${homeSegments[homeSegments.length - 2]}/${homeSegments[homeSegments.length - 1]}`;
			}
			return tildePath;
		}
	}

	const segments = normalized.split("/").filter(Boolean);
	if (segments.length <= 2) {
		return normalized;
	}
	return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
}

function formatShortUrl(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	if (!trimmed) return "";
	try {
		const parsed = new URL(trimmed);
		const host = parsed.hostname.replace(/^www\./i, "");
		const pathname = parsed.pathname.replace(/\/+$/, "");
		if (!pathname || pathname === "/") return host;
		const full = `${host}${pathname}`;
		if (full.length <= 48) return full;
		const segments = pathname.split("/").filter(Boolean);
		if (segments.length >= 2) {
			const tail2 = `${host}/…/${segments.slice(-2).join("/")}`;
			if (tail2.length <= 56) return tail2;
		}
		if (segments.length >= 1) {
			return `${host}/…/${segments[segments.length - 1]}`;
		}
		return host;
	} catch {
		return collapseLine(trimmed, 48);
	}
}

function humanizeToolName(toolName: string): string {
	const trimmed = toolName.trim();
	if (trimmed.startsWith("mcp__")) {
		const parts = trimmed.slice(5).split("__").filter(Boolean);
		if (parts.length >= 2 && parts[1].startsWith(`${parts[0]}_`)) {
			parts[1] = parts[1].slice(parts[0].length + 1);
		}
		if (parts.length > 0) {
			return parts.join(" ");
		}
	}
	return trimmed;
}

function stripOuterQuotes(value: string): string {
	const trimmed = value.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
	) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function lowercaseInitial(text: string): string {
	if (!text) return text;
	// Preserve acronyms like HTTP/JSON/MCP or quoted/path tokens.
	if (/^[A-Z]{2,}\b/.test(text) || /^["'`~/.]/.test(text)) return text;
	return text[0].toLowerCase() + text.slice(1);
}

function extractShellLeadingComment(command: string): string | undefined {
	for (const rawLine of command.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		if (trimmed.startsWith("#!")) continue;
		if (trimmed.startsWith("#")) {
			const comment = trimmed.replace(/^#+\s*/, "").trim();
			if (comment && /[A-Za-z0-9]/.test(comment)) {
				return comment;
			}
			continue;
		}
		break;
	}
	return undefined;
}

function splitTopLevelShell(command: string, separators: Array<"&&" | ";" | "\n" | "|" | "||">): string[] {
	const parts: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;
	let parenDepth = 0;
	let braceDepth = 0;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		const next = command[i + 1];

		if (inSingle) {
			current += ch;
			if (ch === "'") inSingle = false;
			continue;
		}
		if (ch === "\\" && !inSingle && next !== undefined) {
			current += ch + next;
			i++;
			continue;
		}
		if (inDouble) {
			current += ch;
			if (ch === '"') inDouble = false;
			continue;
		}

		if (ch === "'") {
			inSingle = true;
			current += ch;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			current += ch;
			continue;
		}
		if (ch === "(") {
			parenDepth++;
			current += ch;
			continue;
		}
		if (ch === ")" && parenDepth > 0) {
			parenDepth--;
			current += ch;
			continue;
		}
		if (ch === "{") {
			braceDepth++;
			current += ch;
			continue;
		}
		if (ch === "}" && braceDepth > 0) {
			braceDepth--;
			current += ch;
			continue;
		}

		if (parenDepth === 0 && braceDepth === 0) {
			if (ch === "&" && next === "&" && separators.includes("&&")) {
				parts.push(current);
				current = "";
				i++;
				continue;
			}
			if (ch === "|" && next === "|" && separators.includes("||")) {
				parts.push(current);
				current = "";
				i++;
				continue;
			}
			if (ch === "|" && next !== "|" && separators.includes("|")) {
				parts.push(current);
				current = "";
				continue;
			}
			if (ch === ";" && separators.includes(";")) {
				parts.push(current);
				current = "";
				continue;
			}
			if (ch === "\n" && separators.includes("\n")) {
				parts.push(current);
				current = "";
				continue;
			}
		}

		current += ch;
	}
	if (current) parts.push(current);
	return parts;
}

function tokenizeShell(segment: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;
	let hasToken = false;

	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i];
		const next = segment[i + 1];

		if (inSingle) {
			if (ch === "'") {
				inSingle = false;
			} else {
				current += ch;
			}
			hasToken = true;
			continue;
		}

		if (inDouble) {
			if (ch === "\\" && next !== undefined && /["\\$`\n]/.test(next)) {
				current += next;
				i++;
			} else if (ch === '"') {
				inDouble = false;
			} else {
				current += ch;
			}
			hasToken = true;
			continue;
		}

		if (ch === "\\" && next !== undefined) {
			current += next;
			i++;
			hasToken = true;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			hasToken = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			hasToken = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
			}
			continue;
		}
		current += ch;
		hasToken = true;
	}
	if (hasToken) tokens.push(current);
	return tokens;
}

function stripShellRedirections(tokens: string[]): string[] {
	const result: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		if (/^(?:\d?>&?\d?|\d?>>|<)$/.test(tok)) {
			if (!tok.includes("&") && i + 1 < tokens.length) {
				i++;
			}
			continue;
		}
		if (/^\d?>>?[^=].*$/.test(tok) || /^<\S+$/.test(tok)) {
			continue;
		}
		result.push(tok);
	}
	return result;
}

function stripLeadingEnvAssignments(tokens: string[]): string[] {
	let idx = 0;
	while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
		idx++;
	}
	return idx < tokens.length ? tokens.slice(idx) : tokens;
}

function isTrivialShellStep(tokens: string[]): boolean {
	if (tokens.length === 0) return true;
	const cmd = tokens[0].toLowerCase();
	if (cmd === "true" || cmd === ":" || cmd === "set" || cmd === "export" || cmd === "unset") {
		return true;
	}
	if (cmd === "echo" || cmd === "printf") {
		const content = tokens
			.slice(1)
			.filter((t) => t !== "-n" && t !== "-e")
			.join(" ")
			.trim();
		if (!content || !/[A-Za-z0-9]/.test(content)) {
			return true;
		}
	}
	return false;
}

function looksLikePathArg(arg: string): boolean {
	if (!arg || arg.startsWith("-")) return false;
	if (arg.includes("..") && !arg.includes("/")) return false;
	if (/^(?:HEAD(?:[~^]\d*)?|main|master|origin\/\S+|upstream\/\S+|[0-9a-f]{7,40})$/i.test(arg)) {
		return false;
	}
	return arg.includes("/") || arg.includes(".") || arg === ".";
}

function extractGitTargetPath(args: string[], valueFlags: Set<string>): string | undefined {
	const ddIndex = args.indexOf("--");
	if (ddIndex >= 0) {
		return args[ddIndex + 1];
	}
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg.startsWith("-")) {
			if (valueFlags.has(arg) && i + 1 < args.length) i++;
			continue;
		}
		if (looksLikePathArg(arg)) {
			return arg;
		}
	}
	return undefined;
}

function humanizeGitCommand(args: string[], cwd?: string): string {
	const globalValueFlags = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);
	let idx = 0;
	while (idx < args.length && args[idx].startsWith("-")) {
		const flag = args[idx];
		idx++;
		if (globalValueFlags.has(flag) && idx < args.length) idx++;
	}
	const sub = args[idx]?.toLowerCase();
	const rest = args.slice(idx + 1);
	if (!sub) return "Run git";

	switch (sub) {
		case "status":
			return "Check git status";
		case "diff": {
			const target = extractGitTargetPath(
				rest,
				new Set(["-U", "--unified", "-O", "-S", "-G", "--diff-filter", "--output", "--relative"]),
			);
			return target ? `Check git diff ${formatDisplayPath(target, cwd, "human")}` : "Check git diff";
		}
		case "log": {
			const target = extractGitTargetPath(
				rest,
				new Set([
					"-n",
					"--max-count",
					"--skip",
					"--since",
					"--after",
					"--until",
					"--before",
					"--author",
					"--committer",
					"--grep",
					"--format",
					"--pretty",
					"--date",
					"-S",
					"-G",
					"-L",
				]),
			);
			return target ? `Inspect git history for ${formatDisplayPath(target, cwd, "human")}` : "Inspect git history";
		}
		case "show": {
			const ddIndex = rest.indexOf("--");
			const beforeDd = ddIndex >= 0 ? rest.slice(0, ddIndex) : rest;
			const afterDd = ddIndex >= 0 ? rest.slice(ddIndex + 1) : [];
			const showValueFlags = new Set(["--format", "--pretty", "--date", "-U", "--unified"]);
			let ref: string | undefined;
			for (let i = 0; i < beforeDd.length; i++) {
				const arg = beforeDd[i];
				if (arg.startsWith("-")) {
					if (showValueFlags.has(arg) && i + 1 < beforeDd.length) i++;
					continue;
				}
				ref = arg;
				break;
			}
			let targetPath = afterDd[0];
			if (ref && ref.includes(":") && !targetPath) {
				const colonIdx = ref.indexOf(":");
				const maybeRef = ref.slice(0, colonIdx);
				const maybePath = ref.slice(colonIdx + 1);
				if (maybeRef && maybePath) {
					ref = maybeRef;
					targetPath = maybePath;
				}
			}
			if (ref && targetPath) {
				return `Inspect commit ${ref} (${formatDisplayPath(targetPath, cwd, "human")})`;
			}
			if (ref) return `Inspect commit ${ref}`;
			return "Inspect latest commit";
		}
		case "commit":
			return "Commit changes";
		case "push":
			return "Push changes";
		case "pull":
			return "Pull latest changes";
		case "fetch":
			return "Fetch remote updates";
		case "branch": {
			if (rest.includes("-d") || rest.includes("-D")) return "Delete git branch";
			const name = rest.find((arg) => !arg.startsWith("-"));
			return name ? `Manage git branch ${name}` : "Inspect git branches";
		}
		case "checkout":
		case "switch": {
			const ddIndex = rest.indexOf("--");
			if (ddIndex >= 0 && rest[ddIndex + 1]) {
				return `Restore ${formatDisplayPath(rest[ddIndex + 1], cwd, "human")}`;
			}
			const branch = rest.find((arg) => !arg.startsWith("-"));
			return branch ? `Switch to ${branch}` : "Switch git branch";
		}
		case "add":
			return "Stage changes";
		case "stash": {
			const action = rest.find((arg) => !arg.startsWith("-"))?.toLowerCase();
			if (action === "pop" || action === "apply") return "Restore stashed changes";
			if (action === "list") return "List stashed changes";
			return "Stash changes";
		}
		default:
			return `Run git ${sub}`;
	}
}

function humanizeSearchCommand(args: string[], isRg: boolean, cwd?: string): string {
	const valueFlags = isRg
		? new Set([
			"-f",
			"--file",
			"-g",
			"--glob",
			"--iglob",
			"-t",
			"--type",
			"-T",
			"--type-not",
			"-A",
			"-B",
			"-C",
			"-m",
			"--max-count",
			"--max-depth",
			"--color",
			"--engine",
			"-j",
			"--threads",
		])
		: new Set([
			"-f",
			"--file",
			"-A",
			"-B",
			"-C",
			"-m",
			"--max-count",
			"--include",
			"--exclude",
			"--exclude-dir",
			"--color",
		]);

	let pattern: string | undefined;
	const positional: string[] = [];
	let afterDoubleDash = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (!afterDoubleDash && arg === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (!afterDoubleDash && (arg === "-e" || arg === "--regexp")) {
			if (i + 1 < args.length) {
				if (!pattern) pattern = args[i + 1];
				i++;
			}
			continue;
		}
		if (!afterDoubleDash && arg.startsWith("-")) {
			if (valueFlags.has(arg) && i + 1 < args.length) i++;
			continue;
		}
		positional.push(arg);
	}

	if (!pattern) {
		pattern = positional.shift();
	}
	const targetPath = positional[0];
	const scope = targetPath ? ` in ${formatDisplayPath(targetPath, cwd, "human")}` : "";
	return pattern ? `Search for "${pattern}"${scope}` : `Search${scope || " files"}`;
}

function humanizeFindCommand(args: string[], cwd?: string): string {
	let targetPath: string | undefined;
	let pattern: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (!targetPath && !arg.startsWith("-") && arg !== "!" && arg !== "(") {
			targetPath = arg;
			continue;
		}
		if ((arg === "-name" || arg === "-iname") && i + 1 < args.length) {
			pattern = args[i + 1];
			i++;
		}
	}
	const scope = targetPath ? ` in ${formatDisplayPath(targetPath, cwd, "human")}` : "";
	if (pattern) return `Find "${pattern}"${scope}`;
	return `Find files${scope}`;
}

function humanizeJqCommand(args: string[], cwd?: string): string {
	const oneArgFlags = new Set(["-f", "--from-file", "-L", "--indent"]);
	const twoArgFlags = new Set(["--arg", "--argjson", "--slurpfile", "--rawfile", "--argfile"]);
	let hasFilterFile = false;
	const positional: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") {
			positional.push(...args.slice(i + 1));
			break;
		}
		if (twoArgFlags.has(arg)) {
			i += 2;
			continue;
		}
		if (oneArgFlags.has(arg)) {
			if (arg === "-f" || arg === "--from-file") hasFilterFile = true;
			i++;
			continue;
		}
		if (arg.startsWith("-")) continue;
		positional.push(arg);
	}
	const fileArg = hasFilterFile ? positional[0] : positional[1];
	return fileArg ? `Inspect ${formatDisplayPath(fileArg, cwd, "human")}` : "Inspect JSON with jq";
}

function humanizeNodeCommand(args: string[], cwd?: string): string | undefined {
	const valueFlags = new Set([
		"-e",
		"--eval",
		"-p",
		"--print",
		"-r",
		"--require",
		"--import",
		"--loader",
		"--experimental-loader",
		"--conditions",
		"-C",
		"--test-name-pattern",
		"--test-reporter",
		"--test-reporter-destination",
		"--test-concurrency",
		"--test-shard",
		"--test-timeout",
	]);
	let isTest = false;
	const positional: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--test") {
			isTest = true;
			continue;
		}
		if (arg.startsWith("-")) {
			if (valueFlags.has(arg) && i + 1 < args.length) i++;
			continue;
		}
		positional.push(arg);
	}
	if (isTest) {
		if (positional.length === 1) {
			return `Run ${formatDisplayPath(positional[0], cwd, "human")}`;
		}
		if (positional.length > 1) {
			return `Run ${formatDisplayPath(positional[0], cwd, "human")} (+${positional.length - 1})`;
		}
		return "Run node tests";
	}
	if (positional[0] && /\.(?:m?js|c?js|m?ts|ts)$/i.test(positional[0])) {
		return `Run ${formatDisplayPath(positional[0], cwd, "human")}`;
	}
	return undefined;
}

function isRepoScript(cmd: string): boolean {
	return (cmd.includes("/") || cmd.startsWith("./")) && /\.(?:sh|bash|zsh|py|mjs|js|ts)$/i.test(cmd);
}

function humanizeSingleShellStep(segment: string, cwd?: string): string | undefined {
	const trimmed = segment.trim();
	if (!trimmed) return undefined;

	// If chained with `||` fallback like `cmd || true`, prefer the primary command.
	const orStages = splitTopLevelShell(trimmed, ["||"]).map((s) => s.trim()).filter(Boolean);
	const primary = orStages[0] ?? trimmed;

	// Handle pipes: inspect `cat <file> | jq ...`, otherwise focus on primary command.
	const pipeStages = splitTopLevelShell(primary, ["|"]).map((s) => s.trim()).filter(Boolean);
	const firstTokens = stripLeadingEnvAssignments(stripShellRedirections(tokenizeShell(pipeStages[0] ?? primary)));
	if (firstTokens.length === 0) return undefined;

	if (pipeStages.length >= 2) {
		const secondTokens = stripLeadingEnvAssignments(stripShellRedirections(tokenizeShell(pipeStages[1])));
		if (firstTokens[0] === "cat" && firstTokens[1] && !firstTokens[1].startsWith("-") && secondTokens[0] === "jq") {
			return `Inspect ${formatDisplayPath(firstTokens[1], cwd, "human")}`;
		}
	}

	const [binRaw, ...args] = firstTokens;
	const bin = binRaw.toLowerCase();

	if (bin === "git") return humanizeGitCommand(args, cwd);
	if (bin === "rg" || bin === "grep" || bin === "egrep" || bin === "fgrep") {
		return humanizeSearchCommand(args, bin === "rg", cwd);
	}
	if (bin === "ls") {
		const target = args.find((arg) => !arg.startsWith("-"));
		return target ? `List ${formatDisplayPath(target, cwd, "human")}` : "List .";
	}
	if (bin === "find") return humanizeFindCommand(args, cwd);
	if (bin === "jq") return humanizeJqCommand(args, cwd);

	if (bin === "npm" || bin === "pnpm" || bin === "yarn" || bin === "bun") {
		const sub = args[0]?.toLowerCase();
		if (sub === "test" || sub === "t") return `Run ${bin} test`;
		if (sub === "run" && args[1]) {
			const script = args[1];
			if (/^test(?:$|:|-)/i.test(script)) return `Run ${script}`;
			return `Run ${bin} ${script}`;
		}
		if (bin === "yarn" && sub && !sub.startsWith("-")) {
			if (/^test(?:$|:|-)/i.test(sub)) return `Run ${sub}`;
			return `Run yarn ${sub}`;
		}
	}

	if (bin === "node") {
		const nodeLabel = humanizeNodeCommand(args, cwd);
		if (nodeLabel) return nodeLabel;
	}
	if (bin === "pytest") {
		const target = args.find((arg) => !arg.startsWith("-"));
		return target ? `Run pytest ${formatDisplayPath(target, cwd, "human")}` : "Run pytest";
	}
	if ((bin === "python" || bin === "python3") && args[0] === "-m" && (args[1] === "pytest" || args[1] === "unittest")) {
		const target = args.slice(2).find((arg) => !arg.startsWith("-"));
		return target ? `Run ${args[1]} ${formatDisplayPath(target, cwd, "human")}` : `Run ${args[1]}`;
	}
	if (bin === "cargo" && args[0] === "test") {
		const target = args.slice(1).find((arg) => !arg.startsWith("-"));
		return target ? `Run cargo test ${target}` : "Run cargo test";
	}
	if (bin === "swift" && args[0] === "test") {
		const filterIdx = args.indexOf("--filter");
		const filter = filterIdx >= 0 ? args[filterIdx + 1] : undefined;
		return filter ? `Run swift test ${filter}` : "Run swift test";
	}
	if ((bin === "bash" || bin === "sh" || bin === "zsh") && args[0] && !args[0].startsWith("-") && isRepoScript(args[0])) {
		return `Run ${formatDisplayPath(args[0], cwd, "human")}`;
	}
	if (isRepoScript(binRaw)) {
		return `Run ${formatDisplayPath(binRaw, cwd, "human")}`;
	}
	if (bin === "cd" && args[0]) {
		return `Change directory to ${formatDisplayPath(args[0], cwd, "human")}`;
	}

	const shortenedTokens = firstTokens.map((tok) => (isAbsolute(tok) ? formatDisplayPath(tok, cwd, "human") : tok));
	const concise = collapseLine(shortenedTokens.join(" "), 88);
	return `Run ${concise}`;
}

export function humanizeShellCommand(command: string, cwd?: string): string {
	const leadingComment = extractShellLeadingComment(command);
	if (leadingComment) {
		return collapseLine(leadingComment);
	}

	// Join shell line continuations and drop comment-only lines.
	const preprocessed = command
		.replace(/\\\r?\n/g, " ")
		.split(/\r?\n/)
		.filter((line) => {
			const trimmed = line.trim();
			return trimmed.length > 0 && !trimmed.startsWith("#");
		})
		.join("\n");

	const rawSteps = splitTopLevelShell(preprocessed, ["&&", ";", "\n"])
		.map((s) => s.trim())
		.filter(Boolean);

	if (rawSteps.length === 0) {
		return collapseLine(firstMeaningfulLine(command));
	}

	const meaningfulRawSteps = rawSteps.filter((step) => {
		const tokens = stripLeadingEnvAssignments(stripShellRedirections(tokenizeShell(step)));
		return !isTrivialShellStep(tokens);
	});
	const nonCdSteps = meaningfulRawSteps.filter((step) => {
		const tokens = stripLeadingEnvAssignments(stripShellRedirections(tokenizeShell(step)));
		return tokens[0]?.toLowerCase() !== "cd";
	});
	const chosenSteps = nonCdSteps.length > 0
		? nonCdSteps
		: meaningfulRawSteps.length > 0
			? meaningfulRawSteps
			: rawSteps;

	const humanized: string[] = [];
	for (const step of chosenSteps) {
		const label = humanizeSingleShellStep(step, cwd);
		if (!label) continue;
		if (humanized[humanized.length - 1] !== label) {
			humanized.push(label);
		}
		if (humanized.length >= 2) break;
	}

	if (humanized.length === 0) {
		return collapseLine(`Run ${firstMeaningfulLine(command)}`);
	}
	if (humanized.length === 1) {
		return collapseLine(humanized[0]);
	}
	const [first, second] = humanized;
	if (first.startsWith("Run ") && second.startsWith("Run ")) {
		return collapseLine(`${first} and ${second.slice(4)}`);
	}
	return collapseLine(`${first} and ${lowercaseInitial(second)}`);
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
	if (
		name.startsWith("browser_") ||
		name.startsWith("app_") ||
		name.startsWith("peekaboo") ||
		name.startsWith("mcp__peekaboo__") ||
		name.startsWith("freeflow") ||
		name.startsWith("mcp__freeflow__")
	) {
		return "browser";
	}
	return "tool";
}

const CODEMODE_MODEL_HELPERS = new Set([
	"models.getModelsOfType",
	"models.getAvailableOfType",
	"models.getModelOfType",
]);

function extractCodemodeLeadingComment(code: string): string | undefined {
	for (const rawLine of code.replace(/\r/g, "").split("\n")) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		if (/^\/\/\s*@options\b/i.test(trimmed)) continue;
		if (trimmed.startsWith("//")) {
			const comment = trimmed.replace(/^\/\/+\s*/, "").trim();
			if (comment && /[A-Za-z0-9]/.test(comment)) {
				return comment;
			}
			continue;
		}
		break;
	}
	return undefined;
}

export function summarizeCodemodeScript(
	code: string,
	maxChars = 72,
	style: ActivityLabelStyle = "raw",
): string {
	const cleaned = code.replace(/\r/g, "").trim();
	if (!cleaned) return "";

	if (style === "human") {
		const leadingComment = extractCodemodeLeadingComment(cleaned);
		if (leadingComment) {
			return collapseLine(leadingComment, maxChars);
		}
	}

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
		if (style === "human") {
			if (invoked.length === 1) return collapseLine(`Run ${invoked[0]}`, maxChars);
			if (invoked.length === 2) return collapseLine(`Run ${invoked[0]} and ${invoked[1]}`, maxChars);
			if (invoked.length === 3) return collapseLine(`Run ${invoked[0]}, ${invoked[1]}, and ${invoked[2]}`, maxChars);
			return collapseLine(`Run ${invoked[0]}, ${invoked[1]}, and ${invoked.length - 2} more`, maxChars);
		}
		const shown = invoked.slice(0, 3).join(", ");
		const extra = invoked.length > 3 ? ` (+${invoked.length - 3})` : "";
		return collapseLine(`${shown}${extra}`, maxChars);
	}

	const discovery = cleaned.match(/(?<![.\w$])(api|searchTools|describeTool|describeNamespace)\s*\(([^)\n]{0,64})\)/);
	if (discovery) {
		const fn = discovery[1];
		const arg = discovery[2].replace(/\s+/g, " ").trim();
		if (style === "human") {
			if (fn === "api") {
				const queryMatch = arg.match(/\bquery\s*:\s*(?:"([^"]+)"|'([^']+)')/);
				const query = (queryMatch?.[1] ?? queryMatch?.[2] ?? "").trim();
				if (query) {
					return collapseLine(`Search tools for "${query}"`, maxChars);
				}
				const names = [...arg.matchAll(/(?:"([^"]+)"|'([^']+)')/g)]
					.map((m) => (m[1] ?? m[2] ?? "").trim())
					.filter(Boolean);
				if (names.length === 1) {
					return collapseLine(`Inspect API "${names[0]}"`, maxChars);
				}
				if (names.length > 1) {
					return collapseLine(`Inspect APIs: ${names.join(", ")}`, maxChars);
				}
				return collapseLine("Inspect APIs", maxChars);
			}
			const cleanArg = stripOuterQuotes(arg);
			if (fn === "searchTools") {
				return collapseLine(cleanArg ? `Search tools for "${cleanArg}"` : "Search available tools", maxChars);
			}
			if (fn === "describeTool") {
				return collapseLine(cleanArg ? `Inspect tool "${cleanArg}"` : "Inspect tool", maxChars);
			}
			if (fn === "describeNamespace") {
				return collapseLine(cleanArg ? `Inspect namespace "${cleanArg}"` : "Inspect namespace", maxChars);
			}
		}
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
	"label",
	"target",
	"element",
	"selector",
	"application",
	"app",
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

export function formatCodemodeCallTitle(
	toolName: string,
	rawArgsText: string | undefined,
	cwd?: string,
	style: ActivityLabelStyle = "raw",
): string {
	const name = toolName.trim() || "tool";
	const trimmed = rawArgsText?.trim() ?? "";
	if (!trimmed || trimmed === "{}") {
		return formatToolTitle(name, {}, cwd, style);
	}
	if (trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return formatToolTitle(name, parsed, cwd, style);
			}
		} catch {
			const recovered = extractTruncatedJsonArgs(trimmed);
			if (recovered) {
				return formatToolTitle(name, recovered, cwd, style);
			}
		}
	}
	const displayName = style === "human" ? humanizeToolName(name) : name;
	return collapseLine(`${displayName}: ${firstMeaningfulLine(trimmed)}`);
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

export function formatToolTitle(
	toolName: string,
	rawArgs: unknown,
	cwd?: string,
	style: ActivityLabelStyle = "raw",
): string {
	const name = toolName.trim() || "tool";
	const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
		? (rawArgs as Record<string, unknown>)
		: {};
	const human = style === "human";

	switch (name.toLowerCase()) {
		case "bash":
		case "powershell":
		case "run_command": {
			if (human && name.toLowerCase() === "run_command") {
				const explicit = stringArg(args, "toolSummary", "title");
				if (explicit) return collapseLine(firstMeaningfulLine(explicit));
			}
			const cmd = stringArg(args, "command", "CommandLine");
			if (!cmd) return human ? "Run command" : name;
			return human ? humanizeShellCommand(cmd, cwd) : collapseLine(firstMeaningfulLine(cmd));
		}
		case "read":
		case "read_file": {
			const rawPath = stringArg(args, "path", "Path", "file_path", "file");
			if (!rawPath) return human ? "Read file" : name;
			const displayPath = formatDisplayPath(rawPath, cwd, style);
			const offset = numberArg(args, "offset") ?? numberArg(args, "StartLine");
			const limit = numberArg(args, "limit");
			const endLine = numberArg(args, "EndLine");
			if (human) {
				if (offset !== undefined && limit !== undefined) {
					const end = offset + Math.max(0, limit - 1);
					return collapseLine(
						end === offset ? `Read ${displayPath} (line ${offset})` : `Read ${displayPath} (lines ${offset}-${end})`,
					);
				}
				if (offset !== undefined && endLine !== undefined) {
					return collapseLine(
						endLine === offset
							? `Read ${displayPath} (line ${offset})`
							: `Read ${displayPath} (lines ${offset}-${endLine})`,
					);
				}
				if (offset !== undefined) return collapseLine(`Read ${displayPath} (from line ${offset})`);
				return collapseLine(`Read ${displayPath}`);
			}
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
		case "edit_file": {
			const rawPath = stringArg(args, "path", "Path", "file_path", "file");
			if (!rawPath) return human ? "Edit file" : name;
			const displayPath = formatDisplayPath(rawPath, cwd, style);
			return collapseLine(human ? `Edit ${displayPath}` : displayPath);
		}
		case "write":
		case "write_file": {
			const rawPath = stringArg(args, "path", "Path", "file_path", "file");
			if (!rawPath) return human ? "Write file" : name;
			const displayPath = formatDisplayPath(rawPath, cwd, style);
			return collapseLine(human ? `Write ${displayPath}` : displayPath);
		}
		case "ls": {
			const rawPath = stringArg(args, "path");
			const displayPath = rawPath ? formatDisplayPath(rawPath, cwd, style) : ".";
			return collapseLine(human ? `List ${displayPath}` : displayPath);
		}
		case "grep": {
			const pattern = stringArg(args, "pattern", "query");
			const rawPath = stringArg(args, "path");
			const scope = rawPath ? ` in ${formatDisplayPath(rawPath, cwd, style)}` : "";
			if (human) {
				return pattern ? collapseLine(`Search for "${pattern}"${scope}`) : collapseLine(`Search${scope || " files"}`);
			}
			return pattern ? collapseLine(`/${pattern}/${scope}`) : collapseLine(`grep${scope}`);
		}
		case "find": {
			const pattern = stringArg(args, "pattern");
			const rawPath = stringArg(args, "path");
			const scope = rawPath ? ` in ${formatDisplayPath(rawPath, cwd, style)}` : "";
			if (human) {
				return pattern ? collapseLine(`Find "${pattern}"${scope}`) : collapseLine(`Find files${scope}`);
			}
			return pattern ? collapseLine(`${pattern}${scope}`) : collapseLine(`find${scope}`);
		}
		case "web_search":
		case "search_web": {
			const query = stringArg(args, "query", "question", "objective");
			if (human) {
				return query ? collapseLine(`Search web for "${query}"`) : "Search web";
			}
			return query ? collapseLine(query) : name;
		}
		case "web_fetch": {
			const rawUrl = stringArg(args, "url");
			if (human) {
				return rawUrl ? collapseLine(`Fetch ${formatShortUrl(rawUrl)}`) : "Fetch web page";
			}
			return rawUrl ? collapseLine(`${name}: ${firstMeaningfulLine(rawUrl)}`) : name;
		}
		case "deep_research": {
			const query = stringArg(args, "query", "question", "objective");
			if (human) {
				return query ? collapseLine(`Research "${query}"`) : "Deep research";
			}
			return query ? collapseLine(query) : name;
		}
		case "subagent_run":
		case "subagent_interactive": {
			if (human) {
				const explicit = stringArg(args, "toolSummary", "title");
				if (explicit) return collapseLine(firstMeaningfulLine(explicit));
			}
			const role = stringArg(args, "agent", "role", "panelist");
			const task = stringArg(args, "task", "prompt");
			if (role && task) return collapseLine(`${role}: ${firstMeaningfulLine(task)}`);
			if (task) return collapseLine(firstMeaningfulLine(task));
			return role ? collapseLine(`${name} (${role})`) : name;
		}
		case "subagent_parallel":
		case "subagent_chain": {
			if (human) {
				const explicit = stringArg(args, "toolSummary", "title");
				if (explicit) return collapseLine(firstMeaningfulLine(explicit));
			}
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
			if (!code) return human ? "Run codemode script" : "codemode";
			const summary = summarizeCodemodeScript(code, 72, style);
			if (human) {
				return summary ? collapseLine(summary) : "Run codemode script";
			}
			return summary ? collapseLine(`codemode: ${summary}`) : "codemode";
		}
		case "memory_read": {
			const action = stringArg(args, "action");
			const section = stringArg(args, "section");
			if (human) {
				return section ? collapseLine(`Read project memory (${section})`) : "Read project memory";
			}
			const detail = [action, section].filter(Boolean).join(" ");
			return detail ? collapseLine(`${name}: ${detail}`) : name;
		}
		case "memory_write": {
			const action = stringArg(args, "action");
			const section = stringArg(args, "section");
			if (human) {
				const target = section ?? action;
				return target ? collapseLine(`Update project memory (${target})`) : "Update project memory";
			}
			const detail = [action, section].filter(Boolean).join(" ");
			return detail ? collapseLine(`${name}: ${detail}`) : name;
		}
		default: {
			if (human) {
				const explicit = stringArg(args, "toolSummary", "title");
				if (explicit) return collapseLine(firstMeaningfulLine(explicit));
				const displayName = humanizeToolName(name);
				const detail = stringArg(
					args,
					"command",
					"path",
					"file_path",
					"url",
					"query",
					"action",
					"name",
					"task",
					"label",
					"target",
					"element",
					"selector",
					"application",
					"app",
					"id",
				);
				if (!detail) return collapseLine(displayName);
				const formattedDetail = detail.includes("/") && isAbsolute(detail)
					? formatDisplayPath(detail, cwd, "human")
					: /^https?:\/\//i.test(detail)
						? formatShortUrl(detail)
						: firstMeaningfulLine(detail);
				return collapseLine(`${displayName}: ${formattedDetail}`);
			}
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
