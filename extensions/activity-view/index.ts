import { isAbsolute, relative, resolve, sep } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	Theme,
	ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Box, type Component, Text, truncateToWidth } from "@earendil-works/pi-tui";
import {
	type ActivityPlanSnapshot,
	type ActivityPlanStep,
	getWorkPlanSnapshot,
	setUnifiedActivityWidgetActive,
	subscribeWorkPlanSnapshot,
} from "../_shared/activity-state.ts";
import { ANTIGRAVITY_PROVIDER } from "../_shared/antigravity.ts";

export const ACTIVITY_WIDGET_KEY = "activity-view";
export const ACTIVITY_ENTRY_TYPE = "compact-activity";
export const MAX_WIDGET_STEP_LINES = 6;
export const MAX_WIDGET_TOOL_LINES = 6;

const WORK_PLAN_ENTRY_TYPE = "pi-work-plan-state";
const MAX_TOOL_TITLE_CHARS = 100;
const MAX_WORKING_MESSAGE_CHARS = 72;
const MAX_FAILED_PREVIEW_LINES = 2;
const MAX_TRACKED_INVALIDATORS = 500;
const FALLBACK_PREVIEW_LINES = 10;

const PASSTHROUGH_TOOLS = new Set(["ask_user"]);

export type ActivityViewMode = "compact" | "verbose";
export type ActivityToolKind = "execute" | "read" | "edit" | "search" | "agent" | "browser" | "plan" | "tool";
export type ActivityToolStatus = "in_progress" | "completed" | "error";

export interface ActivityToolItem {
	id: string;
	name: string;
	kind: ActivityToolKind;
	title: string;
	status: ActivityToolStatus;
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

function isSubagentProcess(env: NodeJS.ProcessEnv = process.env): boolean {
	return Number(env.PI_SUBAGENT_DEPTH ?? 0) > 0;
}

function collapseLine(value: string, maxChars = MAX_TOOL_TITLE_CHARS): string {
	const cleaned = value.replace(/\s+/g, " ").trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function firstMeaningfulLine(value: string): string {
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
	if (name === "work_plan") return "plan";
	if (
		name === "bash" ||
		name === "powershell" ||
		name.startsWith("command_") ||
		name === "jobs_run" ||
		name === "jobs_ship" ||
		name === "verify" ||
		name.startsWith("verify_")
	) {
		return "execute";
	}
	if (
		name === "read" ||
		name === "ls" ||
		name === "memory_read" ||
		name === "tool_result_recall" ||
		name === "jobs_list" ||
		name === "jobs_get"
	) {
		return "read";
	}
	if (
		name === "edit" ||
		name === "write" ||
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
		name === "deep_research" ||
		name === "tool_search" ||
		name.startsWith("software_kb") ||
		name.startsWith("code_intel")
	) {
		return "search";
	}
	if (
		name.startsWith("subagent_") ||
		name.startsWith("panel_") ||
		name.startsWith("workflow") ||
		name === "send_to_session" ||
		name === "list_sessions" ||
		name.startsWith("wait_for")
	) {
		return "agent";
	}
	if (name.startsWith("browser_") || name.startsWith("app_") || name.startsWith("peekaboo")) {
		return "browser";
	}
	return "tool";
}

export function formatToolTitle(toolName: string, rawArgs: unknown, cwd?: string): string {
	const name = toolName.trim() || "tool";
	const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
		? (rawArgs as Record<string, unknown>)
		: {};

	switch (name.toLowerCase()) {
		case "bash":
		case "powershell": {
			const cmd = stringArg(args, "command", "CommandLine");
			return cmd ? collapseLine(firstMeaningfulLine(cmd)) : name;
		}
		case "read": {
			const rawPath = stringArg(args, "path", "file_path", "file");
			if (!rawPath) return "read";
			const displayPath = formatRelativePath(rawPath, cwd);
			const offset = numberArg(args, "offset");
			const limit = numberArg(args, "limit");
			if (offset !== undefined && limit !== undefined) {
				return collapseLine(`${displayPath}:${offset}-${offset + Math.max(0, limit - 1)}`);
			}
			if (offset !== undefined) return collapseLine(`${displayPath}:${offset}+`);
			return collapseLine(displayPath);
		}
		case "edit":
		case "write": {
			const rawPath = stringArg(args, "path", "file_path", "file");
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
			const list = Array.isArray(args.tasks) ? args.tasks : Array.isArray(args.steps) ? args.steps : undefined;
			if (list && list.length > 0) return `${name} (${list.length} tasks)`;
			return name;
		}
		case "memory_read":
		case "memory_write": {
			const action = stringArg(args, "action");
			const section = stringArg(args, "section");
			const detail = [action, section].filter(Boolean).join(" ");
			return detail ? collapseLine(`${name}: ${detail}`) : name;
		}
		case "work_plan": {
			const action = stringArg(args, "action");
			return action ? `work_plan ${action}` : "work_plan";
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

export function formatWorkingMessage(state: ActivityWidgetState): string | undefined {
	if (!state.running) return undefined;
	const activeTool = [...state.tools].reverse().find((tool) => tool.status === "in_progress");
	if (activeTool) {
		return `${collapseLine(`[${activeTool.kind}] ${activeTool.title}`, MAX_WORKING_MESSAGE_CHARS)}…`;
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
): string[] {
	if (state.steps.length === 0 && state.tools.length === 0) {
		return [];
	}

	const lines: string[] = [];
	const activeTool = [...state.tools].reverse().find((tool) => tool.status === "in_progress");
	const activeStep = state.steps.find((step) => state.activeStepId === step.id || step.status === "active");

	const header = activeTool
		? `Activity: ${activeTool.title}`
		: activeStep
			? `Work plan: ${activeStep.title}`
			: state.tools.length > 0
				? "Activity"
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
	let currentCtx: ExtensionContext | undefined;
	let activeProvider: string | undefined;
	let running = false;
	let planSnapshot: ActivityPlanSnapshot = getWorkPlanSnapshot();
	const runTools = new Map<string, ActivityToolItem>();
	const toolInvalidators = new Map<string, () => void>();
	let widgetMounted = false;
	let widgetRequestRender: (() => void) | undefined;

	const isAntigravityActive = (ctx: ExtensionContext | undefined): boolean =>
		(activeProvider ?? ctx?.model?.provider) === ANTIGRAVITY_PROVIDER;

	const shouldOwnUi = (ctx: ExtensionContext | undefined): boolean =>
		Boolean(ctx?.hasUI) && mode === "compact" && !isAntigravityActive(ctx) && !isSubagentProcess();

	const shouldCollapseTools = (): boolean =>
		mode === "compact" && !isAntigravityActive(currentCtx);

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
	});

	const unmountWidget = (ctx: ExtensionContext | undefined) => {
		if (widgetMounted && ctx?.hasUI) {
			ctx.ui.setWidget(ACTIVITY_WIDGET_KEY, undefined);
		}
		widgetMounted = false;
		widgetRequestRender = undefined;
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

		if (state.steps.length === 0 && state.tools.length === 0) {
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
						},
					};
				},
				{ placement: "aboveEditor" },
			);
			return;
		}

		widgetRequestRender?.();
	};

