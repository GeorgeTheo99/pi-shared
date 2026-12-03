import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { resetActivityStateForTests } from "../extensions/_shared/activity-state.ts";
import activityView, {
	ACTIVITY_ENTRY_TYPE,
	ACTIVITY_WIDGET_KEY,
	buildVisibleStepRows,
	classifyToolKind,
	createCompactToolRenderer,
	formatActivityEntrySummary,
	formatToolTitle,
	formatWorkingMessage,
	parseInitialActivityMode,
	renderActivityEntryLines,
	renderActivityWidgetLines,
} from "../extensions/activity-view/index.ts";
import workPlan from "../extensions/work-plan/index.ts";

const fakeTheme: any = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

function makeAssistantMessage(model: any, content: any[], stopReason = content.some((b) => b.type === "toolCall") ? "toolUse" : "stop") {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: Date.now(),
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		content,
	};
}

function completion(model: any, content: any[]) {
	const stream = createAssistantMessageEventStream();
	const done: any = makeAssistantMessage(model, content);
	stream.push({ type: "done", reason: done.stopReason, message: done });
	stream.end();
	return stream;
}

test("pure helpers: mode parsing, tool kind classification, and concise tool titles", () => {
	assert.equal(parseInitialActivityMode({}), "compact");
	assert.equal(parseInitialActivityMode({ PI_ACTIVITY_VIEW: "compact" }), "compact");
	assert.equal(parseInitialActivityMode({ PI_ACTIVITY_VIEW: "verbose" }), "verbose");
	assert.equal(parseInitialActivityMode({ PI_ACTIVITY_VIEW: "0" }), "verbose");
	assert.equal(parseInitialActivityMode({ PI_ACTIVITY_VIEW: "off" }), "verbose");

	assert.equal(classifyToolKind("bash"), "execute");
	assert.equal(classifyToolKind("read"), "read");
	assert.equal(classifyToolKind("edit"), "edit");
	assert.equal(classifyToolKind("grep"), "search");
	assert.equal(classifyToolKind("subagent_run"), "agent");
	assert.equal(classifyToolKind("browser_inspect"), "browser");
	assert.equal(classifyToolKind("work_plan"), "plan");
	assert.equal(classifyToolKind("custom_mcp_tool"), "tool");

	assert.equal(formatToolTitle("bash", { command: "# comment\nnpm run test:docs\necho done" }), "npm run test:docs");
	assert.equal(formatToolTitle("read", { path: "/repo/src/app.ts", offset: 10, limit: 20 }, "/repo"), "src/app.ts:10-29");
	assert.equal(formatToolTitle("edit", { path: "/repo/src/app.ts" }, "/repo"), "src/app.ts");
	assert.equal(formatToolTitle("grep", { pattern: "setWidget", path: "/repo/extensions" }, "/repo"), "/setWidget/ in extensions");
	assert.equal(formatToolTitle("subagent_run", { agent: "scout", task: "Map UI components\nwith details" }), "scout: Map UI components");
	assert.equal(formatToolTitle("custom_mcp_tool", { title: "Check staging health" }), "custom_mcp_tool: Check staging health");
});

test("pure helpers: smart step windowing keeps active step visible and respects width truncation", () => {
	const steps = Array.from({ length: 9 }, (_, i) => ({
		id: i + 1,
		title: `Step ${i + 1} with a long descriptive label for testing truncation`,
		status: (i < 6 ? "done" : i === 6 ? "active" : "todo") as "done" | "active" | "todo",
		blockedBy: i === 8 ? [7] : [],
	}));

	const { rows, hiddenAfter } = buildVisibleStepRows(steps, 7, 6);
	assert.equal(rows[0].kind, "summary");
	if (rows[0].kind === "summary") assert.equal(rows[0].count, 5);
	assert.equal(rows.some((r) => r.kind === "step" && r.step.id === 7 && r.isActive), true);
	assert.equal(hiddenAfter, 0);

	const tools = Array.from({ length: 10 }, (_, i) => ({
		id: `t-${i + 1}`,
		name: "bash",
		kind: "execute" as const,
		title: `Run verification command number ${i + 1}`,
		status: (i === 9 ? "in_progress" : i === 7 ? "error" : "completed") as "in_progress" | "error" | "completed",
	}));

	const state = { running: true, steps, activeStepId: 7, tools };
	assert.equal(formatWorkingMessage(state), "[execute] Run verification command number 10…");

	const lines = renderActivityWidgetLines(state, fakeTheme, 50);
	assert.match(lines[0], /^Activity: Run verification command number 10/);
	assert.equal(lines.some((line) => line.includes("✓ 5 earlier steps done")), true);
	assert.equal(lines.some((line) => line.includes("… 4 earlier tools")), true);
	assert.equal(lines.some((line) => line.includes("✗ [execute] Run verification command number 8")), true);
	assert.equal(lines.some((line) => line.includes("⋯ [execute] Run verification command number 10")), true);
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= 50, `Expected line <= 50 cells: ${line}`);
	}
});

