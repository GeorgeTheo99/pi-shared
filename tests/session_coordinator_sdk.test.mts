import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { AcpClient } from "../extensions/antigravity-chat/acp-client.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import antigravity from "../extensions/antigravity-chat/index.ts";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import coordinator from "../extensions/session-coordinator/index.ts";
import * as state from "../extensions/_shared/coordinator-state.ts";

async function waitUntil(predicate: () => boolean): Promise<void> {
	const deadline = Date.now() + 8000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for SDK peer delivery");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

function completion(model: any, content: any[]) {
	const message: any = {
		role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop", content,
	};
	const stream = createAssistantMessageEventStream();
	stream.push({ type: "done", reason: message.stopReason, message });
	stream.end();
	return stream;
}

async function fixture(run: (f: { makeSession: (before?: ExtensionFactory[], ephemeral?: boolean) => Promise<any>; stats: { work: number } }) => Promise<void>, env: Record<string, string> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-coordinator-sdk-"));
	const variables = [...new Set(["PI_SESSION_COORDINATOR_DIR", "PI_SESSION_COORDINATOR_POLL_MS",
		"PI_SESSION_COORDINATOR_HEARTBEAT_MS", "PI_SUBAGENT_DEPTH", "PI_SESSION_COORDINATOR_STEER", ...Object.keys(env)])];
	const previous = variables.map((key) => process.env[key]);
	process.env.PI_SESSION_COORDINATOR_DIR = join(dir, "state");
	process.env.PI_SESSION_COORDINATOR_POLL_MS = "50";
	process.env.PI_SESSION_COORDINATOR_HEARTBEAT_MS = "100";
	process.env.PI_SUBAGENT_DEPTH = "0";
	delete process.env.PI_SESSION_COORDINATOR_STEER;
	Object.assign(process.env, env);
	const fetch = globalThis.fetch;
	let networkAttempts = 0;
	globalThis.fetch = async () => { networkAttempts++; throw new Error("Network forbidden in this fixture"); };
	const sessions: any[] = [];
	const errors: any[] = [];
	const stats = { work: 0 };
	try {
		const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: join(dir, "models.json"), modelsStorePath: join(dir, "models-store.json"), allowModelNetwork: false });
		const model = runtime.getModel("openai", "gpt-4o");
		assert(model);
		await runtime.setRuntimeApiKey("openai", "local-fixture-not-a-real-key");
		async function makeSession(before: ExtensionFactory[] = [], ephemeral = false) {
			const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
			const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager,
				noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
				extensionFactories: [...before, coordinator, (pi) => {
					pi.registerTool({ name: "fixture_work", label: "Normal work", description: "Normal user work must remain available", parameters: Type.Object({}),
						async execute() { stats.work++; return { content: [{ type: "text", text: "work completed" }], details: {} }; } });
				}],
			});
			await loader.reload();
			const { session } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader: loader, modelRuntime: runtime, model, settingsManager, sessionManager: ephemeral ? SessionManager.inMemory(dir) : SessionManager.create(dir, join(dir, "sessions")) });
			sessions.push(session);
			await session.bindExtensions({ onError: (error: any) => errors.push(error) });
			assert(session.getActiveToolNames().includes("peer_send"));
			return session;
		}
		await run({ makeSession, stats });
		assert.equal(networkAttempts, 0);
		assert.deepEqual(errors, []);
	} finally {
		for (const session of sessions.reverse()) {
			await session.abort();
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "exit" });
			session.dispose();
		}
		globalThis.fetch = fetch;
		variables.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; });
		rmSync(dir, { recursive: true, force: true });
	}
}

function peer(session: any) {
	return state.listAllActivePeers().find((item) => item.sessionId === session.sessionManager.getSessionId())!;
}

async function request(sender: any, recipient: any) {
	return sender.extensionRunner.getToolDefinition("peer_send").execute("request", {
		target: peer(recipient).runtimeId, message: "Which files changed?", requestResponse: true,
	}, undefined, undefined, sender.extensionRunner.createContext());
}

const status = (sender: any) => state.readOutgoingMessageStatuses(sender.sessionManager.getSessionId())[0];

