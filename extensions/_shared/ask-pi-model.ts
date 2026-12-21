// Shared `ask_pi_model` routing and execution for both `pi-shared-mcp`
// (`--profile=session`) and the standalone `antigravity-chat/mcp-server.mjs`.
//
// Gemini models covered by the signed-in Antigravity CLI (`agy models`) route
// directly to read-only headless `agy` by default so consultations use the
// user's Antigravity plan instead of billing API routes. Pass `viaApi: true`
// only when the user explicitly requests the API/gateway route.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	ANTIGRAVITY_NO_NEST_ENV,
	antigravityArgs,
	antigravityBaseSlug,
	antigravityBinary,
	antigravityCwd,
	antigravityEffort,
	antigravityPrompt,
	listAntigravityModels,
	parseAntigravityModel,
	pickPreferredAntigravitySlug,
	readAntigravityQuotaSummary,
	type AntigravityListedModel,
} from "./antigravity.ts";
import { appendAuthRecoveryHint } from "./auth-hints.ts";
import {
	CHATGPT_LOGIN_REQUIRED, chatGPTLogin, clearOpenAIEnv, isGptModelId,
	RETIRED_OPENAI_PROVIDER, RETIRED_OPENAI_ROUTE,
} from "./openai-subscription.ts";

export const DEFAULT_ASK_TIMEOUT_MS = 600_000;
export const MAX_OUTPUT_CHARS = 100_000;
const MAX_STDERR_CHARS = 16_000;
export const VALID_THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type AskThinkingLevel = (typeof VALID_THINKING)[number];

const VALID_THINKING_SET = new Set<string>(VALID_THINKING);
const THINKING_SUFFIX_RE = /:(off|minimal|low|medium|high|xhigh|max)$/i;
const ANTIGRAVITY_MODEL_RE = /^antigravity(?:[:/]|$)/i;
const GEMINI_SLUG_RE = /^gemini-/i;
const ANTHROPIC_CLAUDE_RE = /^anthropic\/(claude-.+)$/i;
const CLAUDE_BRIDGE_RE = /^claude-bridge\//i;
// Launcher shortcuts that are not launcher.json routes: `pi claude`, `pi <family>[<version>]`
// for Claude bridge (`fable`, `fable52`, `opus`, `opus55`, ...), and OpenAI ChatGPT subscription
// (`astra`, `astra62`, `sol`, `luna`, `terra`, ...). The launcher resolves or rejects them itself.
const RESERVED_SHORTCUTS = new Set([
	"install", "remove", "uninstall", "update", "list", "config", "auth", "setup", "help", "version",
	"models", "openai", "anthropic", "claude", "agy",
]);
const CLAUDE_MODEL_RE = /^claude-([a-z][a-z0-9]*)-(\d{1,3})(?:[-.](\d{1,2}))?$/i;
const CLAUDE_KNOWN_SHORTCUT_RE = /^(?:claude|(?:fable|opus|sonnet|haiku)\d*)$/;
const OPENAI_KNOWN_SHORTCUT_RE = /^(?:openai|astra|sol|luna|terra)\d*$/i;
const OPENAI_SUBSCRIPTION_MODEL_RE = /^gpt-(\d{1,3})(?:\.(\d{1,2}))?-([a-z][a-z0-9]*)$/i;
const GENERIC_GPT_SUFFIXES = new Set(["mini", "nano", "pro", "turbo", "latest", "preview", "chat"]);
const QUOTA_ERROR_RE = /quota|limit|exhaust|429|rate|capacity|usage/i;
export const NO_SILENT_API_FALLBACK_NOTE =
	"Report this error to the user; do not retry with viaApi: true unless the user explicitly asks to use the API.";

export interface ValidatedAskPiModelArgs {
	model: string;
	prompt: string;
	thinking?: AskThinkingLevel;
	viaApi: boolean;
}

export interface LauncherRouteInfo {
	provider?: string;
	model?: string | null;
	profile?: string | null;
	gateway?: boolean;
}

export interface PiInvocation {
	resolvedModel: string;
	argv: string[];
	env: NodeJS.ProcessEnv;
}

export type ResolvedAskTarget =
	| {
			kind: "antigravity";
			slug?: string;
			effort?: string;
			resolvedModel: string;
			family: "gemini" | "claude";
			prompt: string;
			env: NodeJS.ProcessEnv;
	  }
	| ({ kind: "pi" } & PiInvocation);

export interface AskPiModelContext {
	cwd: string;
	signal?: AbortSignal;
	env?: NodeJS.ProcessEnv;
}

