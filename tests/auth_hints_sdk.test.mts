import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import authHints from "../extensions/auth-hints/index.ts";

function errorStream(model: any, errorMessage: string) {
	const stream = createAssistantMessageEventStream();
	const message: any = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: Date.now(),
		stopReason: "error",
		errorMessage,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		content: [],
	};
	stream.push({ type: "error", reason: "error", error: message });
	stream.end();
	return stream;
}

function okStream(model: any) {
	const stream = createAssistantMessageEventStream();
	const message: any = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: Date.now(),
		stopReason: "stop",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		content: [{ type: "text", text: "OK" }],
	};
	stream.push({ type: "done", reason: "stop", message });
	stream.end();
	return stream;
}

async function runWithExtension(
	errorMessage: string | null,
	providerId: "openai" | "anthropic" = "openai",
): Promise<Array<{ message: string; type: string | undefined }>> {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-auth-hints-sdk-")));
	const fetch = globalThis.fetch;
	globalThis.fetch = async () => {
		throw new Error("Network forbidden in this fixture");
	};
	let session: any;
	const notifications: Array<{ message: string; type: string | undefined }> = [];
	try {
		const runtime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: join(dir, "models.json"),
			modelsStorePath: join(dir, "models-store.json"),
			allowModelNetwork: false,
		});
		const model =
			providerId === "openai"
				? runtime.getModels("openai")[0]
				: runtime.getModel("anthropic", "claude-opus-4-5");
		assert(model, `expected a built-in model for ${providerId}`);
		await runtime.setRuntimeApiKey(providerId, "local-fixture-not-a-real-key");
		const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } }, { projectTrusted: true });
		const loader = new DefaultResourceLoader({
			cwd: dir,
			agentDir: dir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [authHints],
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
		const ui: any = Object.fromEntries(
			[
				"onTerminalInput",
				"setStatus",
				"setWorkingMessage",
				"setWorkingVisible",
				"setWorkingIndicator",
				"setHiddenThinkingLabel",
				"setWidget",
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
		ui.notify = (message: string, type?: string) => notifications.push({ message, type });
		await session.bindExtensions({
			uiContext: ui,
			onError: (error: unknown) => {
				throw error;
			},
		});
		session.agent.streamFunction = (streamModel: any) =>
			errorMessage === null ? okStream(streamModel) : errorStream(streamModel, errorMessage);
		await session.prompt("Hi");
		return notifications;
	} finally {
		if (session) {
			await session.abort();
			session.dispose();
		}
		globalThis.fetch = fetch;
		rmSync(dir, { recursive: true, force: true });
	}
}

test("real SDK: emits /login openai warning when settled OpenAI turn fails with token_expired", { timeout: 20000 }, async () => {
	const notifications = await runWithExtension(
		'OpenAI API error (401): {"message":"Provided authentication token is expired.","type":null,"code":"token_expired","param":null}',
		"openai",
	);
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0].type, "warning");
	assert.match(notifications[0].message, /\/login openai/);
	assert.match(notifications[0].message, /Sign in with ChatGPT/);
});

test("real SDK: emits no notification for rate limits or successful turns", { timeout: 20000 }, async () => {
	assert.deepEqual(await runWithExtension("429 rate_limit_error: slow down", "openai"), []);
	assert.deepEqual(await runWithExtension(null, "openai"), []);
});
