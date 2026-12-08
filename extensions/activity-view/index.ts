import type {
	ExtensionAPI,
	ExtensionContext,
	Theme,
	ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Box, type Component, Text, truncateToWidth } from "@earendil-works/pi-tui";
import {
	type ActivityToolKind,
	classifyToolKind,
	collapseLine,
	extractThinkingHeadline,
	formatElapsedCompact,
	formatToolTitle,
	shortModelLabel,
} from "../_shared/activity-format.ts";
import {
	type ActivityBackgroundSubagentJob,
	type ActivityPlanSnapshot,
	type ActivityPlanStep,
	type ActivitySubagentChild,
	type ActivitySubagentStatus,
	getBackgroundSubagentJobs,
	getWorkPlanSnapshot,
	setUnifiedActivityWidgetActive,
	subscribeBackgroundSubagentJobs,
	subscribeWorkPlanSnapshot,
} from "../_shared/activity-state.ts";
import { ANTIGRAVITY_PROVIDER } from "../_shared/antigravity.ts";

export { classifyToolKind, formatToolTitle, type ActivityToolKind };

export const ACTIVITY_WIDGET_KEY = "activity-view";
export const ACTIVITY_ENTRY_TYPE = "compact-activity";
export const MAX_WIDGET_STEP_LINES = 6;
export const MAX_WIDGET_TOOL_LINES = 6;
export const MAX_WIDGET_SUBAGENT_LINES = 6;

const WORK_PLAN_ENTRY_TYPE = "pi-work-plan-state";
const MAX_WORKING_MESSAGE_CHARS = 72;
const MAX_FAILED_PREVIEW_LINES = 2;
const MAX_TRACKED_INVALIDATORS = 500;
const FALLBACK_PREVIEW_LINES = 10;
const SUBAGENT_TICK_MS = 1_000;

const PASSTHROUGH_TOOLS = new Set(["ask_user"]);

export type ActivityViewMode = "compact" | "verbose";
export type ThinkingViewMode = "compact" | "full";
export type ActivityToolStatus = "in_progress" | "completed" | "error";

export interface ActivityToolItem {
	id: string;
	name: string;
	kind: ActivityToolKind;
	title: string;
	status: ActivityToolStatus;
	startedAt?: number;
	subagents?: ActivitySubagentChild[];
}

export interface CompactActivityEntryData {
	tools: ActivityToolItem[];
	steps: Array<{ title: string; status: string }>;
}

export interface ActivityWidgetState {
	running: boolean;
	steps: ActivityPlanStep[];
	activeStepId?: number;
	tools: ActivityToolItem[];
	backgroundJobs?: ActivityBackgroundSubagentJob[];
	liveThinking?: string;
}

type VisibleStepRow =
	| { kind: "summary"; count: number }
	| { kind: "step"; step: ActivityPlanStep; isActive: boolean };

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