function askTimeoutMs(env: NodeJS.ProcessEnv): number {
	const raw = Number(env.PI_SHARED_MCP_ASK_TIMEOUT_MS ?? env.PI_ANTIGRAVITY_ASK_TIMEOUT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_ASK_TIMEOUT_MS;
}

function normalizeAntigravityPrefix(model: string): string {
	return model.replace(/^antigravity/i, "antigravity");
}

export function validateAskPiModelArgs(args: Record<string, unknown> | undefined): ValidatedAskPiModelArgs {
	const model = typeof args?.model === "string" ? args.model.trim() : "";
	if (!model) throw new Error("ask_pi_model requires a non-empty `model` string.");
	if (model.startsWith("-") || /\s/.test(model)) {
		throw new Error(`Invalid model identifier for ask_pi_model: ${JSON.stringify(model)}`);
	}

	if (args?.viaApi !== undefined && typeof args.viaApi !== "boolean") {
		throw new Error("ask_pi_model `viaApi` must be a boolean.");
	}
	const viaApi = args?.viaApi === true;

	if (ANTIGRAVITY_MODEL_RE.test(model)) {
		if (viaApi) {
			throw new Error(`Cannot combine viaApi: true with Antigravity model ${JSON.stringify(model)}.`);
		}
		// Validate slug syntax up front (e.g. rejects flag-like slugs).
		parseAntigravityModel(normalizeAntigravityPrefix(model));
	}

	const prompt = typeof args?.prompt === "string" ? args.prompt : "";
	if (!prompt.trim()) throw new Error("ask_pi_model requires a non-empty `prompt` string.");

	let thinking: AskThinkingLevel | undefined;
	if (args?.thinking !== undefined && args?.thinking !== null && args?.thinking !== "") {
		if (typeof args.thinking !== "string" || !VALID_THINKING_SET.has(args.thinking.trim())) {
			throw new Error(
				`Invalid thinking level: ${JSON.stringify(args.thinking)}. Expected one of: ${VALID_THINKING.join(", ")}.`,
			);
		}
		thinking = args.thinking.trim() as AskThinkingLevel;
	}

	return { model, prompt, thinking, viaApi };
}

function expandHome(value: string): string {
	return value.replace(/^~(?=$|\/)/, os.homedir());
}

function loadsClaudeBridge(agentDir: string): boolean {
	try {
		const settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")) as {
			packages?: unknown[];
		};
		return (
			Array.isArray(settings?.packages) &&
			settings.packages.some((entry) => {
				const source = typeof entry === "string" ? entry : (entry as { source?: unknown } | null)?.source;
				return typeof source === "string" && source.includes("pi-claude-bridge");
			})
		);
	} catch {
		return false;
	}
}

function findClaudeBridgeAgentDir(env: NodeJS.ProcessEnv): string | undefined {
	const candidates: string[] = [];
	const current = env.PI_CODING_AGENT_DIR?.trim();
	if (current) candidates.push(expandHome(current));
	const defaultDir = path.join(os.homedir(), ".pi", "agent");
	if (!candidates.includes(defaultDir)) candidates.push(defaultDir);
	return candidates.find((dir) => loadsClaudeBridge(dir));
}

interface ParsedFamilyModel {
	family: string;
	major: number;
	minor: number | null;
}

function parseClaudeModel(modelId: string): ParsedFamilyModel | null {
	const match = CLAUDE_MODEL_RE.exec(modelId);
	if (!match) return null;
	return {
		family: match[1].toLowerCase(),
		major: Number.parseInt(match[2], 10),
		minor: match[3] !== undefined ? Number.parseInt(match[3], 10) : null,
	};
}

function parseOpenAISubscriptionModel(modelId: string): ParsedFamilyModel | null {
	const match = OPENAI_SUBSCRIPTION_MODEL_RE.exec(modelId);
	if (!match) return null;
	const family = match[3].toLowerCase();
	if (GENERIC_GPT_SUFFIXES.has(family)) return null;
	return {
		family,
		major: Number.parseInt(match[1], 10),
		minor: match[2] !== undefined ? Number.parseInt(match[2], 10) : null,
	};
}

function compareRank(a: [number, number, number], b: [number, number, number]): number {
	for (let i = 0; i < 3; i += 1) {
		if (a[i] !== b[i]) return a[i] - b[i];
	}
	return 0;
}

