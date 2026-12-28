import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type ImageContent,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type SystemMessage,
	type TextContent,
	type ThinkingContent,
	type TranscriptContext,
	type Usage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import {
	BIND_PEER_REPLY,
	openPeerReplyBridge,
	type PeerReplyBinding,
	type PeerReplyBridge,
} from "../_shared/peer-reply-bridge.ts";
import {
	ANTIGRAVITY_PROVIDER,
	antigravityBaseSlug,
	antigravityBinary,
	antigravityCwd,
	isAntigravityNestingBlocked,
	listAntigravityModels,
	parseAntigravityModelList,
	type AntigravityListedModel,
} from "../_shared/antigravity.ts";
import {
	AcpClient,
	type AcpContentBlock,
	type AcpMcpServer,
	type AcpMcpServerStdio,
	type AcpPermissionOutcome,
	type AcpPermissionRequest,
	type AcpSessionUpdate,
	type AcpUsage,
} from "./acp-client.ts";
import { resolveProjectMcpServers, type ProjectMcpOptions } from "./project-mcp.ts";

export const ANTIGRAVITY_ACP_API = "antigravity-acp" as Api;
export const ANTIGRAVITY_SESSION_ENTRY = "antigravity-session";
export const ANTIGRAVITY_ACTIVITY_ENTRY = "antigravity-activity";
export const ANTIGRAVITY_WIDGET_KEY = "antigravity-activity";
export const ANTIGRAVITY_STATUS_KEY = "antigravity-mode";

export const ANTIGRAVITY_MODES = ["bypass", "auto", "default", "accept-edits", "plan"] as const;
export type AntigravityMode = (typeof ANTIGRAVITY_MODES)[number];
export const DEFAULT_ANTIGRAVITY_MODE: AntigravityMode = "bypass";

const FALLBACK_MODELS: AntigravityListedModel[] = [{ slug: "gemini-4-neon", name: "Gemini 4 Neon" }];
const MODEL_LIST_STARTUP_WAIT_MS = 1_500;
const CONTEXT_WINDOW = 1_048_576;
const MAX_TOKENS = 65_536;
const MAX_WIDGET_TOOL_LINES = 6;
const MAX_WIDGET_STEP_LINES = 6;
const MAX_PRIOR_CONTEXT_CHARS = 200_000;
const MAX_PRIOR_TOOL_RESULT_CHARS = 8_000;
const MAX_PRIOR_TOOL_ARGS_CHARS = 1_200;
const MAX_PRIOR_IMAGES = 4;
const PRIOR_CONTEXT_CLOSE_TAG_RE = /<\/prior_conversation_context>/gi;

const EFFORT_LABEL_SUFFIX = /\s*\((?:Low|Medium|High|XHigh|Max)\)\s*$/i;

// Lean session-only appendix: explains the pi-session MCP tools without ever
// sending Pi's own system prompt, tool schemas, or chat history.
export const ANTIGRAVITY_SYSTEM_PROMPT_APPEND = [
	"This session is hosted inside Pi with a `pi-session` MCP server.",
	"- `memory_read` / `memory_write`: the user's curated machine-local Pi project memory for this repository (durable, non-derivable facts only; never secrets).",
	"- `ask_pi_model`: consult another model (`openai`, `astra`, `fable`, `fable52`, `claude-bridge/claude-opus-5-5`, or Antigravity Gemini like `antigravity/gemini-4-carbon` / `carbon`); Gemini models in `agy` default to Antigravity—only set `viaApi: true` if the user explicitly asks for the API.",
	"- `pi_peers` (when listed): answer requests with action=send and inReplyTo, never a plain notification. priority=true for urgent handoffs.",
	"- pi-shared tools and the user's shared preferences come from the `pi-shared` Antigravity customizations when installed.",
].join("\n");

/** pi-shared's consolidated MCP server; `--profile=session` serves the pi-session tools. */
const SHARED_MCP_SERVER_PATH = fileURLToPath(new URL("../../tools/pi-shared-mcp/server.mjs", import.meta.url));
/** Standalone pi-session server, used when `tools/pi-shared-mcp` is absent. */
const LEGACY_MCP_SERVER_PATH = fileURLToPath(new URL("./mcp-server.mjs", import.meta.url));
const PI_SESSION_PASSTHROUGH_ENV = [
	"PI_MEMORY_DIR",
	"PI_ANTIGRAVITY_BIN",
	"PI_ANTIGRAVITY_PI_BIN",
	"PI_ANTIGRAVITY_ASK_TIMEOUT_MS",
	"PI_SHARED_MCP_ASK_TIMEOUT_MS",
	"PI_CODING_AGENT_DIR",
	"PI_SESSION_COORDINATOR_DIR",
] as const;

/**
 * pi-session/pi-shared MCP tools auto-mode approves without prompting.
 * `memory_write` only edits the curated memory file, and `ask_pi_model`
 * runs a tool-less, session-less Pi call.
 */
export const AUTO_APPROVED_PI_MCP_TOOLS = [
	"memory_read",
	"memory_write",
	"ask_pi_model",
	"pi_peers",
	"web_fetch",
	"browser_fetch",
	"pi_kb",
	"pi_jobs",
] as const;

export interface AntigravitySessionEntryData {
	sessionId: string;
	mode: AntigravityMode;
	cwd: string;
	/** Fingerprints of non-system Pi transcript messages already present in this ACP session. */
	syncedFingerprints?: string[];
}

export type ConversationMessage = Exclude<Message, SystemMessage>;

export interface ResolvedAntigravityTurnHistory {
	/** All non-system messages in `context.messages` up through the current turn. */
	nonSystemMessages: ConversationMessage[];
	/** All non-system messages strictly before the latest user message. */
	priorMessages: ConversationMessage[];
	/** Prior messages that the target ACP session has not yet seen. */
	unsyncedPriorMessages: ConversationMessage[];
	/** Content blocks of the latest user message itself. */
	latestUserBlocks: AcpContentBlock[];
	/** True when an existing ACP session diverged from Pi's branch history and must be replaced via `session/new`. */
	resetSession: boolean;
}

export interface AntigravityStepItem {
	title: string;
	status: string;
}

export interface AntigravityToolItem {
	id: string;
	title: string;
	kind?: string;
	status: string;
	summary?: string;
}

export interface AntigravityActivityEntryData {
	steps: AntigravityStepItem[];
	tools: AntigravityToolItem[];
}

export function isValidAntigravityMode(value: string | undefined): value is AntigravityMode {
	return typeof value === "string" && (ANTIGRAVITY_MODES as readonly string[]).includes(value);
}

export function acpArgsForMode(mode: AntigravityMode): string[] {
	return mode === "bypass" ? ["acp", "--dangerously-skip-permissions"] : ["acp"];
}

export function acpSessionModeFor(mode: AntigravityMode): string {
	return mode === "bypass" ? "default" : mode;
}

/**
 * Collapses `agy models` entries (which include per-effort slugs like
 * `gemini-4-neon-high`) to deduplicated base models in `agy models` order,
 * with a non-empty fallback so startup never blocks long.
 */
export function buildAntigravityProviderModels(listed: AntigravityListedModel[]): ProviderModelConfig[] {
	const deduped = new Map<string, string>();
	const source = listed.length > 0 ? listed : FALLBACK_MODELS;
	for (const entry of source) {
		const id = antigravityBaseSlug(entry.slug.trim());
		if (!id || deduped.has(id)) continue;
		const cleanName = entry.name.replace(EFFORT_LABEL_SUFFIX, "").trim() || id;
		deduped.set(id, cleanName);
	}
	if (deduped.size === 0) {
		deduped.set(FALLBACK_MODELS[0].slug, FALLBACK_MODELS[0].name);
	}

	const entries = [...deduped.entries()];

	return entries.map(([id, name]) => ({
		id,
		name,
		api: ANTIGRAVITY_ACP_API,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: CONTEXT_WINDOW,
		maxTokens: MAX_TOKENS,
	}));
}

/** Maps a Pi thinking level to Antigravity ACP `thought_level`. */
export function mapPiThinkingToAgyThoughtLevel(level: string | undefined): string | undefined {
	if (!level) return undefined;
	switch (level.trim().toLowerCase()) {
		case "off":
		case "minimal":
		case "low":
			return "low";
		case "medium":
			return "medium";
		case "high":
			return "high";
		case "xhigh":
		case "max":
			return "xhigh";
		default:
			return undefined;
	}
}

function extractUserMessageBlocks(message: UserMessage): AcpContentBlock[] {
	if (typeof message.content === "string") {
		return [{ type: "text", text: message.content }];
	}
	const blocks: AcpContentBlock[] = [];
	for (const part of message.content) {
		if (part.type === "text") {
			blocks.push({ type: "text", text: part.text });
		} else if (part.type === "image") {
			blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
		}
	}
	return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
}

