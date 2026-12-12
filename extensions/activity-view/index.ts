import type {
	ExtensionAPI,
	ExtensionContext,
	Theme,
	ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Box, type Component, Text, truncateToWidth } from "@earendil-works/pi-tui";
import {
	type ActivityLabelStyle,
	type ActivityToolKind,
	classifyToolKind,
	collapseLine,
	extractThinkingHeadline,
	firstMeaningfulLine,
	formatCodemodeCallTitle,
	formatDurationCompact,
	formatElapsedCompact,
	formatToolTitle,
	shortModelLabel,
	summarizeCodemodeScript,
} from "../_shared/activity-format.ts";
import {
	type ActivityBackgroundSubagentJob,
	type ActivitySubagentChild,
	type ActivitySubagentStatus,
	getBackgroundSubagentJobs,
	subscribeBackgroundSubagentJobs,
} from "../_shared/activity-state.ts";
import { ANTIGRAVITY_PROVIDER } from "../_shared/antigravity.ts";

export {
	classifyToolKind,
	formatCodemodeCallTitle,
	formatDurationCompact,
	formatToolTitle,
	summarizeCodemodeScript,
	type ActivityLabelStyle,
	type ActivityToolKind,
};

export const ACTIVITY_WIDGET_KEY = "activity-view";
export const ACTIVITY_ENTRY_TYPE = "compact-activity";
export const MAX_WIDGET_TOOL_LINES = 6;
export const MAX_WIDGET_SUBAGENT_LINES = 6;
export const MAX_WIDGET_CODEMODE_LINES = 6;

const MAX_WORKING_MESSAGE_CHARS = 72;
const MAX_FAILED_PREVIEW_LINES = 2;
const MAX_TRACKED_INVALIDATORS = 500;
const FALLBACK_PREVIEW_LINES = 10;
const SUBAGENT_TICK_MS = 1_000;

const PASSTHROUGH_TOOLS = new Set(["ask_user"]);

export type ActivityViewMode = "compact" | "verbose";
export type ThinkingViewMode = "compact" | "full";
export type ActivityToolStatus = "in_progress" | "completed" | "error";
export type ActivityCodemodeCallStatus = "running" | "ok" | "error" | "cancelled";

export interface ActivityTitlePair {
	raw: string;
	human: string;
}

export interface PendingNestedCallStart {
	id: string;
	title: string;
	rawTitle?: string;
	humanTitle?: string;
}

export interface ActivityCodemodeCall {
	id: string;
	name: string;
	kind: ActivityToolKind;
	title: string;
	rawTitle?: string;
	humanTitle?: string;
	status: ActivityCodemodeCallStatus;
	startedAt?: number;
	durationMs?: number;
	error?: string;
	cost?: number;
}

export interface ActivityToolItem {
	id: string;
	name: string;
	kind: ActivityToolKind;
	title: string;
	baseTitle?: string;
	rawTitle?: string;
	humanTitle?: string;
	status: ActivityToolStatus;
	startedAt?: number;
	completedAt?: number;
	durationMs?: number;
	subagents?: ActivitySubagentChild[];
	codemodeCalls?: ActivityCodemodeCall[];
}

export interface CompactActivityEntryData {
	tools: ActivityToolItem[];
	/** Optional legacy field from historical session transcripts. */
	steps?: Array<{ title: string; status: string }>;
}

export interface ActivityWidgetState {
	running: boolean;
	tools: ActivityToolItem[];
	backgroundJobs?: ActivityBackgroundSubagentJob[];
	liveThinking?: string;
	waitingForModelSince?: number;
	modelLabel?: string;
	labelStyle?: ActivityLabelStyle;
}

const EMPTY_COMPONENT: Component = {
	invalidate() {},
	render(): string[] {
		return [];
	},
};

export function parseInitialActivityMode(env: NodeJS.ProcessEnv = process.env): ActivityViewMode {
	const raw = env.PI_ACTIVITY_VIEW?.trim().toLowerCase();
	if (raw === "verbose" || raw === "off" || raw === "0" || raw === "false") {
		return "verbose";
	}
	return "compact";
}

export function parseInitialLabelStyle(env: NodeJS.ProcessEnv = process.env): ActivityLabelStyle {
	const raw = env.PI_ACTIVITY_LABELS?.trim().toLowerCase();
	if (raw === "raw") {
		return "raw";
	}
	return "human";
}

export function parseInitialThinkingMode(env: NodeJS.ProcessEnv = process.env): ThinkingViewMode {
	const raw = env.PI_THINKING_VIEW?.trim().toLowerCase();
	if (raw === "compact" || raw === "on" || raw === "1" || raw === "true" || raw === "headline" || raw === "headlines") {
		return "compact";
	}
	return "full";
}

function isSubagentProcess(env: NodeJS.ProcessEnv = process.env): boolean {
	return Number(env.PI_SUBAGENT_DEPTH ?? 0) > 0;
}

function isTerminalSubagentStatus(status: ActivitySubagentStatus): boolean {
	return status === "completed" || status === "failed" || status === "canceled";
}

function normalizeSubagentStatus(raw: Record<string, unknown>): ActivitySubagentStatus {
	const status = raw.status;
	if (
		status === "queued" ||
		status === "starting" ||
		status === "running" ||
		status === "awaiting_answer" ||
		status === "completed" ||
		status === "failed" ||
		status === "canceled"
	) {
		return status;
	}
	if (raw.exitCode === -1) return "queued";
	if (raw.stopReason === "aborted") return "canceled";
	if (typeof raw.exitCode === "number" && raw.exitCode !== 0) return "failed";
	if (raw.stopReason === "error") return "failed";
	return "completed";
}

export function extractSubagentChildren(details: unknown): ActivitySubagentChild[] | undefined {
	if (!details || typeof details !== "object") return undefined;
	const results = (details as { results?: unknown }).results;
	if (!Array.isArray(results) || results.length === 0) return undefined;

	const children: ActivitySubagentChild[] = [];
	for (const entry of results) {
		if (!entry || typeof entry !== "object") continue;
		const item = entry as Record<string, unknown>;
		if (typeof item.agent !== "string" || !item.agent.trim()) continue;
		const usage = item.usage && typeof item.usage === "object"
			? (item.usage as Record<string, unknown>)
			: undefined;
		children.push({
			agent: item.agent.trim(),
			status: normalizeSubagentStatus(item),
			model: typeof item.model === "string" && item.model.trim() ? item.model.trim() : undefined,
			task: typeof item.task === "string" && item.task.trim() ? item.task.trim() : undefined,
			step: typeof item.step === "number" && Number.isFinite(item.step) ? item.step : undefined,
			activeTool: typeof item.activeTool === "string" && item.activeTool.trim() ? item.activeTool.trim() : undefined,
			activeToolKind: typeof item.activeToolKind === "string"
				? (item.activeToolKind as ActivityToolKind)
				: undefined,
			activeToolTitle: typeof item.activeToolTitle === "string" && item.activeToolTitle.trim()
				? item.activeToolTitle.trim()
				: undefined,
			thinkingSummary: typeof item.thinkingSummary === "string" && item.thinkingSummary.trim()
				? item.thinkingSummary.trim()
				: undefined,
			lastEvent: typeof item.lastEvent === "string" && item.lastEvent.trim() ? item.lastEvent.trim() : undefined,
			turns: typeof usage?.turns === "number" && Number.isFinite(usage.turns) ? usage.turns : undefined,
			toolCount: typeof item.toolCount === "number" && Number.isFinite(item.toolCount) ? item.toolCount : undefined,
			startedAt: typeof item.startedAt === "string" ? item.startedAt : undefined,
			completedAt: typeof item.completedAt === "string" ? item.completedAt : undefined,
		});
	}
	return children.length > 0 ? children : undefined;
}

export function formatSubagentToolTitle(
	toolName: string,
	fallbackTitle: string,
	children: ActivitySubagentChild[],
): string {
	if (children.length === 0) return fallbackTitle;
	const name = toolName.trim().toLowerCase();
	const done = children.filter((child) => isTerminalSubagentStatus(child.status)).length;
	const failed = children.filter((child) => child.status === "failed" || child.status === "canceled").length;
	const failedSuffix = failed > 0 ? `, ${failed} failed` : "";

	if (name === "subagent_parallel") {
		return `subagent_parallel (${done}/${children.length} done${failedSuffix})`;
	}
	if (name === "subagent_chain") {
		const activeIdx = children.findIndex((child) => !isTerminalSubagentStatus(child.status));
		const currentStep = activeIdx >= 0 ? activeIdx + 1 : children.length;
		return `subagent_chain (step ${currentStep}/${children.length}${failedSuffix})`;
	}
	return fallbackTitle;
}