export function buildFamilyAliases(
	models: string[],
	parser: (modelId: string) => ParsedFamilyModel | null,
	exclude: Iterable<string> = [],
): Record<string, string> {
	const blocked = new Set<string>(RESERVED_SHORTCUTS);
	for (const name of exclude) blocked.add(name);
	const bestFamily = new Map<string, { score: [number, number, number]; model: string }>();
	const bestVersion = new Map<string, { score: [number, number, number]; model: string }>();

	for (let index = 0; index < models.length; index += 1) {
		const modelId = models[index];
		if (typeof modelId !== "string" || !modelId) continue;
		const parsed = parser(modelId);
		if (!parsed) continue;
		const score: [number, number, number] = [parsed.major, parsed.minor ?? -1, -index];
		if (!blocked.has(parsed.family)) {
			const prev = bestFamily.get(parsed.family);
			if (!prev || compareRank(score, prev.score) > 0) {
				bestFamily.set(parsed.family, { score, model: modelId });
			}
		}
		const versionToken = parsed.minor === null ? `${parsed.major}` : `${parsed.major}${parsed.minor}`;
		const versioned = `${parsed.family}${versionToken}`;
		if (!blocked.has(versioned)) {
			const prev = bestVersion.get(versioned);
			if (!prev || compareRank(score, prev.score) > 0) {
				bestVersion.set(versioned, { score, model: modelId });
			}
		}
	}

	const aliases: Record<string, string> = {};
	for (const [alias, entry] of bestVersion) aliases[alias] = entry.model;
	for (const [alias, entry] of bestFamily) aliases[alias] = entry.model;
	return aliases;
}

function activeProfileDir(env: NodeJS.ProcessEnv, routeProfile?: string | null): string {
	const explicit = env.PI_CODING_AGENT_DIR?.trim();
	if (explicit) return expandHome(explicit);
	if (routeProfile?.trim()) return expandHome(routeProfile.trim());
	const home = env.HOME?.trim() || os.homedir();
	return path.join(home, ".pi", "agent");
}

function readOpenAISubscriptionModels(env: NodeJS.ProcessEnv, routeProfile?: string | null): string[] {
	const profile = activeProfileDir(env, routeProfile);
	const models: string[] = [];
	const seen = new Set<string>();
	const collect = (entries: unknown, checkType: boolean) => {
		if (!Array.isArray(entries)) return;
		for (const entry of entries) {
			if (!entry || typeof entry !== "object") continue;
			const row = entry as { id?: unknown; type?: unknown };
			if (checkType && row.type !== undefined && row.type !== "chat") continue;
			if (typeof row.id === "string" && row.id && !seen.has(row.id)) {
				seen.add(row.id);
				models.push(row.id);
			}
		}
	};
	try {
		// Pi still publishes ChatGPT model metadata under this key. It is not a login or a route.
		const store = JSON.parse(fs.readFileSync(path.join(profile, "models-store.json"), "utf8")) as {
			"openai-codex"?: { models?: unknown };
		};
		collect(store?.["openai-codex"]?.models, true);
	} catch {
		// Absent or unreadable models-store.json: ignore.
	}
	try {
		const local = JSON.parse(fs.readFileSync(path.join(profile, "models.json"), "utf8")) as {
			providers?: Record<string, { models?: unknown } | undefined>;
		};
		collect(local?.providers?.openai?.models, false);
	} catch {
		// Absent or unreadable models.json: ignore.
	}
	return models;
}

function readCachedClaudeBridgeModels(env: NodeJS.ProcessEnv): string[] {
	const launcherConfig = env.PI_LAUNCHER_CONFIG?.trim();
	const home = env.HOME?.trim() || os.homedir();
	const cachePath = launcherConfig
		? path.join(path.dirname(path.resolve(expandHome(launcherConfig))), "claude-bridge-models-cache.json")
		: path.join(home, ".pi", "claude-bridge-models-cache.json");
	try {
		const data = JSON.parse(fs.readFileSync(cachePath, "utf8")) as {
			version?: unknown;
			profile?: unknown;
			models?: unknown;
		};
		if (!data || typeof data !== "object" || data.version !== 1 || !Array.isArray(data.models)) return [];
		const profile = path.resolve(activeProfileDir(env));
		if (typeof data.profile === "string" && path.resolve(data.profile) !== profile) return [];
		return data.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0);
	} catch {
		return [];
	}
}

function dynamicSubscriptionProvider(
	alias: string,
	routeMap: Record<string, LauncherRouteInfo> | undefined,
	env: NodeJS.ProcessEnv,
): "claude-bridge" | "openai" | undefined {
	const lower = alias.toLowerCase();
	if (CLAUDE_KNOWN_SHORTCUT_RE.test(lower)) return "claude-bridge";
	const cachedClaude = readCachedClaudeBridgeModels(env);
	if (cachedClaude.length > 0 && Object.prototype.hasOwnProperty.call(buildFamilyAliases(cachedClaude, parseClaudeModel), lower)) {
		return "claude-bridge";
	}
	const openaiRoute = routeMap?.openai;
	if (openaiRoute && openaiRoute.gateway !== true && openaiRoute.provider === "openai") {
		const openaiModels = readOpenAISubscriptionModels(env, openaiRoute.profile);
		if (openaiModels.length > 0) {
			const openaiAliases = buildFamilyAliases(openaiModels, parseOpenAISubscriptionModel, Object.keys(routeMap));
			if (Object.prototype.hasOwnProperty.call(openaiAliases, lower)) return "openai";
		}
	}
	return undefined;
}

