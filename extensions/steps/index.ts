import {
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { ANTIGRAVITY_PROVIDER } from "../_shared/antigravity.ts";
import { inspectChildHandoffOrientation } from "../_shared/handoff-state.ts";
import { StringEnum } from "../_shared/string-enum.ts";

export type StepStatus = "pending" | "in_progress" | "done" | "skipped";

export interface StepItem {
	title: string;
	status: StepStatus;
	note?: string;
}

export interface StepsState {
	version: 1;
	steps: StepItem[];
	updatedAt: number;
}

export interface StepsDetails {
	state: StepsState;
}

export const STEPS_STATE_TYPE = "pi-steps-state";
export const STEPS_OPEN_MESSAGE_TYPE = "steps-open";
export const STEPS_RECONCILE_MESSAGE_TYPE = "steps-reconcile";
export const STEPS_WIDGET_KEY = "steps";
export const MAX_STEPS = 12;

// Owned by extensions/goal; read here only to yield during active autopilot goals.
const GOAL_STATE_TYPE = "pi-goal-state";
const VALID_STATUSES = new Set<StepStatus>(["pending", "in_progress", "done", "skipped"]);

const StepInputSchema = Type.Object(
	{
		title: Type.String({
			description: "Short imperative step title (2-8 words), e.g. 'Sync module pins and verify service'.",
		}),
		status: StringEnum(["pending", "in_progress", "done", "skipped"] as const, {
			description:
				"Current status: 'in_progress' for active work, 'pending' for upcoming steps, 'done' once verified, or 'skipped' ONLY when a hard session boundary prevents completion.",
		}),
		note: Type.Optional(
			Type.String({
				description:
					"Required when status is 'skipped' (state the exact hard boundary/command left for the user); optional brief context otherwise.",
			}),
		),
	},
	{ additionalProperties: false },
);

function now(): number {
	return Date.now();
}

function emptyState(): StepsState {
	return { version: 1, steps: [], updatedAt: now() };
}

function clone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function normalizeText(value: string | undefined): string {
	return value?.trim().replace(/\s+/g, " ") ?? "";
}

function isOpenStatus(status: StepStatus): boolean {
	return status === "pending" || status === "in_progress";
}

function isSubagentProcess(): boolean {
	return Number(process.env.PI_SUBAGENT_DEPTH ?? 0) !== 0;
}

function isAntigravityProvider(provider: string | undefined): boolean {
	return provider === ANTIGRAVITY_PROVIDER;
}

function iconFor(status: StepStatus): string {
	switch (status) {
		case "done":
			return "✔";
		case "in_progress":
			return "◼";
		case "skipped":
			return "⊘";
		case "pending":
		default:
			return "◻";
	}
}

function formatStepLine(step: StepItem, theme?: Theme, width = 160): string {
	const icon = iconFor(step.status);
	const suffix = step.note ? ` — ${step.note}` : "";
	const raw = `${icon} ${step.title}${suffix}`;
	if (!theme) return truncateToWidth(raw, width);

	if (step.status === "done") {
		return truncateToWidth(`${theme.fg("success", icon)} ${theme.fg("dim", `${step.title}${suffix}`)}`, width);
	}
	if (step.status === "in_progress") {
		return truncateToWidth(
			`${theme.fg("accent", icon)} ${theme.fg("text", step.title)}${suffix ? theme.fg("muted", suffix) : ""}`,
			width,
		);
	}
	if (step.status === "skipped") {
		return truncateToWidth(
			`${theme.fg("warning", icon)} ${theme.fg("muted", step.title)}${suffix ? theme.fg("dim", suffix) : ""}`,
			width,
		);
	}
	return truncateToWidth(
		`${theme.fg("muted", icon)} ${theme.fg("muted", step.title)}${suffix ? theme.fg("dim", suffix) : ""}`,
		width,
	);
}

function goalActive(ctx: ExtensionContext): boolean {
	let status: unknown;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === GOAL_STATE_TYPE) {
			status = (entry.data as { status?: unknown } | null)?.status;
		}
	}
	return status === "active";
}

function selfHandoffPending(ctx: ExtensionContext): boolean {
	return (
		inspectChildHandoffOrientation(
			ctx.sessionManager.getEntries(),
			ctx.sessionManager.getBranch(),
			ctx.sessionManager.getSessionId(),
			ctx.sessionManager.getSessionFile(),
		).status !== "none"
	);
}

