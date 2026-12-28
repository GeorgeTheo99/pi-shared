import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { antigravityBinary, antigravityCwd } from "../_shared/antigravity.ts";

export type AcpContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

export interface AcpMcpServerEnvVar {
	name: string;
	value: string;
}

export interface AcpMcpServerStdio {
	name: string;
	command: string;
	args: string[];
	env: AcpMcpServerEnvVar[];
}

export interface AcpMcpHeader {
	name: string;
	value: string;
}

/** Streamable HTTP MCP server (`agy acp` connects to it itself). */
export interface AcpMcpServerHttp {
	type: "http";
	name: string;
	url: string;
	headers?: AcpMcpHeader[];
}

export type AcpMcpServer = AcpMcpServerStdio | AcpMcpServerHttp;

export interface AcpPermissionOption {
	optionId: string;
	name: string;
	kind?: string;
}

export interface AcpPermissionToolCall {
	toolCallId?: string;
	name?: string;
	title?: string;
	kind?: string;
	status?: string;
	rawInput?: Record<string, unknown>;
	locations?: unknown[];
}

export interface AcpPermissionRequest {
	sessionId: string;
	toolCall?: AcpPermissionToolCall;
	options: AcpPermissionOption[];
}

export type AcpPermissionOutcome =
	| { outcome: "selected"; optionId: string }
	| { outcome: "cancelled" };

export interface AcpUsage {
	inputTokens?: number;
	outputTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
	thoughtTokens?: number;
	totalTokens?: number;
	input_tokens?: number;
	output_tokens?: number;
	cache_read_tokens?: number;
	cache_write_tokens?: number;
	reasoning_tokens?: number;
	total_tokens?: number;
}

export interface AcpSessionUpdate {
	sessionUpdate: string;
	content?: { type?: string; text?: string } | unknown[];
	text?: string;
	toolCallId?: string;
	title?: string | null;
	kind?: string;
	status?: string;
	rawInput?: Record<string, unknown>;
	rawOutput?: unknown;
	locations?: unknown[];
	used?: number;
	size?: number;
	cost?: { amount?: number; currency?: string };
	usage?: AcpUsage;
	updatedAt?: string | null;
	currentModeId?: string;
	modeId?: string;
	configOptions?: Array<Record<string, unknown>>;
	availableCommands?: Array<Record<string, unknown>>;
	entries?: Array<{ content?: string; title?: string; status?: string; priority?: string }>;
	[key: string]: unknown;
}

export interface AcpInitializeResult {
	protocolVersion?: number;
	agentCapabilities?: Record<string, unknown>;
	agentInfo?: { name?: string; version?: string };
	authMethods?: Array<Record<string, unknown>>;
	[key: string]: unknown;
}

export interface AcpNewSessionParams {
	cwd: string;
	mcpServers?: AcpMcpServer[];
	systemPromptAppend?: string;
}

export interface AcpNewSessionResult {
	sessionId: string;
	modes?: Record<string, unknown>;
	configOptions?: Array<Record<string, unknown>>;
	[key: string]: unknown;
}

export interface AcpResumeSessionParams {
	sessionId: string;
	cwd: string;
	mcpServers?: AcpMcpServer[];
}

export interface AcpResumeSessionResult {
	sessionId?: string;
	modes?: Record<string, unknown>;
	configOptions?: Array<Record<string, unknown>>;
	[key: string]: unknown;
}

export interface AcpPromptOptions {
	signal?: AbortSignal;
	onUpdate?: (update: AcpSessionUpdate, rawNotification: Record<string, unknown>) => void;
	onPermission?: (request: AcpPermissionRequest) => Promise<AcpPermissionOutcome> | AcpPermissionOutcome;
	onRawEvent?: (event: Record<string, unknown>) => void;
}

export interface AcpPromptResult {
	stopReason?: string;
	usage?: AcpUsage;
	[key: string]: unknown;
}

export interface AcpClientOptions {
	cwd: string;
	binary?: string;
	args?: string[];
	env?: NodeJS.ProcessEnv;
	onUpdate?: (sessionId: string, update: AcpSessionUpdate, rawNotification: Record<string, unknown>) => void;
	onExit?: () => void;
	cancelGraceMs?: number;
}

interface PendingRequest {
	method: string;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
}

interface ActivePromptHandlers {
	onUpdate?: AcpPromptOptions["onUpdate"];
	onPermission?: AcpPromptOptions["onPermission"];
	onRawEvent?: AcpPromptOptions["onRawEvent"];
}

const MAX_STDERR_CHARS = 8_192;
const DEFAULT_CANCEL_GRACE_MS = 3_000;
const CLOSE_GRACE_MS = 500;