export function buildVisibleStepRows(
	steps: ActivityPlanStep[],
	activeStepId?: number,
	maxLines = MAX_WIDGET_STEP_LINES,
): { rows: VisibleStepRow[]; hiddenAfter: number } {
	if (steps.length === 0) return { rows: [], hiddenAfter: 0 };
	const isActiveStep = (step: ActivityPlanStep) => activeStepId === step.id || step.status === "active";

	if (steps.length <= maxLines) {
		return {
			rows: steps.map((step) => ({ kind: "step", step, isActive: isActiveStep(step) })),
			hiddenAfter: 0,
		};
	}

	const focusIndex = steps.findIndex((step) => isActiveStep(step));
	const firstOpenIndex = focusIndex >= 0 ? focusIndex : steps.findIndex((step) => step.status !== "done");

	// All items are done: show the first maxLines and indicate remaining count (matches screenshot).
	if (firstOpenIndex < 0) {
		return {
			rows: steps.slice(0, maxLines).map((step) => ({ kind: "step", step, isActive: false })),
			hiddenAfter: steps.length - maxLines,
		};
	}

	// If the focused/open step is already within the first maxLines, show from the top.
	if (firstOpenIndex < maxLines) {
		return {
			rows: steps.slice(0, maxLines).map((step) => ({ kind: "step", step, isActive: isActiveStep(step) })),
			hiddenAfter: steps.length - maxLines,
		};
	}

	// Condense earlier done items so the active/open step is always visible.
	const leadingDoneCount = steps.slice(0, firstOpenIndex).filter((step) => step.status === "done").length;
	const keepContextBefore = leadingDoneCount > 0 ? 1 : 0;
	const startIndex = Math.max(0, firstOpenIndex - keepContextBefore);
	const hiddenBefore = startIndex;
	const rows: VisibleStepRow[] = [];
	if (hiddenBefore > 0) {
		rows.push({ kind: "summary", count: hiddenBefore });
	}
	const remainingSlots = Math.max(1, maxLines - rows.length);
	const slice = steps.slice(startIndex, startIndex + remainingSlots);
	for (const step of slice) {
		rows.push({ kind: "step", step, isActive: isActiveStep(step) });
	}
	const hiddenAfter = Math.max(0, steps.length - (startIndex + slice.length));
	return { rows, hiddenAfter };
}