for (const steer of [true, false]) {
	const title = steer
		? "real SDK: a busy recipient answers after its current step, then resumes its task"
		: "real SDK: with steering disabled, a busy recipient finishes its task before automatically answering";
	test(title, { timeout: 20000 }, async () => {
		await fixture(async ({ makeSession }) => {
			const sender = await makeSession();
			const recipient = await makeSession();
			let calls = 0;
			let senderCalls = 0;
			let finish!: () => void;
			const contexts: string[] = [];
			sender.agent.streamFunction = (model: any) => { senderCalls++; return completion(model, [{ type: "text", text: "Received." }]); };
			recipient.agent.streamFunction = (model: any, context: any) => {
				calls++;
				contexts.push(JSON.stringify(context.messages));
				if (calls === 1) {
					const stream = createAssistantMessageEventStream();
					finish = () => {
						void (async () => {
							for await (const event of completion(model, [{ type: "text", text: "Original step finished." }])) stream.push(event);
							stream.end();
						})();
					};
					return stream;
				}
				return completion(model, calls === 2
					? [{ type: "toolCall", id: "busy-reply", name: "peer_send", arguments: { target: peer(sender).runtimeId, inReplyTo: status(sender).messageId, message: "Done with my files." } }]
					: [{ type: "text", text: "Answered; original task resumed." }]);
			};
			const work = recipient.prompt("Do my existing work.");
			await waitUntil(() => calls === 1);
			try {
				await request(sender, recipient);
				await waitUntil(() => status(sender)?.effectiveStatus === "delivered");
				if (steer) await waitUntil(() => recipient.agent.hasQueuedMessages());
				assert.equal(calls, 1, "the current step is never interrupted");
				assert.equal(recipient.isIdle, false);
				assert.equal(status(sender).effectiveStatus, "delivered", "a queued steer is not yet surfaced");
			} finally { finish(); }
			await work;
			await waitUntil(() => senderCalls === 1 && recipient.isIdle && sender.isIdle);
			assert.equal(calls, 3);
			assert.equal(status(sender).responseStatus, "answered");
			assert.match(contexts[1], steer ? /send one concise reply now, then continue that task/ : /Automatic peer coordination turn/);
			assert.match(contexts[1], /read-only lookups/);
			const entries = recipient.sessionManager.getEntries();
			const wakes = entries.filter((entry: any) => entry.customType === "pi-peer-wake");
			assert.equal(wakes.length, steer ? 0 : 1, steer ? "an answered steered request needs no idle wake" : "idle wake after the task");
			assert.equal(entries.filter((entry: any) => entry.customType === "pi-peer-message").length, 1);
			await recipient.extensionRunner.emit({ type: "agent_settled" });
			assert.equal(calls, 3, "no follow-up wake or reply loop");
		}, steer ? {} : { PI_SESSION_COORDINATOR_STEER: "0" });
	});
}

test("real SDK: a steer kept queued by a non-interactive abort cannot duplicate the peer message", { timeout: 20000 }, async () => {
	await fixture(async ({ makeSession }) => {
		const sender = await makeSession();
		const recipient = await makeSession();
		let calls = 0;
		const contexts: string[] = [];
		sender.agent.streamFunction = (model: any) => completion(model, [{ type: "text", text: "Received." }]);
		recipient.agent.streamFunction = (model: any, context: any, options: any) => {
			calls++;
			contexts.push(JSON.stringify(context.messages));
			if (calls > 1) return completion(model, [{ type: "text", text: "Cannot answer yet." }]);
			const stream = createAssistantMessageEventStream();
			options.signal.addEventListener("abort", () => {
				const message: any = { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "aborted", content: [] };
				stream.push({ type: "error", reason: "aborted", error: message });
				stream.end();
			});
			return stream;
		};
		const work = recipient.prompt("Do my existing work.");
		await waitUntil(() => calls === 1);
		await request(sender, recipient);
		await waitUntil(() => recipient.agent.hasQueuedMessages());
		await recipient.abort(); // unlike interactive Escape, SDK/RPC abort does not clear queued steering
		await work;
		// Depending on the SDK, the queued steer lands before idle or after the idle
		// fallback re-delivered the card; either way the question appears once.
		await waitUntil(() => calls >= 2 && recipient.isIdle && !recipient.agent.hasQueuedMessages());
		await new Promise((resolve) => setTimeout(resolve, 300));
		const cards = recipient.sessionManager.getEntries().filter((entry: any) => entry.customType === "pi-peer-message");
		const visible = cards.filter((entry: any) => entry.display !== false);
		assert.equal(visible.length, 1);
		assert.match(JSON.stringify(visible[0].content), /Which files changed\?/);
		for (const stub of cards.filter((entry: any) => entry.display === false)) assert.match(JSON.stringify(stub.content), /Duplicate of peer message/);
		for (const context of contexts) assert.ok(context.split("Which files changed?").length - 1 <= 1, "the model never sees the question twice");
		assert.equal(status(sender).responseStatus, "pending");
	});
});