function normalizeCodemodeCallStatus(raw: unknown): ActivityCodemodeCallStatus {
	if (raw === "running" || raw === "ok" || raw === "error" || raw === "cancelled") {
		return raw;
	}
	return "ok";
}

function isPlaceholderCodemodeId(id: string): boolean {
	return !id || id.endsWith("/?");
}

function resolveTitlePair(entry: string | ActivityTitlePair | undefined): { raw?: string; human?: string } {
	if (typeof entry === "string") {
		return { raw: entry, human: entry };
	}
	if (entry) {
		return { raw: entry.raw, human: entry.human };
	}
	return {};
}

export function extractCodemodeCalls(
	details: unknown,
	options?: {
		cwd?: string;
		previous?: ActivityCodemodeCall[];
		nestedTitles?: ReadonlyMap<string, string | ActivityTitlePair>;
		pendingStarts?: Map<string, PendingNestedCallStart[]>;
		labelStyle?: ActivityLabelStyle;
		nowMs?: number;
	},
): ActivityCodemodeCall[] | undefined {
	if (!details || typeof details !== "object") return undefined;
	const rawCalls = (details as { calls?: unknown }).calls;
	if (!Array.isArray(rawCalls) || rawCalls.length === 0) return undefined;

	const nowMs = options?.nowMs ?? Date.now();
	const labelStyle: ActivityLabelStyle = options?.labelStyle ?? "raw";
	const previous = options?.previous ?? [];
	const prevById = new Map<string, ActivityCodemodeCall>();
	for (const prev of previous) {
		if (!isPlaceholderCodemodeId(prev.id)) {
			prevById.set(prev.id, prev);
		}
	}

	const concreteRawIds = new Set<string>();
	for (const entry of rawCalls) {
		if (!entry || typeof entry !== "object") continue;
		const id = (entry as { id?: unknown }).id;
		if (typeof id === "string" && !isPlaceholderCodemodeId(id)) {
			concreteRawIds.add(id);
		}
	}

	if (options?.pendingStarts && (concreteRawIds.size > 0 || prevById.size > 0)) {
		for (const [toolName, queue] of options.pendingStarts.entries()) {
			const remaining = queue.filter((entry) => !concreteRawIds.has(entry.id) && !prevById.has(entry.id));
			if (remaining.length === 0) {
				options.pendingStarts.delete(toolName);
			} else if (remaining.length !== queue.length) {
				options.pendingStarts.set(toolName, remaining);
			}
		}
	}

	const usedPrev = new Set<ActivityCodemodeCall>();
	const usedIds = new Set<string>(concreteRawIds);
	const calls: ActivityCodemodeCall[] = [];
	for (let idx = 0; idx < rawCalls.length; idx++) {
		const entry = rawCalls[idx];
		if (!entry || typeof entry !== "object") continue;
		const item = entry as Record<string, unknown>;
		const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : "";
		if (!name) continue;

		const rawId = typeof item.id === "string" ? item.id : "";
		const status = normalizeCodemodeCallStatus(item.status);
		let matchedPrev: ActivityCodemodeCall | undefined;
		if (!isPlaceholderCodemodeId(rawId)) {
			const byId = prevById.get(rawId);
			if (byId && !usedPrev.has(byId)) {
				matchedPrev = byId;
			}
		}
		if (!matchedPrev) {
			const byIdx = previous[idx];
			if (
				byIdx &&
				byIdx.name === name &&
				!usedPrev.has(byIdx) &&
				(isPlaceholderCodemodeId(rawId) || isPlaceholderCodemodeId(byIdx.id) || byIdx.id === rawId)
			) {
				matchedPrev = byIdx;
			}
		}
		if (matchedPrev) usedPrev.add(matchedPrev);

		let resolvedId = rawId;
		let claimedStart: PendingNestedCallStart | undefined;
		if (isPlaceholderCodemodeId(resolvedId)) {
			if (matchedPrev && !isPlaceholderCodemodeId(matchedPrev.id) && !usedIds.has(matchedPrev.id)) {
				resolvedId = matchedPrev.id;
			} else if (status === "running" && options?.pendingStarts) {
				const queue = options.pendingStarts.get(name);
				while (queue && queue.length > 0) {
					const candidate = queue.shift()!;
					if (!usedIds.has(candidate.id)) {
						claimedStart = candidate;
						resolvedId = candidate.id;
						break;
					}
				}
				if (queue && queue.length === 0) {
					options.pendingStarts.delete(name);
				}
			}
		}
		if (!isPlaceholderCodemodeId(resolvedId)) {
			usedIds.add(resolvedId);
		}

		const startedAt = matchedPrev?.startedAt ?? (status === "running" ? nowMs : undefined);
		const exactEntry = !isPlaceholderCodemodeId(resolvedId)
			? resolveTitlePair(options?.nestedTitles?.get(resolvedId))
			: {};
		const preservedPrev = isPlaceholderCodemodeId(rawId) && matchedPrev && !isPlaceholderCodemodeId(matchedPrev.id)
			? matchedPrev
			: undefined;
		const rawArgs = typeof item.args === "string" ? item.args : undefined;

		const rawTitle =
			exactEntry.raw ??
			claimedStart?.rawTitle ??
			claimedStart?.title ??
			preservedPrev?.rawTitle ??
			preservedPrev?.title ??
			formatCodemodeCallTitle(name, rawArgs, options?.cwd, "raw");
		const humanTitle =
			exactEntry.human ??
			claimedStart?.humanTitle ??
			claimedStart?.title ??
			preservedPrev?.humanTitle ??
			preservedPrev?.title ??
			formatCodemodeCallTitle(name, rawArgs, options?.cwd, "human");
		const title = labelStyle === "human" ? humanTitle : rawTitle;

		calls.push({
			id: resolvedId,
			name,
			kind: classifyToolKind(name),
			title,
			rawTitle,
			humanTitle,
			status,
			startedAt,
			durationMs: typeof item.durationMs === "number" && Number.isFinite(item.durationMs)
				? item.durationMs
				: undefined,
			error: typeof item.error === "string" && item.error.trim() ? item.error.trim() : undefined,
			cost: typeof item.cost === "number" && Number.isFinite(item.cost) && item.cost > 0
				? item.cost
				: undefined,
		});
	}
	return calls.length > 0 ? calls : undefined;
}

function qualifyCodemodeCallTitle(
	call: Pick<ActivityCodemodeCall, "name" | "title" | "rawTitle" | "humanTitle">,
	style: ActivityLabelStyle = "raw",
): string {
	if (style === "human") {
		return call.humanTitle ?? call.title;
	}
	const raw = call.rawTitle ?? call.title;
	const lowerTitle = raw.toLowerCase();
	const lowerName = call.name.toLowerCase();
	if (
		lowerTitle === lowerName ||
		lowerTitle.startsWith(`${lowerName}:`) ||
		lowerTitle.startsWith(`${lowerName} `)
	) {
		return raw;
	}
	return `${call.name}: ${raw}`;
}

