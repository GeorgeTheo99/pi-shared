import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { candidateForToolResult } from "../extensions/tool-summary/policy.ts";
import { defaultToolSummaryConfig, makeCompletedSummaryRecord, TOOL_SUMMARY_COMPLETE_TYPE } from "../extensions/tool-summary/state.ts";

// Run this fixture once per installed SDK, without touching either runtime/profile:
// PI_TEST_SDK_DIR=<pi-coding-agent package> PI_INSTALL_DIR=<same> node --test tests/self_handoff_context_projection.test.mts
const sdkDir = process.env.PI_TEST_SDK_DIR || process.env.PI_INSTALL_DIR ||
	resolve(import.meta.dirname, "../tools/typecheck/node_modules/@earendil-works/pi-coding-agent");

test("handoff and summary status use canonical context, with stock old-SDK fallback", { timeout: 30_000 }, async (t) => {
	const manifest = JSON.parse(readFileSync(join(sdkDir, "package.json"), "utf8"));
	const sdkUrl = pathToFileURL(join(sdkDir, manifest.main || "dist/index.js")).href;
	const sdk = await import(sdkUrl);
	const directory = mkdtempSync(join(tmpdir(), "pi-context-projection-"));
	const previousCoordinator = process.env.PI_SESSION_COORDINATOR_DIR;
	process.env.PI_SESSION_COORDINATOR_DIR = join(directory, "coordinator");
	t.after(() => {
		if (previousCoordinator === undefined) delete process.env.PI_SESSION_COORDINATOR_DIR;
		else process.env.PI_SESSION_COORDINATOR_DIR = previousCoordinator;
		rmSync(directory, { recursive: true, force: true });
	});

	// Also prove the actual SDK can load both production entry points unmodified.
	const loader = new sdk.DefaultResourceLoader({
		cwd: directory, agentDir: join(directory, "profile"),
		settingsManager: sdk.SettingsManager.inMemory({ packages: [] }),
		additionalExtensionPaths: ["self-handoff", "tool-summary"].map((name) => resolve("extensions", name, "index.ts")),
		noContextFiles: true,
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	assert.equal(loader.getExtensions().extensions.length, 2);

	// Only model generation and terminal rendering are doubled. Session projection,
	// compaction, branch navigation and entry conversion come from the selected SDK.
	let generationInput = "";
	const captureKey = "__selfHandoffProjectionCapture";
	(globalThis as any)[captureKey] = (context: any, options: any) => {
		generationInput = context.messages[0].content[0].text;
		assert.equal(options.cacheRetention, "none", "handoff generation must stay isolated from the provider session");
		return { stopReason: "stop", content: [{ type: "text", text: "Fixture continuation" }] };
	};
	const hooks = registerHooks({
		resolve(specifier, context, nextResolve) {
			if (!context.parentURL?.includes("/node_modules/") && (specifier === "@earendil-works/pi-coding-agent" || specifier === "@earendil-works/pi-ai")) {
				return { url: `context-projection:${specifier}`, shortCircuit: true };
			}
			if (specifier === "@earendil-works/pi-ai/compat" || specifier === "typebox") {
				return nextResolve(specifier, { ...context, parentURL: sdkUrl });
			}
			return nextResolve(specifier, context);
		},
		load(url, context, nextLoad) {
			if (url === "context-projection:@earendil-works/pi-coding-agent") return {
				format: "module", shortCircuit: true,
				source: `export { SessionManager, sessionEntryToContextMessages } from ${JSON.stringify(sdkUrl)};
					export class BorderedLoader { signal = new AbortController().signal; }`,
			};
			return nextLoad(url, context);
		},
	});
	t.after(() => { hooks.deregister(); delete (globalThis as any)[captureKey]; });
	const handoff = (await import("../extensions/self-handoff/index.ts")).default;
	const toolSummary = (await import("../extensions/tool-summary/index.ts")).default;

	function manager() {
		const session = sdk.SessionManager.create(directory, join(directory, "sessions"));
		session.appendMessage({ role: "user", content: "fixture root", timestamp: 1 });
		// A completed assistant response flushes the fixture to its session file.
		session.appendMessage({ role: "assistant", content: [{ type: "text", text: "fixture response" }],
			api: "openai-responses", provider: "fixture", model: "fixture", stopReason: "stop", timestamp: 2,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
		return session;
	}
	async function handoffInput(session: any, provider?: { model: any; registry: any }) {
		let command: any;
		generationInput = "";
		const notifications: string[] = [];
		handoff({ on() {}, events: { emit() {} }, registerCommand(_name: string, value: any) { command = value; },
			appendEntry() { assert.fail("Cancelled review must not write handoff state"); } } as any);
		await command.handler("Inspect this fixture", {
			mode: "tui", hasUI: true, model: provider?.model ?? {}, sessionManager: session, waitForIdle: async () => {},
			modelRegistry: provider?.registry ?? { getApiKeyAndHeaders: async () => ({ ok: true }),
				complete: async (_model: unknown, context: any, options: any) => (globalThis as any)[captureKey](context, options) },
			ui: { notify: (message: string) => notifications.push(message),
				custom: (render: any) => new Promise((done) => render({}, {}, {}, done)),
				editor: async () => undefined }, // Stop after capturing generation; never replace sessions.
			newSession() { assert.fail("Review was cancelled"); },
		});
		assert.ok(generationInput, notifications.join("\n"));
		return generationInput;
	}
	function toolMessage(call: string, text: string) {
		return { role: "toolResult", toolName: "bash", toolCallId: call,
			content: [{ type: "text", text }], isError: false, timestamp: 3 };
	}
	function storeSummary(session: any, message: any) {
		const candidate = candidateForToolResult(message);
		assert.ok(candidate);
		session.appendCustomEntry(TOOL_SUMMARY_COMPLETE_TYPE, makeCompletedSummaryRecord(defaultToolSummaryConfig(), {
			...candidate, replacement: "Stored concise summary", source: "deterministic",
		}));
	}
	async function summaryHarness(session: any) {
		const handlers = new Map<string, any>();
		const commands = new Map<string, any>();
		const tools = new Map<string, any>();
		const notifications: string[] = [];
		toolSummary({ on: (name: string, handler: any) => handlers.set(name, handler),
			registerCommand: (name: string, command: any) => commands.set(name, command),
			registerTool: (tool: any) => tools.set(tool.name, tool),
			appendEntry: (type: string, data: any) => session.appendCustomEntry(type, data),
		} as any);
		const ctx = { hasUI: true, sessionManager: session,
			ui: { setStatus() {}, notify: (message: string) => notifications.push(message) } };
		await handlers.get("session_start")({ reason: "startup" }, ctx);
		// Restored summaries are deferred until the first provider context hook.
		await commands.get("tool-summary").handler("status", ctx);
		assert.match(notifications.at(-1)!, /summaries: 0; deferred for prompt cache:/);
		const messages = session.buildSessionProjection?.().messages ??
			session.buildContextEntries().flatMap((entry: any) => sdk.sessionEntryToContextMessages(entry));
		await handlers.get("context")({ messages: structuredClone(messages) }, ctx);
		return {
			async status(action = "status") {
				await commands.get("tool-summary").handler(action, ctx);
				return notifications.at(-1)!;
			},
			async recall(call: string) {
				return tools.get("tool_result_recall").execute("fixture", { toolCallId: call, operation: "head", lineCount: 1 }, undefined, undefined, ctx);
			},
		};
	}

	await t.test(`stock ${manifest.version}: handoff generation dispatches through a registered provider`, async () => {
		// Pi <=0.99 shrinkwraps pi-ai under the SDK; 1.x hoists it beside the SDK.
		const aiEntry = [join(sdkDir, "node_modules/@earendil-works/pi-ai/dist/index.js"), join(sdkDir, "../pi-ai/dist/index.js")].find(file => existsSync(file));
		assert.ok(aiEntry, "installed SDK dependency missing: @earendil-works/pi-ai");
		const ai = await import(pathToFileURL(aiEntry).href);
		sdk.initTheme?.();
		const runtime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(),
			modelsPath: join(directory, "models.json"), modelsStorePath: join(directory, "models-store.json"), allowModelNetwork: false });
		runtime.registerProvider("claude-bridge", {
			baseUrl: "claude-bridge", apiKey: "not-used", api: "claude-bridge",
			models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 6_000 }],
			streamSimple: (model: any, context: any, options: any) => {
				assert.equal(options.cacheRetention, "none");
				generationInput = context.messages.at(-1).content[0].text;
				const stream = ai.createAssistantMessageEventStream();
				stream.push({ type: "done", reason: "stop", message: {
					role: "assistant", api: model.api, provider: model.provider, model: model.id,
					content: [{ type: "text", text: "Fixture continuation" }], stopReason: "stop", timestamp: Date.now(),
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				} });
				stream.end();
				return stream;
			},
		});
		await runtime.refresh({ allowNetwork: false });
		const model = runtime.getModel("claude-bridge", "fixture");
		assert.ok(model);
		assert.match(await handoffInput(manager(), { model, registry: new sdk.ModelRegistry(runtime) }), /HANDOFF-INPUT-/);
	});

	await t.test(`stock ${manifest.version}: compaction-aware fallback preserves ordinary context`, async () => {
		const session = manager();
		const old = session.appendMessage({ role: "user", content: "BEFORE_COMPACTION", timestamp: 3 });
		const raw = toolMessage("kept", `KEPT_RAW\n${"line\n".repeat(4_000)}`);
		const kept = session.appendMessage(raw);
		session.appendCompaction("COMPACTED_SUMMARY", kept, 10_000);
		storeSummary(session, raw);
		assert.ok(session.getEntry(old));
		const legacy = Object.create(session);
		legacy.buildSessionProjection = undefined;
		const input = await handoffInput(legacy);
		assert.match(input, /COMPACTED_SUMMARY/);
		assert.match(input, /KEPT_RAW/);
		assert.doesNotMatch(input, /BEFORE_COMPACTION/);
		assert.match(await (await summaryHarness(legacy)).status(), /summaries: 1;/);
		// Exercise the selected SDK's native capability path as well.
		const normalize = (text: string) => text.replace(/HANDOFF-INPUT-[a-f0-9-]+/g, "HANDOFF-INPUT-fixture");
		assert.equal(normalize(await handoffInput(session)), normalize(input));
		assert.match(await (await summaryHarness(session)).status(), /summaries: 1;/);
	});

	await t.test("canonical empty projection never falls back to raw entries", async () => {
		const session = manager();
		const raw = toolMessage("hidden", `HIDDEN_RAW\n${"line\n".repeat(4_000)}`);
		session.appendMessage(raw);
		storeSummary(session, raw);
		const projected = Object.create(session);
		projected.buildSessionProjection = () => ({ messages: [] });
		projected.buildContextEntries = () => { assert.fail("Must not fall back from an empty projection"); };
		assert.doesNotMatch(await handoffInput(projected), /HIDDEN_RAW|fixture root/);
		const harness = await summaryHarness(projected);
		assert.match(await harness.status(), /summaries: 0;/);
		assert.match(await harness.status("off"), /growth is 0 chars/);
		assert.match((await harness.recall("hidden")).content[0].text, /HIDDEN_RAW/);
	});

	await t.test("real context edits honor omission, latest replacement, branching and compaction", async (t) => {
		const session = manager();
		if (typeof session.appendContextEdit !== "function") return t.skip("Selected old SDK has no context edits");
		const user = session.appendMessage({ role: "user", content: "ORIGINAL_USER", timestamp: 3 });
		const custom = session.appendCustomMessageEntry("fixture", "OMITTED_CUSTOM", true);
		const omitted = session.appendMessage(toolMessage("omitted", "OMITTED_TOOL"));
		const replaced = session.appendMessage(toolMessage("replaced", "ORIGINAL_TOOL"));
		const beforeEdits = session.getLeafId();
		session.appendContextEdit(user, { content: "REPLACED_USER" });
		session.appendContextEdit(custom, null);
		session.appendContextEdit(omitted, null);
		session.appendContextEdit(replaced, { content: "SUPERSEDED_TOOL" });
		session.appendContextEdit(replaced, { content: "REPLACED_TOOL" });
		const editedLeaf = session.getLeafId();
		const assertEdited = async () => {
			const input = await handoffInput(session);
			assert.match(input, /REPLACED_USER/);
			assert.match(input, /REPLACED_TOOL/);
			assert.doesNotMatch(input, /ORIGINAL_USER|ORIGINAL_TOOL|OMITTED_CUSTOM|OMITTED_TOOL|SUPERSEDED_TOOL/);
		};
		await assertEdited();
		session.branch(beforeEdits);
		assert.match(await handoffInput(session), /ORIGINAL_USER/);
		assert.match(await handoffInput(session), /OMITTED_TOOL/);
		session.branch(editedLeaf);
		session.appendCompaction("EDITED_COMPACTION", user, 10_000);
		await assertEdited();
		assert.match(await handoffInput(session), /EDITED_COMPACTION/);
		assert.equal(session.getEntry(replaced).message.content[0].text, "ORIGINAL_TOOL");
	});

	await t.test("real edits remove stale summary savings but never change exact raw recall", async (t) => {
		const session = manager();
		if (typeof session.appendContextEdit !== "function") return t.skip("Selected old SDK has no context edits");
		const raw = toolMessage("summary-edit", `ORIGINAL_RESULT\n${"line\n".repeat(4_000)}`);
		const id = session.appendMessage(raw);
		storeSummary(session, raw);
		const beforeEdits = session.getLeafId();
		assert.match(await (await summaryHarness(session)).status(), /summaries: 1;/);
		session.appendContextEdit(id, { content: "SHORT_REPLACEMENT" });
		assert.match(await (await summaryHarness(session)).status(), /summaries: 0;/);
		const replacement = toolMessage("summary-edit", `REPLACED_RESULT\n${"new line\n".repeat(4_000)}`);
		session.appendContextEdit(id, { content: replacement.content });
		assert.match(await (await summaryHarness(session)).status(), /summaries: 0;/, "Old content hash must not match");
		storeSummary(session, replacement);
		assert.match(await (await summaryHarness(session)).status(), /summaries: 1;/, "Only the projected content hash counts");
		session.appendContextEdit(id, null);
		const omitted = await summaryHarness(session);
		assert.match(await omitted.status(), /summaries: 0;/);
		assert.match(await omitted.status("off"), /growth is 0 chars/);
		assert.match((await omitted.recall("summary-edit")).content[0].text, /ORIGINAL_RESULT/);
		assert.equal(session.getEntry(id).message.content[0].text, raw.content[0].text);
		session.branch(beforeEdits);
		assert.match(await (await summaryHarness(session)).status(), /summaries: 1;/);
	});

	await t.test(`stock ${manifest.version}: real AgentSessionRuntime.newSession preserves mid-session model and thinking level`, async (t) => {
		if (
			typeof sdk.createAgentSessionRuntime !== "function" ||
			typeof sdk.createAgentSessionServices !== "function" ||
			typeof sdk.createAgentSessionFromServices !== "function"
		) {
			return t.skip("Selected old SDK lacks AgentSessionRuntime");
		}
		const aiEntry = [
			join(sdkDir, "node_modules/@earendil-works/pi-ai/dist/index.js"),
			join(sdkDir, "../pi-ai/dist/index.js"),
		].find((file) => existsSync(file));
		assert.ok(aiEntry, "installed SDK dependency missing: @earendil-works/pi-ai");
		const ai = await import(pathToFileURL(aiEntry).href);
		sdk.initTheme?.();

		const runtimeDir = join(directory, "runtime-handoff");
		const sessionsDir = join(runtimeDir, "sessions");
		const agentDir = join(runtimeDir, "agent");
		const streamedModels: Array<{ id: string; reasoning?: string }> = [];
		const settingsManager = sdk.SettingsManager.inMemory({
			packages: [],
			defaultProvider: "handoff-fixture",
			defaultModel: "model-a",
			defaultThinkingLevel: "low",
		});

		const registerFixtureProvider = (modelRuntime: any) => {
			modelRuntime.registerProvider("handoff-fixture", {
				baseUrl: "handoff-fixture",
				apiKey: "fixture-key",
				api: "handoff-fixture",
				models: [
					{
						id: "model-a",
						name: "Model A",
						reasoning: true,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128_000,
						maxTokens: 8_000,
					},
					{
						id: "model-b",
						name: "Model B",
						reasoning: true,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128_000,
						maxTokens: 8_000,
					},
				],
				streamSimple: (model: any, context: any, options: any) => {
					const isGeneration = options?.cacheRetention === "none";
					if (!isGeneration) {
						streamedModels.push({ id: model.id, reasoning: options?.reasoning });
					}
					const text = isGeneration
						? "## Exact next action\nContinue with model-b."
						: "## Handoff summary\nReady on model-b.\n\n## Proposed next steps\n1. Continue work.\n\nReply Proceed or provide adjustments.";
					const stream = ai.createAssistantMessageEventStream();
					stream.push({
						type: "done",
						reason: "stop",
						message: {
							role: "assistant",
							api: model.api,
							provider: model.provider,
							model: model.id,
							content: [{ type: "text", text }],
							stopReason: "stop",
							timestamp: Date.now(),
							usage: {
								input: 1,
								output: 1,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 2,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
						},
					});
					stream.end();
					return stream;
				},
			});
		};

		const createRuntime = async (opts: any) => {
			const modelRuntime = await sdk.ModelRuntime.create({
				credentials: new ai.InMemoryCredentialStore(),
				modelsPath: join(agentDir, "models.json"),
				modelsStorePath: join(agentDir, "models-store.json"),
				allowModelNetwork: false,
			});
			registerFixtureProvider(modelRuntime);
			await modelRuntime.refresh({ allowNetwork: false });
			const services = await sdk.createAgentSessionServices({
				cwd: opts.cwd,
				agentDir: opts.agentDir,
				settingsManager,
				modelRuntime,
				resourceLoaderOptions: {
					additionalExtensionPaths: [resolve("extensions", "self-handoff", "index.ts")],
					noContextFiles: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				},
			});
			const startupModel = modelRuntime.getModel("handoff-fixture", "model-a");
			assert.ok(startupModel);
			const created = await sdk.createAgentSessionFromServices({
				services,
				sessionManager: opts.sessionManager,
				sessionStartEvent: opts.sessionStartEvent,
				model: startupModel,
				thinkingLevel: "low",
			});
			return { ...created, services, diagnostics: [] };
		};

		const initialSessionManager = sdk.SessionManager.create(directory, sessionsDir);
		initialSessionManager.appendMessage({ role: "user", content: "Initial turn", timestamp: 1 });
		initialSessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Initial reply" }],
			api: "handoff-fixture",
			provider: "handoff-fixture",
			model: "model-a",
			stopReason: "stop",
			timestamp: 2,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});

		const runtime = await sdk.createAgentSessionRuntime(createRuntime, {
			cwd: directory,
			agentDir,
			sessionManager: initialSessionManager,
		});
		const notifications: string[] = [];
		const bindSession = async (session: any) => {
			await session.bindExtensions({
				mode: "tui",
				uiContext: {
					notify: (msg: string) => notifications.push(msg),
					custom: (render: any) =>
						new Promise((resolveCustom) => {
							let component: any;
							let finished = false;
							component = render(
								{ requestRender: () => {} },
								{ fg: (_color: string, text: string) => text },
								{},
								(result: unknown) => {
									finished = true;
									component?.dispose?.();
									resolveCustom(result);
								},
							);
							if (finished) component?.dispose?.();
						}),
					editor: async (_title: string, prefill: string) => prefill,
					setEditorText: () => {},
				},
				commandContextActions: {
					waitForIdle: () => session.waitForIdle(),
					newSession: (options: any) => runtime.newSession(options),
					fork: (entryId: string, options: any) => runtime.fork(entryId, options),
					navigateTree: (targetId: string, options: any) => session.navigateTree(targetId, options),
					switchSession: (path: string, options: any) => runtime.switchSession(path, options),
					reload: () => session.reload(),
				},
			});
		};
		runtime.setRebindSession(bindSession);
		await bindSession(runtime.session);

		try {
			assert.equal(runtime.session.model?.id, "model-a");
			assert.equal(runtime.session.thinkingLevel, "low");

			// Switch mid-session without persisting as global default.
			const modelB = runtime.services.modelRuntime.getModel("handoff-fixture", "model-b");
			assert.ok(modelB);
			await runtime.session.setModel(modelB, { persist: false });
			runtime.session.setThinkingLevel("high", { persist: false });
			assert.equal(runtime.session.model?.id, "model-b");
			assert.equal(runtime.session.thinkingLevel, "high");

			const parentFile = runtime.session.sessionFile;
			await runtime.session.prompt("/self-handoff Preserve switched model");
			await runtime.session.waitForIdle();

			assert.notEqual(
				runtime.session.sessionFile,
				parentFile,
				`handoff should create a fresh child session (notifications: ${notifications.join("; ")})`,
			);
			assert.equal(runtime.session.model?.provider, "handoff-fixture");
			assert.equal(runtime.session.model?.id, "model-b", `expected model-b; notifications: ${notifications.join("; ")}`);
			assert.equal(runtime.session.thinkingLevel, "high");
			assert.equal(streamedModels.length, 1, "orientation turn should have streamed once");
			assert.equal(streamedModels[0].id, "model-b");
			assert.equal(streamedModels[0].reasoning, "high");

			const modelChanges = runtime.session.sessionManager
				.getEntries()
				.filter((entry: any) => entry.type === "model_change");
			assert.equal(modelChanges.at(-1)?.modelId, "model-b");
			const thinkingChanges = runtime.session.sessionManager
				.getEntries()
				.filter((entry: any) => entry.type === "thinking_level_change");
			assert.equal(thinkingChanges.at(-1)?.thinkingLevel, "high");
			assert.equal(settingsManager.getDefaultModel(), "model-a", "handoff must not mutate global default model");
		} finally {
			await runtime.dispose();
		}
	});
});