function abortError(message = "Request aborted"): Error {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export class AcpClient {
	readonly #child: ChildProcessWithoutNullStreams;
	readonly #pending = new Map<number, PendingRequest>();
	readonly #activePrompts = new Map<string, ActivePromptHandlers>();
	readonly #onGlobalUpdate?: AcpClientOptions["onUpdate"];
	readonly #cancelGraceMs: number;
	#nextId = 1;
	#stdoutBuffer = "";
	#stderrBuffer = "";
	readonly #privateChannelValues = new Set<string>();
	#closed = false;
	#exited = false;
	#exitPromise: Promise<void>;
	#resolveExit!: () => void;

	constructor(options: AcpClientOptions) {
		const env = options.env ?? process.env;
		const binary = options.binary ?? antigravityBinary(env);
		if (!binary) {
			throw new Error("Antigravity CLI (agy) not found. Install it (https://antigravity.google/docs/getting-started?tab=cli), sign in once by running `agy`, or set PI_ANTIGRAVITY_BIN.");
		}
		this.#onGlobalUpdate = options.onUpdate;
		this.#cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
		this.#exitPromise = new Promise<void>((resolve) => {
			this.#resolveExit = resolve;
		});

		const args = options.args ?? ["acp"];
		this.#child = spawn(binary, args, {
			cwd: antigravityCwd(options.cwd),
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});

		if (options.onExit) this.#child.once("close", options.onExit);
		this.#child.stdout.setEncoding("utf8");
		this.#child.stderr.setEncoding("utf8");

		this.#child.stdout.on("data", (chunk: string) => this.#onStdoutChunk(chunk));
		this.#child.stderr.on("data", (chunk: string) => {
			this.#stderrBuffer += chunk;
			if (this.#stderrBuffer.length > MAX_STDERR_CHARS) {
				this.#stderrBuffer = this.#stderrBuffer.slice(-MAX_STDERR_CHARS);
			}
		});
		this.#child.stdin.on("error", () => {
			// Ignore EPIPE when the server exits concurrently with a write.
		});
		this.#child.on("error", (error) => {
			this.#exited = true;
			this.#closed = true;
			this.#rejectAllPending(new Error(`Antigravity ACP process error: ${error.message}`));
			this.#resolveExit();
		});
		this.#child.on("exit", (code, signal) => {
			this.#exited = true;
			this.#closed = true;
			const detail = this.#stderrSnippet();
			const reason = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
			this.#rejectAllPending(new Error(`Antigravity ACP process exited (${reason})${detail ? `: ${detail}` : ""}`));
			this.#resolveExit();
		});
	}

	isAlive(): boolean {
		return !this.#closed && !this.#exited && this.#child.exitCode === null && this.#child.signalCode === null;
	}

	// A failed ACP server may echo its session configuration, even on stderr.
	// Remember the channel parts for the client's lifetime, including failed resumes.
	#protectReplyChannel(servers: AcpMcpServer[] | undefined): void {
		const server = servers?.find((item) => item.name === "pi-session");
		if (!server || !("env" in server)) return;
		const value = server.env.find((entry) => entry.name === "PI_SHARED_MCP_PEER_REPLY")?.value;
		if (!value) return;
		try {
			const { path, nonce } = JSON.parse(value);
			if (typeof path !== "string" || !path || typeof nonce !== "string" || !nonce) throw new Error();
			this.#privateChannelValues.add(path);
			this.#privateChannelValues.add(nonce);
		} catch {
			throw new Error("Invalid private peer reply channel.");
		}
	}

	#diagnostic(text: string): string {
		for (const value of this.#privateChannelValues) {
			if (text.includes(value)) return "Private MCP channel details withheld.";
		}
		return text;
	}

	stderr(): string {
		return this.#diagnostic(this.#stderrBuffer);
	}

	async initialize(): Promise<AcpInitializeResult> {
		const result = await this.#request("initialize", {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: "pi-antigravity-chat", version: "0.1.0" },
		});
		return (asRecord(result) ?? {}) as AcpInitializeResult;
	}

	async newSession(params: AcpNewSessionParams): Promise<AcpNewSessionResult> {
		this.#protectReplyChannel(params.mcpServers);
		const payload: Record<string, unknown> = {
			cwd: antigravityCwd(params.cwd),
			mcpServers: params.mcpServers ?? [],
		};
		if (params.systemPromptAppend?.trim()) {
			payload._meta = {
				antigravity: {
					systemPrompt: { append: params.systemPromptAppend },
				},
			};
		}
		const result = asRecord(await this.#request("session/new", payload));
		const sessionId = typeof result?.sessionId === "string" ? result.sessionId : "";
		if (!sessionId) throw new Error("Antigravity ACP session/new returned no sessionId");
		return result as AcpNewSessionResult;
	}

	async resumeSession(params: AcpResumeSessionParams): Promise<AcpResumeSessionResult> {
		this.#protectReplyChannel(params.mcpServers);
		const result = asRecord(await this.#request("session/resume", {
			sessionId: params.sessionId,
			cwd: antigravityCwd(params.cwd),
			mcpServers: params.mcpServers ?? [],
		}));
		return {
			...(result ?? {}),
			sessionId: typeof result?.sessionId === "string" && result.sessionId ? result.sessionId : params.sessionId,
		};
	}

	async setConfigOption(sessionId: string, configId: string, value: string): Promise<Record<string, unknown>> {
		const result = await this.#request("session/set_config_option", { sessionId, configId, value });
		return asRecord(result) ?? {};
	}

	async setMode(sessionId: string, modeId: string): Promise<Record<string, unknown>> {
		const result = await this.#request("session/set_mode", { sessionId, modeId });
		return asRecord(result) ?? {};
	}

	cancel(sessionId: string): void {
		if (!this.isAlive()) return;
		this.#writeMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
	}

	async prompt(sessionId: string, contentBlocks: AcpContentBlock[], options: AcpPromptOptions = {}): Promise<AcpPromptResult> {
		if (options.signal?.aborted) throw abortError();
		if (!this.isAlive()) throw new Error("Antigravity ACP client is closed");

		this.#activePrompts.set(sessionId, {
			onUpdate: options.onUpdate,
			onPermission: options.onPermission,
			onRawEvent: options.onRawEvent,
		});

		let cancelTimer: NodeJS.Timeout | undefined;
		let rejectOnCancelTimeout: ((error: Error) => void) | undefined;

		const cancelTimeoutPromise = new Promise<never>((_resolve, reject) => {
			rejectOnCancelTimeout = reject;
		});
		// Prevent unhandled rejection if prompt settles before abort timeout triggers.
		cancelTimeoutPromise.catch(() => undefined);

		const onAbort = () => {
			this.cancel(sessionId);
			if (!cancelTimer) {
				cancelTimer = setTimeout(() => {
					void this.close();
					rejectOnCancelTimeout?.(abortError("Antigravity ACP prompt cancelled (timed out waiting for server)"));
				}, this.#cancelGraceMs);
				cancelTimer.unref();
			}
		};

		options.signal?.addEventListener("abort", onAbort, { once: true });

		try {
			const rawResult = await Promise.race([
				this.#request("session/prompt", { sessionId, prompt: contentBlocks }),
				cancelTimeoutPromise,
			]);
			return (asRecord(rawResult) ?? {}) as AcpPromptResult;
		} finally {
			if (cancelTimer) clearTimeout(cancelTimer);
			options.signal?.removeEventListener("abort", onAbort);
			this.#activePrompts.delete(sessionId);
		}
	}

	async close(): Promise<void> {
		if (this.#closed && this.#exited) return;
		this.#closed = true;
		this.#rejectAllPending(new Error("Antigravity ACP client closed"));
		if (this.#exited) return;
		try {
			this.#child.stdin.end();
		} catch {}
		try {
			this.#child.kill("SIGTERM");
		} catch {}

		let killTimer: NodeJS.Timeout | undefined;
		const forceKill = new Promise<void>((resolve) => {
			killTimer = setTimeout(() => {
				if (!this.#exited) {
					try {
						this.#child.kill("SIGKILL");
					} catch {}
				}
				resolve();
			}, CLOSE_GRACE_MS);
			killTimer.unref();
		});

		await Promise.race([this.#exitPromise, forceKill]);
		if (killTimer) clearTimeout(killTimer);
	}

	#request(method: string, params: Record<string, unknown>): Promise<unknown> {
		if (!this.isAlive()) {
			return Promise.reject(new Error(`Antigravity ACP client is not running (cannot call ${method})`));
		}
		const id = this.#nextId++;
		return new Promise<unknown>((resolve, reject) => {
			this.#pending.set(id, { method, resolve, reject });
			try {
				this.#writeMessage({ jsonrpc: "2.0", id, method, params });
			} catch (error) {
				this.#pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	#writeMessage(message: Record<string, unknown>): void {
		if (!this.isAlive() || this.#child.stdin.destroyed) {
			throw new Error("Antigravity ACP stdin is closed");
		}
		this.#child.stdin.write(`${JSON.stringify(message)}\n`);
	}

	#onStdoutChunk(chunk: string): void {
		this.#stdoutBuffer += chunk;
		while (true) {
			const newlineIndex = this.#stdoutBuffer.indexOf("\n");
			if (newlineIndex < 0) break;
			const line = this.#stdoutBuffer.slice(0, newlineIndex).trim();
			this.#stdoutBuffer = this.#stdoutBuffer.slice(newlineIndex + 1);
			if (!line) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				continue;
			}
			const message = asRecord(parsed);
			if (message) this.#handleMessage(message);
		}
	}

	#handleMessage(message: Record<string, unknown>): void {
		const hasId = message.id !== undefined && message.id !== null;
		const method = typeof message.method === "string" ? message.method : undefined;

		// Server -> Client JSON-RPC request
		if (hasId && method) {
			void this.#handleServerRequest(message.id as number | string, method, asRecord(message.params) ?? {});
			return;
		}

		// Server -> Client JSON-RPC response
		if (hasId && !method) {
			const id = typeof message.id === "number" ? message.id : Number(message.id);
			const pending = this.#pending.get(id);
			if (!pending) return;
			this.#pending.delete(id);
			const errObj = asRecord(message.error);
			if (errObj) {
				const errMsg = typeof errObj.message === "string" ? errObj.message : JSON.stringify(errObj);
				const code = typeof errObj.code === "number" ? ` (${errObj.code})` : "";
				pending.reject(new Error(`ACP ${pending.method} failed${code}: ${this.#diagnostic(errMsg)}`));
			} else {
				pending.resolve(message.result);
			}
			return;
		}

		// Server -> Client notification
		if (method === "session/update") {
			const params = asRecord(message.params);
			const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
			const update = asRecord(params?.update) as AcpSessionUpdate | undefined;
			if (!update || typeof update.sessionUpdate !== "string") return;

			const promptHandlers = this.#findPromptHandlers(sessionId);
			try {
				promptHandlers?.onRawEvent?.(message);
			} catch {}
			try {
				promptHandlers?.onUpdate?.(update, message);
			} catch {}
			try {
				this.#onGlobalUpdate?.(sessionId, update, message);
			} catch {}
		}
	}

	#findPromptHandlers(sessionId: string): ActivePromptHandlers | undefined {
		if (sessionId && this.#activePrompts.has(sessionId)) {
			return this.#activePrompts.get(sessionId);
		}
		if (!sessionId && this.#activePrompts.size === 1) {
			return this.#activePrompts.values().next().value;
		}
		return undefined;
	}

	async #handleServerRequest(id: number | string, method: string, params: Record<string, unknown>): Promise<void> {
		if (method !== "session/request_permission") {
			this.#safeWriteResponse({
				jsonrpc: "2.0",
				id,
				error: { code: -32601, message: `Unsupported client method: ${method}` },
			});
			return;
		}

		const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
		const optionsRaw = Array.isArray(params.options) ? params.options : [];
		const options: AcpPermissionOption[] = optionsRaw
			.map((item) => asRecord(item))
			.filter((item): item is Record<string, unknown> => Boolean(item && typeof item.optionId === "string"))
			.map((item) => ({
				optionId: item.optionId as string,
				name: typeof item.name === "string" ? item.name : (item.optionId as string),
				kind: typeof item.kind === "string" ? item.kind : undefined,
			}));
		const toolCall = asRecord(params.toolCall) as AcpPermissionToolCall | undefined;
		const request: AcpPermissionRequest = { sessionId, toolCall, options };

		const handlers = this.#findPromptHandlers(sessionId);
		let outcome: AcpPermissionOutcome = { outcome: "cancelled" };
		if (handlers?.onPermission) {
			try {
				const chosen = await handlers.onPermission(request);
				if (chosen && chosen.outcome === "selected" && typeof chosen.optionId === "string" && chosen.optionId) {
					outcome = { outcome: "selected", optionId: chosen.optionId };
				} else {
					outcome = { outcome: "cancelled" };
				}
			} catch {
				outcome = { outcome: "cancelled" };
			}
		}

		this.#safeWriteResponse({
			jsonrpc: "2.0",
			id,
			result: { outcome },
		});
	}

	#safeWriteResponse(message: Record<string, unknown>): void {
		try {
			this.#writeMessage(message);
		} catch {
			// Process already exited.
		}
	}

	#rejectAllPending(error: Error): void {
		for (const [, pending] of this.#pending) {
			pending.reject(error);
		}
		this.#pending.clear();
	}

	#stderrSnippet(): string {
		const trimmed = this.stderr().trim();
		if (!trimmed) return "";
		const lines = trimmed.split(/\r?\n/).slice(-6);
		return lines.join(" | ").slice(0, 400);
	}
}
