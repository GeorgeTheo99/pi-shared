import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	createAssistantMessageEventStream,
	getCurrentTools,
	InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import stepsExtension, {
	STEPS_OPEN_MESSAGE_TYPE,
	STEPS_RECONCILE_MESSAGE_TYPE,
	STEPS_STATE_TYPE,
} from "../extensions/steps/index.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate: () => boolean, ms = 8000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for SDK session");
		await sleep(20);
	}
}

function message(
	model: any,
	content: any[],
	stopReason = content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
) {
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
	const done: any = message(model, content);
	stream.push({ type: "done", reason: done.stopReason, message: done });
	stream.end();
	return stream;
}

function held(model: any, signal: AbortSignal) {
	const stream = createAssistantMessageEventStream();
	signal.addEventListener("abort", () => {
		stream.push({ type: "error", reason: "aborted", error: message(model, [], "aborted") as any });
		stream.end();
	});
	return stream;
}

const stepsCall = (steps: Array<Record<string, unknown>>) => ({
	type: "toolCall",
	id: `steps-${Math.random().toString(36).slice(2)}`,
	name: "update_steps",
	arguments: { steps },
});
const noopCall = () => ({
	type: "toolCall",
	id: `noop-${Math.random().toString(36).slice(2)}`,
	name: "fixture_work",
	arguments: {},
});
const text = (value: string) => ({ type: "text", text: value });

const threeSteps = stepsCall([
	{ title: "Release pi-jobs", status: "in_progress" },
	{ title: "Drain active runs", status: "pending" },
	{ title: "Sync module pins", status: "pending" },
]);

const reconciles = (session: any) =>
	session.sessionManager.getEntries().filter((entry: any) => entry.customType === STEPS_RECONCILE_MESSAGE_TYPE);
const openReminders = (session: any) =>
	session.sessionManager.getEntries().filter((entry: any) => entry.customType === STEPS_OPEN_MESSAGE_TYPE);
const stepsState = (session: any) =>
	session.sessionManager.getEntries().filter((entry: any) => entry.customType === STEPS_STATE_TYPE).at(-1)?.data;

function createUiSpy() {
	const widgets = new Map<string, unknown>();
	const statuses = new Map<string, string | undefined>();
	const ui: any = Object.fromEntries(
		[
			"notify",
			"onTerminalInput",
			"setWorkingMessage",
			"setWorkingVisible",
			"setWorkingIndicator",
			"setHiddenThinkingLabel",
			"setFooter",
			"setHeader",
			"setTitle",
			"pasteToEditor",
			"setEditorText",
			"addAutocompleteProvider",
			"setEditorComponent",
			"setToolsExpanded",
		].map((name) => [name, () => undefined]),
	);
	Object.assign(ui, {
		setWidget: (key: string, value: unknown) => {
			if (value === undefined) widgets.delete(key);
			else widgets.set(key, value);
		},
		setStatus: (key: string, value: string | undefined) => {
			if (value === undefined) statuses.delete(key);
			else statuses.set(key, value);
		},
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
	});
	return { ui, widgets, statuses };
}

async function fixture(
	run: (session: any, uiSpy: ReturnType<typeof createUiSpy>) => Promise<void>,
	options?: { interactive?: boolean; depth?: string; withCodemode?: boolean; provider?: string },
) {
	const interactive = options?.interactive ?? true;
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-steps-sdk-")));
	const previousDepth = process.env.PI_SUBAGENT_DEPTH;
	process.env.PI_SUBAGENT_DEPTH = options?.depth ?? "0";
	const savedFetch = globalThis.fetch;
	globalThis.fetch = async () => {
		throw new Error("Network forbidden in this fixture");
	};
	let session: any;
	const errors: any[] = [];
	const uiSpy = createUiSpy();
	try {
		const runtime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: join(dir, "models.json"),
			modelsStorePath: join(dir, "models-store.json"),
			allowModelNetwork: false,
		});
		let model: any = runtime.getModel("openai", "gpt-4o");
		assert(model);
		if (options?.provider) {
			model = { ...model, provider: options.provider };
			await runtime.setRuntimeApiKey(options.provider, "local-fixture-not-a-real-key");
		}
		await runtime.setRuntimeApiKey("openai", "local-fixture-not-a-real-key");
		const settingsManager = SettingsManager.inMemory(
			{
				compaction: { enabled: false },
				retry: { enabled: false },
				...(options?.withCodemode ? { defaultTools: ["+codemode"] } : {}),
			},
			{ projectTrusted: true },
		);
		const factories: any[] = [
			...(options?.withCodemode ? [createCodemodeExtension({ mode: "on" })] : []),
			stepsExtension,
			(pi: any) => {
				if (options?.provider) {
					pi.registerProvider(options.provider, {
						name: "Fixture Provider",
						baseUrl: "https://fixture.invalid",
						apiKey: "local-fixture-not-a-real-key",
						api: "openai-completions",
						models: [
							{
								id: "gpt-4o",
								name: "Fixture Model",
								api: "openai-completions",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 128000,
								maxTokens: 4096,
							},
						],
					});
				}
				pi.registerTool({
					name: "fixture_work",
					label: "Fixture Work",
					description: "Local work fixture",
					parameters: Type.Object({}),
					async execute() {
						return { content: [{ type: "text", text: "work-executed" }], details: {} };
					},
				});
			},
		];
		const loader = new DefaultResourceLoader({
			cwd: dir,
			agentDir: dir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: factories,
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
		await session.bindExtensions({
			...(interactive ? { uiContext: uiSpy.ui } : {}),
			onError: (error: any) => errors.push(error),
		});
		await run(session, uiSpy);
		assert.deepEqual(errors, []);
	} finally {
		if (session) {
			await session.abort();
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "exit" });
			session.dispose();
		}
		globalThis.fetch = savedFetch;
		if (previousDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
		else process.env.PI_SUBAGENT_DEPTH = previousDepth;
		rmSync(dir, { recursive: true, force: true });
	}
}