/**
 * Extracts ONLY the latest user message's text and image content blocks.
 * Never reads system messages, assistant history, or tool results.
 */
export function extractLatestUserContentBlocks(messages: Message[]): AcpContentBlock[] {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "user") continue;
		return extractUserMessageBlocks(message);
	}
	return [{ type: "text", text: "" }];
}

function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

/**
 * Stable fingerprint of one non-system transcript message for ACP session sync.
 *
 * - Ignores assistant `thinking`, `usage`, and `durationMs` metadata.
 * - Intentionally hashes `toolResult` identity (`toolCallId`, `toolName`, `isError`)
 *   rather than raw `content`, so later `tool-summary` reductions or image aging on
 *   already-synced tool results never trigger a spurious ACP session reset.
 */
export function fingerprintConversationMessage(message: ConversationMessage): string {
	if (message.role === "user") {
		if (typeof message.content === "string") {
			return `u:${sha256Hex(JSON.stringify(["s", message.content]))}`;
		}
		const parts = message.content.map((part) =>
			part.type === "text"
				? ["t", part.text]
				: ["i", part.mimeType, part.data.length, part.data.slice(0, 64)],
		);
		return `u:${sha256Hex(JSON.stringify(parts))}`;
	}
	if (message.role === "assistant") {
		const parts: unknown[] = [];
		for (const part of message.content) {
			if (part.type === "text" && part.text) {
				parts.push(["t", part.text]);
			} else if (part.type === "toolCall") {
				parts.push(["c", part.id, part.name]);
			}
		}
		if (parts.length === 0) {
			parts.push(["e", message.stopReason, message.errorMessage ?? ""]);
		}
		return `a:${sha256Hex(JSON.stringify(parts))}`;
	}
	return `r:${sha256Hex(JSON.stringify([message.toolCallId, message.toolName, Boolean(message.isError)]))}`;
}

/**
 * Determines which prior conversation messages in `messages` have not yet been
 * sent to the active/resumable ACP session, and whether the ACP session must be
 * replaced because Pi's history diverged (for example after compaction on
 * another provider or `/tree` branch navigation).
 *
 * System messages (`role: "system"`) are stripped unconditionally so Pi's
 * system prompt and tool schemas are never inspected or forwarded.
 */
export function resolveAntigravityTurnHistory(
	messages: Message[],
	syncedFingerprints: readonly string[] | undefined,
	hasExistingSession: boolean,
): ResolvedAntigravityTurnHistory {
	const nonSystemMessages = messages.filter((m): m is ConversationMessage => m.role !== "system");
	let lastUserIdx = -1;
	for (let i = nonSystemMessages.length - 1; i >= 0; i--) {
		if (nonSystemMessages[i].role === "user") {
			lastUserIdx = i;
			break;
		}
	}
	if (lastUserIdx < 0) {
		return {
			nonSystemMessages,
			priorMessages: [],
			unsyncedPriorMessages: [],
			latestUserBlocks: [{ type: "text", text: "" }],
			resetSession: false,
		};
	}

	const latestUserBlocks = extractUserMessageBlocks(nonSystemMessages[lastUserIdx] as UserMessage);
	const priorMessages = nonSystemMessages.slice(0, lastUserIdx);

	if (priorMessages.length === 0) {
		return {
			nonSystemMessages,
			priorMessages,
			unsyncedPriorMessages: [],
			latestUserBlocks,
			resetSession: false,
		};
	}

	if (!hasExistingSession) {
		return {
			nonSystemMessages,
			priorMessages,
			unsyncedPriorMessages: priorMessages,
			latestUserBlocks,
			resetSession: false,
		};
	}

	if (syncedFingerprints !== undefined) {
		const priorFps = priorMessages.map(fingerprintConversationMessage);
		const prefixMatches = syncedFingerprints.length <= priorFps.length
			&& syncedFingerprints.every((fp, index) => fp === priorFps[index]);
		if (prefixMatches) {
			return {
				nonSystemMessages,
				priorMessages,
				unsyncedPriorMessages: priorMessages.slice(syncedFingerprints.length),
				latestUserBlocks,
				resetSession: false,
			};
		}
		return {
			nonSystemMessages,
			priorMessages,
			unsyncedPriorMessages: priorMessages,
			latestUserBlocks,
			resetSession: true,
		};
	}

	// Legacy persisted `antigravity-session` entries without `syncedFingerprints`:
	// everything up through the last `antigravity` assistant turn was present when
	// Antigravity last ran; any later turns on other providers need catch-up.
	let lastAgyIdx = -1;
	for (let i = priorMessages.length - 1; i >= 0; i--) {
		const msg = priorMessages[i];
		if (msg.role === "assistant" && msg.provider === ANTIGRAVITY_PROVIDER) {
			lastAgyIdx = i;
			break;
		}
	}
	if (lastAgyIdx >= 0) {
		return {
			nonSystemMessages,
			priorMessages,
			unsyncedPriorMessages: priorMessages.slice(lastAgyIdx + 1),
			latestUserBlocks,
			resetSession: false,
		};
	}
	return {
		nonSystemMessages,
		priorMessages,
		unsyncedPriorMessages: priorMessages,
		latestUserBlocks,
		resetSession: true,
	};
}

function escapePriorContextText(text: string): string {
	return text.replace(PRIOR_CONTEXT_CLOSE_TAG_RE, "<\\/prior_conversation_context>");
}

function truncateMiddle(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const headChars = Math.max(1, Math.floor(maxChars * 0.55));
	const tailChars = Math.max(1, maxChars - headChars - 48);
	const omitted = Math.max(1, text.length - headChars - tailChars);
	return `${text.slice(0, headChars)}\n[… ${omitted} chars truncated …]\n${text.slice(text.length - tailChars)}`;
}

interface FormattedPriorEntry {
	header: string;
	segments: Array<{ type: "text"; text: string } | { type: "image"; image: ImageContent }>;
	textLength: number;
	isSummary: boolean;
}

function formatPriorMessageEntry(message: ConversationMessage): FormattedPriorEntry {
	if (message.role === "user") {
		if (typeof message.content === "string") {
			const safe = escapePriorContextText(message.content);
			const isSummary = safe.includes("<summary>") && safe.includes("</summary>");
			return {
				header: "[User]",
				segments: [{ type: "text", text: safe || "(empty)" }],
				textLength: 7 + (safe.length || 7),
				isSummary,
			};
		}
		const segments: FormattedPriorEntry["segments"] = [];
		let textLength = 7;
		let combinedText = "";
		for (const part of message.content) {
			if (part.type === "text" && part.text) {
				const safe = escapePriorContextText(part.text);
				segments.push({ type: "text", text: safe });
				textLength += safe.length;
				combinedText += safe;
			} else if (part.type === "image") {
				segments.push({ type: "image", image: part });
				textLength += 40;
			}
		}
		if (segments.length === 0) {
			segments.push({ type: "text", text: "(empty)" });
			textLength += 7;
		}
		const isSummary = combinedText.includes("<summary>") && combinedText.includes("</summary>");
		return { header: "[User]", segments, textLength, isSummary };
	}

	if (message.role === "assistant") {
		const modelLabel = message.provider && message.model
			? `${message.provider}/${message.model}`
			: message.model || message.provider || "";
		const header = modelLabel ? `[Assistant (${escapePriorContextText(modelLabel)})]` : "[Assistant]";
		const lines: string[] = [];
		for (const part of message.content) {
			if (part.type === "text" && part.text.trim()) {
				lines.push(escapePriorContextText(part.text));
			} else if (part.type === "toolCall") {
				let serializedArgs = "{}";
				try {
					serializedArgs = JSON.stringify(part.arguments ?? {});
				} catch {
					serializedArgs = "{}";
				}
				const preview = escapePriorContextText(truncateMiddle(serializedArgs, MAX_PRIOR_TOOL_ARGS_CHARS));
				lines.push(`[Tool call: ${escapePriorContextText(part.name)} ${preview}]`);
			}
		}
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			const detail = message.errorMessage ? `: ${escapePriorContextText(message.errorMessage)}` : "";
			lines.push(`[Turn ${message.stopReason}${detail}]`);
		}
		const body = lines.join("\n") || "(empty response)";
		return {
			header,
			segments: [{ type: "text", text: body }],
			textLength: header.length + 1 + body.length,
			isSummary: false,
		};
	}

	const status = message.isError ? "error" : "ok";
	const header = `[Tool result: ${escapePriorContextText(message.toolName)} (${status})]`;
	const segments: FormattedPriorEntry["segments"] = [];
	let textLength = header.length + 1;
	const textParts: string[] = [];
	for (const part of message.content) {
		if (part.type === "text" && part.text) {
			textParts.push(part.text);
		} else if (part.type === "image") {
			if (textParts.length > 0) {
				const bounded = escapePriorContextText(truncateMiddle(textParts.join("\n"), MAX_PRIOR_TOOL_RESULT_CHARS));
				segments.push({ type: "text", text: bounded });
				textLength += bounded.length;
				textParts.length = 0;
			}
			segments.push({ type: "image", image: part });
			textLength += 40;
		}
	}
	if (textParts.length > 0) {
		const bounded = escapePriorContextText(truncateMiddle(textParts.join("\n"), MAX_PRIOR_TOOL_RESULT_CHARS));
		segments.push({ type: "text", text: bounded });
		textLength += bounded.length;
	}
	if (segments.length === 0) {
		const fallback = message.isError ? "(tool failed with no output)" : "(completed with no output)";
		segments.push({ type: "text", text: fallback });
		textLength += fallback.length;
	}
	return { header, segments, textLength, isSummary: false };
}

