import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	InteractiveMode,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import {
	publishBackgroundSubagentJobs,
	resetActivityStateForTests,
} from "../extensions/_shared/activity-state.ts";
import {
	extractThinkingHeadline,
	extractThinkingHeadlines,
	formatElapsedCompact,
	shortModelLabel,
} from "../extensions/_shared/activity-format.ts";
import activityView, {
	ACTIVITY_ENTRY_TYPE,
	ACTIVITY_WIDGET_KEY,
	classifyToolKind,
	createCompactToolRenderer,
	extractCodemodeCalls,
	extractLiveThinkingFromMessage,
	extractSubagentChildren,
	formatActivityEntrySummary,
	formatCodemodeCallTitle,
	formatCodemodeToolTitle,
	formatCompactThinkingMarkdown,
	formatDurationCompact,
	formatSubagentToolTitle,
	formatToolTitle,
	formatWorkingMessage,
	parseInitialActivityMode,
	parseInitialThinkingMode,
	renderActivityEntryLines,
	renderActivityWidgetLines,
	summarizeCodemodeScript,
} from "../extensions/activity-view/index.ts";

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
	assert.equal(classifyToolKind("codemode"), "execute");
	assert.equal(classifyToolKind("read"), "read");
	assert.equal(classifyToolKind("web_fetch"), "read");
	assert.equal(classifyToolKind("edit"), "edit");
	assert.equal(classifyToolKind("grep"), "search");
	assert.equal(classifyToolKind("subagent_run"), "agent");
	assert.equal(classifyToolKind("models.classify"), "agent");
	assert.equal(classifyToolKind("browser_inspect"), "browser");
	assert.equal(classifyToolKind("custom_mcp_tool"), "tool");

	assert.equal(formatToolTitle("bash", { command: "# comment\nnpm run test:docs\necho done" }), "npm run test:docs");
	assert.equal(formatToolTitle("read", { path: "/repo/src/app.ts", offset: 10, limit: 20 }, "/repo"), "src/app.ts:10-29");
	assert.equal(formatToolTitle("edit", { path: "/repo/src/app.ts" }, "/repo"), "src/app.ts");
	assert.equal(formatToolTitle("grep", { pattern: "setWidget", path: "/repo/extensions" }, "/repo"), "/setWidget/ in extensions");
	assert.equal(formatToolTitle("subagent_run", { agent: "scout", task: "Map UI components\nwith details" }), "scout: Map UI components");
	assert.equal(formatToolTitle("custom_mcp_tool", { title: "Check staging health" }), "custom_mcp_tool: Check staging health");
	assert.equal(
		formatToolTitle("codemode", {
			code: '// @options: {"timeoutMs": 30000}\nconst doc = await tools.web_fetch({ url: "https://docs.databricks.com" });\nconst cfg = await tools.read({ path: "a.json" });\nreturn { doc, cfg };',
		}),
		"codemode: web_fetch, read",
	);
	assert.equal(
		formatToolTitle("codemode", { code: '// @options: {"timeoutMs": 10000}\nreturn searchTools("databricks genie");' }),
		'codemode: searchTools("databricks genie")',
	);
	assert.equal(
		summarizeCodemodeScript('const rows = load("cached_items") ?? [];\nreturn rows.length;'),
		'const rows = load("cached_items") ?? [];',
	);
	assert.equal(
		formatCodemodeCallTitle("read", '{"path":"/repo/src/index.ts","offset":5,"limit":10}', "/repo"),
		"src/index.ts:5-14",
	);
	assert.equal(
		formatCodemodeCallTitle("web_fetch", '{"url":"https://docs.databricks.com/aws/en/ai-gateway","headers":{"Accept":"text/markdown...'),
		"web_fetch: https://docs.databricks.com/aws/en/ai-gateway",
	);
	assert.equal(
		formatCodemodeCallTitle("models.classify", "typesafe/jev-latest"),
		"models.classify: typesafe/jev-latest",
	);
	assert.equal(formatDurationCompact(412), "412ms");
	assert.equal(formatDurationCompact(4200), "4.2s");
	assert.equal(formatDurationCompact(65_000), "1m05s");
});