function readLauncherRouteMap(env: NodeJS.ProcessEnv = process.env): Record<string, LauncherRouteInfo> | undefined {
	const configPath = expandHome(env.PI_LAUNCHER_CONFIG?.trim() || path.join(os.homedir(), ".pi", "launcher.json"));
	try {
		const parsed = JSON.parse(fs.readFileSync(configPath, "utf8")) as { routes?: unknown };
		if (parsed && typeof parsed === "object" && parsed.routes && typeof parsed.routes === "object" && !Array.isArray(parsed.routes)) {
			return parsed.routes as Record<string, LauncherRouteInfo>;
		}
	} catch {
		// No readable launcher config: caller falls back to explicit --model.
	}
	return undefined;
}

function prepareOpenAIEnv(env: NodeJS.ProcessEnv, routeProfile?: string | null, subscriptionOnly = false): void {
	const login = chatGPTLogin(activeProfileDir(env, routeProfile));
	if (login === "retired" || (subscriptionOnly && login !== "oauth")) throw new Error(CHATGPT_LOGIN_REQUIRED);
	if (login === "oauth") clearOpenAIEnv(env);
}

/** Map validated arguments to the headless `pi` argv and environment. */
export function resolvePiInvocation(
	{ model, prompt, thinking }: { model: string; prompt: string; thinking?: string },
	env: NodeJS.ProcessEnv = process.env,
): PiInvocation {
	const common = ["-p", "--no-session", "--no-tools", "--no-context-files"];
	const thinkingArgs = thinking ? ["--thinking", thinking] : [];
	const childEnv: NodeJS.ProcessEnv = { ...env, [ANTIGRAVITY_NO_NEST_ENV]: "1" };

	let resolvedModel = model;
	const bridgeDir = findClaudeBridgeAgentDir(env);
	const anthropicMatch = ANTHROPIC_CLAUDE_RE.exec(resolvedModel);
	if (anthropicMatch && bridgeDir) resolvedModel = `claude-bridge/${anthropicMatch[1]}`;

	const bare = splitThinkingSuffix(resolvedModel).model;
	const provider = bare.split("/", 1)[0].toLowerCase();
	if (provider === RETIRED_OPENAI_PROVIDER) throw new Error(RETIRED_OPENAI_ROUTE);
	if (resolvedModel.includes("/")) {
		if (provider === "openai") prepareOpenAIEnv(childEnv);
		if (CLAUDE_BRIDGE_RE.test(resolvedModel) && bridgeDir) {
			const current = env.PI_CODING_AGENT_DIR?.trim();
			if (!current || !loadsClaudeBridge(expandHome(current))) childEnv.PI_CODING_AGENT_DIR = bridgeDir;
		}
		return { resolvedModel, argv: [...common, "--model", resolvedModel, ...thinkingArgs, prompt], env: childEnv };
	}

	const routeMap = readLauncherRouteMap(env);
	const route = routeMap && Object.hasOwn(routeMap, resolvedModel) ? routeMap[resolvedModel] : undefined;
	if (route?.provider?.toLowerCase() === RETIRED_OPENAI_PROVIDER) throw new Error(RETIRED_OPENAI_ROUTE);
	const dynamic = route ? undefined : dynamicSubscriptionProvider(resolvedModel, routeMap, env);
	if (dynamic === "openai") prepareOpenAIEnv(childEnv, routeMap?.openai?.profile, true);
	else if (route?.provider === "openai" && !route.gateway) prepareOpenAIEnv(childEnv, route.profile, resolvedModel === "openai");
	if (route || dynamic) {
		const shortcut = route ? resolvedModel : resolvedModel.toLowerCase();
		return { resolvedModel: shortcut, argv: [shortcut, ...common, ...thinkingArgs, prompt], env: childEnv };
	}

	if (routeMap !== undefined) {
		const routes = Object.keys(routeMap).filter((name) => routeMap[name]?.provider !== RETIRED_OPENAI_PROVIDER);
		const sample = ["claude", "fable", ...routes.filter((r) => r !== "antigravity")].slice(0, 8).join(", ");
		throw new Error(
			`Unknown Pi alias ${JSON.stringify(resolvedModel)}. Use a configured alias (${sample}), an Antigravity model (\`antigravity/gemini-4-carbon\`), or an explicit provider/model (for example \`claude-bridge/claude-opus-5-5\` or \`openai/gpt-5.4\`).`,
		);
	}

	// Stock Pi may fuzzy-match a GPT shortcut to an API-backed model.
	if (isGptModelId(bare) || OPENAI_KNOWN_SHORTCUT_RE.test(bare)) prepareOpenAIEnv(childEnv);
	// Without a launcher config, pass --model so stock Pi fails closed instead of
	// treating an unknown alias as literal prompt text.
	return { resolvedModel, argv: [...common, "--model", resolvedModel, ...thinkingArgs, prompt], env: childEnv };
}