/**
 * True while the reconcile check is still the newest input AND the current
 * assistant response has not called any non-bookkeeping tools alongside
 * `update_steps`. Ensures steered user messages or real follow-up tool work
 * run to completion instead of being cut off by `terminate: true`.
 */
function reconcileOnlyBookkeeping(ctx: ExtensionContext): boolean {
	const branch = ctx.sessionManager.getBranch();
	let sawOtherTool = false;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "message") {
			if (entry.message.role === "user") return false;
			if (entry.message.role === "assistant" && Array.isArray(entry.message.content)) {
				for (const block of entry.message.content) {
					if (block?.type === "toolCall" && (block as { name?: string }).name !== "update_steps") {
						sawOtherTool = true;
					}
				}
			}
		}
		if (entry.type === "custom_message") {
			return entry.customType === STEPS_RECONCILE_MESSAGE_TYPE && !sawOtherTool;
		}
	}
	return false;
}

export default function stepsExtension(pi: ExtensionAPI): void {
	let state: StepsState = emptyState();
	let activeProvider: string | undefined;
	let lastStopReason: string | undefined;
	let notifiedSignature: string | undefined;
	let reconcileRunPending = false;
	let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
	let lastUiCtx: ExtensionContext | undefined;

	const openSteps = (): StepItem[] => state.steps.filter((step) => isOpenStatus(step.status));

	const stepsSignature = (): string =>
		JSON.stringify(state.steps.map(({ title, status, note }) => [title, status, note ?? ""]));

	const formatPlainSteps = (items: StepItem[] = state.steps): string => {
		if (items.length === 0) return "No active steps.";
		return items.map((step) => formatStepLine(step)).join("\n");
	};

	const statusSummary = (): string => {
		const closed = state.steps.filter((step) => !isOpenStatus(step.status)).length;
		return `steps ${closed}/${state.steps.length}`;
	};

	const clearUi = (ctx: ExtensionContext | undefined) => {
		if (!ctx?.hasUI) return;
		ctx.ui.setWidget(STEPS_WIDGET_KEY, undefined);
		ctx.ui.setStatus(STEPS_WIDGET_KEY, undefined);
	};

	const setUi = (ctx: ExtensionContext | undefined) => {
		if (!ctx?.hasUI) return;
		lastUiCtx = ctx;
		const provider = ctx.model?.provider ?? activeProvider;
		if (state.steps.length === 0 || isSubagentProcess() || isAntigravityProvider(provider)) {
			clearUi(ctx);
			return;
		}

		ctx.ui.setStatus(STEPS_WIDGET_KEY, statusSummary());
		ctx.ui.setWidget(STEPS_WIDGET_KEY, (_tui, theme) => ({
			invalidate() {},
			render(width: number) {
				const active = state.steps.find((step) => step.status === "in_progress");
				const header = active ? `✳ ${active.title}…` : `✳ Steps (${statusSummary()})`;
				const lines = [truncateToWidth(theme.fg("accent", header), width)];
				const innerWidth = Math.max(0, width - 2);
				for (const step of state.steps) {
					lines.push(`  ${formatStepLine(step, theme, innerWidth)}`);
				}
				return lines;
			},
		}));
	};

	const save = () => {
		state.updatedAt = now();
		pi.appendEntry(STEPS_STATE_TYPE, clone(state));
	};

	const restore = (ctx: ExtensionContext) => {
		state = emptyState();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== STEPS_STATE_TYPE) continue;
			const data = entry.data as StepsState | null | undefined;
			if (data && Array.isArray(data.steps)) {
				state = clone(data);
			} else {
				state = emptyState();
			}
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		activeProvider = ctx.model?.provider;
		restore(ctx);
		lastStopReason = undefined;
		notifiedSignature = undefined;
		reconcileRunPending = false;
		clearTimeout(reconcileTimer);
		setUi(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		activeProvider = ctx.model?.provider ?? activeProvider;
		restore(ctx);
		setUi(ctx);
	});

	pi.on("model_select", async (event, ctx) => {
		activeProvider = event.model.provider;
		setUi(ctx);
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		activeProvider = ctx.model?.provider ?? activeProvider;
		restore(ctx);
		if (isSubagentProcess() || isAntigravityProvider(activeProvider)) {
			clearUi(ctx);
			return;
		}
		if (selfHandoffPending(ctx)) {
			setUi(ctx);
			return;
		}

		const open = openSteps();
		// Auto-clear a fully completed checklist from an earlier turn so finished
		// plans never linger above the editor on subsequent unrelated prompts.
		if (state.steps.length > 0 && open.length === 0) {
			state = emptyState();
			notifiedSignature = undefined;
			save();
			setUi(ctx);
			return;
		}

		setUi(ctx);
		const signature = stepsSignature();
		if (open.length > 0 && signature !== notifiedSignature && !goalActive(ctx)) {
			notifiedSignature = signature;
			return {
				message: {
					customType: STEPS_OPEN_MESSAGE_TYPE,
					content: `Open steps remain from earlier in this session (${open.length}):\n${formatPlainSteps(open)}\nUpdate or finish them if continuing that task, or replace/clear them with update_steps if this prompt starts unrelated work.`,
					display: false,
				},
			};
		}
	});

	pi.on("agent_start", async (_event, ctx) => {
		activeProvider = ctx.model?.provider ?? activeProvider;
		lastStopReason = undefined;
	});

	pi.on("agent_end", async (event) => {
		const last = [...(event.messages ?? [])].reverse().find((message) => message.role === "assistant");
		lastStopReason = last && "stopReason" in last ? last.stopReason : undefined;
	});

	// When a turn ends normally with open steps, trigger at most one closeout
	// turn per distinct step state so forgotten trailing cleanup gets executed
	// (or explicitly marked skipped with a concrete boundary note).
	pi.on("agent_settled", async (_event, ctx) => {
		activeProvider = ctx.model?.provider ?? activeProvider;
		if (reconcileRunPending) {
			reconcileRunPending = false;
			notifiedSignature = stepsSignature();
			return;
		}
		if (lastStopReason !== "stop") return;
		if (!ctx.hasUI || isSubagentProcess() || isAntigravityProvider(activeProvider)) return;

		clearTimeout(reconcileTimer);
		reconcileTimer = setTimeout(() => {
			reconcileTimer = undefined;
			const provider = ctx.model?.provider ?? activeProvider;
			if (!ctx.isIdle() || selfHandoffPending(ctx) || goalActive(ctx) || isAntigravityProvider(provider)) {
				return;
			}
			const open = openSteps();
			const signature = stepsSignature();
			if (open.length === 0 || signature === notifiedSignature) return;
			notifiedSignature = signature;
			reconcileRunPending = true;
			try {
				pi.sendMessage(
					{
						customType: STEPS_RECONCILE_MESSAGE_TYPE,
						content: [
							`Steps check: the turn ended with ${open.length} unfinished step(s):`,
							formatPlainSteps(open),
							"Close loose ends before finishing:",
							"- If a step is already complete and verified, mark it done with update_steps (a pure status closeout ends immediately).",
							"- If a step can still be completed in this session — including waiting out active runs/deploys with wait_for_condition, or resolving a reversible choice with ask_user — execute it now and mark it done.",
							"- Mark a step skipped (with a note naming the hard boundary and exact verified command if applicable) ONLY when it genuinely cannot run in this session (e.g. missing human credentials, deleting your own active runtime keg, or another live session's unpushed work).",
						].join("\n"),
						display: true,
					},
					{ deliverAs: "followUp", triggerTurn: true },
				);
			} catch {
				reconcileRunPending = false;
			}
		}, 0);
	});

	pi.on("session_shutdown", () => {
		clearTimeout(reconcileTimer);
		try {
			clearUi(lastUiCtx);
		} catch {
			// Ignore UI errors during teardown.
		}
		lastUiCtx = undefined;
	});

	pi.registerCommand("steps", {
		description: "Show or clear the current execution checklist. Usage: /steps [clear]",
		handler: async (args, ctx) => {
			restore(ctx);
			setUi(ctx);
			const verb = args.trim().toLowerCase();
			if (verb === "clear") {
				if (selfHandoffPending(ctx)) {
					ctx.ui.notify(
						"Checklist changes are held until the self-handoff orientation is released by an explicit user message.",
						"warning",
					);
					return;
				}
				state = emptyState();
				notifiedSignature = undefined;
				save();
				setUi(ctx);
				ctx.ui.notify("Steps cleared.", "info");
				return;
			}
			pi.sendMessage({
				customType: "steps",
				content: formatPlainSteps(),
				display: true,
				details: { state: clone(state) } satisfies StepsDetails,
			});
		},
	});

	pi.registerTool(
		defineTool({
			name: "update_steps",
			label: "Update Steps",
			description:
				`Maintain a live checklist of 3-${MAX_STEPS} ordered steps for multi-step tasks (pass [] to clear). Always send the full list; each call replaces the previous list. Every step must be 'done' (or 'skipped' with a concrete hard-boundary note) before your final reply.`,
			promptSnippet:
				"Track a flat ordered checklist (3-12 steps) for multi-step work and close every step before finishing.",
			promptGuidelines: [
				`Use update_steps once you commit to 3-${MAX_STEPS} distinct steps (include verification and final sync/cleanup steps upfront); skip it for 1-2 step edits or pure questions.`,
				"Always send the full ordered list, marking active work 'in_progress' and verified steps 'done'; call it in parallel with the first tool call of a step so it adds no extra turn.",
				"Before your final reply, every step must be 'done' or 'skipped'. Do not mark a step 'skipped' for temporary waits (use wait_for_condition to wait out active runs/deploys) or reversible config choices (use ask_user mid-turn); reserve 'skipped' (with a required note) for hard session boundaries.",
			],
			parameters: Type.Object(
				{
					steps: Type.Array(StepInputSchema, {
						description: `Full ordered list of steps (0-${MAX_STEPS}). Replaces any previous list; pass [] to clear.`,
					}),
				},
				{ additionalProperties: false },
			),
			executionMode: "sequential",
			exposure: "model-only",

			async execute(_id, params, _signal, _onUpdate, ctx) {
				if (!Array.isArray(params.steps)) {
					throw new Error("steps must be an array.");
				}
				if (params.steps.length > MAX_STEPS) {
					throw new Error(
						`update_steps accepts at most ${MAX_STEPS} steps (received ${params.steps.length}); group small tasks into one step.`,
					);
				}

				const normalized: StepItem[] = params.steps.map((raw, index) => {
					if (!raw || typeof raw !== "object") {
						throw new Error(`Step ${index + 1} must be an object.`);
					}
					const title = normalizeText(raw.title);
					if (!title) {
						throw new Error(`Step ${index + 1} must have a non-empty title.`);
					}
					const status = raw.status as StepStatus;
					if (!VALID_STATUSES.has(status)) {
						throw new Error(
							`Step "${title}" has invalid status "${String(raw.status)}"; expected pending, in_progress, done, or skipped.`,
						);
					}
					const note = normalizeText(raw.note) || undefined;
					if (status === "skipped" && !note) {
						throw new Error(
							`Skipped step "${title}" requires a short note stating the hard boundary that prevents completing it in this session.`,
						);
					}
					return { title, status, ...(note ? { note } : {}) };
				});

				state = { version: 1, steps: normalized, updatedAt: now() };
				save();
				setUi(ctx);

				const shouldTerminate =
					reconcileRunPending && openSteps().length === 0 && reconcileOnlyBookkeeping(ctx);

				return {
					content: [{ type: "text" as const, text: formatPlainSteps() }],
					details: { state: clone(state) } satisfies StepsDetails,
					...(shouldTerminate ? { terminate: true } : {}),
				};
			},

			renderCall(args, theme) {
				const items = Array.isArray(args?.steps) ? args.steps : [];
				const closed = items.filter(
					(step) => step && (step.status === "done" || step.status === "skipped"),
				).length;
				const active = items.find((step) => step && step.status === "in_progress");
				const summary = items.length === 0 ? "clear" : `${closed}/${items.length}`;
				const bits = [theme.fg("toolTitle", theme.bold("update_steps ")), theme.fg("muted", summary)];
				if (active?.title) bits.push(theme.fg("dim", ` — ${normalizeText(String(active.title))}`));
				return new Text(bits.join(""), 0, 0);
			},

			renderResult(toolResult, { expanded }, theme) {
				const details = toolResult.details as StepsDetails | undefined;
				if (!details?.state) {
					const first = toolResult.content[0];
					return new Text(first?.type === "text" ? first.text : "", 0, 0);
				}
				const items = details.state.steps;
				if (items.length === 0) return new Text(theme.fg("dim", "No active steps"), 0, 0);
				const visible = expanded ? items : items.slice(0, 6);
				const lines = visible.map((step) => formatStepLine(step, theme, 160));
				if (!expanded && items.length > visible.length) {
					lines.push(theme.fg("dim", `… ${items.length - visible.length} more`));
				}
				return new Text(lines.join("\n"), 0, 0);
			},
		}),
	);
}
