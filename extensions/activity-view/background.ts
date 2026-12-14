import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { collapseLine, formatElapsedCompact } from "../_shared/activity-format.ts";
import { BACKGROUND_ACTIVITY, type ActivityBackgroundJob, type BackgroundActivity } from "../_shared/activity-state.ts";

export const BACKGROUND_WIDGET_KEY = "background-activity";
const waits = new Map([
	["wait_for_jobs", "Job completion"], ["wait_for_ready", "Service readiness"], ["wait_for_condition", "Condition"],
]);
const failures = new Set(["failed", "timed_out", "lost"]);
const ATTENTION_MS = 30_000;

type Job = ActivityBackgroundJob;
type RenderChildren = (job: Job, theme: Pick<Theme, "fg">, width: number, now: number) => string[];

function category(job: Job) {
	if (failures.has(job.status) || job.status === "awaiting_answer") return "Attention";
	if (job.mode === "wait" || job.status === "waiting") return "Waiting";
	return job.automatic ? "Monitoring" : "Background";
}

function summary(jobs: Job[]): string {
	const counts = new Map<string, number>();
	for (const job of jobs) {
		const key = category(job).toLowerCase();
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return [...counts].map(([key, n]) => `${key} ${n}`).join(" · ");
}

export function renderBackground(jobs: Job[], theme: Pick<Theme, "fg">, width: number, renderChildren: RenderChildren, now = Date.now()): string[] {
	const lines: string[] = [];
	const add = (text: string) => lines.push(truncateToWidth(text, width));
	const owned = jobs.some(job => job.mode !== "wait" && !failures.has(job.status));
	for (const job of jobs.slice(0, 3)) {
		const kind = category(job);
		const attention = kind === "Attention";
		const title = theme.fg(attention ? "warning" : "accent", `${attention ? "⚠" : "◷"} ${kind}`);
		const detail = attention ? job.status.replaceAll("_", " ") : formatElapsedCompact(job.startedAt, undefined, now);
		const follow = kind === "Monitoring" ? (width < 44 ? " · auto" : " · automatic follow-up")
			: kind === "Background" ? (width < 44 ? " · manual" : " · no follow-up") : "";
		const base = `${title} · ${detail}`;
		const header = visibleWidth(base + follow) <= width ? base + theme.fg("dim", follow) : base;
		const warning = width < 25 ? "Exit cancels jobs" : "Exit cancels local jobs";
		const warn = owned && !lines.length;
		const inline = warn && visibleWidth(header) + warning.length + 3 <= width;
		add(header + (inline ? theme.fg("warning", ` · ${warning}`) : ""));
		if (warn && !inline) add(theme.fg("warning", `  ${warning}`));
		const label = collapseLine(job.label.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, " "), 160);
		if (job.children.length > 1) {
			const done = job.children.filter(child => ["completed", "failed", "canceled"].includes(child.status)).length;
			add(`  ${job.mode} (${done}/${job.children.length} done)`);
		} else {
			add(`  ${label || job.mode}`);
		}
		if (job.children.length) lines.push(...renderChildren(job, theme, width, now));
	}
	if (jobs.length > 3) add(theme.fg("dim", `  … +${jobs.length - 3} more`));
	return lines;
}

/** Independent of the current agent turn, compact tool display, and step checklist. */
export function registerBackgroundActivity(pi: ExtensionAPI, renderChildren: RenderChildren): void {
	let ctx: ExtensionContext | undefined;
	let subagents: Job[] = [];
	const active = new Map<string, Job>();
	const pendingWaits = new Map<string, { wait: Job; targets: string[] }>();
	const recent = new Map<string, { job: Job; until: number }>();
	let jobs: Job[] = [];
	let ticker: NodeJS.Timeout | undefined;
	let requestRender: (() => void) | undefined;
	let footer = "";

	function clear() {
		if (!ticker) return;
		clearInterval(ticker);
		ticker = undefined;
		requestRender = undefined;
		footer = "";
		ctx?.ui.setWidget(BACKGROUND_WIDGET_KEY, undefined);
		ctx?.ui.setStatus(BACKGROUND_WIDGET_KEY, undefined);
	}
	function sync(reorder = false) {
		if (!ctx) return;
		jobs = [...active.values(), ...subagents];
		// Don't count a job twice, or promise a wake when a blocking wait will observe it.
		for (const { wait, targets } of pendingWaits.values()) {
			let matched = false;
			jobs = jobs.map(job => {
				if (!targets.includes(job.id)) return job;
				matched = true;
				return { ...job, status: job.status === "awaiting_answer" ? job.status : "waiting" };
			});
			if (!matched) jobs.push(wait);
		}
		for (const item of recent.values()) jobs.push(item.job);
		if (!jobs.length) return clear();
		const order = ["Attention", "Waiting", "Monitoring", "Background"];
		jobs.sort((a, b) => order.indexOf(category(a)) - order.indexOf(category(b)));
		const status = summary(jobs);
		if (status !== footer) {
			footer = status;
			ctx.ui.setStatus(BACKGROUND_WIDGET_KEY, status);
		}
		if (ticker && !reorder) return requestRender?.();
		ctx.ui.setWidget(BACKGROUND_WIDGET_KEY, (tui, theme) => {
			requestRender = () => tui.requestRender();
			return { invalidate() {}, render: width => renderBackground(jobs, theme, width, renderChildren) };
		});
		if (ticker) return;
		ticker = setInterval(() => {
			const size = recent.size;
			for (const [id, item] of recent) if (item.until <= Date.now()) recent.delete(id);
			if (size !== recent.size) sync();
			else requestRender?.();
		}, 1000);
		ticker.unref?.();
	}

	pi.on("session_start", (_event, context) => {
		if (context.hasUI && Number(process.env.PI_SUBAGENT_DEPTH ?? 0) === 0) ctx = context;
	});
	const unsubscribe = pi.events.on(BACKGROUND_ACTIVITY, value => {
		if (!ctx) return;
		const event = value as BackgroundActivity;
		if (event.source === "subagents") subagents = event.jobs;
		else if (event.job.status === "running" || event.job.status === "starting") active.set(event.job.id, event.job);
		else active.delete(event.job.id);
		const job = event.source === "command" ? event.job : event.failed;
		if (job && failures.has(job.status)) recent.set(job.id, { job, until: Date.now() + ATTENTION_MS });
		sync();
	});
	pi.on("tool_execution_start", event => {
		const label = waits.get(event.toolName);
		if (!ctx || !label) return;
		const targets = Array.isArray(event.args?.jobs) ? event.args.jobs : [];
		pendingWaits.set(event.toolCallId, {
			targets,
			wait: { id: event.toolCallId, mode: "wait", label, status: "running", automatic: false,
				startedAt: new Date().toISOString(), children: [] },
		});
		sync();
	});
	pi.on("tool_execution_end", event => {
		if (pendingWaits.delete(event.toolCallId)) sync();
	});
	pi.on("agent_end", () => {
		// Aborted tool calls need not have produced a tool_execution_end event.
		pendingWaits.clear();
		// Pi orders widgets by last mount. Keep the monitor below the final steps update.
		sync(true);
	});
	pi.on("session_shutdown", () => {
		unsubscribe();
		clear();
		ctx = undefined;
	});
}
