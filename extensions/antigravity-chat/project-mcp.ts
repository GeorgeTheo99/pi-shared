import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AcpMcpServer } from "./acp-client.ts";

/**
 * Forwards the MCP servers a project enables in its `.pi/mcp.json` to
 * `agy acp` sessions, using the same `mcpServers` shape and override rules as
 * Pi's own MCP config (see docs/toolchain.md):
 *
 * - `{ "enabled": true }` (no `command`/`url`/`type`) enables a server the user
 *   defined in `<agentDir>/mcp.json`. The command or URL comes from the user's
 *   own file, so this is forwarded without project trust.
 * - An entry with its own `command`/`url`/`type` is repository-controlled code
 *   or network access and is forwarded only when Pi trusts the project.
 *
 * Servers the global `pi-shared` Antigravity plugin already provides are
 * skipped, and `pi-session`/`pi-shared` are reserved for Pi itself.
 */

export const RESERVED_MCP_SERVER_NAMES: ReadonlySet<string> = new Set(["pi-session", "pi-shared"]);

const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const OVERRIDE_KEYS = new Set(["enabled", "exposure", "toolExposure"]);
const CONFIG_VALUE_REF = /\$(?:(\$|!)|\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;

export interface ProjectMcpOptions {
	/** Pi agent dir holding the user-level `mcp.json` and `trust.json`. Default: `$PI_CODING_AGENT_DIR` or `~/.pi/agent`. */
	agentDir?: string;
	/** Antigravity `pi-shared` plugin MCP config (written by `pi-agy-sync`). */
	pluginMcpPath?: string;
	/** Pi project trust store. Default: `<agentDir>/trust.json`. */
	trustPath?: string;
	/** Upper bound for the repository-root walk. Default: `os.homedir()`. */
	homeDir?: string;
	/** Pi's own trust decision for `cwd` (`ctx.isProjectTrusted()`); wins over the trust file for that directory. */
	projectTrusted?: boolean;
	/** Environment for `$VAR` / `${VAR}` references in `env` and `headers`. Default: `process.env`. */
	env?: NodeJS.ProcessEnv;
}

export interface ProjectMcpResolution {
	/** The `.pi/mcp.json` that was read, if any. */
	configPath?: string;
	servers: AcpMcpServer[];
	/** One human-readable line per server that was enabled but could not be forwarded. */
	skipped: string[];
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
	return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

function expandHome(value: string, homeDir: string): string {
	if (value === "~") return homeDir;
	return value.startsWith("~/") ? path.join(homeDir, value.slice(2)) : value;
}

function canonical(dir: string): string {
	const resolved = path.resolve(dir);
	try {
		return fs.realpathSync.native(resolved);
	} catch {
		return resolved;
	}
}

function isFile(file: string): boolean {
	try {
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

/** Reads the `mcpServers` object of an `mcp.json`; undefined when missing or malformed. */
function readMcpServers(file: string): JsonRecord | undefined {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
		if (!isRecord(parsed)) return undefined;
		return isRecord(parsed.mcpServers) ? parsed.mcpServers : parsed.mcpServers === undefined ? {} : undefined;
	} catch {
		return undefined;
	}
}

/** Pi's rule: an entry without `command`, `url` or `type` overrides a user-level server. */
function isOverride(value: JsonRecord): boolean {
	return value.command === undefined && value.url === undefined && value.type === undefined;
}

export function defaultAgentDir(env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): string {
	const configured = env.PI_CODING_AGENT_DIR?.trim();
	return configured ? path.resolve(expandHome(configured, homeDir)) : path.join(homeDir, ".pi", "agent");
}

export function defaultPluginMcpPath(homeDir = os.homedir()): string {
	return path.join(homeDir, ".gemini", "config", "plugins", "pi-shared", "mcp_config.json");
}

/**
 * Finds the nearest `.pi/mcp.json` from `cwd` up to the repository root (the
 * nearest directory with `.git`). Outside a repository only `cwd` is checked,
 * and the walk never goes above `homeDir`.
 */
export function findProjectMcpConfig(cwd: string, homeDir = os.homedir()): string | undefined {
	const start = canonical(cwd);
	const home = canonical(homeDir);
	const candidates: string[] = [];
	let repoRoot: string | undefined;
	for (let dir = start; ; dir = path.dirname(dir)) {
		candidates.push(dir);
		if (fs.existsSync(path.join(dir, ".git"))) {
			repoRoot = dir;
			break;
		}
		if (dir === home || path.dirname(dir) === dir) break;
	}
	for (const dir of repoRoot ? candidates : [start]) {
		const file = path.join(dir, ".pi", "mcp.json");
		if (isFile(file)) return file;
	}
	return undefined;
}

/** Pi's trust-store lookup: the nearest `true`/`false` entry for `dir` or an ancestor. Fails closed. */
export function isTrustedByTrustFile(dir: string, trustPath: string): boolean {
	let data: unknown;
	try {
		data = JSON.parse(fs.readFileSync(trustPath, "utf8").replace(/^\uFEFF/, ""));
	} catch {
		return false;
	}
	if (!isRecord(data)) return false;
	for (let current = canonical(dir); ; current = path.dirname(current)) {
		const decision = data[current];
		if (decision === true || decision === false) return decision;
		if (path.dirname(current) === current) return false;
	}
}

/** Resolves `$VAR`, `${VAR}`, `$$` and `$!` like Pi; `!command` values are not run. */
export function resolveMcpConfigValue(value: string, env: NodeJS.ProcessEnv): string {
	if (value.startsWith("!")) throw new Error("shell-command values (`!…`) are not supported");
	return value.replace(CONFIG_VALUE_REF, (_match, escaped: string | undefined, braced: string | undefined, bare: string | undefined) => {
		if (escaped) return escaped;
		const name = (braced ?? bare)!;
		const resolved = env[name];
		if (!resolved) throw new Error(`environment variable ${name} is not set`);
		return resolved;
	});
}

function resolveNamedValues(values: Record<string, string> | undefined, env: NodeJS.ProcessEnv): Array<{ name: string; value: string }> {
	return Object.entries(values ?? {}).map(([name, value]) => ({ name, value: resolveMcpConfigValue(value, env) }));
}

/** Converts one validated Pi `mcpServers` entry to an ACP `McpServer`; throws with a reason otherwise. */
export function toAcpMcpServer(name: string, config: JsonRecord, env: NodeJS.ProcessEnv = process.env, homeDir = os.homedir()): AcpMcpServer {
	const { type } = config;
	if (typeof config.url === "string" && (type === undefined || type === "http" || type === "streamable-http")) {
		if (!URL.canParse(config.url) || !/^https?:$/.test(new URL(config.url).protocol)) {
			throw new Error("url must be an http or https URL");
		}
		if (config.headers !== undefined && !isStringRecord(config.headers)) throw new Error("headers must map names to strings");
		return { type: "http", name, url: config.url, headers: resolveNamedValues(config.headers, env) };
	}
	if (typeof config.command === "string" && config.command && (type === undefined || type === "stdio")) {
		if (config.args !== undefined && !(Array.isArray(config.args) && config.args.every((arg) => typeof arg === "string"))) {
			throw new Error("args must be an array of strings");
		}
		if (config.env !== undefined && !isStringRecord(config.env)) throw new Error("env must map names to strings");
		// ACP stdio servers have no working directory; agy starts them in the session cwd.
		if (config.cwd !== undefined && config.cwd !== ".") throw new Error("a custom stdio cwd cannot be forwarded over ACP");
		return {
			name,
			command: expandHome(config.command, homeDir),
			args: ((config.args as string[] | undefined) ?? []).map((arg) => expandHome(arg, homeDir)),
			env: resolveNamedValues(config.env, env),
		};
	}
	throw new Error(type === "sse" ? "legacy SSE transport is not supported" : "needs either \"command\" (stdio) or \"url\" (streamable HTTP)");
}

/**
 * Resolves the project-enabled MCP servers to forward into ACP
 * `session/new` / `session/resume` for `cwd`. Pure apart from reading the
 * config, trust and plugin files named by `options`.
 */
export function resolveProjectMcpServers(cwd: string, options: ProjectMcpOptions = {}): ProjectMcpResolution {
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? os.homedir();
	const configPath = findProjectMcpConfig(cwd, homeDir);
	if (!configPath) return { servers: [], skipped: [] };

	const project = readMcpServers(configPath);
	if (!project) return { configPath, servers: [], skipped: [`${configPath}: expected an object with an "mcpServers" object`] };

	const agentDir = options.agentDir ?? defaultAgentDir(env, homeDir);
	const userServers = readMcpServers(path.join(agentDir, "mcp.json")) ?? {};
	const pluginServers = new Set(Object.keys(readMcpServers(options.pluginMcpPath ?? defaultPluginMcpPath(homeDir)) ?? {}));
	const projectDir = path.dirname(path.dirname(configPath));
	let trusted: boolean | undefined;
	const isTrusted = (): boolean => {
		if (trusted === undefined) {
			const piDecidesForCwd = options.projectTrusted !== undefined && canonical(projectDir) === canonical(cwd);
			trusted = piDecidesForCwd
				? options.projectTrusted === true
				: isTrustedByTrustFile(projectDir, options.trustPath ?? path.join(agentDir, "trust.json"));
		}
		return trusted;
	};

	const servers: AcpMcpServer[] = [];
	const skipped: string[] = [];
	for (const [name, entry] of Object.entries(project)) {
		if (!isRecord(entry) || !SERVER_NAME.test(name)) {
			skipped.push(`${name}: invalid server entry`);
			continue;
		}
		if (RESERVED_MCP_SERVER_NAMES.has(name)) {
			skipped.push(`${name}: reserved for Pi`);
			continue;
		}

		let config: JsonRecord;
		if (isOverride(entry)) {
			// Only an explicit `enabled: true` makes a server project-enabled.
			if (entry.enabled !== true) continue;
			const base = userServers[name];
			if (Object.keys(entry).some((key) => !OVERRIDE_KEYS.has(key))) {
				skipped.push(`${name}: an override can only set ${[...OVERRIDE_KEYS].join(", ")}`);
				continue;
			}
			if (!isRecord(base) || isOverride(base)) {
				skipped.push(`${name}: no server with that name in ${path.join(agentDir, "mcp.json")} to enable`);
				continue;
			}
			config = { ...base, ...entry };
		} else {
			if (entry.enabled === false) continue;
			if (!isTrusted()) {
				skipped.push(`${name}: defines its own command/url; trust the project in Pi first`);
				continue;
			}
			config = entry;
		}

		if (pluginServers.has(name)) continue;
		try {
			servers.push(toAcpMcpServer(name, config, env, homeDir));
		} catch (error) {
			skipped.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { configPath, servers, skipped };
}
