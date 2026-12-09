import type { ActivityToolKind } from "./activity-format.ts";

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

type BackgroundSubagentsListener = (jobs: ActivityBackgroundSubagentJob[]) => void;

let currentBackgroundJobs: ActivityBackgroundSubagentJob[] = [];

const backgroundSubagentsListeners = new Set<BackgroundSubagentsListener>();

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

export function resetActivityStateForTests(): void {
	currentBackgroundJobs = [];
	backgroundSubagentsListeners.clear();
}