test("pure helpers: collapsed vs expanded activity entry formatting surfaces failures", () => {
	const data = {
		tools: [
			{ id: "1", name: "read", kind: "read" as const, title: "index.ts", status: "completed" as const },
			{ id: "2", name: "bash", kind: "execute" as const, title: "npm test", status: "error" as const },
			{ id: "3", name: "bash", kind: "execute" as const, title: "npm run typecheck", status: "error" as const },
			{ id: "4", name: "bash", kind: "execute" as const, title: "npm run lint", status: "error" as const },
		],
		steps: [
			{ title: "Edit", status: "done" },
			{ title: "Verify", status: "active" },
		],
	};

	assert.equal(formatActivityEntrySummary(data), "4 tools (3 failed), 1/2 steps done");

	const collapsed = renderActivityEntryLines(data, false, "ctrl+o to expand", fakeTheme);
	assert.equal(collapsed[0], "Activity: 4 tools (3 failed), 1/2 steps done (ctrl+o to expand)");
	assert.equal(collapsed.some((line) => line.includes("✗ [execute] npm test")), true);
	assert.equal(collapsed.some((line) => line.includes("✗ [execute] npm run typecheck")), true);
	assert.equal(collapsed.some((line) => line.includes("+1 more failed")), true);

	const expanded = renderActivityEntryLines(data, true, "ctrl+o to expand", fakeTheme);
	assert.deepEqual(expanded, ["Activity: 4 tools (3 failed), 1/2 steps done"]);
});

test("createCompactToolRenderer hides collapsed calls, preserves lastComponent when expanded, and wraps in Box", () => {
	let collapsed = true;
	let callLastSeen: any = "unset";
	let resultLastSeen: any = "unset";
	const invalidators = new Map<string, () => void>();

	const base = {
		renderCall(args: any, _theme: any, context: any) {
			callLastSeen = context.lastComponent;
			const text = context.lastComponent ?? new Text("", 0, 0);
			text.setText(`$ ${args.command}`);
			return text;
		},
		renderResult(result: any, _options: any, _theme: any, context: any) {
			resultLastSeen = context.lastComponent;
			const text = context.lastComponent ?? new Text("", 0, 0);
			text.setText(result.content[0]?.text ?? "");
			return text;
		},
	};

	const wrapped = createCompactToolRenderer(
		"bash",
		base as any,
		() => collapsed,
		(id, fn) => invalidators.set(id, fn),
	);
	assert.equal(wrapped.renderShell, "self");

	const state: Record<string, unknown> = {};
	const makeCtx = (expanded: boolean) => ({
		args: { command: "echo hi" },
		toolCallId: "call-1",
		invalidate: () => {},
		lastComponent: undefined,
		state,
		cwd: "/tmp",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded,
		showImages: true,
		isError: false,
		outputPad: 1,
		keyText: () => "ctrl+o",
		keyHint: () => "ctrl+o to expand",
	});

	// Collapsed: renders 0 lines and never invokes base renderer
	const collapsedCall = wrapped.renderCall!({ command: "echo hi" }, fakeTheme, makeCtx(false) as any);
	const collapsedResult = wrapped.renderResult!({ content: [{ type: "text", text: "hi" }], details: {} }, { expanded: false, isPartial: false }, fakeTheme, makeCtx(false) as any);
	assert.deepEqual(collapsedCall.render(80), []);
	assert.deepEqual(collapsedResult.render(80), []);
	assert.equal(callLastSeen, "unset");
	assert.equal(resultLastSeen, "unset");
	assert.equal(invalidators.has("call-1"), true);

	// Expanded (Ctrl+O): delegates to base, wraps call + result in single Box, preserves inner lastComponent on re-render
	const expandedCall1 = wrapped.renderCall!({ command: "echo hi" }, fakeTheme, makeCtx(true) as any);
	const expandedRes1 = wrapped.renderResult!({ content: [{ type: "text", text: "hi" }], details: {} }, { expanded: true, isPartial: false }, fakeTheme, makeCtx(true) as any);
	assert.equal(callLastSeen, undefined);
	assert.equal(resultLastSeen, undefined);
	assert.deepEqual(expandedRes1.render(80), []);
	const renderedLines1 = expandedCall1.render(80).join("\n");
	assert.match(renderedLines1, /\$ echo hi/);
	assert.match(renderedLines1, /hi/);

	// Second expanded render reuses inner Text instances instead of passing EMPTY_COMPONENT or Box
	const expandedCall2 = wrapped.renderCall!({ command: "echo bye" }, fakeTheme, makeCtx(true) as any);
	wrapped.renderResult!({ content: [{ type: "text", text: "bye" }], details: {} }, { expanded: true, isPartial: false }, fakeTheme, makeCtx(true) as any);
	assert.ok(callLastSeen instanceof Text);
	assert.ok(resultLastSeen instanceof Text);
	const renderedLines2 = expandedCall2.render(80).join("\n");
	assert.match(renderedLines2, /\$ echo bye/);
	assert.match(renderedLines2, /bye/);

	// Verbose mode (collapsed = false) renders inline even when expanded = false
	collapsed = false;
	const verboseCall = wrapped.renderCall!({ command: "echo verbose" }, fakeTheme, makeCtx(false) as any);
	wrapped.renderResult!({ content: [{ type: "text", text: "verbose" }], details: {} }, { expanded: false, isPartial: false }, fakeTheme, makeCtx(false) as any);
	assert.match(verboseCall.render(80).join("\n"), /\$ echo verbose/);
});

