import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const sessions = new Map<string, any>();
(globalThis as any).__handoffModelTestSessions = sessions;
const hooks = registerHooks({
	resolve(specifier, context, nextResolve) {
		if (
			!context.parentURL?.includes("/node_modules/") &&
			specifier === "@earendil-works/pi-coding-agent"
		) {
			return {
				url: "handoff-model-test:@earendil-works/pi-coding-agent",
				shortCircuit: true,
			};
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url === "handoff-model-test:@earendil-works/pi-coding-agent") {
			return {
				format: "module",
				shortCircuit: true,
				source: `export const SessionManager = { open: (path) => globalThis.__handoffModelTestSessions.get(path) };
					export const sessionEntryToContextMessages = () => [];
					export class BorderedLoader { signal = new AbortController().signal; }`,
			};
		}
		return nextLoad(url, context);
	},
});
const { default: selfHandoffExtension } = await import(
	"../extensions/self-handoff/index.ts"
);
hooks.deregister();

test.after(() => {
	delete (globalThis as any).__handoffModelTestSessions;
	sessions.clear();
});

async function isolated<T>(run: (directory: string) => Promise<T>) {
	const directory = mkdtempSync(join(tmpdir(), "handoff-model-"));
	const previousCoordinator = process.env.PI_SESSION_COORDINATOR_DIR;
	process.env.PI_SESSION_COORDINATOR_DIR = join(directory, "coordinator");
	try {
		return await run(directory);
	} finally {
		if (previousCoordinator === undefined) {
			delete process.env.PI_SESSION_COORDINATOR_DIR;
		} else {
			process.env.PI_SESSION_COORDINATOR_DIR = previousCoordinator;
		}
		rmSync(directory, { recursive: true, force: true });
	}
}

function makeManager(path: string, sessionId: string, parentSession?: string) {
	const entries: any[] = [];
	const session = {
		getSessionFile: () => path,
		getSessionId: () => sessionId,
		getEntries: () => entries,
		getBranch: () => entries,
		buildContextEntries: () => entries,
		getLeafId: () => entries.at(-1)?.id,
		getHeader: () => ({ parentSession }),
		branch: () => {},
		appendCustomEntry(customType: string, data: unknown) {
			entries.push({ type: "custom", id: randomUUID(), customType, data });
			return entries.at(-1).id;
		},
	};
	writeFileSync(path, "fixture");
	sessions.set(path, session);
	return session;
}

type ModelFixture = { provider: string; id: string; defaultThinking?: string };

async function runHandoffScenario(
	directory: string,
	options: {
		parentModel: ModelFixture;
		parentThinking: string;
		childInitialModel: ModelFixture;
		childInitialThinking: string;
		childAvailableModels: ModelFixture[];
		setModelSucceeds?: boolean;
		extraSessionStartReason?: "resume" | "reload" | "fork" | "startup";
		modelBeforeExtraStart?: ModelFixture;
	},
) {
	const parent = makeManager(join(directory, "parent.jsonl"), "parent-session");
	const notifications: Array<{ message: string; level: string }> = [];
	const setModelCalls: ModelFixture[] = [];
	const setThinkingCalls: string[] = [];
	let currentChildModel: ModelFixture = options.childInitialModel;
	let currentChildThinking = options.childInitialThinking;
	let kickoffModel: ModelFixture | undefined;
	let kickoffThinking: string | undefined;

	let parentCommand: any;
	selfHandoffExtension({
		on: () => {},
		events: { emit: () => {} },
		registerCommand: (_name: string, cmd: any) => {
			parentCommand = cmd;
		},
		appendEntry: (type: string, data: unknown) =>
			parent.appendCustomEntry(type, data),
		getThinkingLevel: () => options.parentThinking,
	} as any);

	const childHandlers = new Map<string, (event: any, ctx: any) => Promise<any>>();
	const childPi: any = {
		on: (event: string, handler: any) => {
			childHandlers.set(event, handler);
		},
		events: { emit: () => {} },
		registerCommand: () => {},
		appendEntry: (type: string, data: unknown) =>
			childSession.appendCustomEntry(type, data),
		setModel: async (model: ModelFixture) => {
			setModelCalls.push(model);
			if (options.setModelSucceeds === false) return false;
			currentChildModel = model;
			// Mirror stock AgentSession.setModel(), which resets thinking level to the
			// newly selected model's default before any explicit thinking restoration.
			currentChildThinking = model.defaultThinking ?? "medium";
			return true;
		},
		getThinkingLevel: () => currentChildThinking,
		setThinkingLevel: (level: string) => {
			setThinkingCalls.push(level);
			currentChildThinking = level;
		},
	};
	selfHandoffExtension(childPi);

	let childSession: any;
	const parentCtx: any = {
		mode: "tui",
		hasUI: true,
		model: options.parentModel,
		thinkingLevel: options.parentThinking,
		sessionManager: parent,
		waitForIdle: async () => {},
		modelRegistry: {
			getApiKeyAndHeaders: async () => ({ ok: true }),
			complete: async () => ({
				stopReason: "stop",
				content: [{ type: "text", text: "Generated continuation" }],
			}),
		},
		ui: {
			notify: () => {},
			custom: (render: any) =>
				new Promise((resolve) => render({}, {}, {}, resolve)),
			editor: async () => "Reviewed continuation",
		},
		newSession: async (newOpts: any) => {
			childSession = makeManager(
				join(directory, "child.jsonl"),
				"child-session",
				parent.getSessionFile(),
			);
			await newOpts.setup(childSession);

			// Mirror Pi's finishSessionReplacement order: rebindSession emits
			// session_start(reason: "new") after setup and before withSession.
			const childCtx: any = {
				hasUI: true,
				sessionManager: childSession,
				get model() {
					return currentChildModel;
				},
				get thinkingLevel() {
					return currentChildThinking;
				},
				modelRegistry: {
					find: (provider: string, id: string) =>
						options.childAvailableModels.find(
							(m) => m.provider === provider && m.id === id,
						),
				},
				ui: {
					notify: (message: string, level = "info") =>
						notifications.push({ message, level }),
					setEditorText: () => {},
				},
			};
			await childHandlers.get("session_start")?.(
				{
					type: "session_start",
					reason: "new",
					previousSessionFile: parent.getSessionFile(),
				},
				childCtx,
			);

			await newOpts.withSession({
				...childCtx,
				sendUserMessage: async () => {
					kickoffModel = currentChildModel;
					kickoffThinking = currentChildThinking;
				},
			});

			if (options.extraSessionStartReason) {
				if (options.modelBeforeExtraStart) {
					currentChildModel = options.modelBeforeExtraStart;
				}
				await childHandlers.get("session_start")?.(
					{
						type: "session_start",
						reason: options.extraSessionStartReason,
					},
					childCtx,
				);
			}
			return { cancelled: false };
		},
	};

	await parentCommand.handler("Continue task", parentCtx);
	return {
		setModelCalls,
		setThinkingCalls,
		kickoffModel,
		kickoffThinking,
		currentChildModel,
		currentChildThinking,
		notifications,
	};
}