function splitThinkingSuffix(raw: string): { model: string; inlineThinking?: string } {
	const match = THINKING_SUFFIX_RE.exec(raw);
	if (!match) return { model: raw };
	return { model: raw.slice(0, match.index), inlineThinking: match[1].toLowerCase() };
}

function trailingModelSegment(spec: string): string {
	const slash = spec.lastIndexOf("/");
	return slash >= 0 ? spec.slice(slash + 1) : spec;
}

function matchListedGeminiSlug(
	candidate: string,
	geminiEntries: AntigravityListedModel[],
): { baseSlug: string; exactSlug?: string } | undefined {
	const lower = candidate.toLowerCase();
	const exact = geminiEntries.find((entry) => entry.slug.toLowerCase() === lower);
	if (exact) return { baseSlug: antigravityBaseSlug(exact.slug), exactSlug: exact.slug };

	const byBase = geminiEntries.find((entry) => antigravityBaseSlug(entry.slug).toLowerCase() === lower);
	if (byBase) return { baseSlug: antigravityBaseSlug(byBase.slug) };

	// Short trailing token (e.g. `carbon` -> `gemini-4-carbon`, `neon` -> `gemini-4-neon`).
	// Skip orchestrator slugs unless the caller asked for an orchestrator.
	const allowOrchestrator = lower.includes("orchestrator");
	const uniqueBases = new Set<string>();
	for (const entry of geminiEntries) {
		const base = antigravityBaseSlug(entry.slug);
		if (!allowOrchestrator && base.toLowerCase().includes("orchestrator")) continue;
		const lastToken = base.split("-").at(-1)?.toLowerCase();
		if (lastToken === lower) uniqueBases.add(base);
	}
	if (uniqueBases.size === 1) {
		return { baseSlug: [...uniqueBases][0] };
	}
	return undefined;
}

/** True when `agy models` may be needed to resolve this request (avoids probing for GPT/Claude/etc.). */
export function shouldListAntigravityForAsk(
	args: Pick<ValidatedAskPiModelArgs, "model" | "viaApi">,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (args.viaApi) return false;
	if (ANTIGRAVITY_MODEL_RE.test(args.model)) return true;

	const { model } = splitThinkingSuffix(args.model);
	if (model.includes("/")) {
		return GEMINI_SLUG_RE.test(trailingModelSegment(model));
	}

	const lower = model.toLowerCase();
	const routeMap = readLauncherRouteMap(env);
	if (lower === "openai" || dynamicSubscriptionProvider(lower, routeMap, env)) return false;

	if (routeMap && Object.prototype.hasOwnProperty.call(routeMap, model)) {
		const target = routeMap[model]?.model;
		return typeof target === "string" && GEMINI_SLUG_RE.test(trailingModelSegment(target));
	}
	return true;
}

/**
 * Resolves `ask_pi_model` to either direct read-only headless `agy` or headless `pi -p`.
 * Gemini models offered by `agy models` default to Antigravity unless `viaApi: true`.
 */