	const syncPlanFromSession = (ctx: ExtensionContext) => {
		planSnapshot = readWorkPlanFromBranch(ctx);
	};

	const unsubscribePlan = subscribeWorkPlanSnapshot((snapshot) => {
		planSnapshot = snapshot;
		syncUi(currentCtx, { touchWorkingMessage: running });
	});

	pi.registerToolRenderer((toolName, next) => {
		if (PASSTHROUGH_TOOLS.has(toolName)) {
			return next();
		}
		return createCompactToolRenderer(toolName, next(), shouldCollapseTools, trackInvalidator);
	});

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
				ctx.ui.notify(`Activity view: ${mode}`, "info");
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

	pi.on("session_start", async (_event, ctx) => {
		currentCtx = ctx;
		activeProvider = ctx.model?.provider;
		running = false;
		runTools.clear();
		toolInvalidators.clear();
		widgetMounted = false;
		widgetRequestRender = undefined;
		syncPlanFromSession(ctx);
		syncUi(ctx, { touchWorkingMessage: false });
	});

	pi.on("session_tree", async (_event, ctx) => {
		currentCtx = ctx;
		activeProvider = ctx.model?.provider;
		running = false;
		runTools.clear();
		syncPlanFromSession(ctx);
		syncUi(ctx, { touchWorkingMessage: false });
	});

	pi.on("model_select", async (event, ctx) => {
		currentCtx = ctx;
		activeProvider = event.model?.provider;
		syncUi(ctx, { touchWorkingMessage: true });
		invalidateTrackedTools();
	});

	pi.on("agent_start", async (_event, ctx) => {
		currentCtx = ctx;
		running = true;
		runTools.clear();
		syncUi(ctx, { touchWorkingMessage: true });
	});

	pi.on("tool_execution_start", async (event, ctx) => {
		currentCtx = ctx;
		if (event.parentToolCallId) return;
		if (!shouldOwnUi(ctx)) return;
		if (event.toolName === "work_plan" || PASSTHROUGH_TOOLS.has(event.toolName)) return;

		running = true;
		runTools.set(event.toolCallId, {
			id: event.toolCallId,
			name: event.toolName,
			kind: classifyToolKind(event.toolName),
			title: formatToolTitle(event.toolName, event.args, ctx.cwd),
			status: "in_progress",
		});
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

		const existing = runTools.get(event.toolCallId);
		const status: ActivityToolStatus = event.isError ? "error" : "completed";
		if (existing) {
			existing.status = status;
		} else {
			runTools.set(event.toolCallId, {
				id: event.toolCallId,
				name: event.toolName,
				kind: classifyToolKind(event.toolName),
				title: formatToolTitle(event.toolName, undefined, ctx.cwd),
				status,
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
		const finishedTools = [...runTools.values()].map((tool) => ({
			...tool,
			status: tool.status === "in_progress" ? unfinishedStatus : tool.status,
		}));
		const finishedSteps = planSnapshot.items.map((step) => ({
			title: step.title,
			status: step.status,
		}));

		running = false;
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
		setUnifiedActivityWidgetActive(false);
		unmountWidget(currentCtx);
		running = false;
		runTools.clear();
		toolInvalidators.clear();
		currentCtx = undefined;
	});
}