test("pure helpers: thinking headline extraction, compact markdown transform, and live thinking detection", () => {
	assert.equal(parseInitialThinkingMode({}), "full");
	assert.equal(parseInitialThinkingMode({ PI_THINKING_VIEW: "full" }), "full");
	assert.equal(parseInitialThinkingMode({ PI_THINKING_VIEW: "off" }), "full");
	assert.equal(parseInitialThinkingMode({ PI_THINKING_VIEW: "compact" }), "compact");
	assert.equal(parseInitialThinkingMode({ PI_THINKING_VIEW: "1" }), "compact");

	const geminiSingle = "**Launching Parallel Workers**\n\nI'm ready to launch the three subagents now.";
	assert.deepEqual(extractThinkingHeadlines(geminiSingle), ["Launching Parallel Workers"]);
	assert.equal(formatCompactThinkingMarkdown(geminiSingle, false, 100), "Thinking: Launching Parallel Workers");
	assert.equal(formatCompactThinkingMarkdown(geminiSingle, true, 100), "Thinking: Launching Parallel Workers…");

	const geminiMulti = [
		"**Analyzing Architecture**",
		"Checking files...",
		"**Inspecting Runners**",
		"Reading pi-agent-runner.ts...",
		"**Planning Edits**",
		"Wiring state...",
		"**Checking Tests**",
		"Looking at activity_view.test.mts...",
	].join("\n\n");
	assert.equal(
		formatCompactThinkingMarkdown(geminiMulti, true, 120),
		"Thinking: Checking Tests…",
	);
	assert.equal(
		formatCompactThinkingMarkdown(geminiMulti, false, 120),
		"Thinking: Analyzing Architecture › Inspecting Runners › Planning Edits (+1)",
	);

	const claudeProse = "I need to inspect the subagent runner first. Then I will wire activity-view.";
	assert.equal(
		formatCompactThinkingMarkdown(claudeProse, false, 100),
		"Thinking: I need to inspect the subagent runner first.",
	);

	// Live thinking is active only while thinking is the latest content block
	assert.equal(
		extractLiveThinkingFromMessage({
			role: "assistant",
			content: [{ type: "thinking", thinking: geminiSingle }],
		}),
		"Launching Parallel Workers",
	);
	assert.equal(
		extractLiveThinkingFromMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: geminiSingle },
				{ type: "text", text: "Starting now." },
			],
		}),
		undefined,
	);
	assert.equal(
		extractLiveThinkingFromMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: geminiSingle },
				{ type: "toolCall", id: "tc-1", name: "bash", arguments: {} },
			],
		}),
		undefined,
	);
	assert.equal(extractThinkingHeadline("   "), "");
	assert.equal(shortModelLabel("claude-bridge/claude-opus-5-5"), "claude-opus-5-5");
	assert.equal(shortModelLabel("accounts/fireworks/models/glm-5p3-flash"), "glm-5p3-flash");
	assert.equal(formatElapsedCompact("2026-12-05T20:00:00.000Z", "2026-12-05T20:00:42.000Z"), "42s");
	assert.equal(formatElapsedCompact("2026-12-05T20:00:00.000Z", "2026-12-05T20:02:05.000Z"), "2m05s");
});