function selectBoundedPriorEntries(
	entries: FormattedPriorEntry[],
	maxChars: number,
): { kept: Array<FormattedPriorEntry | string>; totalImages: number } {
	const totalChars = entries.reduce((sum, entry) => sum + entry.textLength + 2, 0);
	let selected: Array<FormattedPriorEntry | string>;

	if (totalChars <= maxChars) {
		selected = [...entries];
	} else {
		const keepLeadingSummary = entries.length > 1 && entries[0].isSummary;
		let remaining = maxChars - 96;
		let leadingEntry: FormattedPriorEntry | undefined;
		if (keepLeadingSummary) {
			const first = entries[0];
			const summaryCap = Math.max(1_000, Math.floor(maxChars * 0.4));
			if (first.textLength > summaryCap) {
				const textOnly = first.segments
					.filter((seg): seg is { type: "text"; text: string } => seg.type === "text")
					.map((seg) => seg.text)
					.join("\n");
				const trimmed = truncateMiddle(textOnly, summaryCap);
				leadingEntry = {
					...first,
					segments: [{ type: "text", text: trimmed }],
					textLength: first.header.length + 1 + trimmed.length,
				};
			} else {
				leadingEntry = first;
			}
			remaining -= leadingEntry.textLength + 2;
		}

		const startBound = keepLeadingSummary ? 1 : 0;
		const tail: FormattedPriorEntry[] = [];
		for (let i = entries.length - 1; i >= startBound; i--) {
			const entry = entries[i];
			if (entry.textLength + 2 <= remaining) {
				tail.push(entry);
				remaining -= entry.textLength + 2;
			} else if (tail.length === 0 && remaining > 256) {
				const textOnly = entry.segments
					.filter((seg): seg is { type: "text"; text: string } => seg.type === "text")
					.map((seg) => seg.text)
					.join("\n");
				const trimmed = truncateMiddle(textOnly, Math.max(128, remaining - entry.header.length - 4));
				tail.push({
					...entry,
					segments: [{ type: "text", text: trimmed }],
					textLength: entry.header.length + 1 + trimmed.length,
				});
				break;
			} else {
				break;
			}
		}
		tail.reverse();
		const droppedCount = entries.length - tail.length - (leadingEntry ? 1 : 0);
		const omissionNotice = `[… ${droppedCount} earlier conversation message${droppedCount === 1 ? "" : "s"} omitted for length …]`;
		selected = [
			...(leadingEntry ? [leadingEntry] : []),
			...(droppedCount > 0 ? [omissionNotice] : []),
			...tail,
		];
	}

	let totalImages = 0;
	for (const item of selected) {
		if (typeof item === "string") continue;
		for (const seg of item.segments) {
			if (seg.type === "image") totalImages++;
		}
	}
	return { kept: selected, totalImages };
}

/**
 * Builds the ACP `session/prompt` content blocks for a turn, prepending any
 * unsynced prior conversation messages (for example after switching from
 * another provider into `antigravity/*`, or switching away and back) inside a
 * `<prior_conversation_context>` block before `latestUserBlocks`.
 */
export function buildAntigravityPromptBlocks(
	latestUserBlocks: AcpContentBlock[],
	unsyncedPriorMessages: readonly ConversationMessage[],
	options?: { maxContextChars?: number; maxPriorImages?: number },
): AcpContentBlock[] {
	if (unsyncedPriorMessages.length === 0) {
		return latestUserBlocks.length > 0 ? [...latestUserBlocks] : [{ type: "text", text: "" }];
	}

	const maxChars = options?.maxContextChars ?? MAX_PRIOR_CONTEXT_CHARS;
	const maxImages = options?.maxPriorImages ?? MAX_PRIOR_IMAGES;
	const formattedEntries = unsyncedPriorMessages.map(formatPriorMessageEntry);
	const { kept, totalImages } = selectBoundedPriorEntries(formattedEntries, maxChars);
	const skipImagesBefore = Math.max(0, totalImages - maxImages);

	const out: AcpContentBlock[] = [];
	const pushText = (chunk: string) => {
		if (!chunk) return;
		const last = out[out.length - 1];
		if (last && last.type === "text") {
			last.text += chunk;
		} else {
			out.push({ type: "text", text: chunk });
		}
	};

	pushText(
		"<prior_conversation_context>\n"
		+ "The following turns occurred earlier in this Pi session before this Antigravity turn. "
		+ "Use them as conversation history and respond only to the current user message that follows </prior_conversation_context>.\n\n",
	);

	let seenImages = 0;
	kept.forEach((item, entryIdx) => {
		if (entryIdx > 0) pushText("\n\n");
		if (typeof item === "string") {
			pushText(item);
			return;
		}
		pushText(`${item.header}\n`);
		item.segments.forEach((seg, segIdx) => {
			if (segIdx > 0) pushText("\n");
			if (seg.type === "text") {
				pushText(seg.text);
			} else {
				const retain = seenImages >= skipImagesBefore;
				seenImages++;
				if (retain) {
					pushText(`[Attached image (${seg.image.mimeType})]`);
					out.push({ type: "image", data: seg.image.data, mimeType: seg.image.mimeType });
				} else {
					pushText(`[Attached image omitted (${seg.image.mimeType})]`);
				}
			}
		});
	});

	pushText("\n</prior_conversation_context>\n\n");

	const tailBlocks = latestUserBlocks.length > 0 ? latestUserBlocks : [{ type: "text" as const, text: "" }];
	if (tailBlocks[0].type === "image") {
		pushText("[Current user message]\n");
	}
	for (const block of tailBlocks) {
		if (block.type === "text") {
			pushText(block.text);
		} else {
			out.push({ type: "image", data: block.data, mimeType: block.mimeType });
		}
	}

	return out;
}

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Copies agy token counts into Pi usage. agy reports them summed over every
 * model call in its agent loop, so they are not the context size; Pi derives
 * context % from `totalTokens`, which `applyContextUsed` later replaces with
 * the occupancy agy reports in `usage_update.used`.
 */
function mergeUsageFields(target: Usage, raw: AcpUsage | undefined): void {
	if (raw) {
		const input = finiteNumber(raw.inputTokens) ?? finiteNumber(raw.input_tokens);
		const output = finiteNumber(raw.outputTokens) ?? finiteNumber(raw.output_tokens);
		const cacheRead = finiteNumber(raw.cachedReadTokens) ?? finiteNumber(raw.cache_read_tokens);
		const cacheWrite = finiteNumber(raw.cachedWriteTokens) ?? finiteNumber(raw.cache_write_tokens);
		const reasoning = finiteNumber(raw.thoughtTokens) ?? finiteNumber(raw.reasoning_tokens);
		const total = finiteNumber(raw.totalTokens) ?? finiteNumber(raw.total_tokens);

		if (input !== undefined) target.input = input;
		if (output !== undefined) target.output = output;
		if (cacheRead !== undefined) target.cacheRead = cacheRead;
		if (cacheWrite !== undefined) target.cacheWrite = cacheWrite;
		if (reasoning !== undefined) target.reasoning = reasoning;
		if (total !== undefined) target.totalTokens = total;
		else if (input !== undefined || output !== undefined) {
			target.totalTokens = target.input + target.output + target.cacheRead + target.cacheWrite;
		}
	}
}

function applyContextUsed(target: Usage, contextUsed: number | undefined): void {
	if (contextUsed !== undefined && contextUsed > 0) target.totalTokens = contextUsed;
}

function extractChunkText(update: AcpSessionUpdate): string {
	if (typeof update.text === "string") return update.text;
	const content = update.content;
	if (content && !Array.isArray(content) && typeof content.text === "string") {
		return content.text;
	}
	return "";
}