export function formatCodemodeToolTitle(
	fallbackTitle: string,
	calls: ActivityCodemodeCall[],
	isTerminal = false,
	style: ActivityLabelStyle = "raw",
): string {
	if (calls.length === 0) return fallbackTitle;
	const done = calls.filter((call) => call.status !== "running").length;
	const failed = calls.filter((call) => call.status === "error" || call.status === "cancelled").length;
	const failedSuffix = failed > 0 ? `, ${failed} failed` : "";

	if (style === "human") {
		const hasCustomFallback = Boolean(
			fallbackTitle &&
			fallbackTitle !== "codemode" &&
			fallbackTitle !== "Run codemode script" &&
			!fallbackTitle.startsWith("codemode:"),
		);
		if (!isTerminal) {
			const prefix = hasCustomFallback ? collapseLine(fallbackTitle, 72) : "codemode";
			return `${prefix} (${done}/${calls.length} call${calls.length === 1 ? "" : "s"}${failedSuffix})`;
		}
		if (calls.length === 1) {
			if (hasCustomFallback && !fallbackTitle.startsWith("Run ")) {
				return collapseLine(`${fallbackTitle}${failed > 0 ? " (failed)" : ""}`, 96);
			}
			return collapseLine(`${qualifyCodemodeCallTitle(calls[0], "human")}${failed > 0 ? " (failed)" : ""}`, 96);
		}
		if (hasCustomFallback) {
			return collapseLine(`${fallbackTitle} (${calls.length} calls${failedSuffix})`, 96);
		}
		const counts = new Map<string, number>();
		for (const call of calls) {
			counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
		}
		const grouped = [...counts.entries()].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
		const shown = grouped.slice(0, 3).join(", ");
		const more = grouped.length > 3 ? ` +${grouped.length - 3}` : "";
		return collapseLine(`Run ${shown}${more} (${calls.length} calls${failedSuffix})`, 96);
	}

	if (!isTerminal) {
		return `codemode (${done}/${calls.length} call${calls.length === 1 ? "" : "s"}${failedSuffix})`;
	}

	if (calls.length === 1) {
		return collapseLine(`codemode — ${qualifyCodemodeCallTitle(calls[0], "raw")}${failed > 0 ? " (failed)" : ""}`, 96);
	}

	const counts = new Map<string, number>();
	for (const call of calls) {
		counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
	}
	const grouped = [...counts.entries()].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
	const shown = grouped.slice(0, 3).join(", ");
	const more = grouped.length > 3 ? ` +${grouped.length - 3}` : "";
	return collapseLine(`codemode — ${shown}${more} (${calls.length} calls${failedSuffix})`, 96);
}

export function formatCompactThinkingMarkdown(
	markdown: string,
	isStreaming: boolean,
	availableWidth?: number,
): string {
	const maxChars = typeof availableWidth === "number" && Number.isFinite(availableWidth)
		? Math.max(24, Math.min(120, availableWidth - 14))
		: 100;
	const headline = extractThinkingHeadline(markdown, maxChars, { latest: isStreaming });
	if (!headline) return markdown;
	return isStreaming ? `Thinking: ${headline}…` : `Thinking: ${headline}`;
}

export function extractLiveThinkingFromMessage(message: unknown): string | undefined {
	if (!message || typeof message !== "object") return undefined;
	const msg = message as { role?: unknown; content?: unknown };
	if (msg.role !== "assistant" || !Array.isArray(msg.content)) return undefined;

	let latestThinking = "";
	for (const part of msg.content) {
		if (!part || typeof part !== "object") continue;
		const block = part as { type?: unknown; text?: unknown; thinking?: unknown };
		if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
			latestThinking = block.thinking;
		} else if (
			(block.type === "text" && typeof block.text === "string" && block.text.trim()) ||
			block.type === "toolCall"
		) {
			// Once text or a tool call follows thinking, thinking is no longer the active phase.
			latestThinking = "";
		}
	}
	if (!latestThinking) return undefined;
	return extractThinkingHeadline(latestThinking, 80, { latest: true }) || undefined;
}

function toolIcon(status: ActivityToolStatus): { icon: string; color: "success" | "error" | "warning" } {
	if (status === "completed") return { icon: "✓", color: "success" };
	if (status === "error") return { icon: "✗", color: "error" };
	return { icon: "⋯", color: "warning" };
}

function subagentIcon(status: ActivitySubagentStatus): { icon: string; color: "success" | "error" | "warning" | "muted" } {
	if (status === "completed") return { icon: "✓", color: "success" };
	if (status === "failed" || status === "canceled") return { icon: "✗", color: "error" };
	if (status === "awaiting_answer") return { icon: "?", color: "warning" };
	if (status === "running" || status === "starting") return { icon: "⋯", color: "warning" };
	return { icon: "○", color: "muted" };
}

function formatSubagentActivity(child: ActivitySubagentChild): string {
	if (child.status === "completed") return "done";
	if (child.status === "failed") return "failed";
	if (child.status === "canceled") return "canceled";
	if (child.status === "awaiting_answer") return "awaiting answer";
	if (child.status === "queued") return "queued";
	if (child.activeToolTitle) {
		const kind = child.activeToolKind ?? (child.activeTool ? classifyToolKind(child.activeTool) : "tool");
		return `[${kind}] ${collapseLine(child.activeToolTitle, 64)}`;
	}
	if (child.activeTool) {
		return `[${classifyToolKind(child.activeTool)}] ${child.activeTool}`;
	}
	if (child.thinkingSummary) {
		return `thinking: ${collapseLine(child.thinkingSummary, 60)}`;
	}
	if (child.lastEvent && child.lastEvent !== "queued" && child.lastEvent !== "starting") {
		return collapseLine(child.lastEvent, 64);
	}
	return child.status;
}

export function formatSubagentChildLine(
	child: ActivitySubagentChild,
	index: number | undefined,
	theme: Pick<Theme, "fg">,
	width: number,
	nowMs = Date.now(),
): string {
	const { icon, color } = subagentIcon(child.status);
	const prefix = index === undefined ? "" : `${index + 1}. `;
	const model = shortModelLabel(child.model);
	const modelTag = model ? ` · ${collapseLine(model, 28)}` : "";
	const activity = formatSubagentActivity(child);

	const elapsed = formatElapsedCompact(child.startedAt, child.completedAt, nowMs);
	const metaParts: string[] = [];
	if (child.turns && child.turns > 0) metaParts.push(`${child.turns}t`);
	if (child.toolCount && child.toolCount > 0) metaParts.push(`${child.toolCount} tools`);
	if (elapsed) metaParts.push(elapsed);
	const meta = metaParts.length > 0 ? theme.fg("dim", ` (${metaParts.join(" · ")})`) : "";

	return truncateToWidth(
		`    ${theme.fg(color, icon)} ${prefix}${child.agent}${theme.fg("dim", modelTag)} — ${activity}${meta}`,
		width,
	);
}

function selectVisibleSubagentChildren(
	children: ActivitySubagentChild[],
	maxLines = MAX_WIDGET_SUBAGENT_LINES,
): { items: Array<{ child: ActivitySubagentChild; index: number }>; hiddenCount: number } {
	const indexed = children.map((child, index) => ({ child, index }));
	if (indexed.length <= maxLines) {
		return { items: indexed, hiddenCount: 0 };
	}
	const rank = (status: ActivitySubagentStatus): number => {
		if (status === "awaiting_answer") return 0;
		if (status === "running" || status === "starting") return 1;
		if (status === "failed" || status === "canceled") return 2;
		if (status === "queued") return 3;
		return 4;
	};
	const picked = [...indexed]
		.sort((a, b) => rank(a.child.status) - rank(b.child.status) || a.index - b.index)
		.slice(0, maxLines)
		.sort((a, b) => a.index - b.index);
	return { items: picked, hiddenCount: indexed.length - picked.length };
}

function hasAssistantContent(message: unknown): boolean {
	if (!message || typeof message !== "object") return false;
	const msg = message as { role?: unknown; content?: unknown };
	if (msg.role !== "assistant" || !Array.isArray(msg.content)) return false;
	for (const part of msg.content) {
		if (!part || typeof part !== "object") continue;
		const block = part as { type?: unknown; text?: unknown; thinking?: unknown };
		if (block.type === "toolCall") return true;
		if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) return true;
		if (block.type === "text" && typeof block.text === "string" && block.text.trim()) return true;
	}
	return false;
}

function codemodeCallIcon(status: ActivityCodemodeCallStatus): {
	icon: string;
	color: "success" | "error" | "warning" | "muted";
} {
	if (status === "ok") return { icon: "✓", color: "success" };
	if (status === "error") return { icon: "✗", color: "error" };
	if (status === "cancelled") return { icon: "⊘", color: "muted" };
	return { icon: "⋯", color: "warning" };
}