test("pure helpers: live subagent tree rendering for foreground and background subagents", () => {
	const nowMs = Date.parse("2026-12-05T20:01:00.000Z");
	const children = extractSubagentChildren({
		results: [
			{
				agent: "worker",
				status: "completed",
				model: "claude-bridge/claude-opus-5-5",
				usage: { turns: 4 },
				toolCount: 9,
				startedAt: "2026-12-05T20:00:00.000Z",
				completedAt: "2026-12-05T20:00:41.000Z",
			},
			{
				agent: "worker",
				status: "running",
				model: "claude-bridge/claude-opus-5-5",
				activeTool: "edit",
				activeToolKind: "edit",
				activeToolTitle: "lib/pi_agy_sync.py",
				usage: { turns: 2 },
				toolCount: 5,
				startedAt: "2026-12-05T20:00:32.000Z",
			},
			{
				agent: "reviewer",
				status: "running",
				model: "openrouter/fable-5-2",
				thinkingSummary: "Checking edge cases",
				startedAt: "2026-12-05T20:00:46.000Z",
			},
		],
	});
	assert.ok(children);
	assert.equal(children.length, 3);
	assert.equal(
		formatSubagentToolTitle("subagent_parallel", "subagent_parallel (3 tasks)", children),
		"subagent_parallel (1/3 done)",
	);

	const state = {
		running: true,
		tools: [
			{
				id: "sub-1",
				name: "subagent_parallel",
				kind: "agent" as const,
				title: "subagent_parallel (1/3 done)",
				status: "in_progress" as const,
				subagents: children,
			},
		],
		backgroundJobs: [
			{
				id: "sub_bg_1",
				mode: "single" as const,
				status: "running",
				label: "scout: inspect extensions",
				startedAt: "2026-12-05T20:00:40.000Z",
				children: [
					{
						agent: "scout",
						status: "running" as const,
						model: "google/gemini-4-neon",
						activeTool: "read",
						activeToolKind: "read" as const,
						activeToolTitle: "extensions/activity-view/index.ts",
						startedAt: "2026-12-05T20:00:40.000Z",
					},
				],
			},
		],
	};

	const lines = renderActivityWidgetLines(state, fakeTheme, 110, nowMs);
	assert.equal(lines[0], "Activity: subagent_parallel (1/3 done)");
	assert.equal(lines.some((line) => line.includes("1. worker · claude-opus-5-5 — done (4t · 9 tools · 41s)")), true);
	assert.equal(lines.some((line) => line.includes("2. worker · claude-opus-5-5 — [edit] lib/pi_agy_sync.py (2t · 5 tools · 28s)")), true);
	assert.equal(lines.some((line) => line.includes("3. reviewer · fable-5-2 — thinking: Checking edge cases (14s)")), true);
	assert.equal(lines.some((line) => line.includes("[bg] scout: inspect extensions (20s)")), true);
	assert.equal(lines.some((line) => line.includes("scout · gemini-4-neon — [read] extensions/activity-view/index.ts (20s)")), true);
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= 110, `Expected line <= 110 cells: ${line}`);
	}

	// Overflow (>6 children) keeps running/failed visible and summarizes remaining count
	const manyChildren = Array.from({ length: 8 }, (_, idx) => ({
		agent: `worker-${idx + 1}`,
		status: (idx === 7 ? "running" : "completed") as "running" | "completed",
		activeTool: idx === 7 ? "bash" : undefined,
		activeToolKind: idx === 7 ? ("execute" as const) : undefined,
		activeToolTitle: idx === 7 ? "npm test" : undefined,
	}));
	const overflowLines = renderActivityWidgetLines(
		{
			running: true,
			tools: [
				{
					id: "sub-many",
					name: "subagent_parallel",
					kind: "agent",
					title: "subagent_parallel (7/8 done)",
					status: "in_progress",
					subagents: manyChildren,
				},
			],
		},
		fakeTheme,
		100,
		nowMs,
	);
	assert.equal(overflowLines.some((line) => line.includes("8. worker-8 — [execute] npm test")), true);
	assert.equal(overflowLines.some((line) => line.includes("+2 more subagents")), true);
});

