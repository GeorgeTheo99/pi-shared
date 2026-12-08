// Session-profile handlers: project memory, one-shot model consultation, and
// peer-session coordination. Behavior mirrors extensions/antigravity-chat/mcp-server.mjs
// and extensions/session-coordinator/index.ts.

import crypto from "node:crypto";
import {
	askPiModel,
	MAX_OUTPUT_CHARS,
	resolveAskTarget,
	resolvePiInvocation,
	VALID_THINKING,
	validateAskPiModelArgs,
} from "../../../extensions/_shared/ask-pi-model.ts";
import { readProjectMemory, writeProjectMemory } from "../../../extensions/_shared/project-memory.ts";
import { importRepoModule } from "../sdk.mjs";

export { askPiModel, MAX_OUTPUT_CHARS, resolveAskTarget, resolvePiInvocation, VALID_THINKING, validateAskPiModelArgs };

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
