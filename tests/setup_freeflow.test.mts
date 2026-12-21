import assert from "node:assert/strict";
import test from "node:test";
import { formatFreeflowReport, runFreeflowWizard } from "../extensions/setup/index.ts";
import { parseFreeflowReport, type FreeflowSetupReport } from "../extensions/setup/backend.ts";

function sampleReport(overrides: Partial<FreeflowSetupReport> = {}): FreeflowSetupReport {
	return {
		schemaVersion: 1,
		component: "freeflow",
		action: "plan",
		ok: true,
		summary: "Offline Freeflow inventory.",
		actions: ["Install Freeflow.app into /Applications/Freeflow.app."],
		warnings: [],
		errors: [],
		nextSteps: [],
		planId: "f".repeat(64),
		evidence: {
			appPath: "/Applications/Freeflow.app",
			installed: false,
			version: null,
			build: null,
			bundleId: null,
			cliPath: "/Applications/Freeflow.app/Contents/MacOS/freeflow",
			cliPresent: false,
			ownership: "missing",
			controller: "none",
			mcpConfigured: false,
			running: "not-tested",
			access: "not-tested",
			permissions: { accessibility: "unknown", screenRecording: "unknown", inputMonitoring: "unknown" },
			desktop: "not-tested",
		},
		...overrides,
	};
}

test("parseFreeflowReport validates schema v1 and rejects malformed reports", () => {
	const parsed = parseFreeflowReport(JSON.stringify(sampleReport()), "plan");
	assert.equal(parsed.component, "freeflow");
	assert.equal(parsed.evidence.ownership, "missing");
	for (const bad of [
		{ ...sampleReport(), schemaVersion: 2 },
		{ ...sampleReport(), component: "peekaboo" },
		{ ...sampleReport(), action: "apply" },
		{ ...sampleReport(), planId: "bad-id" },
		{ ...sampleReport(), evidence: { ...sampleReport().evidence, desktop: "passed" } },
	]) {
		assert.throws(() => parseFreeflowReport(JSON.stringify(bad), "plan"), /Unsupported|malformed/);
	}
});

test("Freeflow ownership changes use the reviewed inventory", async () => {
	for (const adopt of [true, false]) {
		const plan = sampleReport();
		Object.assign(plan.evidence, { installed: true, mcpConfigured: true, ownership: adopt ? "independent" : "managed" });
		const calls: Array<[string, string[]]> = [];
		await runFreeflowWizard({ ui: {
			notify() {},
			select: async (_title: string, items: string[]) => items.find(item => item.startsWith(adopt ? "Adopt" : "Release")),
			confirm: async () => true,
		} } as any, async (action, extra) => { calls.push([action, extra]); return plan; });
		assert.deepEqual(calls, [["plan", []], [adopt ? "adopt" : "release", ["--yes", "--expected-plan", plan.planId]]]);
	}
});

test("runFreeflowWizard applies exact plan ID after explicit confirmation", async () => {
	const calls: Array<[string, string[]]> = [];
	const notices: string[] = [], approvals: string[] = [];
	const ctx = {
		ui: {
			notify: (text: string) => notices.push(text),
			select: async () => "Install / configure Freeflow (recommended)",
			confirm: async (_title: string, text: string) => { approvals.push(text); return true; },
		},
	} as any;

	await runFreeflowWizard(ctx, async (action, extra) => {
		calls.push([action, extra]);
		return action === "apply" ? sampleReport({ action, summary: "Installed.", nextSteps: ["Restart Pi."] }) : sampleReport();
	});

	assert.deepEqual(calls, [
		["plan", []],
		["apply", ["--yes", "--expected-plan", "f".repeat(64)]],
	]);
	assert.equal(approvals.length, 1);
	assert.match(approvals[0], /\/Applications\/Freeflow.app/);
	assert.match(approvals[0], /Accessibility.*Screen Recording.*Input Monitoring/);
	assert.match(approvals[0], /desktop controller/);
	assert.deepEqual(notices, ["Installed.\nRestart Pi."]);
	assert.match(formatFreeflowReport(sampleReport()), /Controller: none/);
});

test("Freeflow install and adoption explain controller switching once before approval; cancel does not apply", async () => {
	for (const adopt of [false, true]) {
		const plan = sampleReport();
		plan.evidence.controller = "peekaboo";
		if (adopt) Object.assign(plan.evidence, { installed: true, ownership: "independent" });
		plan.actions.push("Configure Freeflow MCP in /custom/profile/mcp.json.");
		plan.actions.push("Disable `peekaboo` in mcp.json so only one desktop controller runs (Peekaboo.app is kept).");
		plan.warnings.push("Review this change.");
		const calls: string[] = [], approvals: string[] = [], notices: string[] = [];
		const ctx = { ui: {
			notify: (text: string) => notices.push(text),
			select: async () => adopt ? "Adopt standalone Freeflow into pi-shared updates" : "Install / configure Freeflow (recommended)",
			confirm: async (_title: string, text: string) => { approvals.push(text); return false; },
		} } as any;
		await runFreeflowWizard(ctx, async action => { calls.push(action); return plan; });
		assert.deepEqual(calls, ["plan"]);
		assert.deepEqual(notices, []);
		assert.equal(approvals.length, 1);
		assert.match(approvals[0], /Peekaboo MCP will be disabled/);
		assert.equal(approvals[0].match(/peekaboo/gi)?.length, 1);
		assert.match(approvals[0], /Accessibility.*Screen Recording.*Input Monitoring/);
		assert.match(approvals[0], /Review this change/);
		assert.ok(approvals[0].includes("/custom/profile/mcp.json"));
		if (adopt) assert.match(approvals[0], /standalone updater/);
	}
});