export function resolveAskTarget(
	args: { model: string; prompt: string; thinking?: string; viaApi?: boolean },
	env: NodeJS.ProcessEnv = process.env,
	listedModels: AntigravityListedModel[] = [],
): ResolvedAskTarget {
	const validated = validateAskPiModelArgs(args);
	const childEnv: NodeJS.ProcessEnv = { ...env, [ANTIGRAVITY_NO_NEST_ENV]: "1" };

	if (ANTIGRAVITY_MODEL_RE.test(validated.model)) {
		const parsed = parseAntigravityModel(normalizeAntigravityPrefix(validated.model))!;
		const effectiveThinking = validated.thinking ?? parsed.thinking;
		let slug = parsed.slug;
		let effort: string | undefined;
		if (slug) {
			if (effectiveThinking) {
				effort = antigravityEffort(slug, effectiveThinking);
			} else if (antigravityBaseSlug(slug) === slug && listedModels.length > 0) {
				slug = pickPreferredAntigravitySlug(listedModels, slug) ?? slug;
			}
		} else {
			effort = antigravityEffort(undefined, effectiveThinking);
		}
		return {
			kind: "antigravity",
			slug,
			effort,
			resolvedModel: slug ? `antigravity/${slug}` : "antigravity",
			family: slug && /claude/i.test(slug) ? "claude" : "gemini",
			prompt: validated.prompt,
			env: childEnv,
		};
	}

	if (!validated.viaApi) {
		const geminiEntries = listedModels.filter((entry) => GEMINI_SLUG_RE.test(entry.slug));
		const { model: bareModel, inlineThinking } = splitThinkingSuffix(validated.model);
		const routeMap = bareModel.includes("/") ? undefined : readLauncherRouteMap(env);
		const route = routeMap && Object.hasOwn(routeMap, bareModel) ? routeMap[bareModel] : undefined;
		const leaf = trailingModelSegment(route?.model ?? bareModel);
		const isGemini = GEMINI_SLUG_RE.test(leaf);

		// A failed or empty probe does not establish that a Gemini model is API-only.
		if (isGemini && geminiEntries.length === 0) {
			throw new Error(`Could not discover Gemini models from \`agy models\` for ${bareModel}. ${NO_SILENT_API_FALLBACK_NOTE}`);
		}

		if (geminiEntries.length > 0) {
			const shortName = !route && !bareModel.includes("/") && bareModel.toLowerCase() !== "openai"
				&& !dynamicSubscriptionProvider(bareModel, routeMap, env);
			const matched = isGemini || shortName ? matchListedGeminiSlug(leaf, geminiEntries) : undefined;

			if (matched) {
				const effectiveThinking = validated.thinking ?? inlineThinking;
				let slug: string;
				let effort: string | undefined;
				if (effectiveThinking) {
					slug = matched.exactSlug ?? matched.baseSlug;
					effort = antigravityEffort(slug, effectiveThinking);
				} else {
					slug = matched.exactSlug ?? pickPreferredAntigravitySlug(geminiEntries, matched.baseSlug) ?? matched.baseSlug;
				}
				return {
					kind: "antigravity",
					slug,
					effort,
					resolvedModel: `antigravity/${slug}`,
					family: "gemini",
					prompt: validated.prompt,
					env: childEnv,
				};
			}
		}
	}

	return {
		kind: "pi",
		...resolvePiInvocation(validated, env),
	};
}

function truncateOutput(text: string): string {
	return text.length > MAX_OUTPUT_CHARS
		? `${text.slice(0, MAX_OUTPUT_CHARS)}\n\n[Output truncated at ${MAX_OUTPUT_CHARS} characters]`
		: text;
}

function formatDeniedActions(deniedActions: unknown): string {
	if (!Array.isArray(deniedActions) || deniedActions.length === 0) return "";
	const denied = [
		...new Set(
			deniedActions.map((item) =>
				item && typeof item === "object" && typeof (item as { action?: unknown }).action === "string"
					? (item as { action: string }).action
					: "unknown",
			),
		),
	];
	return `Antigravity auto-denied ${denied.join(", ")}: headless agy cannot ask for approval.`;
}

