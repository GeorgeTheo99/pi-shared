// Session-profile handlers: project memory, one-shot Pi model consultation, and
// peer-session coordination. Behavior mirrors extensions/antigravity-chat/mcp-server.mjs
// and extensions/session-coordinator/index.ts.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ANTIGRAVITY_NO_NEST_ENV } from "../../../extensions/_shared/antigravity.ts";
import { readProjectMemory, writeProjectMemory } from "../../../extensions/_shared/project-memory.ts";
import { importRepoModule } from "../sdk.mjs";

const DEFAULT_ASK_TIMEOUT_MS = 180_000;
export const MAX_OUTPUT_CHARS = 100_000;
const MAX_STDERR_CHARS = 16_000;
export const VALID_THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const ANTIGRAVITY_MODEL_RE = /^antigravity(?:[:/]|$)/i;
const ANTHROPIC_CLAUDE_RE = /^anthropic\/(claude-.+)$/i;
const CLAUDE_BRIDGE_RE = /^claude-bridge\//i;
// Launcher shortcuts that are not launcher.json routes: `pi claude` and `pi fable|opus|sonnet|haiku`
// (newest claude-bridge model of that family). The launcher resolves or rejects them itself.
const CLAUDE_SHORTCUTS = new Set(["claude", "fable", "opus", "sonnet", "haiku"]);

const optionalString = (value) => (typeof value === "string" ? value : undefined);

// ---------------------------------------------------------------------------
// Project memory
// ---------------------------------------------------------------------------

export function memoryRead(args, { cwd }) {
	return readProjectMemory(cwd, optionalString(args?.path)).text;
}

export async function memoryWrite(args, { cwd }) {
	const result = await writeProjectMemory(cwd, {
		action: args?.action,
		path: optionalString(args?.path),
		section: optionalString(args?.section),
		content: optionalString(args?.content),
		old_text: optionalString(args?.old_text),
		new_text: optionalString(args?.new_text),
	});
	return result.text;
}

// ---------------------------------------------------------------------------
// ask_pi_model
// ---------------------------------------------------------------------------