test("child handoff restores mid-session model switch and thinking level before kickoff", async () =>
	isolated(async (directory) => {
		const modelA = { provider: "openai", id: "gpt-5.4", defaultThinking: "medium" };
		const modelB = {
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			defaultThinking: "low",
		};
		const result = await runHandoffScenario(directory, {
			parentModel: modelB,
			parentThinking: "high",
			childInitialModel: modelA,
			childInitialThinking: "medium",
			childAvailableModels: [modelA, modelB],
		});

		assert.deepEqual(result.setModelCalls, [modelB]);
		assert.deepEqual(result.setThinkingCalls, ["high"]);
		assert.deepEqual(result.kickoffModel, modelB);
		assert.equal(result.kickoffThinking, "high");
		assert.deepEqual(result.notifications, []);
	}));

test("child handoff restores thinking level even when model already matches default", async () =>
	isolated(async (directory) => {
		const modelA = { provider: "openai", id: "gpt-5.4", defaultThinking: "medium" };
		const result = await runHandoffScenario(directory, {
			parentModel: modelA,
			parentThinking: "xhigh",
			childInitialModel: modelA,
			childInitialThinking: "medium",
			childAvailableModels: [modelA],
		});

		assert.deepEqual(result.setModelCalls, []);
		assert.deepEqual(result.setThinkingCalls, ["xhigh"]);
		assert.deepEqual(result.kickoffModel, modelA);
		assert.equal(result.kickoffThinking, "xhigh");
		assert.deepEqual(result.notifications, []);
	}));

test("missing or unauthorized origin model warns without clobbering fallback thinking level", async () =>
	isolated(async (directory) => {
		const modelA = { provider: "openai", id: "gpt-5.4", defaultThinking: "medium" };
		const modelB = {
			provider: "anthropic",
			id: "claude-sonnet-4-6",
			defaultThinking: "low",
		};

		const missing = await runHandoffScenario(directory, {
			parentModel: modelB,
			parentThinking: "high",
			childInitialModel: modelA,
			childInitialThinking: "medium",
			childAvailableModels: [modelA],
		});
		assert.deepEqual(missing.setModelCalls, []);
		assert.deepEqual(missing.setThinkingCalls, []);
		assert.deepEqual(missing.kickoffModel, modelA);
		assert.equal(missing.kickoffThinking, "medium");
		assert.equal(missing.notifications.length, 1);
		assert.match(
			missing.notifications[0].message,
			/Could not restore model anthropic\/claude-sonnet-4-6/,
		);

		const unauthorized = await runHandoffScenario(directory, {
			parentModel: modelB,
			parentThinking: "high",
			childInitialModel: modelA,
			childInitialThinking: "medium",
			childAvailableModels: [modelA, modelB],
			setModelSucceeds: false,
		});
		assert.deepEqual(unauthorized.setModelCalls, [modelB]);
		assert.deepEqual(unauthorized.setThinkingCalls, []);
		assert.deepEqual(unauthorized.kickoffModel, modelA);
		assert.equal(unauthorized.kickoffThinking, "medium");
		assert.equal(unauthorized.notifications.length, 1);
		assert.match(
			unauthorized.notifications[0].message,
			/provider auth unavailable/,
		);
	}));

test("subsequent reload or resume does not override a later child model choice", async () =>
	isolated(async (directory) => {
		const modelA = { provider: "openai", id: "gpt-5.4" };
		const modelB = { provider: "anthropic", id: "claude-sonnet-4-6" };
		const modelC = { provider: "google", id: "gemini-2.5-pro" };

		for (const reason of ["reload", "resume", "fork"] as const) {
			const result = await runHandoffScenario(directory, {
				parentModel: modelB,
				parentThinking: "high",
				childInitialModel: modelA,
				childInitialThinking: "medium",
				childAvailableModels: [modelA, modelB, modelC],
				extraSessionStartReason: reason,
				modelBeforeExtraStart: modelC,
			});
			assert.deepEqual(
				result.setModelCalls,
				[modelB],
				`${reason} must not re-apply originModel`,
			);
			assert.deepEqual(result.currentChildModel, modelC);
		}
	}));
