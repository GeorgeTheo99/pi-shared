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

test("runFreeflowWizard applies exact plan ID after explicit confirmation", async () => {
	const calls: Array<[string, string[]]> = [];
	const notices: string[] = [];
	const ctx = {
		ui: {
			notify: (text: string) => notices.push(text),
			select: async () => "Install / configure Freeflow (recommended)",
			confirm: async () => true,
		},
	} as any;

	await runFreeflowWizard(ctx, async (action, extra) => {
		calls.push([action, extra]);
		return sampleReport({ action });
	});

	assert.deepEqual(calls, [
		["plan", []],
		["apply", ["--yes", "--expected-plan", "f".repeat(64)]],
	]);
	assert.ok(notices.some(n => n.includes("/Applications/Freeflow.app")));
	assert.match(formatFreeflowReport(sampleReport()), /Controller: none/);
});