function askTimeoutMs(env) {
	const raw = Number(env.PI_SHARED_MCP_ASK_TIMEOUT_MS ?? env.PI_ANTIGRAVITY_ASK_TIMEOUT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_ASK_TIMEOUT_MS;
}

export function validateAskPiModelArgs(args) {
	const model = typeof args?.model === "string" ? args.model.trim() : "";
	if (!model) throw new Error("ask_pi_model requires a non-empty `model` string.");
	if (model.startsWith("-") || /\s/.test(model)) {
		throw new Error(`Invalid model identifier for ask_pi_model: ${JSON.stringify(model)}`);
	}
	if (ANTIGRAVITY_MODEL_RE.test(model)) {
		throw new Error(`Refusing to invoke Antigravity model ${JSON.stringify(model)} from ask_pi_model to prevent recursive nesting.`);
	}

	const prompt = typeof args?.prompt === "string" ? args.prompt : "";
	if (!prompt.trim()) throw new Error("ask_pi_model requires a non-empty `prompt` string.");

	let thinking;
	if (args?.thinking !== undefined && args?.thinking !== null && args?.thinking !== "") {
		if (typeof args.thinking !== "string" || !VALID_THINKING.includes(args.thinking.trim())) {
			throw new Error(`Invalid thinking level: ${JSON.stringify(args.thinking)}. Expected one of: ${VALID_THINKING.join(", ")}.`);
		}
		thinking = args.thinking.trim();
	}

	return { model, prompt, thinking };
}

function expandHome(value) {
	return value.replace(/^~(?=$|\/)/, os.homedir());
}

function loadsClaudeBridge(agentDir) {
	try {
		const settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
		return Array.isArray(settings?.packages) && settings.packages.some((entry) => {
			const source = typeof entry === "string" ? entry : entry?.source;
			return typeof source === "string" && source.includes("pi-claude-bridge");
		});
	} catch {
		return false;
	}
}

function findClaudeBridgeAgentDir(env) {
	const candidates = [];
	const current = env.PI_CODING_AGENT_DIR?.trim();
	if (current) candidates.push(expandHome(current));
	const defaultDir = path.join(os.homedir(), ".pi", "agent");
	if (!candidates.includes(defaultDir)) candidates.push(defaultDir);
	return candidates.find((dir) => loadsClaudeBridge(dir));
}

function readLauncherRoutes(env) {
	const configPath = expandHome(env.PI_LAUNCHER_CONFIG?.trim() || path.join(os.homedir(), ".pi", "launcher.json"));
	try {
		const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
		if (parsed && typeof parsed === "object" && parsed.routes && typeof parsed.routes === "object" && !Array.isArray(parsed.routes)) {
			return Object.keys(parsed.routes);
		}
	} catch {
		// No readable launcher config: caller falls back to explicit --model.
	}
	return undefined;
}

/** Map validated arguments to the headless `pi` argv and environment. */
export function resolvePiInvocation({ model, prompt, thinking }, env = process.env) {
	const common = ["-p", "--no-session", "--no-tools", "--no-context-files"];
	const thinkingArgs = thinking ? ["--thinking", thinking] : [];
	const childEnv = { ...env, [ANTIGRAVITY_NO_NEST_ENV]: "1" };

	let resolvedModel = model;
	const bridgeDir = findClaudeBridgeAgentDir(env);
	const anthropicMatch = ANTHROPIC_CLAUDE_RE.exec(resolvedModel);
	if (anthropicMatch && bridgeDir) resolvedModel = `claude-bridge/${anthropicMatch[1]}`;

	if (resolvedModel.includes("/")) {
		if (CLAUDE_BRIDGE_RE.test(resolvedModel) && bridgeDir) {
			const current = env.PI_CODING_AGENT_DIR?.trim();
			if (!current || !loadsClaudeBridge(expandHome(current))) childEnv.PI_CODING_AGENT_DIR = bridgeDir;
		}
		return { resolvedModel, argv: [...common, "--model", resolvedModel, ...thinkingArgs, prompt], env: childEnv };
	}

	const shortcut = resolvedModel.toLowerCase();
	if (CLAUDE_SHORTCUTS.has(shortcut)) {
		return { resolvedModel: shortcut, argv: [shortcut, ...common, ...thinkingArgs, prompt], env: childEnv };
	}

	const routes = readLauncherRoutes(env);
	if (routes !== undefined) {
		if (!routes.includes(resolvedModel)) {
			const sample = ["claude", "fable", ...routes.filter((r) => r !== "antigravity")].slice(0, 8).join(", ");
			throw new Error(
				`Unknown Pi alias ${JSON.stringify(resolvedModel)}. Use a configured alias (${sample}) or an explicit provider/model (for example \`claude-bridge/claude-opus-5-5\` or \`openai/gpt-5.4\`).`,
			);
		}
		return { resolvedModel, argv: [resolvedModel, ...common, ...thinkingArgs, prompt], env: childEnv };
	}

	// Without a launcher config, pass --model so stock Pi fails closed instead of
	// treating an unknown alias as literal prompt text.
	return { resolvedModel, argv: [...common, "--model", resolvedModel, ...thinkingArgs, prompt], env: childEnv };
}

export function askPiModel(args, { cwd, signal, env = process.env }) {
	const validated = validateAskPiModelArgs(args);
	const piBin = env.PI_SHARED_MCP_PI_BIN?.trim() || env.PI_ANTIGRAVITY_PI_BIN?.trim() || "pi";
	const { argv, env: childEnv, resolvedModel } = resolvePiInvocation(validated, env);
	const timeoutMs = askTimeoutMs(env);

	return new Promise((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		let stdoutTruncated = false;
		let settled = false;
		let timedOut = false;

		const child = spawn(piBin, argv, { cwd, stdio: ["ignore", "pipe", "pipe"], env: childEnv });

		const stop = () => {
			try { child.kill("SIGTERM"); } catch {}
			const killTimer = setTimeout(() => {
				try { child.kill("SIGKILL"); } catch {}
			}, 1_000);
			killTimer.unref();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, timeoutMs);
		timer.unref();
		const onAbort = () => stop();
		signal?.addEventListener("abort", onAbort, { once: true });

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			if (stdout.length >= MAX_OUTPUT_CHARS) {
				stdoutTruncated = true;
				return;
			}
			const remaining = MAX_OUTPUT_CHARS - stdout.length;
			if (chunk.length > remaining) {
				stdout += chunk.slice(0, remaining);
				stdoutTruncated = true;
			} else {
				stdout += chunk;
			}
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
			if (stderr.length > MAX_STDERR_CHARS) stderr = stderr.slice(-MAX_STDERR_CHARS);
		});

		const finish = (error, text) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (error) reject(error);
			else resolve(text);
		};

		child.on("error", (error) => finish(new Error(`Failed to spawn Pi (${piBin}): ${error.message}`)));
		child.on("exit", (code, exitSignal) => {
			const cleanOut = stdout.trim();
			const cleanErr = stderr.trim();
			if (timedOut) {
				finish(new Error(`ask_pi_model timed out after ${Math.round(timeoutMs / 1000)}s${cleanErr ? `: ${cleanErr}` : ""}`));
				return;
			}
			if (signal?.aborted) {
				finish(new Error("ask_pi_model was cancelled."));
				return;
			}
			if (code !== 0) {
				const reason = exitSignal ? `signal ${exitSignal}` : `exit code ${code ?? "unknown"}`;
				const detail = cleanErr || cleanOut;
				finish(new Error(`Pi (${resolvedModel}) failed (${reason})${detail ? `: ${detail}` : ""}`));
				return;
			}
			finish(null, stdoutTruncated
				? `${cleanOut}\n\n[Output truncated at ${MAX_OUTPUT_CHARS} characters]`
				: cleanOut || "(empty response)");
		});
	});
}

// ---------------------------------------------------------------------------
// pi_peers
// ---------------------------------------------------------------------------