function extractStepsFromUpdate(update: AcpSessionUpdate): AntigravityStepItem[] | undefined {
	if (update.sessionUpdate === "plan" && Array.isArray(update.entries)) {
		return update.entries
			.filter((entry) => entry && typeof entry === "object")
			.map((entry) => ({
				title: String(entry.title ?? entry.content ?? "").trim() || "(step)",
				status: String(entry.status ?? "pending"),
			}));
	}
	const rawInput = update.rawInput;
	const nameLower = typeof update.name === "string" ? update.name.toLowerCase() : "";
	const titleLower = typeof update.title === "string" ? update.title.toLowerCase() : "";
	const isStepsTool = nameLower === "update_steps"
		|| titleLower === "update_steps"
		|| titleLower.includes("update_steps")
		|| (rawInput && Array.isArray(rawInput.steps));
	if (isStepsTool && rawInput && Array.isArray(rawInput.steps)) {
		const items: AntigravityStepItem[] = [];
		for (const step of rawInput.steps) {
			if (!step || typeof step !== "object") continue;
			const record = step as Record<string, unknown>;
			const title = typeof record.title === "string" ? record.title.trim() : "";
			if (!title) continue;
			const status = typeof record.status === "string" ? record.status : "pending";
			items.push({ title, status });
		}
		if (items.length > 0) return items;
	}
	return undefined;
}

function formatToolDisplayTitle(update: AcpSessionUpdate, existingTitle?: string): string {
	const rawSummary = update.rawInput && typeof update.rawInput.toolSummary === "string"
		? update.rawInput.toolSummary.trim()
		: "";
	if (rawSummary) return rawSummary;
	if (typeof update.title === "string" && update.title.trim()) return update.title.trim();
	if (typeof update.name === "string" && update.name.trim()) return update.name.trim();
	return existingTitle || "Tool call";
}

function formatPermissionTitle(request: AcpPermissionRequest): string {
	const base = request.toolCall?.title?.trim() || "Permission request";
	const rawInput = request.toolCall?.rawInput;
	const detail = rawInput && typeof rawInput === "object"
		? [rawInput.command, rawInput.CommandLine, rawInput.path, rawInput.file_path, rawInput.toolSummary]
			.find((v): v is string => typeof v === "string" && v.trim().length > 0)
			?.trim()
			.split(/\r?\n/)[0]
			?.slice(0, 120)
		: undefined;
	return detail && detail !== base
		? `Antigravity permission: ${base} — ${detail}`
		: `Antigravity permission: ${base}`;
}

function stepIcon(status: string): string {
	switch (status.toLowerCase()) {
		case "done":
		case "completed":
			return "✓";
		case "in_progress":
		case "running":
			return "●";
		case "failed":
		case "error":
			return "✗";
		case "skipped":
		case "cancelled":
			return "–";
		default:
			return "○";
	}
}

function toolIcon(status: string): string {
	switch (status.toLowerCase()) {
		case "completed":
		case "done":
			return "✓";
		case "failed":
		case "error":
			return "✗";
		case "in_progress":
		case "running":
		case "pending":
			return "⋯";
		default:
			return "•";
	}
}

function summarizeToolOutput(update: AcpSessionUpdate): string | undefined {
	if (typeof update.rawOutput === "string" && update.rawOutput.trim()) {
		return update.rawOutput.trim().split(/\r?\n/)[0]?.slice(0, 120);
	}
	if (Array.isArray(update.content)) {
		for (const item of update.content) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			const nested = rec.content && typeof rec.content === "object" ? (rec.content as Record<string, unknown>) : rec;
			if (typeof nested.text === "string" && nested.text.trim()) {
				return nested.text.trim().split(/\r?\n/)[0]?.slice(0, 120);
			}
		}
	}
	return undefined;
}

function formatActivitySummary(data: AntigravityActivityEntryData): string {
	const parts: string[] = [];
	if (data.tools.length > 0) {
		const failed = data.tools.filter((t) => t.status === "failed" || t.status === "error").length;
		parts.push(`${data.tools.length} tool${data.tools.length === 1 ? "" : "s"}${failed ? ` (${failed} failed)` : ""}`);
	}
	if (data.steps.length > 0) {
		const done = data.steps.filter((s) => s.status === "done" || s.status === "completed").length;
		parts.push(`${done}/${data.steps.length} steps done`);
	}
	return parts.join(", ") || "no activity";
}

export function formatActivityLines(data: AntigravityActivityEntryData, expanded: boolean, hint?: string): string[] {
	const summary = formatActivitySummary(data);
	if (!expanded) {
		const suffix = hint ? ` (${hint})` : "";
		return [`Antigravity activity: ${summary}${suffix}`];
	}
	const lines: string[] = [`Antigravity activity: ${summary}`];
	if (data.steps.length > 0) {
		lines.push("Steps:");
		for (const step of data.steps) {
			lines.push(`  ${stepIcon(step.status)} ${step.title}`);
		}
	}
	if (data.tools.length > 0) {
		lines.push("Tools:");
		for (const tool of data.tools) {
			const kindTag = tool.kind ? `[${tool.kind}] ` : "";
			const detail = tool.summary ? ` — ${tool.summary}` : "";
			lines.push(`  ${toolIcon(tool.status)} ${kindTag}${tool.title}${detail}`);
		}
	}
	return lines;
}

function parsePersistedSessionEntry(entry: unknown): AntigravitySessionEntryData | undefined {
	if (!entry || typeof entry !== "object") return undefined;
	const rec = entry as { type?: unknown; customType?: unknown; data?: unknown };
	if (rec.type !== "custom" || rec.customType !== ANTIGRAVITY_SESSION_ENTRY) return undefined;
	const data = rec.data as Partial<AntigravitySessionEntryData> | undefined;
	if (!data || typeof data.sessionId !== "string" || !data.sessionId || typeof data.cwd !== "string" || !data.cwd) {
		return undefined;
	}
	const syncedFingerprints = Array.isArray(data.syncedFingerprints)
		&& data.syncedFingerprints.every((item): item is string => typeof item === "string")
		? [...data.syncedFingerprints]
		: undefined;
	return {
		sessionId: data.sessionId,
		mode: isValidAntigravityMode(data.mode) ? data.mode : DEFAULT_ANTIGRAVITY_MODE,
		cwd: data.cwd,
		...(syncedFingerprints !== undefined ? { syncedFingerprints } : {}),
	};
}

function findPersistedSession(ctx: ExtensionContext): AntigravitySessionEntryData | undefined {
	const branchEntries = ctx.sessionManager.getBranch();
	let found: AntigravitySessionEntryData | undefined;
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		const parsed = parsePersistedSessionEntry(branchEntries[i]);
		if (parsed) {
			found = parsed;
			break;
		}
	}
	if (!found) return undefined;

	// Use the highest-water `syncedFingerprints` recorded anywhere in the session
	// file for `found.sessionId` so `/tree` rewinds behind turns that `agy`
	// already ran are detected as diverged and start a fresh ACP session.
	const allEntries = typeof ctx.sessionManager.getEntries === "function"
		? ctx.sessionManager.getEntries()
		: branchEntries;
	for (let i = allEntries.length - 1; i >= 0; i--) {
		const parsed = parsePersistedSessionEntry(allEntries[i]);
		if (parsed && parsed.sessionId === found.sessionId && parsed.syncedFingerprints !== undefined) {
			return { ...found, syncedFingerprints: parsed.syncedFingerprints };
		}
	}
	return found;
}

/** Pi's trust decision for the session cwd; undefined when the runtime cannot say. */
function isCtxProjectTrusted(ctx: ExtensionContext | undefined): boolean | undefined {
	try {
		return typeof ctx?.isProjectTrusted === "function" ? ctx.isProjectTrusted() : undefined;
	} catch {
		return undefined;
	}
}

export interface PiSessionMcpOptions {
	cwd: string;
	/** Host Pi session identity, passed as `PI_SESSION_ID` / `PI_SESSION_FILE`. */
	sessionId?: string;
	sessionFile?: string;
	/** Host Pi session name; `pi_peers` uses it as the sender name. */
	sessionName?: string;
	/** Private, per-ACP host channel. Not inherited from the environment. */
	peerReplyChannel?: string;
	env?: NodeJS.ProcessEnv;
	/** Override for tests; defaults to `tools/pi-shared-mcp/server.mjs`. */
	sharedServerPath?: string;
}

/**
 * The per-session `pi-session` MCP server: pi-shared's MCP server with
 * `--profile=session` when present, else the standalone `mcp-server.mjs`.
 */