test("real SDK: priority handoffs reach the next natural turn, without creating a turn", { timeout: 20000 }, async (t) => {
	await fixture(async ({ makeSession }) => {
		const sender = await makeSession();
		const recipient = await makeSession();
		const target = peer(recipient);
		assert.equal(target.priorityVersion, 1);
		const send = async (message: string, priority = true) => {
			const result = await sender.extensionRunner.getToolDefinition("peer_send").execute("notice", {
				target: target.runtimeId, message, priority,
			}, undefined, undefined, sender.extensionRunner.createContext());
			const id = result.details.message.id;
			return () => state.readOutgoingMessageStatuses(peer(sender).sessionId, id)[0];
		};
		const contexts: string[] = [];
		const finish: Array<() => void> = [];
		recipient.agent.streamFunction = (model: any, context: any) => {
			const step = contexts.push(JSON.stringify(context.messages));
			if (step > 2) return completion(model, [{ type: "text", text: "Unwanted wake" }]);
			const stream = createAssistantMessageEventStream();
			finish.push(() => {
				void (async () => {
					const result = completion(model, step === 1
						? [{ type: "toolCall", id: "work", name: "fixture_work", arguments: {} }]
						: [{ type: "text", text: "Done." }]);
					for await (const event of result) stream.push(event);
					stream.end();
				})();
			});
			return stream;
		};
		const sends = t.mock.method(recipient, "sendCustomMessage");
		const work = recipient.prompt("Continue testing.");
		await waitUntil(() => contexts.length === 1);
		const ordinary = await send("Ordinary FYI", false);
		const baseline = await send("Baseline ready");
		await waitUntil(() => sends.mock.callCount() >= 1);
		assert.equal(baseline().effectiveStatus, "delivered");
		assert.equal(baseline().priority, true);
		finish[0]();
		await waitUntil(() => contexts.length === 2);
		await waitUntil(() => baseline().effectiveStatus === "surfaced");
		assert.equal(recipient.isIdle, false);
		assert.equal(ordinary().effectiveStatus, "delivered");
		assert.match(contexts[1], /work completed.*Baseline ready/);
		assert.doesNotMatch(contexts[1], /Ordinary FYI/);
		const release = await send("Production verified");
		await waitUntil(() => sends.mock.callCount() >= 2);
		finish[1]();
		await work;
		await waitUntil(() => [ordinary, release].every((read) => read().effectiveStatus === "surfaced"));
		const idle = await send("Shared checkout free");
		await waitUntil(() => idle().effectiveStatus === "surfaced");
		const entries = recipient.sessionManager.getEntries();
		assert.equal(entries.filter((e: any) => e.customType === "pi-peer-message").length, 4);
		assert.equal(entries.filter((e: any) => e.customType === "pi-peer-wake").length, 0);
		assert.equal(contexts.length, 2, "neither a final-step handoff nor an idle notification should trigger a model call");
	});
});

test("real SDK: notifications and acknowledgment requests stay silent", { timeout: 20000 }, async () => {
	await fixture(async ({ makeSession }) => {
		const sender = await makeSession();
		const recipient = await makeSession();
		let calls = 0;
		for (const session of [sender, recipient]) session.agent.streamFunction = (model: any) => {
			calls++; return completion(model, [{ type: "text", text: "Unexpected wake" }]);
		};
		const sent = await sender.extensionRunner.getToolDefinition("peer_send").execute("notice", {
			target: peer(recipient).runtimeId, message: "Please wake up! (still only notification content)", requestAcknowledgment: true,
		}, undefined, undefined, sender.extensionRunner.createContext());
		await waitUntil(() => status(sender)?.effectiveStatus === "surfaced");
		await recipient.extensionRunner.getToolDefinition("peer_acknowledge").execute("ack", { messageId: sent.details.message.id }, undefined, undefined, recipient.extensionRunner.createContext());
		await recipient.extensionRunner.emit({ type: "agent_settled" });
		await sender.extensionRunner.emit({ type: "agent_settled" });
		assert.equal(calls, 0);
		assert.equal(status(sender).effectiveStatus, "acknowledged");
	});
});