function stepIcon(status: string, isActive: boolean): { icon: string; color: "success" | "accent" | "warning" | "muted" } {
	if (status === "done" || status === "completed") return { icon: "✓", color: "success" };
	if (status === "blocked") return { icon: "○", color: "warning" };
	if (isActive || status === "active" || status === "in_progress") return { icon: "●", color: "accent" };
	return { icon: "○", color: "muted" };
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

export function formatWorkingMessage(state: ActivityWidgetState): string | undefined {
	if (!state.running) return undefined;
	const activeTool = [...state.tools].reverse().find((tool) => tool.status === "in_progress");
	if (activeTool) {
		return `${collapseLine(`[${activeTool.kind}] ${activeTool.title}`, MAX_WORKING_MESSAGE_CHARS)}…`;
	}
	if (state.liveThinking) {
		return `${collapseLine(`Thinking: ${state.liveThinking}`, MAX_WORKING_MESSAGE_CHARS)}…`;
	}
	const activeStep = state.steps.find((step) => state.activeStepId === step.id || step.status === "active");
	if (activeStep) {
		return `${collapseLine(activeStep.title, MAX_WORKING_MESSAGE_CHARS)}…`;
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
	if (state.steps.length === 0 && state.tools.length === 0 && bgJobs.length === 0 && !state.liveThinking) {
		return [];
	}

	const lines: string[] = [];
	const activeTool = [...state.tools].reverse().find((tool) => tool.status === "in_progress");
	const activeStep = state.steps.find((step) => state.activeStepId === step.id || step.status === "active");

	const header = activeTool
		? `Activity: ${activeTool.title}`
		: state.liveThinking
			? `Activity: Thinking — ${state.liveThinking}`
			: activeStep
				? `Work plan: ${activeStep.title}`
				: state.tools.length > 0
					? "Activity"
					: bgJobs.length > 0
						? `Background subagents (${bgJobs.length})`
						: "Work plan";
	lines.push(truncateToWidth(theme.fg("accent", header), width));

	if (state.steps.length > 0) {
		const { rows, hiddenAfter } = buildVisibleStepRows(state.steps, state.activeStepId, MAX_WIDGET_STEP_LINES);
		for (const row of rows) {
			if (row.kind === "summary") {
				lines.push(truncateToWidth(theme.fg("dim", `  ✓ ${row.count} earlier steps done`), width));
				continue;
			}
			const { icon, color } = stepIcon(row.step.status, row.isActive);
			const blocked = row.step.blockedBy.length > 0
				? ` › blocked by ${row.step.blockedBy.map((id) => `#${id}`).join(", ")}`
				: "";
			const note = row.step.note ? ` — ${row.step.note}` : "";
			const tail = blocked || note ? theme.fg("dim", `${blocked}${note}`) : "";
			lines.push(truncateToWidth(`  ${theme.fg(color, icon)} ${row.step.title}${tail}`, width));
		}
		if (hiddenAfter > 0) {
			lines.push(truncateToWidth(theme.fg("dim", `  +${hiddenAfter} more steps`), width));
		}
	}

	if (state.tools.length > 0) {
		const visibleTools = state.tools.slice(-MAX_WIDGET_TOOL_LINES);
		if (state.tools.length > visibleTools.length) {
			lines.push(truncateToWidth(theme.fg("dim", `  … ${state.tools.length - visibleTools.length} earlier tools`), width));
		}
		for (const tool of visibleTools) {
			const { icon, color } = toolIcon(tool.status);
			lines.push(truncateToWidth(`  ${theme.fg(color, icon)} [${tool.kind}] ${tool.title}`, width));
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
	if (data.steps.length > 0) {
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

function readWorkPlanFromBranch(ctx: ExtensionContext): ActivityPlanSnapshot {
	const entries = ctx.sessionManager.getBranch();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== WORK_PLAN_ENTRY_TYPE) continue;
		const data = entry.data as { items?: unknown; activeId?: unknown } | undefined;
		if (!data || !Array.isArray(data.items)) return { items: [] };
		const items: ActivityPlanStep[] = [];
		for (const raw of data.items) {
			if (!raw || typeof raw !== "object") continue;
			const item = raw as Record<string, unknown>;
			if (typeof item.id !== "number" || typeof item.title !== "string") continue;
			const status = item.status === "done" || item.status === "active" || item.status === "blocked" ? item.status : "todo";
			const blockedBy = Array.isArray(item.blockedBy)
				? item.blockedBy.filter((value): value is number => typeof value === "number")
				: [];
			items.push({
				id: item.id,
				title: item.title,
				status,
				blockedBy,
				note: typeof item.note === "string" ? item.note : undefined,
			});
		}
		return {
			items,
			activeId: typeof data.activeId === "number" ? data.activeId : undefined,
		};
	}
	return { items: [] };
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
	let thinkingMode: ThinkingViewMode = parseInitialThinkingMode();
	let currentCtx: ExtensionContext | undefined;
	let activeProvider: string | undefined;
	let running = false;
	let liveThinking: string | undefined;
	let planSnapshot: ActivityPlanSnapshot = getWorkPlanSnapshot();
	let backgroundJobs: ActivityBackgroundSubagentJob[] = getBackgroundSubagentJobs();
	const runTools = new Map<string, ActivityToolItem>();
	const toolInvalidators = new Map<string, () => void>();
	let widgetMounted = false;
	let widgetRequestRender: (() => void) | undefined;
	let subagentTickTimer: NodeJS.Timeout | undefined;

	const isAntigravityActive = (ctx: ExtensionContext | undefined): boolean =>
		(activeProvider ?? ctx?.model?.provider) === ANTIGRAVITY_PROVIDER;

	const shouldOwnUi = (ctx: ExtensionContext | undefined): boolean =>
		Boolean(ctx?.hasUI) && mode === "compact" && !isAntigravityActive(ctx) && !isSubagentProcess();

	const shouldCollapseTools = (): boolean =>
		mode === "compact" && !isAntigravityActive(currentCtx);

	const shouldCompactThinking = (): boolean =>
		thinkingMode === "compact" && !isAntigravityActive(currentCtx) && !isSubagentProcess();

	const hasActiveSubagents = (): boolean => {
		if (backgroundJobs.length > 0) return true;
		for (const tool of runTools.values()) {
			if (tool.status === "in_progress" && tool.subagents && tool.subagents.length > 0) {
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

	const syncSubagentTicker = () => {
		if (widgetMounted && hasActiveSubagents()) {
			if (!subagentTickTimer) {
				subagentTickTimer = setInterval(() => {
					if (!widgetMounted || !hasActiveSubagents()) {
						stopSubagentTicker();
						return;
					}
					widgetRequestRender?.();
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
		steps: planSnapshot.items,
		activeStepId: planSnapshot.activeId,
		tools: [...runTools.values()],
		backgroundJobs,
		liveThinking,
	});

	const unmountWidget = (ctx: ExtensionContext | undefined) => {
		if (widgetMounted && ctx?.hasUI) {
			ctx.ui.setWidget(ACTIVITY_WIDGET_KEY, undefined);
		}
		widgetMounted = false;
		widgetRequestRender = undefined;
		stopSubagentTicker();
	};

	const syncUi = (ctx: ExtensionContext | undefined, options?: { touchWorkingMessage?: boolean }) => {
		const own = shouldOwnUi(ctx);
		const suppressStandaloneWorkPlan = Boolean(ctx?.hasUI) && mode === "compact" && !isSubagentProcess();
		setUnifiedActivityWidgetActive(suppressStandaloneWorkPlan);

		if (!own) {
			unmountWidget(ctx);
			if (options?.touchWorkingMessage && ctx?.hasUI && !isAntigravityActive(ctx)) {
				ctx.ui.setWorkingMessage();
			}
			return;
		}

		const state = currentWidgetState();
		if (options?.touchWorkingMessage && ctx?.hasUI) {
			ctx.ui.setWorkingMessage(formatWorkingMessage(state));
		}

		if (
			state.steps.length === 0 &&
			state.tools.length === 0 &&
			(state.backgroundJobs?.length ?? 0) === 0 &&
			!state.liveThinking
		) {
			unmountWidget(ctx);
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

	const syncPlanFromSession = (ctx: ExtensionContext) => {
		planSnapshot = readWorkPlanFromBranch(ctx);
	};

	const unsubscribePlan = subscribeWorkPlanSnapshot((snapshot) => {
		planSnapshot = snapshot;
		syncUi(currentCtx, { touchWorkingMessage: running });
	});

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
		description: "Toggle compact activity view (compact | verbose | status). Default: compact.",
		getArgumentCompletions: (prefix) => {
			const clean = prefix.trim().toLowerCase();
			return ["compact", "verbose", "status"]
				.filter((value) => value.startsWith(clean))
				.map((value) => ({ value, label: value }));
		},
		handler: async (args, ctx) => {
			currentCtx = ctx;
			const arg = args.trim().toLowerCase();
			if (arg === "status") {
				ctx.ui.notify(`Activity view: ${mode} (thinking: ${thinkingMode})`, "info");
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
				ctx.ui.notify(`Unknown option "${arg}". Usage: /activity [compact | verbose | status]`, "error");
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

	pi.registerCommand("thinking", {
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
				ctx.ui.notify(`Unknown option "${arg}". Usage: /thinking [full | compact | status]`, "error");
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
					? "Thinking view: compact (1-line thought headlines; /thinking full to expand)"
					: "Thinking view: full (uncondensed thinking blocks)",
				"info",
			);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		currentCtx = ctx;
		activeProvider = ctx.model?.provider;
		running = false;
		liveThinking = undefined;
		runTools.clear();
		toolInvalidators.clear();
		widgetMounted = false;
		widgetRequestRender = undefined;
		stopSubagentTicker();
		syncPlanFromSession(ctx);
		backgroundJobs = getBackgroundSubagentJobs();
		syncUi(ctx, { touchWorkingMessage: false });
	});

	pi.on("session_tree", async (_event, ctx) => {
		currentCtx = ctx;
		activeProvider = ctx.model?.provider;
		running = false;
		liveThinking = undefined;
		runTools.clear();
		syncPlanFromSession(ctx);
		backgroundJobs = getBackgroundSubagentJobs();
		syncUi(ctx, { touchWorkingMessage: false });
	});

	pi.on("model_select", async (event, ctx) => {
		currentCtx = ctx;
		activeProvider = event.model?.provider;
		syncUi(ctx, { touchWorkingMessage: true });
		invalidateTrackedTools();
		if (ctx.hasUI) {
			ctx.ui.setHiddenThinkingLabel();
		}
	});

	pi.on("agent_start", async (_event, ctx) => {
		currentCtx = ctx;
		running = true;
		liveThinking = undefined;
		runTools.clear();
		syncUi(ctx, { touchWorkingMessage: true });
	});

	pi.on("message_update", async (event, ctx) => {
		currentCtx = ctx;
		if (!shouldOwnUi(ctx)) return;
		const nextThinking = extractLiveThinkingFromMessage(event.message);
		if (nextThinking !== liveThinking) {
			liveThinking = nextThinking;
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
		if (event.parentToolCallId) return;
		if (!shouldOwnUi(ctx)) return;
		if (event.toolName === "work_plan" || PASSTHROUGH_TOOLS.has(event.toolName)) return;

		running = true;
		liveThinking = undefined;
		runTools.set(event.toolCallId, {
			id: event.toolCallId,
			name: event.toolName,
			kind: classifyToolKind(event.toolName),
			title: formatToolTitle(event.toolName, event.args, ctx.cwd),
			status: "in_progress",
			startedAt: Date.now(),
		});
		syncUi(ctx, { touchWorkingMessage: true });
	});

	pi.on("tool_execution_update", async (event, ctx) => {
		currentCtx = ctx;
		if (event.parentToolCallId) return;
		if (!shouldOwnUi(ctx)) return;
		if (event.toolName === "work_plan" || PASSTHROUGH_TOOLS.has(event.toolName)) return;

		const children = extractSubagentChildren(event.partialResult?.details);
		if (!children) return;

		let item = runTools.get(event.toolCallId);
		if (!item) {
			item = {
				id: event.toolCallId,
				name: event.toolName,
				kind: classifyToolKind(event.toolName),
				title: formatToolTitle(event.toolName, event.args, ctx.cwd),
				status: "in_progress",
				startedAt: Date.now(),
			};
			runTools.set(event.toolCallId, item);
		}
		item.subagents = children;
		item.title = formatSubagentToolTitle(event.toolName, item.title, children);
		syncUi(ctx, { touchWorkingMessage: true });
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		currentCtx = ctx;
		if (event.parentToolCallId) return;
		if (!shouldOwnUi(ctx)) return;
		if (PASSTHROUGH_TOOLS.has(event.toolName)) return;

		if (event.toolName === "work_plan" && !event.isError) {
			return;
		}

		const children = extractSubagentChildren(event.result?.details);
		const existing = runTools.get(event.toolCallId);
		const status: ActivityToolStatus = event.isError ? "error" : "completed";
		if (existing) {
			existing.status = status;
			if (children) {
				existing.subagents = children;
				existing.title = formatSubagentToolTitle(event.toolName, existing.title, children);
			}
		} else {
			const baseTitle = formatToolTitle(event.toolName, undefined, ctx.cwd);
			runTools.set(event.toolCallId, {
				id: event.toolCallId,
				name: event.toolName,
				kind: classifyToolKind(event.toolName),
				title: children ? formatSubagentToolTitle(event.toolName, baseTitle, children) : baseTitle,
				status,
				subagents: children,
			});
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
		const finishedSteps = planSnapshot.items.map((step) => ({
			title: step.title,
			status: step.status,
		}));

		running = false;
		liveThinking = undefined;
		runTools.clear();
		const own = shouldOwnUi(ctx);
		syncUi(ctx, { touchWorkingMessage: true });

		if (own && finishedTools.length > 0) {
			pi.appendEntry<CompactActivityEntryData>(ACTIVITY_ENTRY_TYPE, {
				tools: finishedTools,
				steps: finishedSteps,
			});
		}
	});

	pi.on("session_shutdown", () => {
		unsubscribePlan();
		unsubscribeBackgroundJobs();
		setUnifiedActivityWidgetActive(false);
		unmountWidget(currentCtx);
		running = false;
		liveThinking = undefined;
		runTools.clear();
		toolInvalidators.clear();
		currentCtx = undefined;
	});
}
