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

export interface ActivityBackgroundJob {
	id: string;
	mode: "single" | "parallel" | "chain" | "command" | "wait";
	automatic: boolean;
	status: string;
	label: string;
	startedAt: string;
	children: ActivitySubagentChild[];
}

// The session's event bus crosses extension loader boundaries without a process-wide
// job list. Only display metadata goes here, never command arguments or output.
export const BACKGROUND_ACTIVITY = "pi-shared:background-activity";
export type BackgroundActivity =
	| { source: "subagents"; jobs: ActivityBackgroundJob[]; failed?: ActivityBackgroundJob }
	| { source: "command"; job: ActivityBackgroundJob };