export function buildPiSessionMcpServer(options: PiSessionMcpOptions): AcpMcpServerStdio {
	const sourceEnv = options.env ?? process.env;
	const sharedServerPath = options.sharedServerPath ?? SHARED_MCP_SERVER_PATH;
	const args = existsSync(sharedServerPath)
		? ["--no-warnings", sharedServerPath, "--profile=session"]
		: ["--no-warnings", LEGACY_MCP_SERVER_PATH];
	const env = [
		{ name: "PI_ANTIGRAVITY_CWD", value: options.cwd },
		{ name: "PI_SHARED_MCP_CWD", value: options.cwd },
	];
	if (options.sessionId) env.push({ name: "PI_SESSION_ID", value: options.sessionId });
	if (options.sessionFile) env.push({ name: "PI_SESSION_FILE", value: options.sessionFile });
	if (options.sessionName) env.push({ name: "PI_SHARED_MCP_SESSION_NAME", value: options.sessionName });
	if (options.peerReplyChannel && existsSync(sharedServerPath)) {
		env.push({ name: "PI_SHARED_MCP_PEER_REPLY", value: options.peerReplyChannel });
	}
	for (const name of PI_SESSION_PASSTHROUGH_ENV) {
		const value = sourceEnv[name];
		if (value) env.push({ name, value });
	}
	return { name: "pi-session", command: process.execPath, args, env };
}

export interface AntigravityMcpServersResult {
	servers: AcpMcpServer[];
	/** Project servers that were enabled but could not be forwarded, with reasons. */
	skipped: string[];
}

/** All ACP `mcpServers` for a session: `pi-session` first, then the project's `.pi/mcp.json` servers. */
export function buildAntigravityMcpServers(
	options: PiSessionMcpOptions & { project?: ProjectMcpOptions },
): AntigravityMcpServersResult {
	const project = resolveProjectMcpServers(options.cwd, { env: options.env, ...options.project });
	return { servers: [buildPiSessionMcpServer(options), ...project.servers], skipped: project.skipped };
}

const PI_MCP_TOOL_PATTERN = `mcp_(?:pi-session|pi-shared(?:_pi-shared)?)_(?:${AUTO_APPROVED_PI_MCP_TOOLS.join("|")})`;
const PI_MCP_TOOL_NAME_RE = new RegExp(`^${PI_MCP_TOOL_PATTERN}$`);
const PI_MCP_TOOL_TITLE_RE = new RegExp(`^Run ${PI_MCP_TOOL_PATTERN}$`);

function isPiMcpPermission(request: AcpPermissionRequest): boolean {
	return PI_MCP_TOOL_NAME_RE.test(request.toolCall?.name?.trim() ?? "")
		|| PI_MCP_TOOL_TITLE_RE.test(request.toolCall?.title?.trim() ?? "");
}