function formatCodemodeCost(cost: number): string {
	return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

export function formatCodemodeCallLine(
	call: ActivityCodemodeCall,
	theme: Pick<Theme, "fg">,
	width: number,
	nowMs = Date.now(),
	style: ActivityLabelStyle = "raw",
): string {
	const { icon, color } = codemodeCallIcon(call.status);
	const metaParts: string[] = [];
	if (call.durationMs !== undefined) {
		const dur = formatDurationCompact(call.durationMs);
		if (dur) metaParts.push(dur);
	} else if (call.status === "running" && call.startedAt !== undefined) {
		const elapsed = formatElapsedCompact(call.startedAt, undefined, nowMs);
		if (elapsed && elapsed !== "0s") metaParts.push(elapsed);
	}
	if (call.cost && call.cost > 0) {
		metaParts.push(formatCodemodeCost(call.cost));
	}
	const rawMeta = metaParts.length > 0 ? ` (${metaParts.join(" · ")})` : "";
	const meta = rawMeta ? theme.fg("dim", rawMeta) : "";
	const rawErr = call.status === "error" && call.error
		? ` — ${collapseLine(firstMeaningfulLine(call.error), 48)}`
		: "";
	const errSnippet = rawErr ? theme.fg("error", rawErr) : "";

	const prefixLen = 7 + call.kind.length + 2; // "    ✗ [" + kind + "] "
	const titleBudget = Math.max(20, width - prefixLen - rawErr.length - rawMeta.length);
	const displayTitle = collapseLine(qualifyCodemodeCallTitle(call, style), titleBudget);

	return truncateToWidth(
		`    ${theme.fg(color, icon)} [${call.kind}] ${displayTitle}${errSnippet}${meta}`,
		width,
	);
}

function selectVisibleCodemodeCalls(
	calls: ActivityCodemodeCall[],
	maxLines = MAX_WIDGET_CODEMODE_LINES,
): { items: ActivityCodemodeCall[]; hiddenCount: number } {
	if (calls.length <= maxLines) {
		return { items: calls, hiddenCount: 0 };
	}
	const indexed = calls.map((call, index) => ({ call, index }));
	const rank = (status: ActivityCodemodeCallStatus): number => {
		if (status === "running") return 0;
		if (status === "error" || status === "cancelled") return 1;
		return 2;
	};
	const picked = [...indexed]
		.sort((a, b) => {
			const r = rank(a.call.status) - rank(b.call.status);
			if (r !== 0) return r;
			// Prefer the newest completed calls while preserving chronological order after slicing.
			return a.call.status === "ok" ? b.index - a.index : a.index - b.index;
		})
		.slice(0, maxLines)
		.sort((a, b) => a.index - b.index)
		.map((entry) => entry.call);
	return { items: picked, hiddenCount: calls.length - picked.length };
}

function formatModelWaitStatus(state: ActivityWidgetState, nowMs: number): string | undefined {
	if (!state.running || state.liveThinking || state.waitingForModelSince === undefined) {
		return undefined;
	}
	const waitSec = Math.max(0, Math.floor((nowMs - state.waitingForModelSince) / 1000));
	if (state.tools.length === 0 && waitSec < 2) {
		return undefined;
	}
	const model = shortModelLabel(state.modelLabel) || "model";
	const elapsed = waitSec >= 1
		? ` (${formatElapsedCompact(state.waitingForModelSince, nowMs, nowMs)})`
		: "";
	return `Waiting for ${model}${elapsed}`;
}

function formatToolElapsedSuffix(tool: ActivityToolItem, theme: Pick<Theme, "fg">, nowMs: number): string {
	if (tool.status === "in_progress") {
		const elapsed = formatElapsedCompact(tool.startedAt, undefined, nowMs);
		return elapsed && elapsed !== "0s" ? theme.fg("dim", ` (${elapsed})`) : "";
	}
	if (tool.name.toLowerCase() === "codemode") {
		if (tool.durationMs !== undefined && tool.durationMs >= 1000) {
			return theme.fg("dim", ` (${formatDurationCompact(tool.durationMs)})`);
		}
		const elapsed = formatElapsedCompact(tool.startedAt, tool.completedAt, nowMs);
		return elapsed && elapsed !== "0s" ? theme.fg("dim", ` (${elapsed})`) : "";
	}
	return "";
}

function withWorkingEllipsis(text: string): string {
	const collapsed = collapseLine(text, MAX_WORKING_MESSAGE_CHARS);
	return collapsed.endsWith("…") ? collapsed : `${collapsed}…`;
}

export function formatWorkingMessage(state: ActivityWidgetState, nowMs = Date.now()): string | undefined {
	if (!state.running) return undefined;
	const labelStyle = state.labelStyle ?? "raw";
	const activeTool = [...state.tools].reverse().find((tool) => tool.status === "in_progress");
	if (activeTool) {
		if (activeTool.codemodeCalls && activeTool.codemodeCalls.length > 0) {
			const runningCalls = activeTool.codemodeCalls.filter((call) => call.status === "running");
			if (runningCalls.length === 1) {
				const active = runningCalls[0];
				return withWorkingEllipsis(`[codemode › ${active.kind}] ${qualifyCodemodeCallTitle(active, labelStyle)}`);
			}
			if (runningCalls.length > 1) {
				const names = [...new Set(runningCalls.map((call) => call.name))].slice(0, 3).join(", ");
				return withWorkingEllipsis(`[codemode] ${runningCalls.length} running: ${names}`);
			}
		}
		return withWorkingEllipsis(`[${activeTool.kind}] ${activeTool.title}`);
	}
	if (state.liveThinking) {
		return withWorkingEllipsis(`Thinking: ${state.liveThinking}`);
	}
	const waitStatus = formatModelWaitStatus(state, nowMs);
	if (waitStatus) {
		return withWorkingEllipsis(waitStatus);
	}
	return undefined;
}

export function renderActivityWidgetLines(
	state: ActivityWidgetState,
	theme: Pick<Theme, "fg">,
	width: number,
	nowMs = Date.now(),
): string[] {
	const bgJobs = state.backgroundJobs ?? [];
	if (state.tools.length === 0 && bgJobs.length === 0 && !state.liveThinking) {
		return [];
	}

	const labelStyle = state.labelStyle ?? "raw";
	const lines: string[] = [];
	const activeTool = [...state.tools].reverse().find((tool) => tool.status === "in_progress");
	const waitStatus = activeTool ? undefined : formatModelWaitStatus(state, nowMs);

	const header = activeTool
		? `Activity: ${activeTool.title}`
		: state.liveThinking
			? `Activity: Thinking — ${state.liveThinking}`
			: waitStatus
				? `Activity: ${waitStatus}`
				: state.tools.length > 0
					? "Activity"
					: `Background subagents (${bgJobs.length})`;
	lines.push(truncateToWidth(theme.fg("accent", header), width));

	if (state.tools.length > 0) {
		const visibleTools = state.tools.slice(-MAX_WIDGET_TOOL_LINES);
		if (state.tools.length > visibleTools.length) {
			lines.push(truncateToWidth(theme.fg("dim", `  … ${state.tools.length - visibleTools.length} earlier tools`), width));
		}
		for (let toolIndex = 0; toolIndex < visibleTools.length; toolIndex++) {
			const tool = visibleTools[toolIndex];
			const isLatestTool = toolIndex === visibleTools.length - 1;
			const { icon, color } = toolIcon(tool.status);
			const elapsedSuffix = formatToolElapsedSuffix(tool, theme, nowMs);
			lines.push(truncateToWidth(`  ${theme.fg(color, icon)} [${tool.kind}] ${tool.title}${elapsedSuffix}`, width));
			if (tool.subagents && tool.subagents.length > 0 && (tool.status === "in_progress" || tool.status === "error")) {
				const showIndex = tool.subagents.length > 1;
				const { items, hiddenCount } = selectVisibleSubagentChildren(tool.subagents, MAX_WIDGET_SUBAGENT_LINES);
				for (const { child, index } of items) {
					lines.push(formatSubagentChildLine(child, showIndex ? index : undefined, theme, width, nowMs));
				}
				if (hiddenCount > 0) {
					lines.push(truncateToWidth(theme.fg("dim", `    … +${hiddenCount} more subagents`), width));
				}
			}
			if (tool.codemodeCalls && tool.codemodeCalls.length > 0) {
				const keepNestedVisible = tool.status === "in_progress" || (isLatestTool && tool.name.toLowerCase() === "codemode");
				if (keepNestedVisible) {
					const { items, hiddenCount } = selectVisibleCodemodeCalls(tool.codemodeCalls, MAX_WIDGET_CODEMODE_LINES);
					if (hiddenCount > 0) {
						lines.push(truncateToWidth(theme.fg("dim", `    … +${hiddenCount} earlier calls`), width));
					}
					for (const call of items) {
						lines.push(formatCodemodeCallLine(call, theme, width, nowMs, labelStyle));
					}
				} else {
					const failedCalls = tool.codemodeCalls.filter((call) => call.status === "error");
					for (const call of failedCalls.slice(0, MAX_FAILED_PREVIEW_LINES)) {
						lines.push(formatCodemodeCallLine(call, theme, width, nowMs, labelStyle));
					}
					if (failedCalls.length > MAX_FAILED_PREVIEW_LINES) {
						lines.push(truncateToWidth(theme.fg("dim", `    … +${failedCalls.length - MAX_FAILED_PREVIEW_LINES} more failed calls`), width));
					}
				}
			}
		}
	}

	if (bgJobs.length > 0) {
		for (const job of bgJobs.slice(0, 3)) {
			const elapsed = formatElapsedCompact(job.startedAt, undefined, nowMs);
			const elapsedSuffix = elapsed ? theme.fg("dim", ` (${elapsed})`) : "";
			const icon = job.status === "awaiting_answer" ? "?" : "⋯";
			const label = job.children.length > 1
				? `${job.mode} (${job.children.filter((c) => isTerminalSubagentStatus(c.status)).length}/${job.children.length} done)`
				: collapseLine(job.label, 64);
			lines.push(
				truncateToWidth(
					`  ${theme.fg("warning", icon)} [bg] ${label}${elapsedSuffix}`,
					width,
				),
			);
			if (job.children.length > 0) {
				const showIndex = job.children.length > 1;
				const { items, hiddenCount } = selectVisibleSubagentChildren(job.children, MAX_WIDGET_SUBAGENT_LINES);
				for (const { child, index } of items) {
					lines.push(formatSubagentChildLine(child, showIndex ? index : undefined, theme, width, nowMs));
				}
				if (hiddenCount > 0) {
					lines.push(truncateToWidth(theme.fg("dim", `    … +${hiddenCount} more subagents`), width));
				}
			}
		}
		if (bgJobs.length > 3) {
			lines.push(truncateToWidth(theme.fg("dim", `  … +${bgJobs.length - 3} more background jobs`), width));
		}
	}

	return lines;
}

export function formatActivityEntrySummary(data: CompactActivityEntryData): string {
	const parts: string[] = [];
	if (data.tools.length > 0) {
		const failed = data.tools.filter((tool) => tool.status === "error").length;
		parts.push(`${data.tools.length} tool${data.tools.length === 1 ? "" : "s"}${failed ? ` (${failed} failed)` : ""}`);
	}
	if (data.steps && data.steps.length > 0) {
		const done = data.steps.filter((step) => step.status === "done" || step.status === "completed").length;
		parts.push(`${done}/${data.steps.length} steps done`);
	}
	return parts.join(", ") || "no activity";
}

export function renderActivityEntryLines(
	data: CompactActivityEntryData,
	expanded: boolean,
	hint: string | undefined,
	theme: Pick<Theme, "fg">,
): string[] {
	const summary = formatActivityEntrySummary(data);
	if (expanded) {
		return [theme.fg("muted", `Activity: ${summary}`)];
	}
	const suffix = hint ? ` (${hint})` : "";
	const lines = [theme.fg("muted", `Activity: ${summary}${suffix}`)];
	const failedTools = data.tools.filter((tool) => tool.status === "error");
	if (failedTools.length > 0) {
		for (const tool of failedTools.slice(0, MAX_FAILED_PREVIEW_LINES)) {
			lines.push(`  ${theme.fg("error", "✗")} ${theme.fg("dim", `[${tool.kind}] ${tool.title}`)}`);
		}
		if (failedTools.length > MAX_FAILED_PREVIEW_LINES) {
			lines.push(theme.fg("dim", `  … +${failedTools.length - MAX_FAILED_PREVIEW_LINES} more failed`));
		}
	}
	return lines;
}

function formatFallbackCallComponent(toolName: string, args: unknown, theme: Theme): Component {
	let text = theme.fg("toolTitle", theme.bold(toolName));
	if (args !== undefined && args !== null) {
		try {
			const serialized = JSON.stringify(args, null, 2);
			if (serialized && serialized !== "{}") {
				text += `\n\n${serialized}`;
			}
		} catch {
			// Ignore non-serializable tool arguments in fallback display.
		}
	}
	return new Text(text, 0, 0);
}

function extractResultText(result: { content?: ReadonlyArray<{ type: string; text?: string }> }): string {
	if (!Array.isArray(result.content)) return "";
	return result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

type KeyHintFn = Parameters<NonNullable<ToolRenderers["renderResult"]>>[3]["keyHint"];

function formatFallbackResultComponent(
	result: { content?: ReadonlyArray<{ type: string; text?: string }> },
	expanded: boolean,
	theme: Theme,
	keyHint: KeyHintFn,
): Component | undefined {
	const output = extractResultText(result);
	if (!output) return undefined;
	const lines = output.split("\n");
	const displayLines = expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
	const remaining = lines.length - displayLines.length;
	let text = displayLines.map((line) => theme.fg("toolOutput", line)).join("\n");
	if (remaining > 0) {
		text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
	}
	return new Text(text, 0, 0);
}

interface WrappedRendererState {
	__activityBox?: Box;
	__activityInnerCall?: Component;
	__activityInnerResult?: Component;
	[key: string]: unknown;
}

export function createCompactToolRenderer(
	toolName: string,
	base: ToolRenderers | undefined,
	shouldCollapse: () => boolean,
	trackInvalidator: (toolCallId: string, invalidate: () => void) => void,
): ToolRenderers {
	const isSelfShell = base?.renderShell === "self";

	return {
		renderShell: "self",
		renderCall(args, theme, context) {
			const state = (context.state ?? {}) as WrappedRendererState;
			trackInvalidator(context.toolCallId, context.invalidate);

			if (shouldCollapse() && !context.expanded) {
				state.__activityBox = undefined;
				return EMPTY_COMPONENT;
			}

			let innerCall: Component;
			if (base?.renderCall) {
				try {
					innerCall = base.renderCall(args, theme, {
						...context,
						lastComponent: state.__activityInnerCall,
					});
					state.__activityInnerCall = innerCall;
				} catch {
					state.__activityInnerCall = undefined;
					innerCall = formatFallbackCallComponent(toolName, args, theme);
				}
			} else {
				innerCall = formatFallbackCallComponent(toolName, args, theme);
			}

			if (isSelfShell) {
				state.__activityBox = undefined;
				return innerCall;
			}

			const bgFn = context.isPartial
				? (text: string) => theme.bg("toolPendingBg", text)
				: context.isError
					? (text: string) => theme.bg("toolErrorBg", text)
					: (text: string) => theme.bg("toolSuccessBg", text);
			const box = new Box(context.outputPad, 1, bgFn);
			box.addChild(innerCall);
			state.__activityBox = box;
			return box;
		},

		renderResult(result, options, theme, context) {
			const state = (context.state ?? {}) as WrappedRendererState;
			trackInvalidator(context.toolCallId, context.invalidate);

			if (shouldCollapse() && !options.expanded) {
				return EMPTY_COMPONENT;
			}

			let innerResult: Component | undefined;
			if (base?.renderResult) {
				try {
					innerResult = base.renderResult(result, options, theme, {
						...context,
						lastComponent: state.__activityInnerResult,
					});
					state.__activityInnerResult = innerResult;
				} catch {
					state.__activityInnerResult = undefined;
					innerResult = formatFallbackResultComponent(result, options.expanded, theme, context.keyHint);
				}
			} else {
				innerResult = formatFallbackResultComponent(result, options.expanded, theme, context.keyHint);
			}

			if (isSelfShell) {
				return innerResult ?? EMPTY_COMPONENT;
			}

			if (state.__activityBox) {
				if (innerResult) {
					state.__activityBox.addChild(innerResult);
				}
				return EMPTY_COMPONENT;
			}

			return innerResult ?? EMPTY_COMPONENT;
		},
	};
}

export default function activityViewExtension(pi: ExtensionAPI): void {
	if (typeof pi.registerToolRenderer !== "function") {
		return;
	}

	let mode: ActivityViewMode = parseInitialActivityMode();
	let labelStyle: ActivityLabelStyle = parseInitialLabelStyle();
	let thinkingMode: ThinkingViewMode = parseInitialThinkingMode();
	let currentCtx: ExtensionContext | undefined;
	let activeProvider: string | undefined;
	let activeModelId: string | undefined;
	let running = false;
	let liveThinking: string | undefined;
	let waitingForModelSince: number | undefined;
	let lastWorkingMessage: string | undefined | "__unset__" = "__unset__";
	let backgroundJobs: ActivityBackgroundSubagentJob[] = getBackgroundSubagentJobs();
	const runTools = new Map<string, ActivityToolItem>();
	const nestedCallTitles = new Map<string, ActivityTitlePair>();
	const nestedTitleKeysByParent = new Map<string, Set<string>>();
	const pendingNestedStarts = new Map<string, Map<string, PendingNestedCallStart[]>>();
	const toolInvalidators = new Map<string, () => void>();
	let archivedToolSeq = 0;
	let widgetMounted = false;
	let widgetRequestRender: (() => void) | undefined;
	let subagentTickTimer: NodeJS.Timeout | undefined;

	const clearRunTracking = () => {
		runTools.clear();
		nestedCallTitles.clear();
		nestedTitleKeysByParent.clear();
		pendingNestedStarts.clear();
		archivedToolSeq = 0;
	};

	const clearParentNestedState = (parentToolCallId: string) => {
		pendingNestedStarts.delete(parentToolCallId);
		const tracked = nestedTitleKeysByParent.get(parentToolCallId);
		if (tracked) {
			for (const key of tracked) {
				nestedCallTitles.delete(key);
			}
			nestedTitleKeysByParent.delete(parentToolCallId);
		}
		const prefix = `${parentToolCallId}/`;
		for (const key of [...nestedCallTitles.keys()]) {
			if (key.startsWith(prefix)) {
				nestedCallTitles.delete(key);
			}
		}
	};

	const archiveTerminalToolIfPresent = (toolCallId: string) => {
		const existing = runTools.get(toolCallId);
		if (!existing || existing.status === "in_progress") return;
		archivedToolSeq += 1;
		const archiveKey = `${toolCallId}#prev-${archivedToolSeq}`;
		const entries = [...runTools.entries()];
		runTools.clear();
		for (const [key, value] of entries) {
			if (key === toolCallId) {
				runTools.set(archiveKey, { ...value, id: archiveKey });
			} else {
				runTools.set(key, value);
			}
		}
	};

	const enqueuePendingNestedStart = (
		parentToolCallId: string,
		toolName: string,
		entry: PendingNestedCallStart,
	) => {
		let byTool = pendingNestedStarts.get(parentToolCallId);
		if (!byTool) {
			byTool = new Map<string, PendingNestedCallStart[]>();
			pendingNestedStarts.set(parentToolCallId, byTool);
		}
		let queue = byTool.get(toolName);
		if (!queue) {
			queue = [];
			byTool.set(toolName, queue);
		}
		queue.push(entry);
	};

	const refreshToolTitlesForLabelStyle = () => {
		for (const tool of runTools.values()) {
			const nextBase = labelStyle === "human"
				? (tool.humanTitle ?? tool.baseTitle ?? tool.title)
				: (tool.rawTitle ?? tool.baseTitle ?? tool.title);
			tool.baseTitle = nextBase;
			if (tool.codemodeCalls) {
				for (const call of tool.codemodeCalls) {
					call.title = labelStyle === "human"
						? (call.humanTitle ?? call.title)
						: (call.rawTitle ?? call.title);
				}
			}
			if (tool.subagents && tool.subagents.length > 0) {
				tool.title = formatSubagentToolTitle(tool.name, nextBase, tool.subagents);
			} else if (tool.codemodeCalls && tool.codemodeCalls.length > 0) {
				tool.title = formatCodemodeToolTitle(
					nextBase,
					tool.codemodeCalls,
					tool.status !== "in_progress",
					labelStyle,
				);
			} else {
				tool.title = nextBase;
			}
		}
	};

	const isAntigravityActive = (ctx: ExtensionContext | undefined): boolean =>
		(activeProvider ?? ctx?.model?.provider) === ANTIGRAVITY_PROVIDER;

	const shouldOwnUi = (ctx: ExtensionContext | undefined): boolean =>
		Boolean(ctx?.hasUI) && mode === "compact" && !isAntigravityActive(ctx) && !isSubagentProcess();

	const shouldCollapseTools = (): boolean =>
		mode === "compact" && !isAntigravityActive(currentCtx);

	const shouldCompactThinking = (): boolean =>
		thinkingMode === "compact" && !isAntigravityActive(currentCtx) && !isSubagentProcess();

	const hasActiveLiveTimers = (): boolean => {
		if (running) return true;
		if (backgroundJobs.length > 0) return true;
		for (const tool of runTools.values()) {
			if (tool.status === "in_progress") {
				return true;
			}
		}
		return false;
	};

	const stopSubagentTicker = () => {
		if (subagentTickTimer) {
			clearInterval(subagentTickTimer);
			subagentTickTimer = undefined;
		}
	};

	const applyWorkingMessage = (ctx: ExtensionContext | undefined, next: string | undefined, force = false) => {
		if (!ctx?.hasUI) return;
		if (!force && next === lastWorkingMessage) return;
		lastWorkingMessage = next;
		ctx.ui.setWorkingMessage(next);
	};

	const syncSubagentTicker = () => {
		if (shouldOwnUi(currentCtx) && (running || (widgetMounted && hasActiveLiveTimers()))) {
			if (!subagentTickTimer) {
				subagentTickTimer = setInterval(() => {
					if (!shouldOwnUi(currentCtx) || (!running && (!widgetMounted || !hasActiveLiveTimers()))) {
						stopSubagentTicker();
						return;
					}
					if (running && currentCtx?.hasUI) {
						applyWorkingMessage(currentCtx, formatWorkingMessage(currentWidgetState()));
					}
					if (widgetMounted) {
						widgetRequestRender?.();
					}
				}, SUBAGENT_TICK_MS);
				subagentTickTimer.unref?.();
			}
		} else {
			stopSubagentTicker();
		}
	};

	const trackInvalidator = (toolCallId: string, invalidate: () => void) => {
		if (!toolCallId) return;
		if (!toolInvalidators.has(toolCallId) && toolInvalidators.size >= MAX_TRACKED_INVALIDATORS) {
			const oldest = toolInvalidators.keys().next().value;
			if (oldest !== undefined) toolInvalidators.delete(oldest);
		}
		toolInvalidators.set(toolCallId, invalidate);
	};

	const invalidateTrackedTools = () => {
		for (const invalidate of toolInvalidators.values()) {
			try {
				invalidate();
			} catch {
				// Ignore disposed tool components.
			}
		}
	};

	const currentWidgetState = (): ActivityWidgetState => ({
		running,
		tools: [...runTools.values()],
		backgroundJobs,
		liveThinking,
		waitingForModelSince,
		modelLabel: activeModelId ?? currentCtx?.model?.id,
		labelStyle,
	});

	const unmountWidget = (ctx: ExtensionContext | undefined) => {
		if (widgetMounted && ctx?.hasUI) {
			ctx.ui.setWidget(ACTIVITY_WIDGET_KEY, undefined);
		}
		widgetMounted = false;
		widgetRequestRender = undefined;
		if (!running) {
			stopSubagentTicker();
		}
	};

	const syncUi = (ctx: ExtensionContext | undefined, options?: { touchWorkingMessage?: boolean }) => {
		const own = shouldOwnUi(ctx);

		if (!own) {
			unmountWidget(ctx);
			stopSubagentTicker();
			if (options?.touchWorkingMessage && ctx?.hasUI && !isAntigravityActive(ctx)) {
				applyWorkingMessage(ctx, undefined, true);
			}
			return;
		}

		const state = currentWidgetState();
		if (options?.touchWorkingMessage && ctx?.hasUI) {
			applyWorkingMessage(ctx, formatWorkingMessage(state), !running);
		}

		if (
			state.tools.length === 0 &&
			(state.backgroundJobs?.length ?? 0) === 0 &&
			!state.liveThinking
		) {
			unmountWidget(ctx);
			syncSubagentTicker();
			return;
		}

		if (!widgetMounted && ctx?.hasUI) {
			widgetMounted = true;
			ctx.ui.setWidget(
				ACTIVITY_WIDGET_KEY,
				(tui, theme) => {
					widgetRequestRender = () => tui.requestRender();
					return {
						invalidate() {},
						render(width: number): string[] {
							return renderActivityWidgetLines(currentWidgetState(), theme, width);
						},
						dispose() {
							widgetMounted = false;
							widgetRequestRender = undefined;
							stopSubagentTicker();
						},
					};
				},
				{ placement: "aboveEditor" },
			);
			syncSubagentTicker();
			return;
		}

		syncSubagentTicker();
		widgetRequestRender?.();
	};

	const unsubscribeBackgroundJobs = subscribeBackgroundSubagentJobs((jobs) => {
		backgroundJobs = jobs;
		syncUi(currentCtx, { touchWorkingMessage: running });
	});

	pi.registerToolRenderer((toolName, next) => {
		if (PASSTHROUGH_TOOLS.has(toolName)) {
			return next();
		}
		return createCompactToolRenderer(toolName, next(), shouldCollapseTools, trackInvalidator);
	});

	if (typeof pi.registerMarkdownTransformer === "function") {
		pi.registerMarkdownTransformer((markdown, context) => {
			if (context.messageType !== "assistant-thinking") return markdown;
			if (!shouldCompactThinking()) return markdown;
			return formatCompactThinkingMarkdown(markdown, context.isStreaming, context.availableWidth);
		});
	}

	pi.registerEntryRenderer<CompactActivityEntryData>(
		ACTIVITY_ENTRY_TYPE,
		(entry, { expanded, keyHint }, theme) => {
			const data = entry.data;
			if (!data || (!data.tools?.length && !data.steps?.length)) return undefined;
			const hint = expanded ? undefined : keyHint("app.tools.expand", "to expand") || "ctrl+o to expand";
			const lines = renderActivityEntryLines(data, expanded, hint, theme);
			return new Text(lines.join("\n"), 0, 0);
		},
	);

	pi.registerCommand("activity", {
		description: "Toggle compact activity view (compact | verbose | labels [human|raw] | status). Default: compact, human labels.",
		getArgumentCompletions: (prefix) => {
			const clean = prefix.trimStart().toLowerCase();
			if (clean.startsWith("labels ")) {
				const sub = clean.slice("labels ".length).trimStart();
				return ["human", "raw"]
					.filter((value) => value.startsWith(sub))
					.map((value) => ({ value: `labels ${value}`, label: `labels ${value}` }));
			}
			return ["compact", "verbose", "labels", "status"]
				.filter((value) => value.startsWith(clean))
				.map((value) => ({ value, label: value }));
		},
		handler: async (args, ctx) => {
			currentCtx = ctx;
			const arg = args.trim().toLowerCase();
			if (arg === "status") {
				ctx.ui.notify(`Activity view: ${mode} (labels: ${labelStyle}, thinking: ${thinkingMode})`, "info");
				return;
			}
			if (arg === "labels" || arg.startsWith("labels ")) {
				const sub = arg.slice("labels".length).trim();
				let nextStyle: ActivityLabelStyle;
				if (!sub) {
					nextStyle = labelStyle === "human" ? "raw" : "human";
				} else if (sub === "human") {
					nextStyle = "human";
				} else if (sub === "raw") {
					nextStyle = "raw";
				} else {
					ctx.ui.notify(`Unknown labels option "${sub}". Usage: /activity labels [human | raw]`, "error");
					return;
				}
				if (nextStyle !== labelStyle) {
					labelStyle = nextStyle;
					refreshToolTitlesForLabelStyle();
					syncUi(ctx, { touchWorkingMessage: running });
				}
				ctx.ui.notify(
					labelStyle === "human"
						? "Activity labels: human (readable summaries)"
						: "Activity labels: raw (verbatim commands and paths)",
					"info",
				);
				return;
			}
			let nextMode: ActivityViewMode;
			if (!arg) {
				nextMode = mode === "compact" ? "verbose" : "compact";
			} else if (arg === "compact" || arg === "on") {
				nextMode = "compact";
			} else if (arg === "verbose" || arg === "off") {
				nextMode = "verbose";
			} else {
				ctx.ui.notify(
					`Unknown option "${arg}". Usage: /activity [compact | verbose | labels [human | raw] | status]`,
					"error",
				);
				return;
			}

			if (nextMode !== mode) {
				mode = nextMode;
				syncUi(ctx, { touchWorkingMessage: true });
				invalidateTrackedTools();
			}
			ctx.ui.notify(
				mode === "compact"
					? "Activity view: compact (live widget above editor; ctrl+o to expand tools)"
					: "Activity view: verbose (inline tool cards)",
				"info",
			);
		},
	});

	pi.registerCommand("thinking-view", {
		description: "Toggle thinking block display (full | compact headlines | status). Default: full.",
		getArgumentCompletions: (prefix) => {
			const clean = prefix.trim().toLowerCase();
			return ["full", "compact", "status"]
				.filter((value) => value.startsWith(clean))
				.map((value) => ({ value, label: value }));
		},
		handler: async (args, ctx) => {
			currentCtx = ctx;
			const arg = args.trim().toLowerCase();
			if (arg === "status") {
				ctx.ui.notify(`Thinking view: ${thinkingMode}`, "info");
				return;
			}
			let nextMode: ThinkingViewMode;
			if (!arg) {
				nextMode = thinkingMode === "compact" ? "full" : "compact";
			} else if (arg === "compact" || arg === "on" || arg === "headline" || arg === "headlines") {
				nextMode = "compact";
			} else if (arg === "full" || arg === "verbose" || arg === "off") {
				nextMode = "full";
			} else {
				ctx.ui.notify(`Unknown option "${arg}". Usage: /thinking-view [full | compact | status]`, "error");
				return;
			}

			if (nextMode !== thinkingMode) {
				thinkingMode = nextMode;
				if (ctx.hasUI) {
					// Re-renders existing AssistantMessageComponents so markdown transformers re-run immediately.
					ctx.ui.setHiddenThinkingLabel();
				}
			}
			ctx.ui.notify(
				thinkingMode === "compact"
					? "Thinking view: compact (1-line thought headlines; /thinking-view full to expand)"
					: "Thinking view: full (uncondensed thinking blocks)",
				"info",
			);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		currentCtx = ctx;
		activeProvider = ctx.model?.provider;
		activeModelId = ctx.model?.id;
		running = false;
		liveThinking = undefined;
		waitingForModelSince = undefined;
		lastWorkingMessage = "__unset__";
		clearRunTracking();
		toolInvalidators.clear();
		widgetMounted = false;
		widgetRequestRender = undefined;
		stopSubagentTicker();
		backgroundJobs = getBackgroundSubagentJobs();
		syncUi(ctx, { touchWorkingMessage: false });
	});

	pi.on("session_tree", async (_event, ctx) => {
		currentCtx = ctx;
		activeProvider = ctx.model?.provider;
		activeModelId = ctx.model?.id;
		running = false;
		liveThinking = undefined;
		waitingForModelSince = undefined;
		lastWorkingMessage = "__unset__";
		clearRunTracking();
		backgroundJobs = getBackgroundSubagentJobs();
		syncUi(ctx, { touchWorkingMessage: false });
	});

	pi.on("model_select", async (event, ctx) => {
		currentCtx = ctx;
		activeProvider = event.model?.provider;
		activeModelId = event.model?.id;
		lastWorkingMessage = "__unset__";
		syncUi(ctx, { touchWorkingMessage: true });
		invalidateTrackedTools();
		if (ctx.hasUI) {
			ctx.ui.setHiddenThinkingLabel();
		}
	});

	pi.on("agent_start", async (_event, ctx) => {
		currentCtx = ctx;
		activeModelId = ctx.model?.id ?? activeModelId;
		running = true;
		liveThinking = undefined;
		waitingForModelSince = Date.now();
		lastWorkingMessage = "__unset__";
		clearRunTracking();
		syncUi(ctx, { touchWorkingMessage: true });
	});

	pi.on("message_update", async (event, ctx) => {
		currentCtx = ctx;
		if (!shouldOwnUi(ctx)) return;
		let changed = false;
		if (waitingForModelSince !== undefined && hasAssistantContent(event.message)) {
			waitingForModelSince = undefined;
			changed = true;
		}
		const nextThinking = extractLiveThinkingFromMessage(event.message);
		if (nextThinking !== liveThinking) {
			liveThinking = nextThinking;
			changed = true;
		}
		if (changed) {
			syncUi(ctx, { touchWorkingMessage: true });
		}
	});

	pi.on("message_end", async (_event, ctx) => {
		currentCtx = ctx;
		if (liveThinking !== undefined) {
			liveThinking = undefined;
			syncUi(ctx, { touchWorkingMessage: running });
		}
	});

	pi.on("tool_execution_start", async (event, ctx) => {
		currentCtx = ctx;
		const parentToolCallId = event.parentToolCallId;
		if (parentToolCallId !== undefined) {
			if (!shouldOwnUi(ctx)) return;
			const rawTitle = formatToolTitle(event.toolName, event.args, ctx.cwd, "raw");
			const humanTitle = formatToolTitle(event.toolName, event.args, ctx.cwd, "human");
			const nestedTitle = labelStyle === "human" ? humanTitle : rawTitle;
			nestedCallTitles.set(event.toolCallId, { raw: rawTitle, human: humanTitle });
			let trackedKeys = nestedTitleKeysByParent.get(parentToolCallId);
			if (!trackedKeys) {
				trackedKeys = new Set<string>();
				nestedTitleKeysByParent.set(parentToolCallId, trackedKeys);
			}
			trackedKeys.add(event.toolCallId);

			const parent = runTools.get(parentToolCallId);
			if (parent?.codemodeCalls) {
				const exact = parent.codemodeCalls.find((call) => call.id === event.toolCallId);
				if (exact) {
					exact.rawTitle = rawTitle;
					exact.humanTitle = humanTitle;
					exact.title = nestedTitle;
					syncUi(ctx, { touchWorkingMessage: true });
					return;
				}
				const pending = parent.codemodeCalls.find(
					(call) => call.status === "running" && call.name === event.toolName && isPlaceholderCodemodeId(call.id),
				);
				if (pending) {
					pending.id = event.toolCallId;
					pending.rawTitle = rawTitle;
					pending.humanTitle = humanTitle;
					pending.title = nestedTitle;
					syncUi(ctx, { touchWorkingMessage: true });
					return;
				}
			}
			enqueuePendingNestedStart(parentToolCallId, event.toolName, {
				id: event.toolCallId,
				title: nestedTitle,
				rawTitle,
				humanTitle,
			});
			return;
		}
		if (!shouldOwnUi(ctx)) return;
		if (PASSTHROUGH_TOOLS.has(event.toolName)) return;

		if (runTools.has(event.toolCallId)) {
			clearParentNestedState(event.toolCallId);
			archiveTerminalToolIfPresent(event.toolCallId);
		}

		running = true;
		liveThinking = undefined;
		waitingForModelSince = undefined;
		const rawTitle = formatToolTitle(event.toolName, event.args, ctx.cwd, "raw");
		const humanTitle = formatToolTitle(event.toolName, event.args, ctx.cwd, "human");
		const baseTitle = labelStyle === "human" ? humanTitle : rawTitle;
		runTools.set(event.toolCallId, {
			id: event.toolCallId,
			name: event.toolName,
			kind: classifyToolKind(event.toolName),
			title: baseTitle,
			baseTitle,
			rawTitle,
			humanTitle,
			status: "in_progress",
			startedAt: Date.now(),
		});
		syncUi(ctx, { touchWorkingMessage: true });
	});

	pi.on("tool_execution_update", async (event, ctx) => {
		currentCtx = ctx;
		if (event.parentToolCallId !== undefined) return;
		if (!shouldOwnUi(ctx)) return;
		if (PASSTHROUGH_TOOLS.has(event.toolName)) return;

		let item = runTools.get(event.toolCallId);
		const children = extractSubagentChildren(event.partialResult?.details);
		const parentPending = pendingNestedStarts.get(event.toolCallId);
		const codemodeCalls = extractCodemodeCalls(event.partialResult?.details, {
			cwd: ctx.cwd,
			previous: item?.codemodeCalls,
			nestedTitles: nestedCallTitles,
			pendingStarts: parentPending,
			labelStyle,
		});
		if (parentPending && parentPending.size === 0) {
			pendingNestedStarts.delete(event.toolCallId);
		}
		if (!children && !codemodeCalls) return;

		if (!item) {
			const rawTitle = formatToolTitle(event.toolName, event.args, ctx.cwd, "raw");
			const humanTitle = formatToolTitle(event.toolName, event.args, ctx.cwd, "human");
			const baseTitle = labelStyle === "human" ? humanTitle : rawTitle;
			item = {
				id: event.toolCallId,
				name: event.toolName,
				kind: classifyToolKind(event.toolName),
				title: baseTitle,
				baseTitle,
				rawTitle,
				humanTitle,
				status: "in_progress",
				startedAt: Date.now(),
			};
			runTools.set(event.toolCallId, item);
		}
		if (children) {
			item.subagents = children;
			item.title = formatSubagentToolTitle(event.toolName, item.baseTitle ?? item.title, children);
		}
		if (codemodeCalls) {
			item.codemodeCalls = codemodeCalls;
			item.title = formatCodemodeToolTitle(item.baseTitle ?? item.title, codemodeCalls, false, labelStyle);
		}
		syncUi(ctx, { touchWorkingMessage: true });
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		currentCtx = ctx;
		if (event.parentToolCallId !== undefined) return;
		if (!shouldOwnUi(ctx)) return;
		if (PASSTHROUGH_TOOLS.has(event.toolName)) return;

		const existing = runTools.get(event.toolCallId);
		const children = extractSubagentChildren(event.result?.details);
		const parentPending = pendingNestedStarts.get(event.toolCallId);
		const codemodeCalls = extractCodemodeCalls(event.result?.details, {
			cwd: ctx.cwd,
			previous: existing?.codemodeCalls,
			nestedTitles: nestedCallTitles,
			pendingStarts: parentPending,
			labelStyle,
		});
		pendingNestedStarts.delete(event.toolCallId);
		const status: ActivityToolStatus = event.isError ? "error" : "completed";
		const nowMs = Date.now();
		const durationMs = "durationMs" in event && typeof event.durationMs === "number"
			? event.durationMs
			: undefined;

		if (existing) {
			existing.status = status;
			existing.completedAt = nowMs;
			if (durationMs !== undefined) existing.durationMs = durationMs;
			if (children) {
				existing.subagents = children;
				existing.title = formatSubagentToolTitle(event.toolName, existing.baseTitle ?? existing.title, children);
			}
			const finalCalls = codemodeCalls ?? existing.codemodeCalls;
			if (finalCalls && finalCalls.length > 0) {
				existing.codemodeCalls = finalCalls;
				existing.title = formatCodemodeToolTitle(existing.baseTitle ?? existing.title, finalCalls, true, labelStyle);
			}
		} else {
			const rawTitle = formatToolTitle(event.toolName, undefined, ctx.cwd, "raw");
			const humanTitle = formatToolTitle(event.toolName, undefined, ctx.cwd, "human");
			const baseTitle = labelStyle === "human" ? humanTitle : rawTitle;
			const title = children
				? formatSubagentToolTitle(event.toolName, baseTitle, children)
				: codemodeCalls
					? formatCodemodeToolTitle(baseTitle, codemodeCalls, true, labelStyle)
					: baseTitle;
			runTools.set(event.toolCallId, {
				id: event.toolCallId,
				name: event.toolName,
				kind: classifyToolKind(event.toolName),
				title,
				baseTitle,
				rawTitle,
				humanTitle,
				status,
				completedAt: nowMs,
				durationMs,
				subagents: children,
				codemodeCalls,
			});
		}

		const anyInProgress = [...runTools.values()].some((tool) => tool.status === "in_progress");
		if (running && !anyInProgress) {
			waitingForModelSince = nowMs;
		}
		syncUi(ctx, { touchWorkingMessage: true });
	});

	pi.on("agent_end", async (event, ctx) => {
		currentCtx = ctx;
		const lastAssistant = [...(event.messages ?? [])].reverse().find((message) => message.role === "assistant");
		const stopReason = lastAssistant && "stopReason" in lastAssistant ? lastAssistant.stopReason : undefined;
		const unfinishedStatus: ActivityToolStatus =
			stopReason === "aborted" || stopReason === "error" ? "error" : "completed";
		const finishedTools: ActivityToolItem[] = [...runTools.values()].map((tool) => ({
			id: tool.id,
			name: tool.name,
			kind: tool.kind,
			title: tool.title,
			status: tool.status === "in_progress" ? unfinishedStatus : tool.status,
		}));
		running = false;
		liveThinking = undefined;
		waitingForModelSince = undefined;
		clearRunTracking();
		const own = shouldOwnUi(ctx);
		syncUi(ctx, { touchWorkingMessage: true });

		if (own && finishedTools.length > 0) {
			pi.appendEntry<CompactActivityEntryData>(ACTIVITY_ENTRY_TYPE, {
				tools: finishedTools,
			});
		}
	});

	pi.on("session_shutdown", () => {
		unsubscribeBackgroundJobs();
		unmountWidget(currentCtx);
		stopSubagentTicker();
		running = false;
		liveThinking = undefined;
		waitingForModelSince = undefined;
		lastWorkingMessage = "__unset__";
		clearRunTracking();
		toolInvalidators.clear();
		currentCtx = undefined;
	});
}
