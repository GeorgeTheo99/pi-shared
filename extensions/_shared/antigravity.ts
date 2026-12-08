import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Antigravity subagents delegate a task to Google's unmodified Antigravity CLI
 * (`agy`) in headless mode. Antigravity keeps its own sign-in, system prompt,
 * tools and agent loop; Pi only sends the task as a user message and reads the
 * answer. That is the "calling it as a tool or subagent from another harness"
 * use the Antigravity Terms (section 6) permit. Pi never reads the Antigravity
 * login or uses agy as the model behind Pi's own agent loop, which they forbid.
 */
export const ANTIGRAVITY_PROVIDER = "antigravity";
export const ANTIGRAVITY_NO_NEST_ENV = "PI_ANTIGRAVITY_NO_NEST";

/** True when running inside an Antigravity-hosted Pi call that must not nest back into agy. */
export function isAntigravityNestingBlocked(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[ANTIGRAVITY_NO_NEST_ENV]?.trim().toLowerCase();
	return value === "1" || value === "true";
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/i;
const EFFORT_RANK: Record<string, number> = {
	high: 5,
	xhigh: 4,
	max: 4,
	medium: 3,
	low: 1,
};
const QUOTA_TIMEOUT_MS = 5_000;
const EPOCH_RESET = "1970-01-01T00:00:00Z";
const THINKING_SUFFIX = /:(off|minimal|low|medium|high|xhigh|max)$/;
const WRITE_TOOLS = new Set(["write", "edit"]);
const MODEL_LIST_TTL_MS = 10 * 60 * 1000;
// Signed out or offline: retry soon, but don't rerun agy on every /panel call.
const EMPTY_MODEL_LIST_TTL_MS = 60 * 1000;
const MODEL_LIST_TIMEOUT_MS = 20_000;

/** Session-only agy settings for read-only agents: its file-write tool is denied. */
export const ANTIGRAVITY_READ_ONLY_SETTINGS = JSON.stringify({ permissions: { deny: ["write_file(*)"] } });

export interface AntigravityModel {
	/** agy model slug; undefined runs agy's own default model. */
	slug?: string;
	/** Pi thinking level from a `:<level>` suffix. */
	thinking?: string;
}

/**
 * Parses `antigravity` (agy's default model) or `antigravity/<slug>[:<thinking>]`.
 * Returns undefined for any other model and throws on a malformed slug.
 */
export function parseAntigravityModel(model: string | undefined): AntigravityModel | undefined {
	let rest = model?.trim();
	if (!rest) return undefined;
	let thinking: string | undefined;
	const suffix = THINKING_SUFFIX.exec(rest);
	if (suffix) {
		thinking = suffix[1];
		rest = rest.slice(0, suffix.index);
	}
	if (rest === ANTIGRAVITY_PROVIDER) return { thinking };
	if (!rest.startsWith(`${ANTIGRAVITY_PROVIDER}/`)) return undefined;
	const slug = rest.slice(ANTIGRAVITY_PROVIDER.length + 1);
	if (!slug) return { thinking };
	if (!SLUG.test(slug)) throw new Error(`Invalid Antigravity model slug: ${JSON.stringify(slug)}. List slugs with \`agy models\`.`);
	return { slug, thinking };
}

/** The model a slug runs with its effort tier removed: gemini-4-neon-high is gemini-4-neon. */
export function antigravityBaseSlug(slug: string): string {
	return slug.replace(EFFORT_SUFFIX, "");
}

/** Preference order for effort-suffixed slugs of one model: high > xhigh/max > medium > base > low. */
export function antigravityEffortRank(slug: string): number {
	const match = EFFORT_SUFFIX.exec(slug);
	if (!match) return 2;
	return EFFORT_RANK[match[1].toLowerCase()] ?? 2;
}

/** Picks the best effort-suffixed slug for a base model from `agy models` (prefers `-high`). */
export function pickPreferredAntigravitySlug(
	listed: AntigravityListedModel[],
	baseSlug: string,
): string | undefined {
	const target = baseSlug.toLowerCase();
	let best: { slug: string; rank: number } | undefined;
	for (const entry of listed) {
		if (antigravityBaseSlug(entry.slug).toLowerCase() !== target) continue;
		const rank = antigravityEffortRank(entry.slug);
		if (!best || rank > best.rank) best = { slug: entry.slug, rank };
	}
	return best?.slug;
}

/** agy --effort for a Pi thinking level; slugs that already name an effort keep it. */
export function antigravityEffort(slug: string | undefined, thinking: string | undefined): string | undefined {
	if (!thinking || (slug && EFFORT_SUFFIX.test(slug))) return undefined;
	return thinking === "off" || thinking === "minimal" ? "low" : thinking;
}

/** An agent is read-only when its tool allowlist grants neither write nor edit. */
export function isReadOnlyAgent(tools: string[] | undefined): boolean {
	return Array.isArray(tools) && tools.length > 0 && !tools.some((tool) => WRITE_TOOLS.has(tool.trim().toLowerCase()));
}

export function antigravityArgs(options: { slug?: string; effort?: string; readOnly: boolean }): string[] {
	// One prompt over stdin (no argv size limit, not visible in `ps`); slash
	// commands stay disabled so task text is never run as an agy command.
	const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands"];
	if (options.slug) args.push("--model", options.slug);
	if (options.effort) args.push("--effort", options.effort);
	if (options.readOnly) args.push("--settings", ANTIGRAVITY_READ_ONLY_SETTINGS);
	return args;
}

/** The single user message: the agent's role text and the task, never a system prompt. */
export function antigravityPrompt(role: string, task: string, readOnly: boolean): string {
	const parts: string[] = [];
	if (role.trim()) parts.push(`Role for this task, from the agent delegating it to you:\n${role.trim()}`);
	if (readOnly) parts.push("This task is read-only: do not create, edit, or delete files.");
	parts.push(`Task: ${task}`);
	return parts.join("\n\n");
}

function isExecutable(file: string): boolean {
	try {
		fs.accessSync(file, fs.constants.X_OK);
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

/** `PI_ANTIGRAVITY_BIN`, then `agy` on PATH, then the installer's `~/.local/bin/agy`. */
export function antigravityBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const override = env.PI_ANTIGRAVITY_BIN?.trim();
	if (override) return override;
	for (const dir of (env.PATH ?? "").split(path.delimiter)) {
		if (!dir) continue;
		const candidate = path.join(dir, "agy");
		if (isExecutable(candidate)) return candidate;
	}
	const fallback = path.join(os.homedir(), ".local", "bin", "agy");
	return isExecutable(fallback) ? fallback : undefined;
}

/** agy reports permission paths canonically (macOS /tmp is /private/tmp), so run it in the real path. */
export function antigravityCwd(cwd: string): string {
	try {
		return fs.realpathSync(cwd);
	} catch {
		return cwd;
	}
}

export interface AntigravityListedModel {
	slug: string;
	name: string;
}

/** Parses `agy models` output: one `<slug>\t<display name>` line per model. */
export function parseAntigravityModelList(stdout: string): AntigravityListedModel[] {
	const models: AntigravityListedModel[] = [];
	for (const line of stdout.split(/\r?\n/)) {
		const [slug, name] = line.split("\t");
		if (slug && SLUG.test(slug.trim()) && name?.trim()) models.push({ slug: slug.trim(), name: name.trim() });
	}
	return models;
}

let cachedModelList: { at: number; binary: string; models: AntigravityListedModel[] } | undefined;

/** Models the signed-in agy account offers; empty when agy is missing, signed out or slow. Cached. */
export async function listAntigravityModels(env: NodeJS.ProcessEnv = process.env): Promise<AntigravityListedModel[]> {
	const binary = antigravityBinary(env);
	if (!binary) return [];
	const ttl = cachedModelList?.models.length ? MODEL_LIST_TTL_MS : EMPTY_MODEL_LIST_TTL_MS;
	if (cachedModelList && cachedModelList.binary === binary && Date.now() - cachedModelList.at < ttl) {
		return cachedModelList.models;
	}
	const models = await new Promise<AntigravityListedModel[]>((resolve) => {
		execFile(
			binary,
			["models"],
			{ cwd: os.homedir(), timeout: MODEL_LIST_TIMEOUT_MS, maxBuffer: 1024 * 1024, env },
			(error, stdout) => {
				resolve(error ? [] : parseAntigravityModelList(String(stdout)));
			},
		);
	});
	cachedModelList = { at: Date.now(), binary, models };
	return models;
}

export interface AntigravityQuotaSummary {
	summary: string;
	exhausted: boolean;
}

/** Parses `agy usage --json` into a compact, email-free quota summary for a pool. */
export function parseAntigravityQuotaSummary(
	stdout: string,
	family?: "gemini" | "claude",
): AntigravityQuotaSummary | undefined {
	let response: unknown;
	try {
		response = (JSON.parse(stdout) as { response?: unknown })?.response;
	} catch {
		return undefined;
	}
	if (typeof response !== "string" || !response.trim()) return undefined;
	const pools = new Map<string, string[]>();
	let exhausted = false;
	for (const rawLine of response.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.includes("@")) continue;
		const [pool, limit, remaining, resetAt] = line.split("\t").map((part) => part.trim());
		if (!pool || !limit || !remaining) continue;
		const poolLower = pool.toLowerCase();
		if (family === "gemini" && !poolLower.includes("gemini")) continue;
		if (family === "claude" && !poolLower.includes("claude")) continue;
		if (/^0+(?:\.0+)?%$/.test(remaining)) exhausted = true;
		const reset = resetAt && resetAt !== EPOCH_RESET ? ` (resets ${resetAt})` : "";
		const items = pools.get(pool) ?? [];
		items.push(`${limit} ${remaining}${reset}`);
		pools.set(pool, items);
	}
	if (pools.size === 0) return undefined;
	const summary = [...pools.entries()].map(([pool, items]) => `Quota (${pool}): ${items.join("; ")}`).join(" | ");
	return { summary, exhausted };
}

/** Best-effort `agy usage --json` probe for surfacing quota exhaustion on failure. */
export async function readAntigravityQuotaSummary(
	env: NodeJS.ProcessEnv = process.env,
	family?: "gemini" | "claude",
): Promise<AntigravityQuotaSummary | undefined> {
	const binary = antigravityBinary(env);
	if (!binary) return undefined;
	return await new Promise<AntigravityQuotaSummary | undefined>((resolve) => {
		let stdout = "";
		let settled = false;
		const done = (value: AntigravityQuotaSummary | undefined) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(value);
		};
		let child;
		try {
			child = spawn(binary, ["usage", "--json"], {
				cwd: os.homedir(),
				stdio: ["ignore", "pipe", "ignore"],
				env,
			});
		} catch {
			done(undefined);
			return;
		}
		const timer = setTimeout(() => {
			try { child.kill("SIGTERM"); } catch {}
			done(undefined);
		}, QUOTA_TIMEOUT_MS);
		timer.unref();
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (stdout.length < 256 * 1024) stdout += chunk;
		});
		child.on("error", () => done(undefined));
		child.on("exit", (code) => {
			done(code === 0 ? parseAntigravityQuotaSummary(stdout, family) : undefined);
		});
	});
}

/** Test hook. */
export function resetAntigravityModelCache(): void {
	cachedModelList = undefined;
}