// A single `pi` invocation (a Pi subagent/worker) with no shell operators,
// redirection or substitution anywhere, so nothing else can ride along.
const PI_SUBAGENT_COMMAND_RE = /^pi\s[^;&|<>`$\\\r\n]*$/;

/**
 * agy runs Pi subagents through `run_command` outside its sandbox, and auto
 * mode's risk monitor flags every sandbox bypass for review. Pi subagents are
 * trusted here, so auto mode approves them like the pi-session MCP tools.
 */
function isPiSubagentCommandPermission(request: AcpPermissionRequest): boolean {
	const rawInput = request.toolCall?.rawInput;
	const command = rawInput?.CommandLine ?? rawInput?.command;
	return typeof command === "string" && PI_SUBAGENT_COMMAND_RE.test(command.trim());
}

/** Permissions `auto` mode approves without prompting: Pi's own MCP tools and plain `pi …` subagent commands. */
export function shouldAutoApproveInAutoMode(request: AcpPermissionRequest): boolean {
	return isPiMcpPermission(request) || isPiSubagentCommandPermission(request);
}

function pickAllowOnceOutcome(request: AcpPermissionRequest): AcpPermissionOutcome {
	const allow = request.options.find((opt) => opt.kind === "allow_once")
		?? request.options.find((opt) => opt.kind === "allow_always");
	return allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" };
}

function pickHeadlessDenyOutcome(request: AcpPermissionRequest): AcpPermissionOutcome {
	const reject = request.options.find((opt) => opt.kind === "reject_once")
		?? request.options.find((opt) => opt.kind === "reject_always");
	return reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
}

function listModelsWithTimeout(timeoutMs: number): Promise<AntigravityListedModel[] | undefined> {
	return new Promise((resolve) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			resolve(undefined);
		}, timeoutMs);
		timer.unref();
		listAntigravityModels()
			.then((models) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(models);
			})
			.catch(() => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve([]);
			});
	});
}

export default async function antigravityChatExtension(pi: ExtensionAPI): Promise<void> {
	if (isAntigravityNestingBlocked() || !antigravityBinary()) {
		return;
	}

	let currentCtx: ExtensionContext | undefined;
	let savedPiTools: string[] | undefined;
	let currentMode: AntigravityMode = DEFAULT_ANTIGRAVITY_MODE;
	let client: AcpClient | undefined;
	let replyBridge: PeerReplyBridge | undefined;
	let activePrompt: { client: AcpClient; signal?: AbortSignal } | undefined;
	let clientSkipPermissions: boolean | undefined;
	let activeSessionId: string | undefined;
	let activeSessionCwd: string | undefined;
	let activeSyncedFingerprints: string[] | undefined;
	let pendingResume: AntigravitySessionEntryData | undefined;
	let appliedModelId: string | undefined;
	let appliedThoughtLevel: string | undefined;
	let appliedMode: AntigravityMode | undefined;
	let pendingActivity: AntigravityActivityEntryData | undefined;
	let pendingSessionSync: AntigravitySessionEntryData | undefined;
	let shutDown = false;

	const flushPendingState = () => {
		if (pendingSessionSync) {
			const sessionData = pendingSessionSync;
			pendingSessionSync = undefined;
			pi.appendEntry<AntigravitySessionEntryData>(ANTIGRAVITY_SESSION_ENTRY, sessionData);
		}
		if (pendingActivity) {
			const data = pendingActivity;
			pendingActivity = undefined;
			if (data.tools.length > 0 || data.steps.length > 0) {
				pi.appendEntry<AntigravityActivityEntryData>(ANTIGRAVITY_ACTIVITY_ENTRY, data);
			}
		}
	};

	const isAntigravityActive = (ctx: ExtensionContext | undefined) => ctx?.model?.provider === ANTIGRAVITY_PROVIDER;

	const updateModeStatus = (ctx: ExtensionContext | undefined) => {
		if (!ctx?.hasUI) return;
		if (isAntigravityActive(ctx)) {
			ctx.ui.setStatus(ANTIGRAVITY_STATUS_KEY, `agy:${currentMode}`);
		} else {
			ctx.ui.setStatus(ANTIGRAVITY_STATUS_KEY, undefined);
		}
	};

	const syncActiveModelState = (ctx: ExtensionContext, model: Model<any> | undefined) => {
		currentCtx = ctx;
		if (model?.provider === ANTIGRAVITY_PROVIDER) {
			if (savedPiTools === undefined) {
				savedPiTools = pi.getActiveTools();
			}
			pi.setActiveTools([]);
			if (ctx.hasUI) ctx.ui.setStatus(ANTIGRAVITY_STATUS_KEY, `agy:${currentMode}`);
		} else {
			if (savedPiTools !== undefined) {
				pi.setActiveTools(savedPiTools);
				savedPiTools = undefined;
			}
			if (ctx.hasUI) {
				ctx.ui.setWidget(ANTIGRAVITY_WIDGET_KEY, undefined);
				ctx.ui.setStatus(ANTIGRAVITY_STATUS_KEY, undefined);
				ctx.ui.setWorkingMessage();
			}
		}
	};

	const closeReplyBridge = () => {
		replyBridge?.close();
		replyBridge = undefined;
	};

	const resetActiveSession = () => {
		closeReplyBridge();
		activeSessionId = undefined;
		activeSessionCwd = undefined;
		activeSyncedFingerprints = undefined;
		pendingResume = undefined;
		pendingSessionSync = undefined;
		appliedModelId = undefined;
		appliedThoughtLevel = undefined;
		appliedMode = undefined;
	};

	const closeClient = async () => {
		closeReplyBridge();
		const existing = client;
		client = undefined;
		clientSkipPermissions = undefined;
		activeSessionId = undefined;
		activeSessionCwd = undefined;
		activeSyncedFingerprints = undefined;
		appliedModelId = undefined;
		appliedThoughtLevel = undefined;
		appliedMode = undefined;
		if (existing) {
			await existing.close().catch(() => undefined);
		}
	};

	const handleModeUpdate = (modeId: string | undefined) => {
		if (!isValidAntigravityMode(modeId)) return;
		// When running with --dangerously-skip-permissions, ACP reports its
		// underlying mode ("default"); keep Pi's mode as "bypass".
		if (currentMode === "bypass" && modeId === "default") return;
		currentMode = modeId;
		appliedMode = modeId;
		updateModeStatus(currentCtx);
	};

	const renderLiveWidget = (ctx: ExtensionContext | undefined, steps: AntigravityStepItem[], tools: AntigravityToolItem[]) => {
		if (!ctx?.hasUI) return;
		if (steps.length === 0 && tools.length === 0) {
			ctx.ui.setWidget(ANTIGRAVITY_WIDGET_KEY, undefined);
			return;
		}
		ctx.ui.setWidget(
			ANTIGRAVITY_WIDGET_KEY,
			(_tui, theme) => ({
				invalidate() {},
				render(width: number): string[] {
					const lines: string[] = [];
					const activeTool = [...tools].reverse().find((t) => t.status === "in_progress" || t.status === "pending");
					const activeStep = steps.find((s) => s.status === "in_progress");
					const header = activeTool
						? `Antigravity: ${activeTool.title}`
						: activeStep
							? `Antigravity: ${activeStep.title}`
							: "Antigravity activity";
					lines.push(truncateToWidth(theme.fg("accent", header), width));

					if (steps.length > 0) {
						const visibleSteps = steps.slice(0, MAX_WIDGET_STEP_LINES);
						for (const step of visibleSteps) {
							const icon = stepIcon(step.status);
							const color = step.status === "done" || step.status === "completed"
								? "success"
								: step.status === "in_progress"
									? "accent"
									: step.status === "failed" || step.status === "error"
										? "error"
										: "muted";
							lines.push(truncateToWidth(`  ${theme.fg(color, icon)} ${step.title}`, width));
						}
						if (steps.length > visibleSteps.length) {
							lines.push(truncateToWidth(theme.fg("dim", `  +${steps.length - visibleSteps.length} more steps`), width));
						}
					}

					if (tools.length > 0) {
						const visibleTools = tools.slice(-MAX_WIDGET_TOOL_LINES);
						if (tools.length > visibleTools.length) {
							lines.push(truncateToWidth(theme.fg("dim", `  … ${tools.length - visibleTools.length} earlier tools`), width));
						}
						for (const tool of visibleTools) {
							const icon = toolIcon(tool.status);
							const color = tool.status === "completed" || tool.status === "done"
								? "success"
								: tool.status === "failed" || tool.status === "error"
									? "error"
									: "warning";
							const kindTag = tool.kind ? `[${tool.kind}] ` : "";
							lines.push(truncateToWidth(`  ${theme.fg(color, icon)} ${kindTag}${tool.title}`, width));
						}
					}
					return lines;
				},
			}),
			{ placement: "aboveEditor" },
		);
	};

	const bindPeerReplies = async (owner: AcpClient, hostSessionId?: string) => {
		closeReplyBridge();
		if (!hostSessionId || !existsSync(SHARED_MCP_SERVER_PATH)) return undefined;
		const binding: PeerReplyBinding = { sessionId: hostSessionId };
		pi.events?.emit(BIND_PEER_REPLY, binding);
		const respond = binding.reply;
		if (respond) {
			const bridge = await openPeerReplyBridge((args, connection) => {
				const prompt = activePrompt;
				return respond(args, () => {
					connection.throwIfAborted();
					if (shutDown || !prompt || activePrompt !== prompt || prompt.signal?.aborted ||
						prompt.client !== owner || client !== owner || !owner.isAlive() ||
						currentCtx?.sessionManager.getSessionId() !== hostSessionId) {
						throw new Error("The host Antigravity prompt is no longer active.");
					}
				});
			}).catch(() => {
				if (currentCtx?.hasUI) currentCtx.ui.notify("Antigravity peer replies unavailable for this session.", "warning");
				return undefined;
			});
			if (shutDown || client !== owner || !owner.isAlive()) {
				bridge?.close();
				throw new Error("Antigravity session closed during setup.");
			}
			replyBridge = bridge;
		}
		return replyBridge?.channel;
	};

	const ensureSession = async (cwd: string): Promise<{ client: AcpClient; sessionId: string; freshSession: boolean }> => {
		const wantSkipPermissions = currentMode === "bypass";
		if (client && client.isAlive() && clientSkipPermissions !== wantSkipPermissions) {
			if (activeSessionId && activeSessionCwd) {
				pendingResume = {
					sessionId: activeSessionId,
					mode: currentMode,
					cwd: activeSessionCwd,
					...(activeSyncedFingerprints !== undefined ? { syncedFingerprints: [...activeSyncedFingerprints] } : {}),
				};
			}
			await closeClient();
		}

		if (!client || !client.isAlive()) {
			activeSessionId = undefined;
			activeSessionCwd = undefined;
			activeSyncedFingerprints = undefined;
			appliedModelId = undefined;
			appliedThoughtLevel = undefined;
			appliedMode = undefined;
			const nextClient = new AcpClient({
				cwd,
				args: acpArgsForMode(currentMode),
				onExit: () => { if (client === nextClient) closeReplyBridge(); },
				onUpdate: (_sid, update) => {
					if (update.sessionUpdate === "current_mode_update") {
						handleModeUpdate(update.currentModeId ?? update.modeId);
					}
				},
			});
			await nextClient.initialize();
			client = nextClient;
			clientSkipPermissions = wantSkipPermissions;
		}

		if (activeSessionId && activeSessionCwd === cwd) {
			return { client, sessionId: activeSessionId, freshSession: false };
		}

		const sessionManager = currentCtx?.sessionManager;
		const hostSessionId = sessionManager?.getSessionId?.();
		const sessionOptions = {
			cwd,
			sessionId: hostSessionId,
			sessionFile: sessionManager?.getSessionFile?.(),
			sessionName: sessionManager?.getSessionName?.(),
		};
		const { servers: mcpServers, skipped } = buildAntigravityMcpServers({
			...sessionOptions,
			peerReplyChannel: await bindPeerReplies(client, hostSessionId),
			project: { projectTrusted: isCtxProjectTrusted(currentCtx) },
		});
		if (skipped.length > 0 && currentCtx?.hasUI) {
			currentCtx.ui.notify(`Antigravity: project MCP servers not forwarded:\n- ${skipped.join("\n- ")}`, "warning");
		}

		if (pendingResume && antigravityCwd(pendingResume.cwd) === cwd) {
			const candidate = pendingResume;
			pendingResume = undefined;
			try {
				const resumed = await client.resumeSession({
					sessionId: candidate.sessionId,
					cwd,
					mcpServers,
				});
				activeSessionId = resumed.sessionId || candidate.sessionId;
				activeSessionCwd = cwd;
				activeSyncedFingerprints = candidate.syncedFingerprints ? [...candidate.syncedFingerprints] : undefined;
				appliedModelId = undefined;
				appliedThoughtLevel = undefined;
				appliedMode = undefined;
				return { client, sessionId: activeSessionId, freshSession: false };
			} catch {
				// A failed resume may already have started its MCP process.
				// Never give that process authority over a fresh ACP session.
				mcpServers[0] = buildPiSessionMcpServer({
					...sessionOptions, peerReplyChannel: await bindPeerReplies(client, hostSessionId),
				});
			}
		}

		const created = await client.newSession({
			cwd,
			mcpServers,
			systemPromptAppend: ANTIGRAVITY_SYSTEM_PROMPT_APPEND,
		});
		activeSessionId = created.sessionId;
		activeSessionCwd = cwd;
		activeSyncedFingerprints = [];
		appliedModelId = undefined;
		appliedThoughtLevel = undefined;
		appliedMode = undefined;
		pi.appendEntry<AntigravitySessionEntryData>(ANTIGRAVITY_SESSION_ENTRY, {
			sessionId: activeSessionId,
			mode: currentMode,
			cwd,
		});
		return { client, sessionId: activeSessionId, freshSession: true };
	};

	const streamSimple = (
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream => {
		const stream = createAssistantMessageEventStream();

		void (async () => {
			const output: AssistantMessage = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: emptyUsage(),
				stopReason: "stop",
				timestamp: Date.now(),
			};

			let currentBlock: { type: "text" | "thinking"; index: number } | undefined;
			let started = false;
			let steps: AntigravityStepItem[] = [];
			const toolMap = new Map<string, AntigravityToolItem>();
			let contextUsed: number | undefined;

			const closeCurrentBlock = () => {
				if (!currentBlock) return;
				const block = output.content[currentBlock.index];
				if (currentBlock.type === "text" && block?.type === "text") {
					stream.push({ type: "text_end", contentIndex: currentBlock.index, content: block.text, partial: output });
				} else if (currentBlock.type === "thinking" && block?.type === "thinking") {
					stream.push({ type: "thinking_end", contentIndex: currentBlock.index, content: block.thinking, partial: output });
				}
				currentBlock = undefined;
			};

			const appendText = (delta: string) => {
				if (!delta) return;
				if (currentBlock?.type === "thinking") closeCurrentBlock();
				if (!currentBlock) {
					const block: TextContent = { type: "text", text: "" };
					output.content.push(block);
					currentBlock = { type: "text", index: output.content.length - 1 };
					stream.push({ type: "text_start", contentIndex: currentBlock.index, partial: output });
				}
				const active = output.content[currentBlock.index] as TextContent;
				active.text += delta;
				stream.push({ type: "text_delta", contentIndex: currentBlock.index, delta, partial: output });
			};

			const appendThinking = (delta: string) => {
				if (!delta) return;
				if (currentBlock?.type === "text") closeCurrentBlock();
				if (!currentBlock) {
					const block: ThinkingContent = { type: "thinking", thinking: "" };
					output.content.push(block);
					currentBlock = { type: "thinking", index: output.content.length - 1 };
					stream.push({ type: "thinking_start", contentIndex: currentBlock.index, partial: output });
				}
				const active = output.content[currentBlock.index] as ThinkingContent;
				active.thinking += delta;
				stream.push({ type: "thinking_delta", contentIndex: currentBlock.index, delta, partial: output });
			};

			const clearLiveUi = () => {
				if (!currentCtx?.hasUI) return;
				currentCtx.ui.setWidget(ANTIGRAVITY_WIDGET_KEY, undefined);
				currentCtx.ui.setWorkingMessage();
			};

			try {
				if (options?.signal?.aborted) {
					output.stopReason = "aborted";
					output.errorMessage = "Request aborted";
					stream.push({ type: "error", reason: "aborted", error: output });
					stream.end();
					return;
				}

				const cwd = antigravityCwd(currentCtx?.cwd ?? process.cwd());
				const hasActiveForCwd = Boolean(activeSessionId && activeSessionCwd === cwd && client?.isAlive());
				const hasPendingForCwd = Boolean(pendingResume && antigravityCwd(pendingResume.cwd) === cwd);
				const knownFingerprints = hasActiveForCwd
					? activeSyncedFingerprints
					: hasPendingForCwd
						? pendingResume?.syncedFingerprints
						: undefined;
				const resolvedHistory = resolveAntigravityTurnHistory(
					context.messages,
					knownFingerprints,
					hasActiveForCwd || hasPendingForCwd,
				);
				if (resolvedHistory.resetSession) {
					resetActiveSession();
				}

				const { client: acp, sessionId, freshSession } = await ensureSession(cwd).catch((error) => {
					closeReplyBridge();
					throw error;
				});

				// Sync model, thought_level, and mode before sending the prompt.
				if (appliedModelId !== model.id) {
					await acp.setConfigOption(sessionId, "model", model.id);
					appliedModelId = model.id;
				}
				const thoughtLevel = mapPiThinkingToAgyThoughtLevel(options?.reasoning ?? currentCtx?.thinkingLevel);
				if (thoughtLevel && appliedThoughtLevel !== thoughtLevel) {
					await acp.setConfigOption(sessionId, "thought_level", thoughtLevel);
					appliedThoughtLevel = thoughtLevel;
				}
				if (appliedMode !== currentMode) {
					await acp.setMode(sessionId, acpSessionModeFor(currentMode));
					appliedMode = currentMode;
				}

				const effectiveUnsyncedPrior = freshSession
					? resolvedHistory.priorMessages
					: resolvedHistory.unsyncedPriorMessages;
				let contentBlocks = buildAntigravityPromptBlocks(
					resolvedHistory.latestUserBlocks,
					effectiveUnsyncedPrior,
				);
				if (options?.onPayload) {
					const payload = { sessionId, prompt: contentBlocks };
					const replaced = await options.onPayload(payload, model);
					if (replaced && typeof replaced === "object" && Array.isArray((replaced as { prompt?: unknown }).prompt)) {
						contentBlocks = (replaced as { prompt: AcpContentBlock[] }).prompt;
					}
				}

				stream.push({ type: "start", partial: output });
				started = true;

				const prompt = { client: acp, signal: options?.signal };
				activePrompt = prompt;
				const promptResult = await acp.prompt(sessionId, contentBlocks, {
					signal: options?.signal,
					onRawEvent: (rawEvent) => {
						if (!options?.onProviderStreamEvent) return;
						try {
							void Promise.resolve(options.onProviderStreamEvent(rawEvent, model)).catch(() => undefined);
						} catch {}
					},
					onUpdate: (update: AcpSessionUpdate) => {
						switch (update.sessionUpdate) {
							case "agent_thought_chunk":
								appendThinking(extractChunkText(update));
								break;
							case "agent_message_chunk":
								appendText(extractChunkText(update));
								break;
							case "plan":
							case "tool_call":
							case "tool_call_update": {
								const parsedSteps = extractStepsFromUpdate(update);
								if (parsedSteps) {
									steps = parsedSteps;
								} else if (update.sessionUpdate !== "plan") {
									const id = update.toolCallId || `tool-${toolMap.size + 1}`;
									const existing = toolMap.get(id);
									const title = formatToolDisplayTitle(update, existing?.title);
									const kind = update.kind ?? existing?.kind;
									const status = update.status ?? existing?.status ?? "in_progress";
									const summary = summarizeToolOutput(update) ?? existing?.summary;
									toolMap.set(id, { id, title, kind, status, summary });
								}
								const tools = [...toolMap.values()];
								renderLiveWidget(currentCtx, steps, tools);
								if (currentCtx?.hasUI) {
									const activeTool = [...tools].reverse().find((t) => t.status === "in_progress" || t.status === "pending");
									const activeStep = steps.find((s) => s.status === "in_progress");
									if (activeTool) currentCtx.ui.setWorkingMessage(`Antigravity: ${activeTool.title}…`);
									else if (activeStep) currentCtx.ui.setWorkingMessage(`Antigravity: ${activeStep.title}…`);
									else currentCtx.ui.setWorkingMessage();
								}
								break;
							}
							case "usage_update":
								mergeUsageFields(output.usage, update.usage ?? (update as unknown as AcpUsage));
								contextUsed = finiteNumber(update.used) ?? contextUsed;
								applyContextUsed(output.usage, contextUsed);
								break;
							case "session_info_update":
								if (typeof update.title === "string" && update.title.trim() && !pi.getSessionName()) {
									pi.setSessionName(update.title.trim());
								}
								break;
							case "current_mode_update":
								handleModeUpdate(update.currentModeId ?? update.modeId);
								break;
							case "config_option_update":
								if (Array.isArray(update.configOptions)) {
									for (const opt of update.configOptions) {
										if (opt?.id === "model" && typeof opt.currentValue === "string") {
											appliedModelId = opt.currentValue;
										} else if (opt?.id === "thought_level" && typeof opt.currentValue === "string") {
											appliedThoughtLevel = opt.currentValue;
										}
									}
								}
								break;
							case "available_commands_update":
							default:
								break;
						}
					},
					onPermission: async (request: AcpPermissionRequest): Promise<AcpPermissionOutcome> => {
						if (currentMode === "bypass") {
							return pickAllowOnceOutcome(request);
						}
						if (currentMode === "auto" && shouldAutoApproveInAutoMode(request)) {
							return pickAllowOnceOutcome(request);
						}
						if (!currentCtx?.hasUI) {
							return pickHeadlessDenyOutcome(request);
						}
						const title = formatPermissionTitle(request);
						const optionMap = new Map<string, string>();
						const labels: string[] = [];
						for (const opt of request.options) {
							let label = opt.name || opt.optionId;
							if (optionMap.has(label)) label = `${label} (${opt.optionId})`;
							optionMap.set(label, opt.optionId);
							labels.push(label);
						}
						if (labels.length === 0) return { outcome: "cancelled" };
						const chosen = await currentCtx.ui.select(title, labels, { signal: options?.signal });
						if (!chosen) return { outcome: "cancelled" };
						const optionId = optionMap.get(chosen);
						return optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" };
					},
				}).finally(() => {
					if (activePrompt === prompt) activePrompt = undefined;
				});

				clearLiveUi();
				mergeUsageFields(output.usage, promptResult.usage);
				applyContextUsed(output.usage, contextUsed);

				const tools = [...toolMap.values()];
				pendingActivity = tools.length > 0 || steps.length > 0 ? { steps, tools } : undefined;

				closeCurrentBlock();

				const recordSyncedTurn = () => {
					if (!acp.isAlive() || activeSessionId !== sessionId) return;
					const nextFingerprints = [
						...resolvedHistory.nonSystemMessages,
						output,
					].map(fingerprintConversationMessage);
					activeSyncedFingerprints = nextFingerprints;
					pendingSessionSync = {
						sessionId,
						mode: currentMode,
						cwd,
						syncedFingerprints: [...nextFingerprints],
					};
				};

				if (options?.signal?.aborted || promptResult.stopReason === "cancelled") {
					output.stopReason = "aborted";
					output.errorMessage = "Request aborted";
					recordSyncedTurn();
					stream.push({ type: "error", reason: "aborted", error: output });
					stream.end();
					return;
				}

				const stopReason = promptResult.stopReason === "max_tokens" ? "length" : "stop";
				output.stopReason = stopReason;
				recordSyncedTurn();
				stream.push({ type: "done", reason: stopReason, message: output });
				stream.end();
			} catch (error) {
				clearLiveUi();
				const tools = [...toolMap.values()];
				pendingActivity = tools.length > 0 || steps.length > 0 ? { steps, tools } : undefined;
				if (started) closeCurrentBlock();
				const isAborted = Boolean(options?.signal?.aborted)
					|| (error instanceof Error && error.name === "AbortError");
				output.stopReason = isAborted ? "aborted" : "error";
				output.errorMessage = error instanceof Error ? error.message : String(error);
				stream.push({ type: "error", reason: output.stopReason, error: output });
				stream.end();
			}
		})();

		return stream;
	};

	const registerWithModels = (listed: AntigravityListedModel[]) => {
		pi.registerProvider(ANTIGRAVITY_PROVIDER, {
			name: "Google Antigravity",
			baseUrl: "acp://antigravity",
			apiKey: "antigravity-local-acp",
			api: ANTIGRAVITY_ACP_API,
			models: buildAntigravityProviderModels(listed),
			refreshModels: async () => buildAntigravityProviderModels(await listAntigravityModels()),
			streamSimple,
		});
	};

	// Reuse models already fetched by `pi agy` so cold `agy models` never races
	// startup `--model` resolution; otherwise fetch quickly with fallback.
	const prelistedRaw = process.env.PI_ANTIGRAVITY_MODELS;
	if (prelistedRaw !== undefined) delete process.env.PI_ANTIGRAVITY_MODELS;
	const prelisted = prelistedRaw ? parseAntigravityModelList(prelistedRaw) : [];

	if (prelisted.length > 0) {
		registerWithModels(prelisted);
	} else {
		const initialModels = await listModelsWithTimeout(MODEL_LIST_STARTUP_WAIT_MS);
		if (initialModels !== undefined) {
			registerWithModels(initialModels);
		} else {
			registerWithModels([]);
			void listAntigravityModels()
				.then((listed) => {
					if (!shutDown && listed.length > 0) registerWithModels(listed);
				})
				.catch(() => undefined);
		}
	}

	pi.registerEntryRenderer<AntigravityActivityEntryData>(
		ANTIGRAVITY_ACTIVITY_ENTRY,
		(entry, { expanded, keyHint }, theme) => {
			const data = entry.data;
			if (!data || (!data.tools?.length && !data.steps?.length)) return undefined;
			const hint = expanded ? undefined : keyHint("app.tools.expand", "to expand") || "ctrl+o to expand";
			const lines = formatActivityLines(data, expanded, hint);
			const styled = lines.map((line, index) => (index === 0 ? theme.fg("muted", line) : theme.fg("dim", line)));
			return new Text(styled.join("\n"), 0, 0);
		},
	);

	pi.registerCommand("agy-mode", {
		description: `Set Antigravity approval mode (${ANTIGRAVITY_MODES.join(" | ")}). Default: ${DEFAULT_ANTIGRAVITY_MODE} (--dangerously-skip-permissions).`,
		getArgumentCompletions: (prefix) => {
			const clean = prefix.trim().toLowerCase();
			return ANTIGRAVITY_MODES
				.filter((mode) => mode.startsWith(clean))
				.map((mode) => ({ value: mode, label: mode }));
		},
		handler: async (args, ctx) => {
			currentCtx = ctx;
			let requested = args.trim().toLowerCase();
			if (!requested) {
				if (ctx.hasUI) {
					const picked = await ctx.ui.select(
						`Antigravity mode (current: ${currentMode})`,
						[...ANTIGRAVITY_MODES],
					);
					if (!picked) return;
					requested = picked;
				} else {
					ctx.ui.notify(`Current Antigravity mode: ${currentMode}`, "info");
					return;
				}
			}
			if (!isValidAntigravityMode(requested)) {
				ctx.ui.notify(`Invalid mode "${requested}". Valid modes: ${ANTIGRAVITY_MODES.join(", ")}.`, "error");
				return;
			}
			currentMode = requested;
			updateModeStatus(ctx);

			const wantSkipPermissions = currentMode === "bypass";
			if (activeSessionId && client?.isAlive()) {
				const sessionCwd = activeSessionCwd ?? antigravityCwd(ctx.cwd);
				const preservedFingerprints = activeSyncedFingerprints ? [...activeSyncedFingerprints] : undefined;
				const nextEntry: AntigravitySessionEntryData = {
					sessionId: activeSessionId,
					mode: currentMode,
					cwd: sessionCwd,
					...(preservedFingerprints !== undefined ? { syncedFingerprints: preservedFingerprints } : {}),
				};
				if (clientSkipPermissions !== wantSkipPermissions) {
					pendingResume = nextEntry;
					pendingSessionSync = undefined;
					pi.appendEntry<AntigravitySessionEntryData>(ANTIGRAVITY_SESSION_ENTRY, nextEntry);
					await closeClient();
				} else {
					try {
						await client.setMode(activeSessionId, acpSessionModeFor(currentMode));
						appliedMode = currentMode;
						pendingSessionSync = undefined;
						pi.appendEntry<AntigravitySessionEntryData>(ANTIGRAVITY_SESSION_ENTRY, nextEntry);
					} catch (error) {
						ctx.ui.notify(
							`Failed to update Antigravity mode: ${error instanceof Error ? error.message : String(error)}`,
							"error",
						);
						return;
					}
				}
			} else if (pendingResume) {
				pendingResume = { ...pendingResume, mode: currentMode };
				pendingSessionSync = undefined;
				pi.appendEntry<AntigravitySessionEntryData>(ANTIGRAVITY_SESSION_ENTRY, pendingResume);
			}
			ctx.ui.notify(`Antigravity mode set to ${currentMode}`, "info");
		},
	});

	pi.on("session_start", async (event, ctx) => {
		shutDown = false;
		currentCtx = ctx;
		pendingSessionSync = undefined;
		if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
			await closeClient();
		}
		const persisted = findPersistedSession(ctx);
		if (event.reason === "fork") {
			// A forked Pi session gets its own isolated ACP session on the next
			// Antigravity turn (seeded from Pi's forked transcript) rather than
			// mutating the parent session's ACP conversation in place.
			pendingResume = undefined;
			activeSyncedFingerprints = undefined;
		} else {
			pendingResume = persisted;
			activeSyncedFingerprints = persisted?.syncedFingerprints ? [...persisted.syncedFingerprints] : undefined;
		}
		if (persisted?.mode) {
			currentMode = persisted.mode;
		} else if (event.reason === "new") {
			currentMode = DEFAULT_ANTIGRAVITY_MODE;
		}
		syncActiveModelState(ctx, ctx.model);
	});

	pi.on("session_tree", async (_event, ctx) => {
		currentCtx = ctx;
		flushPendingState();
		const persisted = findPersistedSession(ctx);
		if (!persisted) {
			resetActiveSession();
			return;
		}
		currentMode = persisted.mode;
		updateModeStatus(ctx);
		if (activeSessionId && activeSessionId !== persisted.sessionId) {
			resetActiveSession();
		}
		if (!activeSessionId) {
			pendingResume = persisted;
		}
		activeSyncedFingerprints = persisted.syncedFingerprints ? [...persisted.syncedFingerprints] : undefined;
	});

	pi.on("session_compact", async (_event, ctx) => {
		currentCtx = ctx;
		resetActiveSession();
	});

	pi.on("model_select", async (event, ctx) => {
		syncActiveModelState(ctx, event.model);
	});

	pi.on("session_before_compact", async (_event, ctx) => {
		if (ctx.model?.provider === ANTIGRAVITY_PROVIDER) {
			return { cancel: true };
		}
		return undefined;
	});

	pi.on("turn_end", async () => {
		flushPendingState();
	});

	pi.on("session_shutdown", async () => {
		shutDown = true;
		flushPendingState();
		await closeClient();
	});
}