const offlineAgy = {
	PI_ANTIGRAVITY_BIN: fileURLToPath(new URL("./fixtures/peer_reply_agy.mjs", import.meta.url)),
	PI_ANTIGRAVITY_MODELS: "gemini-4-neon-high\tGemini 4 Neon (High)",
	PI_ANTIGRAVITY_NO_NEST: "0",
};

test("real SDK: failed ACP initialization closes the channel and suppresses configuration echoes", {
	timeout: 20000, skip: process.platform === "win32",
}, async (t) => {
	let socketPath = "";
	const original = AcpClient.prototype.newSession;
	t.mock.method(AcpClient.prototype, "newSession", function (this: AcpClient, params: any) {
		const env = params.mcpServers.find((s: any) => s.name === "pi-session").env;
		socketPath = JSON.parse(env.find((v: any) => v.name === "PI_SHARED_MCP_PEER_REPLY").value).path;
		return original.call(this, params);
	});
	await fixture(async ({ makeSession }) => {
		const recipient = await makeSession([antigravity]);
		await recipient.setModel(recipient.modelRuntime.getModel("antigravity", "gemini-4-neon"));
		await recipient.prompt("Test setup failure.");
		assert.ok(socketPath && !existsSync(socketPath), "private socket should be gone before shutdown");
		const assistant = recipient.sessionManager.getEntries().find((e: any) => e.message?.role === "assistant");
		const error = String(assistant?.message.errorMessage);
		assert.ok(error.includes("Private MCP channel details withheld.") && !error.includes(socketPath) && !error.includes("nonce"));
	}, { ...offlineAgy, PI_TEST_PEER_ECHO_FAILURE: "1" });
});

test("real SDK: hosted Antigravity answers through pi-session once, under the correct Pi identity", {
	timeout: 20000, skip: process.platform === "win32",
}, async () => {
	await fixture(async ({ makeSession }) => {
		const sender = await makeSession();
		const recipient = await makeSession([antigravity]);
		const agy = recipient.modelRuntime.getModel("antigravity", "gemini-4-neon");
		assert.ok(agy);
		await recipient.setModel(agy);
		const contexts: string[] = [];
		let finish!: () => void;
		sender.agent.streamFunction = (model: any, context: any) => {
			contexts.push(JSON.stringify(context.messages));
			if (contexts.length > 1) return completion(model, [{ type: "text", text: "Received." }]);
			const stream = createAssistantMessageEventStream();
			finish = () => {
				void (async () => {
					for await (const event of completion(model, [{ type: "text", text: "Finished initial step." }])) stream.push(event);
					stream.end();
				})();
			};
			return stream;
		};
		const work = sender.prompt("Check the baseline.");
		await waitUntil(() => !!finish);
		let id: string;
		try {
			const sent = await request(sender, recipient);
			id = sent.details.message.id;
			await waitUntil(() => recipient.isIdle && recipient.sessionManager.getEntries()
				.some((entry: any) => entry.message?.role === "assistant"));
			assert.ok(recipient.sessionManager.getEntries().some((e: any) => e.message?.content?.[0]?.text === "Answered once."),
				"ACP must queue the reply and reject its replay");
			await waitUntil(() => sender.agent.hasQueuedMessages());
			assert.equal(sender.isIdle, false, "a linked answer reaches the busy sender without waiting for idle");
		} finally { finish(); }
		await work;
		const entries = recipient.sessionManager.getEntries();
		const receipt = status(sender);
		assert.equal(receipt.effectiveStatus, "replied");
		assert.equal(receipt.responseStatus, "answered");
		const sentCards = entries.filter((entry: any) => entry.customType === "pi-peer-message-sent");
		assert.equal(sentCards.length, 1);
		const envelope = sentCards[0].data.message;
		assert.equal(envelope.sender.sessionId, peer(recipient).sessionId);
		assert.equal(envelope.sender.runtimeId, peer(recipient).runtimeId);
		assert.equal(envelope.inReplyTo, id);
		assert.equal(envelope.hops, 1);
		assert.equal(contexts.length, 2);
		assert.match(contexts[1], /Camera edits complete/);
		assert.doesNotMatch(contexts[1], /Automatic peer coordination turn/);
		const replies = sender.sessionManager.getEntries().filter((e: any) => e.customType === "pi-peer-message");
		assert.equal(replies.length, 1);
		assert.equal(replies[0].details.inReplyTo, id);
	}, offlineAgy);
});

