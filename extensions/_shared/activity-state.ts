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

type PlanListener = (snapshot: ActivityPlanSnapshot) => void;
type OwnerListener = (unifiedActive: boolean) => void;

const EMPTY_SNAPSHOT: ActivityPlanSnapshot = { items: [] };

let currentSnapshot: ActivityPlanSnapshot = EMPTY_SNAPSHOT;
let unifiedWidgetActive = false;

const planListeners = new Set<PlanListener>();
const ownerListeners = new Set<OwnerListener>();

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
	planListeners.clear();
	ownerListeners.clear();
}
