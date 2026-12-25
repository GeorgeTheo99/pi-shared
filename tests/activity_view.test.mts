import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createEventBus,
	createCodemodeExtension,
	DefaultResourceLoader,
	InteractiveMode,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { BACKGROUND_ACTIVITY } from "../extensions/_shared/activity-state.ts";
import { BACKGROUND_WIDGET_KEY, renderBackground } from "../extensions/activity-view/background.ts";
import {
	extractThinkingHeadline,
	extractThinkingHeadlines,
	formatDisplayPath,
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
	parseInitialLabelStyle,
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
		formatToolTitle("codemode", { code: 'return await api("freeflow");' }),
		'codemode: api("freeflow")',
	);
	assert.equal(
		formatToolTitle("codemode", { code: 'return await api({ query: "screenshot window" });' }),
		'codemode: api({ query: "screenshot window" })',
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

test("background display is bounded on phones, strips terminal controls, and distinguishes questions", () => {
	const job = { id: "a", mode: "command" as const, automatic: true, status: "running",
		startedAt: "2026-12-05T20:00:00.000Z", label: "Music\n#224\x1b[2J and iPad 🎧".repeat(10), children: [] };
	const now = Date.parse("2026-12-05T20:18:00.000Z");
	for (const width of [20, 32, 42, 80, 120]) {
		const lines = renderBackground([job], fakeTheme, width, () => [], now);
		assert.match(lines[0], /Monitoring · 18m/);
		assert.match(lines.join(" "), /Exit cancels/);
		for (const line of lines) {
			assert.doesNotMatch(line.replaceAll("\x1b[0m", ""), /[\n\r\x1b]/);
			assert.ok(visibleWidth(line) <= width);
		}
	}
	const parallel = { ...job, mode: "parallel" as const, children: [
		{ agent: "worker", status: "completed" as const }, { agent: "worker", status: "running" as const },
	] };
	assert.match(renderBackground([parallel], fakeTheme, 100, () => [], now)[1], /parallel \(1\/2 done\)/);
	const question = { ...job, mode: "single" as const, status: "awaiting_answer" };
	assert.match(renderBackground([question], fakeTheme, 100, () => [], now)[0], /Attention · awaiting answer/);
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
				id: "sub_bg_1", automatic: true,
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
	const background = renderBackground(state.backgroundJobs, fakeTheme, 110, () => [], nowMs);
	assert.match(background.join(" "), /Monitoring · 20s · automatic follow-up · Exit cancels local jobs +scout: inspect extensions/);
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
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-activity-view-sdk-")));
	writeFileSync(join(dir, "sample.txt"), "hello world\n");
	const previousDepth = process.env.PI_SUBAGENT_DEPTH;
	const previousEnv = process.env.PI_ACTIVITY_VIEW;
	const previousLabelsEnv = process.env.PI_ACTIVITY_LABELS;
	process.env.PI_SUBAGENT_DEPTH = "0";
	delete process.env.PI_ACTIVITY_VIEW;
	delete process.env.PI_ACTIVITY_LABELS;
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
		const eventBus = createEventBus();
		const loader = new DefaultResourceLoader({
			eventBus,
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

		// Mid-run widget had rolling tool tail (8 reads -> "… 2 earlier tools" + 6 visible) with human labels by default
		assert.equal(midRunLines.some((line) => line.includes("… 2 earlier tools")), true);
		assert.equal(midRunLines.filter((line) => line.includes("[read] Read sample.txt")).length, 6);
		// Widget mounted once and updated via requestRender (no teardown/recreate churn per tool)
		const activityMounts = widgetCalls.filter((call) => call.key === ACTIVITY_WIDGET_KEY && call.set);
		assert.equal(activityMounts.length, 1);
		assert.ok(renderRequests > 0);

		// Working message updated during run and cleared on agent_end
		assert.equal(workingMessages.some((msg) => typeof msg === "string" && msg.includes("[read] Read sample.txt")), true);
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

		// Background visibility survives verbose mode and model switches.
		eventBus.emit(BACKGROUND_ACTIVITY, { source: "subagents", jobs: [
			{
				id: "sub_toggle",
				mode: "single", automatic: true,
				status: "running",
				label: "scout: toggle test",
				startedAt: new Date().toISOString(),
				children: [],
			},
		] });
		assert.equal(widgets.has(BACKGROUND_WIDGET_KEY), true);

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
		assert.equal(widgets.has(BACKGROUND_WIDGET_KEY), true);

		await activityCmd.handler("compact", {
			cwd: dir,
			hasUI: true,
			model,
			sessionManager: session.sessionManager,
			ui,
		} as any);
		assert.equal(widgets.has(BACKGROUND_WIDGET_KEY), true);

		// Switching model to antigravity yields widget cleanly
		await session.extensionRunner.emit({
			type: "model_select",
			model: { ...model, provider: "antigravity" },
			previousModel: model,
			source: "set",
		});
		assert.equal(widgets.has(ACTIVITY_WIDGET_KEY), false);
		assert.equal(widgets.has(BACKGROUND_WIDGET_KEY), true);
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
		globalThis.fetch = origFetch;
		if (previousDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
		else process.env.PI_SUBAGENT_DEPTH = previousDepth;
		if (previousEnv === undefined) delete process.env.PI_ACTIVITY_VIEW;
		else process.env.PI_ACTIVITY_VIEW = previousEnv;
		if (previousLabelsEnv === undefined) delete process.env.PI_ACTIVITY_LABELS;
		else process.env.PI_ACTIVITY_LABELS = previousLabelsEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("real SDK: live subagent tool_execution_update, background subagent snapshots, and /thinking-view toggle", { timeout: 20000 }, async () => {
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
		const eventBus = createEventBus();
		const loader = new DefaultResourceLoader({
			eventBus,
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
		eventBus.emit(BACKGROUND_ACTIVITY, { source: "subagents", jobs: [
			{
				id: "sub_bg_live",
				mode: "single", automatic: false,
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
		] });
		assert.equal(widgets.has(BACKGROUND_WIDGET_KEY), true);
		const bgLines = widgets.get(BACKGROUND_WIDGET_KEY).render(100);
		assert.equal(bgLines.some((line: string) => line.includes("thinking: Scanning test suite")), true);

		assert.match(bgLines.join(" "), /Background .*no follow-up/);
		await session.extensionRunner.emit({ type: "tool_execution_start", toolName: "wait_for_jobs",
			toolCallId: "wait", args: { jobs: ["sub_bg_live"] } });
		const waiting = widgets.get(BACKGROUND_WIDGET_KEY).render(100).join(" ");
		assert.match(waiting, /Waiting .*scout: map tests/);
		assert.doesNotMatch(waiting, /Background|Monitoring|Job completion/);
		await session.extensionRunner.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] });
		assert.match(widgets.get(BACKGROUND_WIDGET_KEY).render(100)[0], /Background/);
		eventBus.emit(BACKGROUND_ACTIVITY, { source: "subagents", jobs: [] });
		assert.equal(widgets.has(BACKGROUND_WIDGET_KEY), false);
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
	// Latest completed codemode keeps its nested rows visible during model wait
	assert.equal(waitLines.length, 5);
	assert.equal(waitLines.some((line) => line.includes("✓ [search] web_search: databricks claude desktop ai gateway")), true);
	assert.equal(waitLines.some((line) => line.includes("✓ [read] web_fetch: https://docs.databricks.com/aws/en/ai-gateway/coding-agent-claude-desktop (8.2s)")), true);
	assert.equal(waitLines.some((line) => line.includes("✓ [agent] models.classify: typesafe/jev-latest (1.2s · $0.0014)")), true);

	// Once a newer tool starts after it, the earlier completed codemode collapses back to its 1-line summary
	const supersededLines = renderActivityWidgetLines(
		{
			...postToolWaitState,
			waitingForModelSince: undefined,
			tools: [
				...postToolWaitState.tools,
				{
					id: "read-after",
					name: "read",
					kind: "read",
					title: "Read sample.txt",
					status: "in_progress",
				},
			],
		},
		fakeTheme,
		120,
		tenMinLater,
	);
	assert.equal(supersededLines.length, 3);
	assert.equal(supersededLines.some((line) => line.includes("✓ [execute] codemode — web_search, web_fetch, models.classify (3 calls) (8.6s)")), true);
	assert.equal(supersededLines.some((line) => line.includes("⋯ [read] Read sample.txt")), true);
	assert.equal(supersededLines.some((line) => line.includes("[agent] models.classify:")), false);

	// Earlier completed codemode with a failed nested call collapses ok calls but keeps failed calls visible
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
				{
					id: "read-after-err",
					name: "read",
					kind: "read",
					title: "Read README.md",
					status: "completed",
				},
			],
		},
		fakeTheme,
		120,
		t0 + 10_000,
	);
	assert.equal(partialErrorLines.some((line) => line.includes("(2 calls, 1 failed)")), true);
	assert.equal(partialErrorLines.some((line) => line.includes("✗ [read] web_fetch:") && line.includes("HTTP 403 Forbidden")), true);
	assert.equal(partialErrorLines.some((line) => line.includes("web_search:")), false);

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
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-activity-view-codemode-")));
	const previousDepth = process.env.PI_SUBAGENT_DEPTH;
	const previousActivityEnv = process.env.PI_ACTIVITY_VIEW;
	const previousLabelsEnv = process.env.PI_ACTIVITY_LABELS;
	process.env.PI_SUBAGENT_DEPTH = "0";
	delete process.env.PI_ACTIVITY_VIEW;
	delete process.env.PI_ACTIVITY_LABELS;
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
		// Mid-codemode widget showed live nested call tree in human labels by default
		assert.equal(midCodemodeLines[0], "Activity: Run web_fetch and check_gateway (1/2 calls)");
		assert.equal(midCodemodeLines.some((line) => line.includes("✓ [read] Fetch docs.databricks.com/aws/en/ai-gateway")), true);
		assert.equal(midCodemodeLines.some((line) => line.includes("⋯ [tool] check_gateway: model-exp")), true);

		// Working bar reflected initial codemode script summary, active nested call, post-tool model wait, and final reset
		assert.equal(
			workingMessages.some((msg) => typeof msg === "string" && msg.includes("[execute] Run web_fetch and check_gateway")),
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

		// Post-tool widget snapshot shows Waiting for gpt-4o header, completed codemode row, AND kept nested rows since it is the latest tool
		assert.match(postCodemodeWaitLines[0] ?? "", /^Activity: Waiting for gpt-4o/);
		assert.equal(
			postCodemodeWaitLines.some((line) => line.includes("✓ [execute] Run web_fetch and check_gateway (2 calls)")),
			true,
		);
		assert.equal(
			postCodemodeWaitLines.some((line) => line.includes("✓ [read] Fetch docs.databricks.com/aws/en/ai-gateway")),
			true,
		);
		assert.equal(
			postCodemodeWaitLines.some((line) => line.includes("✓ [tool] check_gateway: model-exp")),
			true,
		);

		// Persisted compact-activity entry preserves the completed codemode call summary
		const entries = session.sessionManager.getEntries().filter((entry: any) => entry.customType === ACTIVITY_ENTRY_TYPE);
		assert.equal(entries.length, 1);
		assert.equal(entries[0].data.tools[0].title, "Run web_fetch and check_gateway (2 calls)");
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
		globalThis.fetch = origFetch;
		if (previousDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
		else process.env.PI_SUBAGENT_DEPTH = previousDepth;
		if (previousActivityEnv === undefined) delete process.env.PI_ACTIVITY_VIEW;
		else process.env.PI_ACTIVITY_VIEW = previousActivityEnv;
		if (previousLabelsEnv === undefined) delete process.env.PI_ACTIVITY_LABELS;
		else process.env.PI_ACTIVITY_LABELS = previousLabelsEnv;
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

test("pure helpers: human vs raw activity label formatting, path shortening, comments, and shell translation", () => {
	assert.equal(parseInitialLabelStyle({}), "human");
	assert.equal(parseInitialLabelStyle({ PI_ACTIVITY_LABELS: "human" }), "human");
	assert.equal(parseInitialLabelStyle({ PI_ACTIVITY_LABELS: "raw" }), "raw");
	assert.equal(parseInitialLabelStyle({ PI_ACTIVITY_LABELS: "RAW" }), "raw");

	// Paths: relative inside cwd, $HOME -> ~, deep node_modules, long absolute paths
	assert.equal(formatDisplayPath("/repo/src/app.ts", "/repo", "human", "/Users/alice"), "src/app.ts");
	assert.equal(formatDisplayPath("/Users/alice/.pi/agent/settings.json", "/repo", "human", "/Users/alice"), "~/.pi/agent/settings.json");
	assert.equal(
		formatDisplayPath(
			"/Users/alice/.local/share/pi-runtime/1.5.1/node_modules/@earendil-works/pi-tui/dist/components/loader.js",
			"/repo",
			"human",
			"/Users/alice",
		),
		"pi-tui/loader.js",
	);
	assert.equal(
		formatDisplayPath("/var/folders/aa/bb/T/pi-session-xyz/report.json", "/repo", "human", "/Users/alice"),
		"pi-session-xyz/report.json",
	);

	// File and search tools: human vs raw
	assert.equal(formatToolTitle("read", { path: "/repo/src/app.ts" }, "/repo", "human"), "Read src/app.ts");
	assert.equal(formatToolTitle("read", { path: "/repo/src/app.ts", offset: 10, limit: 20 }, "/repo", "human"), "Read src/app.ts (lines 10-29)");
	assert.equal(formatToolTitle("read_file", { Path: "/repo/src/app.ts", StartLine: 40 }, "/repo", "human"), "Read src/app.ts (from line 40)");
	assert.equal(formatToolTitle("read", { path: "/repo/src/app.ts", offset: 10, limit: 20 }, "/repo", "raw"), "src/app.ts:10-29");
	assert.equal(formatToolTitle("edit", { path: "/repo/src/app.ts" }, "/repo", "human"), "Edit src/app.ts");
	assert.equal(formatToolTitle("write_file", { path: "/repo/src/new.ts" }, "/repo", "human"), "Write src/new.ts");
	assert.equal(formatToolTitle("ls", { path: "/repo/extensions" }, "/repo", "human"), "List extensions");
	assert.equal(formatToolTitle("grep", { pattern: "setWidget", path: "/repo/extensions" }, "/repo", "human"), 'Search for "setWidget" in extensions');
	assert.equal(formatToolTitle("find", { pattern: "*.test.mts", path: "/repo/tests" }, "/repo", "human"), 'Find "*.test.mts" in tests');

	// Bash leading # comment vs #! shebang
	assert.equal(
		formatToolTitle("bash", { command: "# Verify activity view tests\nnpm run test:activity-view" }, "/repo", "human"),
		"Verify activity view tests",
	);
	assert.equal(
		formatToolTitle("bash", { command: "# Verify activity view tests\nnpm run test:activity-view" }, "/repo", "raw"),
		"npm run test:activity-view",
	);
	assert.equal(
		formatToolTitle("bash", { command: "#!/usr/bin/env bash\ngit status --short" }, "/repo", "human"),
		"Check git status",
	);

	// Shell command translations
	assert.equal(formatToolTitle("bash", { command: "git status --short" }, "/repo", "human"), "Check git status");
	assert.equal(formatToolTitle("bash", { command: "git diff --stat extensions/activity-view/index.ts" }, "/repo", "human"), "Check git diff extensions/activity-view/index.ts");
	assert.equal(formatToolTitle("bash", { command: "git log -n 5 --oneline extensions/activity-view/index.ts" }, "/repo", "human"), "Inspect git history for extensions/activity-view/index.ts");
	assert.equal(formatToolTitle("bash", { command: "git show HEAD~1 -- README.md" }, "/repo", "human"), "Inspect commit HEAD~1 (README.md)");
	assert.equal(formatToolTitle("bash", { command: 'git commit -m "feat: labels"' }, "/repo", "human"), "Commit changes");
	assert.equal(formatToolTitle("bash", { command: "git push origin main" }, "/repo", "human"), "Push changes");
	assert.equal(formatToolTitle("bash", { command: "git pull --rebase" }, "/repo", "human"), "Pull latest changes");
	assert.equal(formatToolTitle("bash", { command: "git fetch origin" }, "/repo", "human"), "Fetch remote updates");
	assert.equal(formatToolTitle("bash", { command: "git branch -a" }, "/repo", "human"), "Inspect git branches");
	assert.equal(formatToolTitle("bash", { command: "git switch -c feat/activity" }, "/repo", "human"), "Switch to feat/activity");
	assert.equal(formatToolTitle("bash", { command: 'rg -n "extractCodemodeCalls" extensions/activity-view' }, "/repo", "human"), 'Search for "extractCodemodeCalls" in extensions/activity-view');
	assert.equal(formatToolTitle("bash", { command: "ls -la extensions/" }, "/repo", "human"), "List extensions/");
	assert.equal(formatToolTitle("bash", { command: "find tests -name '*.test.mts'" }, "/repo", "human"), 'Find "*.test.mts" in tests');
	assert.equal(formatToolTitle("bash", { command: "PI_TEST_SDK_DIR=/tmp/sdk npm run test:activity-view" }, "/repo", "human"), "Run test:activity-view");
	assert.equal(formatToolTitle("bash", { command: "npm test" }, "/repo", "human"), "Run npm test");
	assert.equal(formatToolTitle("bash", { command: "npm run typecheck" }, "/repo", "human"), "Run npm typecheck");
	assert.equal(formatToolTitle("bash", { command: "node --no-warnings --test tests/activity_view.test.mts" }, "/repo", "human"), "Run tests/activity_view.test.mts");
	assert.equal(formatToolTitle("bash", { command: "pytest tests/test_core.py" }, "/repo", "human"), "Run pytest tests/test_core.py");
	assert.equal(formatToolTitle("bash", { command: "cargo test parser" }, "/repo", "human"), "Run cargo test parser");
	assert.equal(formatToolTitle("bash", { command: "swift test --filter LayoutTests" }, "/repo", "human"), "Run swift test LayoutTests");
	assert.equal(formatToolTitle("bash", { command: "scripts/check-changes.sh" }, "/repo", "human"), "Run scripts/check-changes.sh");
	assert.equal(formatToolTitle("bash", { command: "jq '.scripts' /repo/package.json" }, "/repo", "human"), "Inspect package.json");
	assert.equal(
		formatToolTitle("bash", { command: 'echo "---"; true && git status --short && npm run test:docs' }, "/repo", "human"),
		"Check git status and run test:docs",
	);
	assert.equal(
		formatToolTitle("bash", { command: "npm run typecheck && npm run test:docs" }, "/repo", "human"),
		"Run npm typecheck and test:docs",
	);
	assert.equal(
		formatToolTitle(
			"bash",
			{ command: "wc -l /Users/alice/.local/share/pi-runtime/1.5.1/node_modules/@earendil-works/pi-tui/dist/components/loader.js" },
			"/repo",
			"human",
		),
		"Run wc -l pi-tui/loader.js",
	);

	// Codemode leading // comment, tools, discovery, and nested call titles
	assert.equal(
		formatToolTitle(
			"codemode",
			{ code: '// @options: {"timeoutMs": 30000}\n// Fetch Databricks gateway docs\nconst r = await tools.web_fetch({ url: "https://docs.databricks.com" });\nreturn r;' },
			"/repo",
			"human",
		),
		"Fetch Databricks gateway docs",
	);
	assert.equal(
		formatToolTitle(
			"codemode",
			{ code: 'const a = await tools.web_fetch({ url: "https://example.com" });\nconst b = await tools.check_gateway({ name: "x" });' },
			"/repo",
			"human",
		),
		"Run web_fetch and check_gateway",
	);
	assert.equal(
		formatToolTitle("codemode", { code: 'return searchTools("databricks genie");' }, "/repo", "human"),
		'Search tools for "databricks genie"',
	);
	assert.equal(
		formatToolTitle("codemode", { code: 'return await api("freeflow");' }, "/repo", "human"),
		'Inspect API "freeflow"',
	);
	assert.equal(
		formatToolTitle("codemode", { code: 'return await api("github", "mcp__github__get_me");' }, "/repo", "human"),
		"Inspect APIs: github, mcp__github__get_me",
	);
	assert.equal(
		formatToolTitle("codemode", { code: 'return await api({ query: "screenshot window", namespace: "freeflow" });' }, "/repo", "human"),
		'Search tools for "screenshot window"',
	);
	assert.equal(
		formatCodemodeCallTitle("read", '{"path":"/repo/src/index.ts","offset":5,"limit":10}', "/repo", "human"),
		"Read src/index.ts (lines 5-14)",
	);
	assert.equal(
		formatCodemodeCallTitle("web_fetch", '{"url":"https://docs.databricks.com/aws/en/ai-gateway","headers":{"Accept":"text/markdown...', "/repo", "human"),
		"Fetch docs.databricks.com/aws/en/ai-gateway",
	);

	// Web, memory, MCP, and explicit toolSummary/title
	assert.equal(formatToolTitle("web_search", { query: "pi-tui loader" }, "/repo", "human"), 'Search web for "pi-tui loader"');
	assert.equal(formatToolTitle("web_fetch", { url: "https://docs.databricks.com/aws/en/ai-gateway" }, "/repo", "human"), "Fetch docs.databricks.com/aws/en/ai-gateway");
	assert.equal(formatToolTitle("deep_research", { question: "Compare QuickJS sandboxes" }, "/repo", "human"), 'Research "Compare QuickJS sandboxes"');
	assert.equal(formatToolTitle("memory_read", {}, "/repo", "human"), "Read project memory");
	assert.equal(formatToolTitle("memory_write", { section: "Architecture" }, "/repo", "human"), "Update project memory (Architecture)");
	assert.equal(formatToolTitle("mcp__peekaboo__click", { label: "Submit" }, "/repo", "human"), "peekaboo click: Submit");
	assert.equal(formatToolTitle("mcp__freeflow__inspect", { application: "Safari" }, "/repo", "human"), "freeflow inspect: Safari");
	assert.equal(formatToolTitle("mcp__freeflow__freeflow_click", { label: "Continue" }, "/repo", "human"), "freeflow click: Continue");
	assert.equal(classifyToolKind("mcp__freeflow__run"), "browser");
	assert.equal(classifyToolKind("mcp__peekaboo__click"), "browser");
	assert.equal(formatToolTitle("custom_mcp_tool", { title: "Check staging health" }, "/repo", "human"), "Check staging health");
});

test("pure helpers: extractCodemodeCalls preserves resolved parallel /? IDs and claims pre-queued nested starts", () => {
	const t0 = Date.parse("2026-12-10T18:00:00.000Z");

	// 1. Nested tool_execution_start arrived BEFORE tool_execution_update: claim from pendingStarts queue
	const pendingStarts = new Map([
		[
			"web_fetch",
			[
				{
					id: "cm-1/1",
					title: "Fetch docs.databricks.com/a",
					rawTitle: "web_fetch: https://docs.databricks.com/a",
					humanTitle: "Fetch docs.databricks.com/a",
				},
				{
					id: "cm-1/2",
					title: "Fetch docs.databricks.com/b",
					rawTitle: "web_fetch: https://docs.databricks.com/b",
					humanTitle: "Fetch docs.databricks.com/b",
				},
			],
		],
	]);
	const nestedTitles = new Map([
		["cm-1/1", { raw: "web_fetch: https://docs.databricks.com/a", human: "Fetch docs.databricks.com/a" }],
		["cm-1/2", { raw: "web_fetch: https://docs.databricks.com/b", human: "Fetch docs.databricks.com/b" }],
	]);

	const firstPass = extractCodemodeCalls(
		{
			calls: [
				{ id: "cm-1/?", name: "web_fetch", args: '{"url":"https://docs.databricks.com/a","trunc...', status: "running" },
			],
		},
		{ nestedTitles, pendingStarts, labelStyle: "human", nowMs: t0 },
	);
	assert.ok(firstPass);
	assert.equal(firstPass.length, 1);
	assert.equal(firstPass[0].id, "cm-1/1");
	assert.equal(firstPass[0].title, "Fetch docs.databricks.com/a");
	assert.equal(firstPass[0].rawTitle, "web_fetch: https://docs.databricks.com/a");

	// 2. Parallel re-publish where call 0 still reports cm-1/? with truncated JSON and call 1 also reports cm-1/?
	const secondPass = extractCodemodeCalls(
		{
			calls: [
				{ id: "cm-1/?", name: "web_fetch", args: '{"headers":{"x":"very-long-trunc...', status: "running" },
				{ id: "cm-1/?", name: "web_fetch", args: '{"headers":{"x":"very-long-trunc...', status: "running" },
			],
		},
		{ previous: firstPass, nestedTitles, pendingStarts, labelStyle: "human", nowMs: t0 + 500 },
	);
	assert.ok(secondPass);
	assert.equal(secondPass.length, 2);
	// Call 0 preserved its concrete id and exact nested title instead of reverting to /?
	assert.equal(secondPass[0].id, "cm-1/1");
	assert.equal(secondPass[0].title, "Fetch docs.databricks.com/a");
	assert.equal(secondPass[0].startedAt, t0);
	// Call 1 claimed the second queued pending start
	assert.equal(secondPass[1].id, "cm-1/2");
	assert.equal(secondPass[1].title, "Fetch docs.databricks.com/b");
	assert.equal(secondPass[1].startedAt, t0 + 500);
	assert.equal(pendingStarts.size, 0);
});

test("real SDK: out-of-order nested starts, empty parentToolCallId, reused toolCallId archiving, and live /activity labels toggling", { timeout: 20000 }, async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-activity-view-races-")));
	writeFileSync(join(dir, "sample.txt"), "hello\n");
	const previousDepth = process.env.PI_SUBAGENT_DEPTH;
	const previousActivityEnv = process.env.PI_ACTIVITY_VIEW;
	const previousLabelsEnv = process.env.PI_ACTIVITY_LABELS;
	process.env.PI_SUBAGENT_DEPTH = "0";
	delete process.env.PI_ACTIVITY_VIEW;
	delete process.env.PI_ACTIVITY_LABELS;
	const origFetch = globalThis.fetch;
	globalThis.fetch = async () => { throw new Error("Network forbidden in this fixture"); };

	let session: any;
	const errors: any[] = [];
	const widgets = new Map<string, any>();
	const notifications: string[] = [];
	const fakeTui: any = { requestRender: () => {} };

	const ui: any = {
		notify: (msg: string) => notifications.push(msg),
		onTerminalInput: () => () => {},
		setStatus: () => undefined,
		setWorkingMessage: () => undefined,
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
		const eventBus = createEventBus();
		const loader = new DefaultResourceLoader({
			eventBus,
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

		const cmdCtx: any = {
			cwd: dir,
			hasUI: true,
			model,
			sessionManager: session.sessionManager,
			ui,
		};
		const activityCmd = session.extensionRunner.getCommand("activity");
		assert.ok(activityCmd);

		await session.extensionRunner.emit({ type: "agent_start" });

		// 1. Start top-level codemode tool
		await session.extensionRunner.emit({
			type: "tool_execution_start",
			toolCallId: "cm-reuse",
			toolName: "codemode",
			args: { code: '// Fetch gateway docs\nawait tools.web_fetch({ url: "https://docs.databricks.com/aws/en/ai-gateway" });' },
		});

		// 2. Nested tool_execution_start arrives BEFORE tool_execution_update!
		await session.extensionRunner.emit({
			type: "tool_execution_start",
			toolCallId: "cm-reuse/1",
			parentToolCallId: "cm-reuse",
			toolName: "web_fetch",
			args: { url: "https://docs.databricks.com/aws/en/ai-gateway" },
		});

		// 3. Empty-string parentToolCallId must be treated as nested, NOT a top-level tool
		await session.extensionRunner.emit({
			type: "tool_execution_start",
			toolCallId: "/1",
			parentToolCallId: "",
			toolName: "bash",
			args: { command: "echo should-not-appear-top-level" },
		});
		await session.extensionRunner.emit({
			type: "tool_execution_end",
			toolCallId: "/1",
			parentToolCallId: "",
			toolName: "bash",
			result: { content: [] },
			isError: false,
		});

		// 4. Now tool_execution_update arrives with placeholder id cm-reuse/? and truncated args
		await session.extensionRunner.emit({
			type: "tool_execution_update",
			toolCallId: "cm-reuse",
			toolName: "codemode",
			args: { code: '// Fetch gateway docs\nawait tools.web_fetch({ url: "https://docs.databricks.com/aws/en/ai-gateway" });' },
			partialResult: {
				content: [],
				details: {
					calls: [
						{ id: "cm-reuse/?", name: "web_fetch", args: '{"headers":{"x":"truncated...', status: "running" },
					],
				},
			},
		});

		const humanLines: string[] = widgets.get(ACTIVITY_WIDGET_KEY)?.render(120) ?? [];
		assert.equal(humanLines.some((line) => line.includes("Fetch gateway docs (0/1 call)")), true);
		assert.equal(humanLines.some((line) => line.includes("⋯ [read] Fetch docs.databricks.com/aws/en/ai-gateway")), true);
		// Empty-string parentToolCallId call must NOT appear as a top-level tool
		assert.equal(humanLines.some((line) => line.includes("should-not-appear-top-level")), false);

		// 5. Toggle /activity labels raw -> live widget switches to raw labels immediately
		await activityCmd.handler("labels raw", cmdCtx);
		const rawLines: string[] = widgets.get(ACTIVITY_WIDGET_KEY)?.render(120) ?? [];
		assert.equal(rawLines.some((line) => line.includes("codemode (0/1 call)")), true);
		assert.equal(rawLines.some((line) => line.includes("⋯ [read] web_fetch: https://docs.databricks.com/aws/en/ai-gateway")), true);

		await activityCmd.handler("status", cmdCtx);
		assert.equal(notifications.at(-1)?.includes("labels: raw"), true);

		// Toggle back to human labels
		await activityCmd.handler("labels human", cmdCtx);
		const backToHumanLines: string[] = widgets.get(ACTIVITY_WIDGET_KEY)?.render(120) ?? [];
		assert.equal(backToHumanLines.some((line) => line.includes("⋯ [read] Fetch docs.databricks.com/aws/en/ai-gateway")), true);

		// 6. Finish cm-reuse -> stays expanded while it is the latest tool
		await session.extensionRunner.emit({
			type: "tool_execution_end",
			toolCallId: "cm-reuse",
			toolName: "codemode",
			result: {
				content: [],
				details: {
					calls: [
						{ id: "cm-reuse/1", name: "web_fetch", args: '{"url":"https://docs.databricks.com/aws/en/ai-gateway"}', status: "ok", durationMs: 120 },
					],
				},
			},
			isError: false,
		});
		const latestDoneLines: string[] = widgets.get(ACTIVITY_WIDGET_KEY)?.render(120) ?? [];
		assert.equal(latestDoneLines.some((line) => line.includes("✓ [execute] Fetch gateway docs")), true);
		assert.equal(latestDoneLines.some((line) => line.includes("✓ [read] Fetch docs.databricks.com/aws/en/ai-gateway (120ms)")), true);

		// 7. Reuse the SAME toolCallId "cm-reuse" for a new turn's codemode call:
		//    - previous completed tool must be archived (not erased) and collapse its nested rows
		//    - stale nestedCallTitles for "cm-reuse/1" must be cleared so the new call doesn't inherit the old URL!
		await session.extensionRunner.emit({
			type: "tool_execution_start",
			toolCallId: "cm-reuse",
			toolName: "codemode",
			args: { code: '// Second run\nawait tools.read({ path: "sample.txt" });' },
		});
		await session.extensionRunner.emit({
			type: "tool_execution_update",
			toolCallId: "cm-reuse",
			toolName: "codemode",
			args: { code: '// Second run\nawait tools.read({ path: "sample.txt" });' },
			partialResult: {
				content: [],
				details: {
					calls: [
						{ id: "cm-reuse/1", name: "read", args: '{"path":"sample.txt"}', status: "ok", durationMs: 5 },
					],
				},
			},
		});

		const reusedLines: string[] = widgets.get(ACTIVITY_WIDGET_KEY)?.render(120) ?? [];
		// Earlier completed codemode was archived and collapsed (no old web_fetch nested row)
		assert.equal(reusedLines.some((line) => line.includes("✓ [execute] Fetch gateway docs")), true);
		assert.equal(reusedLines.some((line) => line.includes("docs.databricks.com")), false);
		// New active call uses fresh read title, NOT stale cm-reuse/1 web_fetch title
		assert.equal(reusedLines.some((line) => line.includes("⋯ [execute] Second run (1/1 call)")), true);
		assert.equal(reusedLines.some((line) => line.includes("✓ [read] Read sample.txt (5ms)")), true);

		await session.extensionRunner.emit({ type: "agent_end", messages: [] });
		const entries = session.sessionManager.getEntries().filter((entry: any) => entry.customType === ACTIVITY_ENTRY_TYPE);
		assert.equal(entries.length, 1);
		// Both the archived first tool and the reused second tool are preserved in history!
		assert.equal(entries[0].data.tools.length, 2);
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
		globalThis.fetch = origFetch;
		if (previousDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
		else process.env.PI_SUBAGENT_DEPTH = previousDepth;
		if (previousActivityEnv === undefined) delete process.env.PI_ACTIVITY_VIEW;
		else process.env.PI_ACTIVITY_VIEW = previousActivityEnv;
		if (previousLabelsEnv === undefined) delete process.env.PI_ACTIVITY_LABELS;
		else process.env.PI_ACTIVITY_LABELS = previousLabelsEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});