async function runAntigravityAsk(
	target: Extract<ResolvedAskTarget, { kind: "antigravity" }>,
	{ cwd, signal, env = process.env }: AskPiModelContext,
): Promise<string> {
	const binary = antigravityBinary(env);
	if (!binary) {
		throw new Error(
			`Antigravity CLI (agy) not found. Install it (https://antigravity.google/docs/getting-started?tab=cli), sign in once by running \`agy\`, or set PI_ANTIGRAVITY_BIN. ${NO_SILENT_API_FALLBACK_NOTE}`,
		);
	}

	const args = antigravityArgs({ slug: target.slug, effort: target.effort, readOnly: true });
	const runCwd = antigravityCwd(cwd);
	const timeoutMs = askTimeoutMs(env);
	const promptText = antigravityPrompt(
		"You are providing an independent one-shot consultation for another coding agent.",
		target.prompt,
		true,
	);

	const runResult = await new Promise<{
		code: number | null;
		exitSignal: NodeJS.Signals | null;
		timedOut: boolean;
		aborted: boolean;
		stderr: string;
		lastResult?: { status?: string; response?: string; error?: string; denied_actions?: unknown };
		streamedText: string;
	}>((resolve, reject) => {
		let stdoutBuffer = "";
		let stderr = "";
		let settled = false;
		let timedOut = false;
		let lastResult: { status?: string; response?: string; error?: string; denied_actions?: unknown } | undefined;
		let streamedStep: unknown;
		let streamedText = "";

		const child = spawn(binary, args, {
			cwd: runCwd,
			stdio: ["pipe", "pipe", "pipe"],
			env: target.env,
		});

		const stop = () => {
			try { child.kill("SIGTERM"); } catch {}
			const killTimer = setTimeout(() => {
				try { child.kill("SIGKILL"); } catch {}
			}, 1_000);
			killTimer.unref();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, timeoutMs);
		timer.unref();
		const onAbort = () => stop();
		signal?.addEventListener("abort", onAbort, { once: true });

		const processLine = (rawLine: string) => {
			const line = rawLine.trim();
			if (!line) return;
			let event: Record<string, unknown>;
			try {
				event = JSON.parse(line) as Record<string, unknown>;
			} catch {
				return;
			}
			if (event.event === "step_update" && event.step_update && typeof event.step_update === "object") {
				const step = event.step_update as { step_type?: unknown; step_index?: unknown; text_delta?: unknown };
				if (step.step_type === "agent_response" && typeof step.text_delta === "string" && step.text_delta) {
					streamedText = streamedStep === step.step_index ? streamedText + step.text_delta : step.text_delta;
					streamedStep = step.step_index;
				}
			} else if (event.event === "result" && event.result && typeof event.result === "object") {
				lastResult = event.result as { status?: string; response?: string; error?: string; denied_actions?: unknown };
			}
		};

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdoutBuffer += chunk;
			let nl = stdoutBuffer.indexOf("\n");
			while (nl >= 0) {
				processLine(stdoutBuffer.slice(0, nl));
				stdoutBuffer = stdoutBuffer.slice(nl + 1);
				nl = stdoutBuffer.indexOf("\n");
			}
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
			if (stderr.length > MAX_STDERR_CHARS) stderr = stderr.slice(-MAX_STDERR_CHARS);
		});

		// Ignore EPIPE if agy exits before consuming stdin (e.g. signed-out error).
		child.stdin.on("error", () => {});
		try {
			child.stdin.end(`${JSON.stringify({ event: "user", message: { content: promptText } })}\n`);
		} catch {}

		const finish = (error: Error | null, value?: {
			code: number | null;
			exitSignal: NodeJS.Signals | null;
			timedOut: boolean;
			aborted: boolean;
			stderr: string;
			lastResult?: { status?: string; response?: string; error?: string; denied_actions?: unknown };
			streamedText: string;
		}) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (error) reject(error);
			else resolve(value!);
		};

		child.on("error", (error) => {
			finish(new Error(`Failed to spawn Antigravity (${binary}): ${error.message}. ${NO_SILENT_API_FALLBACK_NOTE}`));
		});
		child.on("exit", (code, exitSignal) => {
			if (stdoutBuffer.trim()) processLine(stdoutBuffer);
			finish(null, {
				code,
				exitSignal,
				timedOut,
				aborted: Boolean(signal?.aborted),
				stderr: stderr.trim(),
				lastResult,
				streamedText: streamedText.trim(),
			});
		});
	});

	if (runResult.timedOut) {
		throw new Error(
			`ask_pi_model (${target.resolvedModel}) timed out after ${Math.round(timeoutMs / 1000)}s${runResult.stderr ? `: ${runResult.stderr}` : ""}. ${NO_SILENT_API_FALLBACK_NOTE}`,
		);
	}
	if (runResult.aborted) {
		throw new Error("ask_pi_model was cancelled.");
	}

	const outcome = runResult.lastResult;
	const deniedNote = formatDeniedActions(outcome?.denied_actions);
	const response = (typeof outcome?.response === "string" ? outcome.response.trim() : "") || runResult.streamedText;

	if (runResult.code === 0 && outcome?.status === "SUCCESS" && response) {
		return truncateOutput(deniedNote ? `${response}\n\n[${deniedNote}]` : response);
	}

	const detailParts: string[] = [];
	if (typeof outcome?.error === "string" && outcome.error.trim()) detailParts.push(outcome.error.trim());
	if (deniedNote) detailParts.push(deniedNote);
	if (runResult.stderr) detailParts.push(runResult.stderr);
	const detail = detailParts.join(" — ");

	let quotaNote = "";
	if (!detail || QUOTA_ERROR_RE.test(detail)) {
		const quota = await readAntigravityQuotaSummary(env, target.family);
		if (quota && (quota.exhausted || QUOTA_ERROR_RE.test(detail))) {
			quotaNote = ` ${quota.summary}.`;
		}
	}

	const reason = runResult.exitSignal
		? `signal ${runResult.exitSignal}`
		: runResult.code !== 0
			? `exit code ${runResult.code ?? "unknown"}`
			: "no response";
	const baseMessage = `Antigravity (${target.resolvedModel}) failed (${reason})${detail ? `: ${detail}` : ""}.${quotaNote} ${NO_SILENT_API_FALLBACK_NOTE}`;
	throw new Error(
		appendAuthRecoveryHint(baseMessage, {
			provider: "antigravity",
			model: target.resolvedModel,
			surface: "headless",
		}),
	);
}