test("pure helpers: rolling tool tail respects width truncation", () => {
	const tools = Array.from({ length: 10 }, (_, i) => ({
		id: `t-${i + 1}`,
		name: "bash",
		kind: "execute" as const,
		title: `Run verification command number ${i + 1}`,
		status: (i === 9 ? "in_progress" : i === 7 ? "error" : "completed") as "in_progress" | "error" | "completed",
	}));

	const state = { running: true, tools };
	assert.equal(formatWorkingMessage(state), "[execute] Run verification command number 10…");

	const lines = renderActivityWidgetLines(state, fakeTheme, 50);
	assert.match(lines[0], /^Activity: Run verification command number 10/);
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

test("real SDK: unified widget shows rolling tool tail, persists summary, and /activity toggles cleanly", { timeout: 20000 }, async () => {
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
			extensionFactories: [activityView],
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

		// Capture widget snapshot during a multi-tool run (8 reads)
		let midRunLines: string[] = [];
		let turn = 0;
		session.agent.streamFunction = (m: any) => {
			turn++;
			if (turn === 1) {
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
			const activeWidget = widgets.get(ACTIVITY_WIDGET_KEY);
			if (activeWidget) {
				midRunLines = activeWidget.render(80);
			}
			return completion(m, [{ type: "text", text: "All done." }]);
		};

		await session.prompt("Inspect sample.txt");

		// Widget unmounts cleanly once run tools finish and no background jobs remain
		assert.equal(widgets.has(ACTIVITY_WIDGET_KEY), false);

		// Mid-run widget had rolling tool tail (8 reads -> "… 2 earlier tools" + 6 visible)
		assert.equal(midRunLines.some((line) => line.includes("… 2 earlier tools")), true);
		assert.equal(midRunLines.filter((line) => line.includes("[read] sample.txt")).length, 6);
		// Widget mounted once and updated via requestRender (no teardown/recreate churn per tool)
		const activityMounts = widgetCalls.filter((call) => call.key === ACTIVITY_WIDGET_KEY && call.set);
		assert.equal(activityMounts.length, 1);
		assert.ok(renderRequests > 0);

		// Working message updated during run and cleared on agent_end
		assert.equal(workingMessages.some((msg) => typeof msg === "string" && msg.includes("[read] sample.txt")), true);
		assert.equal(workingMessages.at(-1), undefined);

		// Persisted compact-activity entry appended with all 8 read tools
		const activityEntries = session.sessionManager.getEntries().filter((entry: any) => entry.customType === ACTIVITY_ENTRY_TYPE);
		assert.equal(activityEntries.length, 1);
		assert.equal(activityEntries[0].data.tools.length, 8);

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

		// Keep a background job active to verify /activity verbose <-> compact widget mount toggling
		publishBackgroundSubagentJobs([
			{
				id: "sub_toggle",
				mode: "single",
				status: "running",
				label: "scout: toggle test",
				startedAt: new Date().toISOString(),
				children: [],
			},
		]);
		assert.equal(widgets.has(ACTIVITY_WIDGET_KEY), true);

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

		await activityCmd.handler("compact", {
			cwd: dir,
			hasUI: true,
			model,
			sessionManager: session.sessionManager,
			ui,
		} as any);
		assert.equal(widgets.has(ACTIVITY_WIDGET_KEY), true);

		// Switching model to antigravity yields widget cleanly
		await session.extensionRunner.emit({
			type: "model_select",
			model: { ...model, provider: "antigravity" },
			previousModel: model,
			source: "set",
		});
		assert.equal(widgets.has(ACTIVITY_WIDGET_KEY), false);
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

test("real SDK: live subagent tool_execution_update, background subagent snapshots, and /thinking-view toggle", { timeout: 20000 }, async () => {
	resetActivityStateForTests();
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-activity-view-subagents-")));
	const previousDepth = process.env.PI_SUBAGENT_DEPTH;
	const previousActivityEnv = process.env.PI_ACTIVITY_VIEW;
	const previousThinkingEnv = process.env.PI_THINKING_VIEW;
	process.env.PI_SUBAGENT_DEPTH = "0";
	delete process.env.PI_ACTIVITY_VIEW;
	delete process.env.PI_THINKING_VIEW;
	const origFetch = globalThis.fetch;
	globalThis.fetch = async () => { throw new Error("Network forbidden in this fixture"); };

	let session: any;
	const errors: any[] = [];
	const widgets = new Map<string, any>();
	const workingMessages: Array<string | undefined> = [];
	let hiddenThinkingRefreshes = 0;
	const fakeTui: any = { requestRender: () => {} };

	const ui: any = {
		notify: () => undefined,
		onTerminalInput: () => () => {},
		setStatus: () => undefined,
		setWorkingMessage: (msg?: string) => workingMessages.push(msg),
		setWorkingVisible: () => undefined,
		setWorkingIndicator: () => undefined,
		setHiddenThinkingLabel: () => { hiddenThinkingRefreshes++; },
		setWidget: (key: string, content: any) => {
			if (content === undefined) {
				widgets.get(key)?.dispose?.();
				widgets.delete(key);
				return;
			}
			widgets.set(key, typeof content === "function" ? content(fakeTui, fakeTheme) : content);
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

	let liveSubagentLines: string[] = [];
	const mockSubagentExtension = (pi: any) => {
		pi.registerTool({
			name: "subagent_parallel",
			label: "subagent parallel",
			description: "Mock parallel subagents",
			parameters: { type: "object", properties: { tasks: { type: "array" } } },
			async execute(_id: string, _params: any, _signal: any, onUpdate: any) {
				onUpdate?.({
					content: [{ type: "text", text: "1/2 done" }],
					details: {
						mode: "parallel",
						results: [
							{
								agent: "worker",
								status: "completed",
								model: "claude-bridge/claude-opus-5-5",
								usage: { turns: 3 },
								toolCount: 6,
								startedAt: new Date(Date.now() - 12_000).toISOString(),
								completedAt: new Date().toISOString(),
							},
							{
								agent: "reviewer",
								status: "running",
								model: "openrouter/fable-5-2",
								activeTool: "read",
								activeToolKind: "read",
								activeToolTitle: "extensions/activity-view/index.ts",
								startedAt: new Date(Date.now() - 5_000).toISOString(),
							},
						],
					},
				});
				liveSubagentLines = widgets.get(ACTIVITY_WIDGET_KEY)?.render(120) ?? [];
				return {
					content: [{ type: "text", text: "2/2 done" }],
					details: {
						mode: "parallel",
						results: [
							{ agent: "worker", status: "completed", model: "claude-bridge/claude-opus-5-5" },
							{ agent: "reviewer", status: "completed", model: "openrouter/fable-5-2" },
						],
					},
				};
			},
		});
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
			extensionFactories: [mockSubagentExtension, activityView],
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

		// Verify markdown transformer leaves assistant-thinking uncondensed by default, and leaves normal assistant text untouched
		const transformers = session.extensionRunner.getMarkdownTransformers();
		assert.ok(transformers.length >= 1);
		const applyTransforms = (md: string, messageType: "assistant" | "assistant-thinking", isStreaming = false) =>
			transformers.reduce((acc: string, fn: any) => fn(acc, { messageType, isStreaming, availableWidth: 100 }), md);

		const rawThought = "**Launching Parallel Workers**\n\nI'm about to spawn 2 workers.";
		assert.equal(applyTransforms(rawThought, "assistant-thinking", false), rawThought);
		assert.equal(applyTransforms(rawThought, "assistant-thinking", true), rawThought);
		assert.equal(applyTransforms(rawThought, "assistant", false), rawThought);

		// /thinking-view compact enables condensation without conflicting with Pi's built-in /thinking command
		assert.equal(session.extensionRunner.getCommand("thinking"), undefined);
		const getConflictDiagnostics = (InteractiveMode.prototype as any).getBuiltInCommandConflictDiagnostics;
		assert.equal(typeof getConflictDiagnostics, "function");
		assert.deepEqual(getConflictDiagnostics(session.extensionRunner), []);
		const thinkingCmd = session.extensionRunner.getCommand("thinking-view");
		assert.ok(thinkingCmd);
		const prevRefreshes = hiddenThinkingRefreshes;
		await thinkingCmd.handler("compact", {
			cwd: dir,
			hasUI: true,
			model,
			sessionManager: session.sessionManager,
			ui,
		} as any);
		assert.equal(applyTransforms(rawThought, "assistant-thinking", false), "Thinking: Launching Parallel Workers");
		assert.equal(applyTransforms(rawThought, "assistant-thinking", true), "Thinking: Launching Parallel Workers…");
		assert.equal(applyTransforms(rawThought, "assistant", false), rawThought);
		assert.equal(hiddenThinkingRefreshes, prevRefreshes + 1);

		await thinkingCmd.handler("full", {
			cwd: dir,
			hasUI: true,
			model,
			sessionManager: session.sessionManager,
			ui,
		} as any);
		assert.equal(applyTransforms(rawThought, "assistant-thinking", false), rawThought);

		// Run a turn invoking mock subagent_parallel and verify live nested child visibility
		let turn = 0;
		session.agent.streamFunction = (m: any) => {
			turn++;
			if (turn === 1) {
				return completion(m, [
					{
						type: "toolCall",
						id: "sp-1",
						name: "subagent_parallel",
						arguments: {
							tasks: [
								{ agent: "worker", task: "Implement feature" },
								{ agent: "reviewer", task: "Review diff" },
							],
						},
					},
				]);
			}
			return completion(m, [{ type: "text", text: "Subagents finished." }]);
		};

		await session.prompt("Run parallel subagents");

		assert.equal(liveSubagentLines.some((line) => line.includes("subagent_parallel (1/2 done)")), true);
		assert.equal(liveSubagentLines.some((line) => line.includes("1. worker · claude-opus-5-5 — done")), true);
		assert.equal(liveSubagentLines.some((line) => line.includes("2. reviewer · fable-5-2 — [read] extensions/activity-view/index.ts")), true);
		assert.equal(workingMessages.some((msg) => typeof msg === "string" && msg.includes("subagent_parallel (1/2 done)")), true);

		// Background subagents mount widget even while parent is idle and unmount when finished
		publishBackgroundSubagentJobs([
			{
				id: "sub_bg_live",
				mode: "single",
				status: "running",
				label: "scout: map tests",
				startedAt: new Date().toISOString(),
				children: [
					{
						agent: "scout",
						status: "running",
						model: "google/gemini-4-neon",
						thinkingSummary: "Scanning test suite",
					},
				],
			},
		]);
		assert.equal(widgets.has(ACTIVITY_WIDGET_KEY), true);
		const bgLines = widgets.get(ACTIVITY_WIDGET_KEY).render(100);
		assert.equal(bgLines.some((line: string) => line.includes("thinking: Scanning test suite")), true);

		publishBackgroundSubagentJobs([]);
		assert.equal(widgets.has(ACTIVITY_WIDGET_KEY), false);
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
		if (previousActivityEnv === undefined) delete process.env.PI_ACTIVITY_VIEW;
		else process.env.PI_ACTIVITY_VIEW = previousActivityEnv;
		if (previousThinkingEnv === undefined) delete process.env.PI_THINKING_VIEW;
		else process.env.PI_THINKING_VIEW = previousThinkingEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pure helpers: codemode nested call tree, completion summaries, failures, and model-wait timer", () => {
	const t0 = Date.parse("2026-12-09T18:00:00.000Z");
	const calls = extractCodemodeCalls(
		{
			calls: [
				{
					id: "cm-1/1",
					name: "web_search",
					args: '{"query":"databricks claude desktop ai gateway"}',
					status: "ok",
					durationMs: 410,
				},
				{
					id: "cm-1/2",
					name: "web_fetch",
					args: '{"url":"https://docs.databricks.com/aws/en/ai-gateway/coding-agent-claude-desktop"}',
					status: "running",
				},
				{
					id: "cm-1/models.classify/1",
					name: "models.classify",
					args: "typesafe/jev-latest",
					status: "ok",
					durationMs: 1200,
					cost: 0.0014,
				},
			],
		},
		{ nowMs: t0 },
	);
	assert.ok(calls);
	assert.equal(calls.length, 3);
	assert.equal(formatCodemodeToolTitle("codemode: web_search, web_fetch", calls, false), "codemode (2/3 calls)");

	const liveState = {
		running: true,
		tools: [
			{
				id: "cm-1",
				name: "codemode",
				kind: "execute" as const,
				title: "codemode (2/3 calls)",
				status: "in_progress" as const,
				startedAt: t0,
				codemodeCalls: calls,
			},
		],
	};
	assert.equal(
		formatWorkingMessage(liveState, t0 + 8_000),
		"[codemode › read] web_fetch: https://docs.databricks.com/aws/en/ai-gate…",
	);
	const liveLines = renderActivityWidgetLines(liveState, fakeTheme, 120, t0 + 8_000);
	assert.equal(liveLines[0], "Activity: codemode (2/3 calls)");
	assert.equal(liveLines.some((line) => line.includes("⋯ [execute] codemode (2/3 calls) (8s)")), true);
	assert.equal(liveLines.some((line) => line.includes("✓ [search] web_search: databricks claude desktop ai gateway (410ms)")), true);
	assert.equal(liveLines.some((line) => line.includes("⋯ [read] web_fetch: https://docs.databricks.com/aws/en/ai-gateway/coding-agent-claude-desktop (8s)")), true);
	assert.equal(liveLines.some((line) => line.includes("✓ [agent] models.classify: typesafe/jev-latest (1.2s · $0.0014)")), true);

	// Completed multi-call summary + post-tool model-wait header & spinner (user's 10-minute gateway scenario)
	const finishedCalls = calls.map((c) => (c.status === "running" ? { ...c, status: "ok" as const, durationMs: 8200 } : c));
	const doneTitle = formatCodemodeToolTitle("codemode", finishedCalls, true);
	assert.equal(doneTitle, "codemode — web_search, web_fetch, models.classify (3 calls)");

	const postToolWaitState = {
		running: true,
		waitingForModelSince: t0 + 9_000,
		modelLabel: "system.ai.gemini-4-carbon",
		tools: [
			{
				id: "cm-1",
				name: "codemode",
				kind: "execute" as const,
				title: doneTitle,
				status: "completed" as const,
				durationMs: 8600,
				codemodeCalls: finishedCalls,
			},
		],
	};
	const tenMinLater = t0 + 9_000 + 604_000;
	assert.equal(
		formatWorkingMessage(postToolWaitState, tenMinLater),
		"Waiting for system.ai.gemini-4-carbon (10m04s)…",
	);
	const waitLines = renderActivityWidgetLines(postToolWaitState, fakeTheme, 120, tenMinLater);
	assert.equal(waitLines[0], "Activity: Waiting for system.ai.gemini-4-carbon (10m04s)");
	assert.equal(
		waitLines.some((line) => line.includes("✓ [execute] codemode — web_search, web_fetch, models.classify (3 calls) (8.6s)")),
		true,
	);
	// Completed codemode with 0 errors collapses nested rows cleanly
	assert.equal(waitLines.length, 2);

	// Failed nested call remains visible even after codemode completes (e.g. Promise.allSettled)
	const partialErrorCalls = [
		finishedCalls[0],
		{ ...finishedCalls[1], status: "error" as const, error: "HTTP 403 Forbidden" },
	];
	const partialErrorLines = renderActivityWidgetLines(
		{
			running: true,
			waitingForModelSince: t0 + 9_000,
			modelLabel: "gpt-4o",
			tools: [
				{
					id: "cm-err",
					name: "codemode",
					kind: "execute",
					title: formatCodemodeToolTitle("codemode", partialErrorCalls, true),
					status: "completed",
					codemodeCalls: partialErrorCalls,
				},
			],
		},
		fakeTheme,
		120,
		t0 + 10_000,
	);
	assert.equal(partialErrorLines.some((line) => line.includes("(2 calls, 1 failed)")), true);
	assert.equal(partialErrorLines.some((line) => line.includes("✗ [read] web_fetch:") && line.includes("HTTP 403 Forbidden")), true);

	// Initial turn before any tool runs: silent <2s, surfaces model wait at >=2s
	assert.equal(
		formatWorkingMessage({ running: true, tools: [], waitingForModelSince: t0, modelLabel: "openai/gpt-6.2-astra" }, t0 + 1_000),
		undefined,
	);
	assert.equal(
		formatWorkingMessage({ running: true, tools: [], waitingForModelSince: t0, modelLabel: "openai/gpt-6.2-astra" }, t0 + 3_000),
		"Waiting for gpt-6.2-astra (3s)…",
	);
});

test("real SDK: built-in QuickJS codemode streams live nested call activity and post-tool model wait", { timeout: 30000 }, async () => {
	resetActivityStateForTests();
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-activity-view-codemode-")));
	const previousDepth = process.env.PI_SUBAGENT_DEPTH;
	const previousActivityEnv = process.env.PI_ACTIVITY_VIEW;
	process.env.PI_SUBAGENT_DEPTH = "0";
	delete process.env.PI_ACTIVITY_VIEW;
	const origFetch = globalThis.fetch;
	globalThis.fetch = async () => { throw new Error("Network forbidden in this fixture"); };

	let session: any;
	const errors: any[] = [];
	const widgets = new Map<string, any>();
	const workingMessages: Array<string | undefined> = [];
	const fakeTui: any = { requestRender: () => {} };

	const ui: any = {
		notify: () => undefined,
		onTerminalInput: () => () => {},
		setStatus: () => undefined,
		setWorkingMessage: (msg?: string) => workingMessages.push(msg),
		setWorkingVisible: () => undefined,
		setWorkingIndicator: () => undefined,
		setHiddenThinkingLabel: () => undefined,
		setWidget: (key: string, content: any) => {
			if (content === undefined) {
				widgets.get(key)?.dispose?.();
				widgets.delete(key);
				return;
			}
			widgets.set(key, typeof content === "function" ? content(fakeTui, fakeTheme) : content);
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

	let midCodemodeLines: string[] = [];
	let postCodemodeWaitLines: string[] = [];

	const fixtureToolsExtension = (pi: any) => {
		pi.registerTool({
			name: "web_fetch",
			label: "web_fetch",
			description: "Fetch a URL in local fixture",
			parameters: Type.Object({ url: Type.String() }),
			async execute(_id: string, params: { url: string }) {
				return { content: [{ type: "text", text: `fetched:${params.url}` }], details: {} };
			},
		});
		pi.registerTool({
			name: "check_gateway",
			label: "check_gateway",
			description: "Inspect gateway connector support",
			parameters: Type.Object({ name: Type.String() }),
			async execute(_id: string, params: { name: string }) {
				// Capture live widget snapshot while this second nested call inside codemode is running!
				await new Promise((resolve) => setTimeout(resolve, 25));
				midCodemodeLines = widgets.get(ACTIVITY_WIDGET_KEY)?.render(120) ?? [];
				return { content: [{ type: "text", text: `ok:${params.name}` }], details: {} };
			},
		});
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
			{ compaction: { enabled: false }, retry: { enabled: false }, defaultTools: ["+codemode"] as any },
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
			extensionFactories: [createCodemodeExtension(), fixtureToolsExtension, activityView],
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

		const script = [
			'const doc = await tools.web_fetch({ url: "https://docs.databricks.com/aws/en/ai-gateway" });',
			'const gw = await tools.check_gateway({ name: "model-exp" });',
			"return JSON.stringify({ doc, gw });",
		].join("\n");

		let turn = 0;
		session.agent.streamFunction = (m: any) => {
			turn++;
			if (turn === 1) {
				return completion(m, [
					{
						type: "toolCall",
						id: "cm-real-1",
						name: "codemode",
						arguments: { code: script },
					},
				]);
			}
			// Snapshot widget right when Pi starts the follow-up model call after codemode finished!
			postCodemodeWaitLines = widgets.get(ACTIVITY_WIDGET_KEY)?.render(120) ?? [];
			return completion(m, [{ type: "text", text: "Connected." }]);
		};

		await session.prompt("Check Databricks gateway docs via codemode.");

		assert.deepEqual(errors, []);
		// Mid-codemode widget showed live nested call tree (1/2 calls, web_fetch ✓, check_gateway ⋯)
		assert.equal(midCodemodeLines[0], "Activity: codemode (1/2 calls)");
		assert.equal(midCodemodeLines.some((line) => line.includes("✓ [read] web_fetch: https://docs.databricks.com/aws/en/ai-gateway")), true);
		assert.equal(midCodemodeLines.some((line) => line.includes("⋯ [tool] check_gateway: model-exp")), true);

		// Working bar reflected initial codemode script summary, active nested call, post-tool model wait, and final reset
		assert.equal(
			workingMessages.some((msg) => typeof msg === "string" && msg.includes("[execute] codemode: web_fetch, check_gateway")),
			true,
		);
		assert.equal(
			workingMessages.some((msg) => typeof msg === "string" && msg.includes("[codemode › tool] check_gateway: model-exp")),
			true,
		);
		assert.equal(
			workingMessages.some((msg) => typeof msg === "string" && msg.startsWith("Waiting for gpt-4o")),
			true,
		);
		assert.equal(workingMessages.at(-1), undefined);

		// Post-tool widget snapshot shows Waiting for gpt-4o header and summarized completed codemode row
		assert.match(postCodemodeWaitLines[0] ?? "", /^Activity: Waiting for gpt-4o/);
		assert.equal(
			postCodemodeWaitLines.some((line) => line.includes("✓ [execute] codemode — web_fetch, check_gateway (2 calls)")),
			true,
		);

		// Persisted compact-activity entry preserves the completed codemode call summary
		const entries = session.sessionManager.getEntries().filter((entry: any) => entry.customType === ACTIVITY_ENTRY_TYPE);
		assert.equal(entries.length, 1);
		assert.equal(entries[0].data.tools[0].title, "codemode — web_fetch, check_gateway (2 calls)");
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
		if (previousActivityEnv === undefined) delete process.env.PI_ACTIVITY_VIEW;
		else process.env.PI_ACTIVITY_VIEW = previousActivityEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("real SDK: no pi-shared extension command conflicts with Pi built-in interactive commands", () => {
	const extensionsRoot = fileURLToPath(new URL("../extensions", import.meta.url));
	const walk = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			if (entry.name === "node_modules") return [];
			const full = join(dir, entry.name);
			if (entry.isDirectory()) return walk(full);
			return /\.(ts|mts|js|mjs)$/.test(entry.name) ? [full] : [];
		});

	const registered: Array<{ name: string; invocationName: string; sourceInfo: { path: string } }> = [];
	for (const file of walk(extensionsRoot)) {
		const src = readFileSync(file, "utf8");
		for (const [, name] of src.matchAll(/\bregisterCommand\(\s*["']([^"']+)["']/g)) {
			registered.push({ name, invocationName: name, sourceInfo: { path: file } });
		}
	}
	assert.ok(registered.length >= 20, `expected >=20 extension commands, found ${registered.length}`);

	const getConflictDiagnostics = (InteractiveMode.prototype as any).getBuiltInCommandConflictDiagnostics;
	assert.equal(typeof getConflictDiagnostics, "function");
	assert.deepEqual(
		getConflictDiagnostics({ getRegisteredCommands: () => registered }),
		[],
	);
});