test("real SDK: skipped steps require a concrete hard-boundary note, and completed checklists auto-clear on the next prompt", { timeout: 20000 }, async () => {
	await fixture(async (session, uiSpy) => {
		const contexts: string[] = [];
		session.agent.streamFunction = (model: any, context: any) => {
			contexts.push(JSON.stringify(context.messages));
			if (contexts.length === 1) {
				return completion(model, [
					stepsCall([
						{ title: "Sync modules", status: "done" },
						{ title: "Cleanup brew keg", status: "skipped" },
					]),
				]);
			}
			if (contexts.length === 2) {
				return completion(model, [
					stepsCall([
						{ title: "Sync modules", status: "done" },
						{
							title: "Cleanup brew keg",
							status: "skipped",
							note: "old 0.1.73 keg is in use by live Pi sessions",
						},
					]),
				]);
			}
			return completion(model, [text("Completed.")]);
		};
		await session.prompt("Release and clean up.");
		assert.match(contexts[1], /requires a short note stating the hard boundary/);
		assert.equal(stepsState(session).steps.length, 2);
		assert.equal(uiSpy.statuses.get("steps"), "steps 2/2");
		assert.equal(reconciles(session).length, 0);

		// Next unrelated prompt auto-clears the already-finished checklist without lingering UI or open-step reminders.
		await session.prompt("Quick follow-up question?");
		assert.equal(stepsState(session).steps.length, 0);
		assert.equal(uiSpy.statuses.has("steps"), false);
		assert.equal(uiSpy.widgets.has("steps"), false);
		assert.equal(openReminders(session).length, 0);
	});
});

test("real SDK: a turn ending with open steps gets one closeout check; pure bookkeeping terminates immediately while real work runs to completion", { timeout: 20000 }, async () => {
	// Case A: pure bookkeeping closeout terminates without a post-tool LLM round-trip.
	await fixture(async (session) => {
		const contexts: string[] = [];
		session.agent.streamFunction = (model: any, context: any) => {
			contexts.push(JSON.stringify(context.messages));
			if (contexts.length === 1) return completion(model, [threeSteps]);
			if (contexts.length === 2) return completion(model, [text("Shipped everything.")]);
			if (contexts.length === 3) {
				return completion(model, [
					stepsCall([
						{ title: "Release pi-jobs", status: "done" },
						{ title: "Drain active runs", status: "done" },
						{ title: "Sync module pins", status: "done" },
					]),
				]);
			}
			return completion(model, [text("Unexpected extra turn.")]);
		};
		await session.prompt("Ship everything.");
		await waitUntil(() => contexts.length === 3 && session.isIdle);
		assert.match(contexts[2], /Steps check: the turn ended with 3 unfinished step\(s\)/);
		await sleep(250);
		assert.equal(contexts.length, 3, "bookkeeping-only closeout ends immediately");
		assert.equal(reconciles(session).length, 1);
	});

	// Case B: executing real closeout work alongside update_steps is never cut off early.
	await fixture(async (session) => {
		const contexts: string[] = [];
		session.agent.streamFunction = (model: any, context: any) => {
			contexts.push(JSON.stringify(context.messages));
			if (contexts.length === 1) return completion(model, [threeSteps]);
			if (contexts.length === 2) return completion(model, [text("Stopped before final sync.")]);
			if (contexts.length === 3) {
				return completion(model, [
					noopCall(),
					stepsCall([
						{ title: "Release pi-jobs", status: "done" },
						{ title: "Drain active runs", status: "done" },
						{ title: "Sync module pins", status: "done" },
					]),
				]);
			}
			return completion(model, [text("Drained runs and synced module pins.")]);
		};
		await session.prompt("Ship everything.");
		await waitUntil(() => contexts.length === 4 && session.isIdle);
		assert.match(contexts[3], /work-executed/);
		assert.equal(reconciles(session).length, 1);
	});
});