test("real SDK: unified widget combines work_plan + rolling tool tail, persists summary, and /activity toggles cleanly", { timeout: 20000 }, async () => {
	resetActivityStateForTests();
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-activity-view-sdk-")));
	writeFileSync(join(dir, "sample.txt"), "hello world\n");
	const previousDepth = process.env.PI_SUBAGENT_DEPTH;
	const previousEnv = process.env.PI_ACTIVITY_VIEW;
	process.env.PI_SUBAGENT_DEPTH = "0";
	delete process.env.PI_ACTIVITY_VIEW;
	const origFetch = globalThis.fetch;
	globalThis.fetch = async () => { throw new Error("Network forbidden in this fixture"); };

	let session: any;
	const errors: any[] = [];
	const widgets = new Map<string, any>();
	const widgetCalls: Array<{ key: string; set: boolean }> = [];
	const workingMessages: Array<string | undefined> = [];
	const notifications: string[] = [];
	let renderRequests = 0;
	const fakeTui: any = { requestRender: () => { renderRequests++; } };

	const ui: any = {
		notify: (msg: string) => notifications.push(msg),
		onTerminalInput: () => () => {},
		setStatus: () => undefined,
		setWorkingMessage: (msg?: string) => workingMessages.push(msg),
		setWorkingVisible: () => undefined,
		setWorkingIndicator: () => undefined,
		setHiddenThinkingLabel: () => undefined,
		setWidget: (key: string, content: any) => {
			widgetCalls.push({ key, set: content !== undefined });
			if (content === undefined) {
				const existing = widgets.get(key);
				existing?.dispose?.();
				widgets.delete(key);
				return;
			}
			const component = typeof content === "function" ? content(fakeTui, fakeTheme) : content;
			widgets.set(key, component);
		},
		setFooter: () => undefined,
		setHeader: () => undefined,
		setTitle: () => undefined,
		pasteToEditor: () => undefined,
		setEditorText: () => undefined,
		addAutocompleteProvider: () => undefined,
		setEditorComponent: () => undefined,
		setToolsExpanded: () => undefined,
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		custom: async () => undefined,
		editor: async () => undefined,
		getEditorText: () => "",
		getEditorComponent: () => undefined,
		getAllThemes: () => [],
		getTheme: () => undefined,
		getToolsExpanded: () => false,
		setTheme: () => ({ success: false, error: "fixture" }),
	};

	try {
		const runtime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: join(dir, "models.json"),
			modelsStorePath: join(dir, "models-store.json"),
			allowModelNetwork: false,
		});
		const model = runtime.getModel("openai", "gpt-4o");
		assert(model);
		await runtime.setRuntimeApiKey("openai", "local-fixture-not-a-real-key");

		const settingsManager = SettingsManager.inMemory(
			{ compaction: { enabled: false }, retry: { enabled: false } },
			{ projectTrusted: true },
		);
		const loader = new DefaultResourceLoader({
			cwd: dir,
			agentDir: dir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [workPlan, activityView],
		});
		await loader.reload();

		({ session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			resourceLoader: loader,
			modelRuntime: runtime,
			model,
			settingsManager,
			sessionManager: SessionManager.create(dir, join(dir, "sessions")),
		}));
		await session.bindExtensions({ uiContext: ui, onError: (error: any) => errors.push(error) });

		// Capture widget snapshot during a multi-tool run (8 reads + work_plan)
		let midRunLines: string[] = [];
		let turn = 0;
		session.agent.streamFunction = (m: any) => {
			turn++;
			if (turn === 1) {
				return completion(m, [
					{
						type: "toolCall",
						id: "plan-1",
						name: "work_plan",
						arguments: {
							action: "set",
							items: [
								{ title: "Inspect sample file", status: "active" },
								{ title: "Summarize findings", status: "todo" },
							],
						},
					},
				]);
			}
			if (turn === 2) {
				return completion(
					m,
					Array.from({ length: 8 }, (_, idx) => ({
						type: "toolCall",
						id: `read-${idx + 1}`,
						name: "read",
						arguments: { path: join(dir, "sample.txt") },
					})),
				);
			}
			if (turn === 3) {
				// Snapshot the unified widget right after tools finished, before final answer closes the run
				const activeWidget = widgets.get(ACTIVITY_WIDGET_KEY);
				if (activeWidget) {
					midRunLines = activeWidget.render(80);
				}
				return completion(m, [
					{
						type: "toolCall",
						id: "plan-2",
						name: "work_plan",
						arguments: { action: "complete", ids: [1, 2] },
					},
				]);
			}
			return completion(m, [{ type: "text", text: "All done." }]);
		};

		await session.prompt("Inspect sample.txt");

		// No duplicate standalone work-plan widget while unified activity widget is active
		assert.equal(widgets.has("work-plan"), false);
		assert.equal(widgets.has(ACTIVITY_WIDGET_KEY), true);

		// Mid-run widget had both work plan steps AND rolling tool tail (8 reads -> "… 2 earlier tools" + 6 visible)
		assert.equal(midRunLines.some((line) => line.includes("Inspect sample file")), true);
		assert.equal(midRunLines.some((line) => line.includes("… 2 earlier tools")), true);
		assert.equal(midRunLines.filter((line) => line.includes("[read] sample.txt")).length, 6);
		// Widget mounted once and updated via requestRender (no teardown/recreate churn per tool)
		const activityMounts = widgetCalls.filter((call) => call.key === ACTIVITY_WIDGET_KEY && call.set);
		assert.equal(activityMounts.length, 1);
		assert.ok(renderRequests > 0);

		// Working message updated during run and cleared on agent_end
		assert.equal(workingMessages.some((msg) => typeof msg === "string" && msg.includes("[read] sample.txt")), true);
		assert.equal(workingMessages.at(-1), undefined);

		// Persisted compact-activity entry appended with all 8 read tools (work_plan calls excluded from tool tail)
		const activityEntries = session.sessionManager.getEntries().filter((entry: any) => entry.customType === ACTIVITY_ENTRY_TYPE);
		assert.equal(activityEntries.length, 1);
		assert.equal(activityEntries[0].data.tools.length, 8);
		assert.equal(activityEntries[0].data.steps.length, 2);

		// Resolved tool renderer wraps built-in tools cleanly and leaves ask_user untouched
		const resolvedBash = session.extensionRunner.resolveToolRenderers("bash", () => ({
			renderCall: () => new Text("$ ls", 0, 0),
			renderResult: () => new Text("out", 0, 0),
		}));
		assert.equal(resolvedBash?.renderShell, "self");
		const resolvedAskUser = session.extensionRunner.resolveToolRenderers("ask_user", () => ({
			renderCall: () => new Text("ask_user", 0, 0),
		}));
		assert.equal(resolvedAskUser?.renderShell, undefined);

		// Toggling /activity verbose hands widget ownership back to work-plan
		const activityCmd = session.extensionRunner.getCommand("activity");
		assert.ok(activityCmd);
		await activityCmd.handler("verbose", {
			cwd: dir,
			hasUI: true,
			model,
			sessionManager: session.sessionManager,
			ui,
		} as any);
		assert.equal(widgets.has(ACTIVITY_WIDGET_KEY), false);
		assert.equal(widgets.has("work-plan"), true);

		// Toggling back to compact reclaims unified widget ownership cleanly
		await activityCmd.handler("compact", {
			cwd: dir,
			hasUI: true,
			model,
			sessionManager: session.sessionManager,
			ui,
		} as any);
		assert.equal(widgets.has(ACTIVITY_WIDGET_KEY), true);
		assert.equal(widgets.has("work-plan"), false);

		// Switching model to antigravity yields widget cleanly
		await session.extensionRunner.emit({
			type: "model_select",
			model: { ...model, provider: "antigravity" },
			previousModel: model,
			source: "set",
		});
		assert.equal(widgets.has(ACTIVITY_WIDGET_KEY), false);
		assert.equal(widgets.has("work-plan"), false);
		assert.deepEqual(errors, []);
	} finally {
		if (session) {
			await session.abort();
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "exit" });
			session.dispose();
		}
		for (const widget of widgets.values()) {
			widget?.dispose?.();
		}
		widgets.clear();
		resetActivityStateForTests();
		globalThis.fetch = origFetch;
		if (previousDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
		else process.env.PI_SUBAGENT_DEPTH = previousDepth;
		if (previousEnv === undefined) delete process.env.PI_ACTIVITY_VIEW;
		else process.env.PI_ACTIVITY_VIEW = previousEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});