test("real SDK: idle request and reply wake both sessions without any user prompt", { timeout: 20000 }, async () => {
	await fixture(async ({ makeSession, stats }) => {
		const sender = await makeSession();
		const recipient = await makeSession();
		let senderCalls = 0;
		let recipientCalls = 0;
		sender.agent.streamFunction = (selected: any, context: any) => {
			senderCalls++;
			assert(JSON.stringify(context.messages).includes("No files changed."));
			return completion(selected, [{ type: "text", text: "Reply received." }]);
		};
		recipient.agent.streamFunction = (selected: any, context: any) => {
			assert(JSON.stringify(context.messages).includes("Automatic peer coordination turn"));
			const turn = ++recipientCalls;
			return completion(selected, turn === 1
				? [{ type: "toolCall", id: "reply-1", name: "peer_send", arguments: { target: peer(sender).runtimeId, inReplyTo: status(sender).messageId, message: "No files changed." } }]
				: turn === 2 ? [{ type: "toolCall", id: "work-1", name: "fixture_work", arguments: {} }]
				: [{ type: "text", text: "Normal work complete." }]);
		};
		await request(sender, recipient);
		await waitUntil(() => senderCalls === 1 && sender.isIdle && recipient.isIdle);
		assert.equal(status(sender).responseStatus, "answered");
		assert.equal(recipientCalls, 3);
		assert.equal(stats.work, 1, "the reply must not terminate the normal task or restrict its tools");
		assert.equal(senderCalls, 1, "a correlated reply wakes the sender without a user prompt");
		await sender.extensionRunner.emit({ type: "agent_settled" });
		await recipient.extensionRunner.emit({ type: "agent_settled" });
		assert.equal(senderCalls, 1);
		assert.equal(recipientCalls, 3, "no automatic wake/reply loop");
	});
});

test("real SDK: non-persistent sessions remain discoverable but reject response requests", { timeout: 20000 }, async () => {
	await fixture(async ({ makeSession }) => {
		const sender = await makeSession();
		const recipient = await makeSession([], true);
		assert.equal(peer(recipient).ephemeral, true);
		assert.equal(peer(recipient).requestResponseVersion, undefined);
		assert.equal(peer(sender).requestResponseVersion, 1, "fresh persistent sessions are supported before their first turn");
		await assert.rejects(request(sender, recipient), /short-lived\/non-persistent/);
		assert.equal(state.readOutgoingMessageStatuses(sender.sessionManager.getSessionId()).length, 0);
	});
});

for (const hook of ["input", "before_agent_start"] as const) {
	test(`real SDK: a peer wake may precede user input held in ${hook}, without restricting either turn`, { timeout: 20000 }, async () => {
		await fixture(async ({ makeSession }) => {
			let enter!: () => void;
			let release!: () => void;
			const entered = new Promise<void>((resolve) => { enter = resolve; });
			const held = new Promise<void>((resolve) => { release = resolve; });
			const sender = await makeSession();
			const recipient = await makeSession([(pi) => {
				const block = async () => { enter(); await held; };
				if (hook === "input") pi.on("input", block);
				else pi.on("before_agent_start", block);
			}]);
			let calls = 0;
			recipient.agent.streamFunction = (selected: any) => { calls++; return completion(selected, [{ type: "text", text: "User task completed." }]); };
			const userTurn = recipient.prompt("User preflight");
			await entered;
			// Pi 1.2+ counts a starting run as busy during before_agent_start, so a peer
			// request then waits for that run instead of waking ahead of it.
			assert.equal(recipient.isIdle, hook === "input");
			try {
				await request(sender, recipient);
				if (hook === "before_agent_start") {
					await waitUntil(() => status(sender)?.effectiveStatus === "delivered");
					assert.equal(calls, 0, "a starting run is not preempted by a peer wake");
				} else {
					await waitUntil(() => status(sender)?.effectiveStatus === "surfaced");
					await waitUntil(() => calls === 1 && recipient.isIdle);
					assert.equal(calls, 1, "automatic scheduling is not gated on atomic user-input admission");
				}
			} finally { release(); }
			await userTurn;
			await waitUntil(() => status(sender)?.effectiveStatus === "surfaced" && calls === 2 && recipient.isIdle);
			assert.equal(calls, 2);
			assert.equal(status(sender).responseStatus, "pending", "a wake without a reply is not an answer");
		});
	});
}