test("real SDK: user input steered into the closeout check is not cut off, and unchanged open steps are not re-nudged", { timeout: 20000 }, async () => {
	await fixture(async (session) => {
		const contexts: string[] = [];
		session.agent.streamFunction = (model: any, context: any) => {
			contexts.push(JSON.stringify(context.messages));
			if (contexts.length === 1) return completion(model, [threeSteps]);
			if (contexts.length === 2) return completion(model, [text("Done so far.")]);
			if (contexts.length === 3) {
				void session.steer("Also check doctor output.");
				return completion(model, [
					stepsCall([
						{ title: "Release pi-jobs", status: "done" },
						{ title: "Drain active runs", status: "done" },
						{ title: "Sync module pins", status: "done" },
					]),
				]);
			}
			return completion(model, [text("Checked doctor output too.")]);
		};
		await session.prompt("Ship everything.");
		await waitUntil(() => contexts.length === 4 && session.isIdle);
		assert.match(contexts[3], /Also check doctor output/);
	});

	await fixture(async (session) => {
		const contexts: string[] = [];
		session.agent.streamFunction = (model: any, context: any) => {
			contexts.push(JSON.stringify(context.messages));
			if (contexts.length === 1) return completion(model, [threeSteps]);
			return completion(model, [text("Still waiting.")]);
		};
		await session.prompt("Plan it.");
		await waitUntil(() => contexts.length === 3 && session.isIdle);
		await sleep(250);
		assert.equal(contexts.length, 3, "does not loop when open steps remain unchanged");
		assert.equal(reconciles(session).length, 1);
	});
});

test("real SDK: no closeout check after interrupt, during active goal, without UI, in subagents, or under antigravity; update_steps stays model-only", { timeout: 30000 }, async () => {
	// Interrupted turn -> no reconcile, and next prompt receives one hidden open-steps reminder without mutating systemPrompt.
	await fixture(async (session) => {
		const contexts: Array<{ systemPrompt: string; messages: string }> = [];
		session.agent.streamFunction = (model: any, context: any, opts: any) => {
			contexts.push({ systemPrompt: context.systemPrompt ?? "", messages: JSON.stringify(context.messages) });
			if (contexts.length === 1) {
				return completion(model, [
					stepsCall([
						{ title: "Build", status: "done" },
						{ title: "Verify", status: "in_progress" },
					]),
				]);
			}
			if (contexts.length === 2) return held(model, opts.signal);
			return completion(model, [text("Resumed.")]);
		};
		const pending = session.prompt("Start.");
		await waitUntil(() => contexts.length === 2);
		await session.abort();
		await pending;
		await sleep(250);
		assert.equal(reconciles(session).length, 0);

		await session.prompt("Continue.");
		assert.equal(contexts[0].systemPrompt, contexts[2].systemPrompt, "systemPrompt stays cache-stable");
		assert.match(contexts[2].messages, /Open steps remain from earlier in this session \(1\):\\n◼ Verify/);
	});

	// Active goal yields to extensions/goal.
	await fixture(async (session) => {
		session.sessionManager.appendCustomEntry("pi-goal-state", { status: "active" });
		let calls = 0;
		session.agent.streamFunction = (model: any) =>
			++calls === 1 ? completion(model, [threeSteps]) : completion(model, [text("Goal turn.")]);
		await session.prompt("Goal work.");
		await sleep(250);
		assert.equal(calls, 2);
		assert.equal(reconciles(session).length, 0);
	});

	// Non-UI (print mode), subagent child, and antigravity provider never reconcile.
	for (const opts of [
		{ interactive: false },
		{ depth: "1" },
		{ provider: "antigravity" },
	] as const) {
		await fixture(async (session, uiSpy) => {
			let calls = 0;
			session.agent.streamFunction = (model: any) =>
				++calls === 1 ? completion(model, [threeSteps]) : completion(model, [text("Done.")]);
			await session.prompt("Run.");
			await sleep(250);
			assert.equal(calls, 2);
			assert.equal(reconciles(session).length, 0);
			if ("provider" in opts || "depth" in opts) {
				assert.equal(uiSpy.widgets.has("steps"), false);
			}
		}, opts);
	}

	// model-only exposure: declared to the model, never callable inside codemode scripts.
	await fixture(
		async (session) => {
			const seenTools: string[][] = [];
			const results: string[] = [];
			session.subscribe((event: any) => {
				if (event.type === "tool_execution_end") {
					results.push(event.result.content.map((c: any) => c.text ?? "").join(""));
				}
			});
			let calls = 0;
			session.agent.streamFunction = (model: any, context: any) => {
				seenTools.push(getCurrentTools(context.messages).map((t: any) => t.name));
				calls++;
				if (calls === 1) {
					return completion(model, [
						{
							type: "toolCall",
							id: "cm-1",
							name: "codemode",
							arguments: { code: 'return JSON.stringify({ hasSteps: "update_steps" in tools });' },
						},
					]);
				}
				return completion(model, [text("Checked.")]);
			};
			await session.prompt("Check codemode exposure.");
			assert(seenTools[0].includes("update_steps"));
			assert.match(results[0] ?? "", /"hasSteps":false/);
		},
		{ withCodemode: true },
	);
});
