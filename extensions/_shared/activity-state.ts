import type { ActivityToolKind } from "./activity-format.ts";

export type ActivityPlanStatus = "todo" | "active" | "done" | "blocked";

export interface ActivityPlanStep {
	id: number;
	title: string;
	status: ActivityPlanStatus;
	blockedBy: number[];
	note?: string;
}

export interface ActivityPlanSnapshot {
	items: ActivityPlanStep[];
	activeId?: number;
}

export type ActivitySubagentStatus =
	| "queued"
	| "starting"
	| "running"
	| "awaiting_answer"
	| "completed"
	| "failed"
	| "canceled";

export interface ActivitySubagentChild {
	agent: string;
	status: ActivitySubagentStatus;
	model?: string;
	task?: string;
	step?: number;
	activeTool?: string;
	activeToolKind?: ActivityToolKind;
	activeToolTitle?: string;
	thinkingSummary?: string;
	lastEvent?: string;
	turns?: number;
	toolCount?: number;
	startedAt?: string;
	completedAt?: string;
}

export interface ActivityBackgroundSubagentJob {
	id: string;
	mode: "single" | "parallel" | "chain";
	status: string;
	label: string;
	startedAt: string;
	children: ActivitySubagentChild[];
}

type PlanListener = (snapshot: ActivityPlanSnapshot) => void;
type OwnerListener = (unifiedActive: boolean) => void;
type BackgroundSubagentsListener = (jobs: ActivityBackgroundSubagentJob[]) => void;

const EMPTY_SNAPSHOT: ActivityPlanSnapshot = { items: [] };

let currentSnapshot: ActivityPlanSnapshot = EMPTY_SNAPSHOT;
let unifiedWidgetActive = false;
let currentBackgroundJobs: ActivityBackgroundSubagentJob[] = [];

const planListeners = new Set<PlanListener>();
const ownerListeners = new Set<OwnerListener>();
const backgroundSubagentsListeners = new Set<BackgroundSubagentsListener>();

export function publishWorkPlanSnapshot(snapshot: ActivityPlanSnapshot): void {
	currentSnapshot = {
		activeId: snapshot.activeId,
		items: snapshot.items.map((item) => ({
			id: item.id,
			title: item.title,
			status: item.status,
			blockedBy: [...item.blockedBy],
			note: item.note,
		})),
	};
	for (const listener of planListeners) {
		listener(currentSnapshot);
	}
}

export function getWorkPlanSnapshot(): ActivityPlanSnapshot {
	return currentSnapshot;
}

export function subscribeWorkPlanSnapshot(listener: PlanListener): () => void {
	planListeners.add(listener);
	return () => {
		planListeners.delete(listener);
	};
}

export function publishBackgroundSubagentJobs(jobs: ActivityBackgroundSubagentJob[]): void {
	currentBackgroundJobs = jobs.map((job) => ({
		...job,
		children: job.children.map((child) => ({ ...child })),
	}));
	for (const listener of backgroundSubagentsListeners) {
		listener(currentBackgroundJobs);
	}
}

export function getBackgroundSubagentJobs(): ActivityBackgroundSubagentJob[] {
	return currentBackgroundJobs;
}

export function subscribeBackgroundSubagentJobs(listener: BackgroundSubagentsListener): () => void {
	backgroundSubagentsListeners.add(listener);
	return () => {
		backgroundSubagentsListeners.delete(listener);
	};
}

export function setUnifiedActivityWidgetActive(active: boolean): void {
	if (unifiedWidgetActive === active) return;
	unifiedWidgetActive = active;
	for (const listener of ownerListeners) {
		listener(unifiedWidgetActive);
	}
}

export function isUnifiedActivityWidgetActive(): boolean {
	return unifiedWidgetActive;
}

export function subscribeUnifiedActivityWidget(listener: OwnerListener): () => void {
	ownerListeners.add(listener);
	return () => {
		ownerListeners.delete(listener);
	};
}

export function resetActivityStateForTests(): void {
	currentSnapshot = EMPTY_SNAPSHOT;
	unifiedWidgetActive = false;
	currentBackgroundJobs = [];
	planListeners.clear();
	ownerListeners.clear();
	backgroundSubagentsListeners.clear();
}
