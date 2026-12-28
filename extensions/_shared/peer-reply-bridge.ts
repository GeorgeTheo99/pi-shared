// A hosted pi-session MCP process has no peer inbox. Give it one narrow
// operation on the host coordinator, not a way to mint a Pi session identity.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmdirSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

export const BIND_PEER_REPLY = "pi:bind-peer-reply";
export type PeerReply = { target?: string; inReplyTo: string; message: string };
export type PeerReplyHandler = (reply: PeerReply, assertActive: () => void) => Promise<string>;
export type PeerReplyBinding = { sessionId: string; reply?: PeerReplyHandler };
export type PeerReplyBridge = { channel: string; close: () => void };

// One bounded JSON line each way. Keep both halves open until the result:
// a disconnect revokes a reply that is still waiting for a coordinator lock.
const MAX_PACKET = 64 * 1024;
const UNCERTAIN = "Peer reply channel unavailable or outcome uncertain. Do not resend as a notification.";

async function readPacket(socket: Socket): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
		bytes += chunk.length;
		if (bytes > MAX_PACKET) throw new Error("Oversized peer reply packet.");
		chunks.push(chunk);
		const newline = chunk.indexOf(10);
		if (newline < 0) continue;
		if (newline !== chunk.length - 1) throw new Error("Unexpected data after peer reply packet.");
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	}
	throw new Error("Incomplete peer reply packet.");
}

/** Start only for a hosted ACP session. Its private channel is passed to pi-session alone. */
export async function openPeerReplyBridge(
	reply: (request: PeerReply, connection: AbortSignal) => Promise<string>,
): Promise<PeerReplyBridge> {
	const nonce = randomUUID();
	const base = Buffer.byteLength(tmpdir()) < 72 ? tmpdir() : "/tmp";
	const directory = process.platform === "win32" ? undefined : mkdtempSync(join(base, "pi-peer-"));
	const path = directory ? join(directory, "reply.sock") : `\\\\.\\pipe\\pi-peer-${randomUUID()}`;
	const connections = new Set<() => void>();
	let closed = false;
	const server = createServer((socket) => {
		const connection = new AbortController();
		const disconnect = () => {
			connection.abort();
			connections.delete(disconnect);
			socket.destroy();
		};
		connections.add(disconnect);
		socket.once("end", disconnect);
		socket.once("close", disconnect);
		socket.on("error", disconnect);
		socket.setTimeout(15_000, disconnect);
		void (async () => {
			const packet = await readPacket(socket);
			if (socket.destroyed || packet?.nonce !== nonce || typeof packet.message !== "string" ||
				typeof packet.inReplyTo !== "string" || !packet.inReplyTo ||
				(packet.target !== undefined && typeof packet.target !== "string")) {
				socket.destroy();
				return;
			}
			// The iterator paused reading. Resume to observe EOF/cancellation
			// during publication; a second request on this connection is invalid.
			socket.once("data", disconnect);
			socket.resume();
			socket.setTimeout(45_000);
			try {
				const text = await reply({ target: packet.target, message: packet.message, inReplyTo: packet.inReplyTo }, connection.signal);
				if (!connection.signal.aborted) socket.end(JSON.stringify({ text }) + "\n");
			} catch (error) {
				if (!connection.signal.aborted) socket.end(JSON.stringify({ error: error instanceof Error ? error.message : UNCERTAIN }) + "\n");
			}
		})().catch(disconnect);
	});
	server.maxConnections = 4;
	const close = () => {
		if (closed) return;
		closed = true;
		for (const disconnect of connections) disconnect();
		server.close();
		if (directory) {
			try { rmdirSync(directory); } catch { /* Never recursively remove unexpected files. */ }
		}
	};
	try {
		server.listen(path);
		await once(server, "listening");
		server.unref();
		server.on("error", close);
		return { channel: JSON.stringify({ path, nonce }), close };
	} catch (error) {
		close();
		throw error;
	}
}

/** The caller supplies only reply fields. The channel comes from ACP, never tool arguments. */
export async function sendHostPeerReply(channel: string, reply: PeerReply, signal?: AbortSignal): Promise<string> {
	let result: Record<string, unknown>;
	let socket: Socket | undefined;
	try {
		const { path, nonce } = JSON.parse(channel);
		if (typeof path !== "string" || !isAbsolute(path) || typeof nonce !== "string" || signal?.aborted) throw new Error();
		const packet = JSON.stringify({ nonce, target: reply.target, message: reply.message, inReplyTo: reply.inReplyTo });
		if (Buffer.byteLength(packet) > MAX_PACKET) throw new Error();
		socket = connect({ path, signal });
		socket.setTimeout(45_000, () => socket?.destroy());
		socket.write(packet + "\n");
		result = await readPacket(socket);
	} catch {
		// Never include connection details, the channel, or a partial reply in a tool error.
		throw new Error(UNCERTAIN);
	} finally {
		socket?.destroy();
	}
	if (typeof result?.error === "string") throw new Error(result.error);
	if (typeof result?.text !== "string") throw new Error(UNCERTAIN);
	return result.text;
}