// The MCP server is a short-lived, non-persistent sender with no inbox, like a
// Pi subagent: it may discover peers, send notifications (optionally asking for
// an acknowledgment receipt) and read its own sent-message statuses. Response
// requests, replies and acknowledgments need the receiving Pi session itself.
const SEND_RATE_LIMIT = 5;
const SEND_RATE_WINDOW_MS = 60_000;
const peerIdentity = { runtimeId: crypto.randomUUID() };
peerIdentity.sessionId = `pi-shared-mcp-${peerIdentity.runtimeId}`;
const recentSends = [];

async function peerModules() {
	const [state, coordinator] = await Promise.all([
		importRepoModule("extensions/_shared/coordinator-state.ts"),
		importRepoModule("extensions/session-coordinator/index.ts"),
	]);
	return { state, coordinator };
}

function checkSendRate(now = Date.now()) {
	while (recentSends.length && now - recentSends[0] > SEND_RATE_WINDOW_MS) recentSends.shift();
	if (recentSends.length >= SEND_RATE_LIMIT) {
		throw new Error(`Peer message rate limit reached (${SEND_RATE_LIMIT} per minute); wait before sending another message.`);
	}
}

function senderName(env) {
	const value = env.PI_SHARED_MCP_SESSION_NAME?.trim();
	return value ? value.slice(0, 120) : "pi-shared MCP client";
}

export async function piPeers(args, { cwd, env = process.env }) {
	const action = args?.action;
	if (action === "ack") {
		throw new Error("pi_peers ack is unavailable over MCP: only the Pi session that received a message can acknowledge it (peer_acknowledge in that session). This MCP server has no peer inbox.");
	}
	const { state, coordinator } = await peerModules();

	if (action === "sessions") {
		const scope = args.scope === "project" ? "project" : "machine";
		if (args.scope !== undefined && args.scope !== "machine" && args.scope !== "project") {
			throw new Error('scope must be "machine" or "project".');
		}
		const room = state.discoverRepository(cwd);
		const peers = scope === "machine"
			? state.listAllActivePeers(peerIdentity.runtimeId)
			: state.listActivePeers(room.roomId, peerIdentity.runtimeId);
		return coordinator.formatPeers(peers, { scope, currentRoomId: room.roomId });
	}

	if (action === "status") {
		const messageId = optionalString(args.messageId)?.trim() || undefined;
		return coordinator.formatMessageStatuses(state.readOutgoingMessageStatuses(peerIdentity.sessionId, messageId));
	}

	if (action === "send") {
		const target = optionalString(args.target) ?? "";
		const message = optionalString(args.message) ?? "";
		if (!target.trim()) throw new Error("pi_peers send requires `target`.");
		if (!message.trim()) throw new Error("pi_peers send requires `message`.");
		if (args.requestResponse && args.inReplyTo) throw new Error("A reply cannot request another response.");
		if (args.inReplyTo) {
			throw new Error("inReplyTo must reference a peer message received by this exact Pi session; this MCP server receives no peer messages. Reply from the Pi session that received it.");
		}
		if (args.requestResponse) {
			throw new Error("Short-lived/non-persistent senders cannot request automatic responses. Coordinate through the parent session instead.");
		}
		checkSendRate();
		const peer = coordinator.resolvePeerTarget(state.listAllActivePeers(peerIdentity.runtimeId), target);
		if (args.requestAcknowledgment && peer.protocolVersion !== 2) {
			throw new Error("The target peer does not advertise acknowledgment-receipt support.");
		}
		const room = state.discoverRepository(cwd);
		const envelope = state.createEnvelope({
			roomId: peer.roomId,
			targetRuntimeId: peer.runtimeId,
			targetSessionId: peer.sessionId,
			sender: {
				runtimeId: peerIdentity.runtimeId,
				sessionId: peerIdentity.sessionId,
				sessionName: senderName(env),
				worktreeRoot: room.worktreeRoot,
			},
			message,
			requestAcknowledgment: args.requestAcknowledgment === true,
			hops: 0,
		});
		await state.persistOutgoingMessageStatus({ envelope, targetSessionName: peer.sessionName, trackingSupported: peer.protocolVersion === 2 });
		try {
			await state.enqueueMessage(envelope);
		} catch (error) {
			await state.removeOutgoingMessageStatus(peerIdentity.sessionId, envelope.id).catch(() => undefined);
			throw error;
		}
		await state.updateOutgoingMessageStatus(peerIdentity.sessionId, envelope.id, "queued").catch(() => undefined);
		recentSends.push(Date.now());
		const tracking = peer.protocolVersion === 2
			? "Inspect it with pi_peers action=status; surfaced never means read."
			: "The peer uses a legacy protocol, so later lifecycle status cannot be proven.";
		const name = (peer.sessionName ?? "").trim().slice(0, 120) || peer.runtimeId.slice(0, 8);
		return `PEER MESSAGE QUEUED\nTo: ${name}\nMessage ID: ${envelope.id}\n\nMessage:\n${envelope.message}\n\nNotification delivery is asynchronous and will not wake the peer agent. ${tracking}`;
	}

	throw new Error('pi_peers action must be one of "sessions", "send", "status", or "ack".');
}

/** Exposed for tests. */
export const PEER_IDENTITY = peerIdentity;