function runPiAsk(
	target: Extract<ResolvedAskTarget, { kind: "pi" }>,
	{ cwd, signal, env = process.env }: AskPiModelContext,
): Promise<string> {
	const piBin = env.PI_SHARED_MCP_PI_BIN?.trim() || env.PI_ANTIGRAVITY_PI_BIN?.trim() || "pi";
	const timeoutMs = askTimeoutMs(env);

	return new Promise((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		let stdoutTruncated = false;
		let settled = false;
		let timedOut = false;

		const child = spawn(piBin, target.argv, { cwd, stdio: ["ignore", "pipe", "pipe"], env: target.env });

		const stop = () => {
			try { child.kill("SIGTERM"); } catch {}
			const killTimer = setTimeout(() => {
				try { child.kill("SIGKILL"); } catch {}
			}, 1_000);
			killTimer.unref();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, timeoutMs);
		timer.unref();
		const onAbort = () => stop();
		signal?.addEventListener("abort", onAbort, { once: true });

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (stdout.length >= MAX_OUTPUT_CHARS) {
				stdoutTruncated = true;
				return;
			}
			const remaining = MAX_OUTPUT_CHARS - stdout.length;
			if (chunk.length > remaining) {
				stdout += chunk.slice(0, remaining);
				stdoutTruncated = true;
			} else {
				stdout += chunk;
			}
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
			if (stderr.length > MAX_STDERR_CHARS) stderr = stderr.slice(-MAX_STDERR_CHARS);
		});

		const finish = (error: Error | null, text?: string) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (error) reject(error);
			else resolve(text!);
		};

		child.on("error", (error) => finish(new Error(`Failed to spawn Pi (${piBin}): ${error.message}`)));
		child.on("exit", (code, exitSignal) => {
			const cleanOut = stdout.trim();
			const cleanErr = stderr.trim();
			if (timedOut) {
				finish(
					new Error(
						`ask_pi_model timed out after ${Math.round(timeoutMs / 1000)}s${cleanErr ? `: ${cleanErr}` : ""}`,
					),
				);
				return;
			}
			if (signal?.aborted) {
				finish(new Error("ask_pi_model was cancelled."));
				return;
			}
			if (code !== 0) {
				const reason = exitSignal ? `signal ${exitSignal}` : `exit code ${code ?? "unknown"}`;
				const detail = cleanErr || cleanOut;
				const slash = target.resolvedModel.indexOf("/");
				let inferredProvider: string | undefined;
				if (slash > 0) {
					inferredProvider = target.resolvedModel.slice(0, slash);
				} else if (OPENAI_KNOWN_SHORTCUT_RE.test(target.resolvedModel)) {
					inferredProvider = "openai";
				} else if (CLAUDE_KNOWN_SHORTCUT_RE.test(target.resolvedModel)) {
					inferredProvider = "claude-bridge";
				} else if (/^anthropic$/i.test(target.resolvedModel)) {
					inferredProvider = "anthropic";
				}
				const baseMessage = `Pi (${target.resolvedModel}) failed (${reason})${detail ? `: ${detail}` : ""}`;
				finish(
					new Error(
						appendAuthRecoveryHint(baseMessage, {
							provider: inferredProvider,
							model: target.resolvedModel,
							surface: "headless",
						}),
					),
				);
				return;
			}
			finish(
				null,
				stdoutTruncated
					? `${cleanOut}\n\n[Output truncated at ${MAX_OUTPUT_CHARS} characters]`
					: cleanOut || "(empty response)",
			);
		});
	});
}

export async function askPiModel(
	args: Record<string, unknown> | undefined,
	ctx: AskPiModelContext,
): Promise<string> {
	const env = ctx.env ?? process.env;
	const validated = validateAskPiModelArgs(args);
	const listedModels = shouldListAntigravityForAsk(validated, env) ? await listAntigravityModels(env) : [];
	const target = resolveAskTarget(validated, env, listedModels);
	if (target.kind === "antigravity") {
		return runAntigravityAsk(target, { ...ctx, env });
	}
	return runPiAsk(target, { ...ctx, env });
}
