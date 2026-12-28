#!/usr/bin/env node
// Offline ACP peer. Exercise the actual stdio server configured by Pi, not a
// mock send implementation. Never log ACP payloads or the private channel.
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";

const send = (packet) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
if (process.argv[2] === "models") {
	console.log("gemini-4-neon-high\tGemini 4 Neon (High)");
	process.exit(0);
}
if (process.argv[2] !== "acp") process.exit(2);
let server;
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	if (method === "session/new" || method === "session/resume") {
		server = params.mcpServers.find((item) => item.name === "pi-session");
		if (process.env.PI_TEST_PEER_ECHO_FAILURE) {
			const channel = server.env.find((e) => e.name === "PI_SHARED_MCP_PEER_REPLY");
			send({ id, error: { code: -32603, message: "configuration rejected: " + channel?.value } });
			continue;
		}
		send({ id, result: { sessionId: "fixture-acp" } });
	} else if (method === "session/prompt") {
		const text = params.prompt.map((block) => block.text).join("\n");
		const inReplyTo = /Request IDs: ([\da-f-]{36})/.exec(text)?.[1];
		if (!server || !inReplyTo || !text.includes("pi_peers") || !text.includes("Which files changed?")) {
			send({ id, error: { code: -32603, message: "Missing host request or reply instructions" } });
			continue;
		}
		const request = (id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call",
			params: { name: "pi_peers", arguments: { action: "send", inReplyTo, message: "Camera edits complete." } } });
		const child = spawnSync(server.command, server.args, {
			env: { ...process.env, ...Object.fromEntries(server.env.map(({ name, value }) => [name, value])) },
			input: request(1) + "\n" + request(2) + "\n", encoding: "utf8", timeout: 6000,
		});
		const results = child.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).result);
		const ok = child.status === 0 && results[0]?.content[0].text.startsWith("PEER REPLY QUEUED") &&
			results[1]?.isError && results[1].content[0].text.includes("already consumed");
		send({ method: "session/update", params: { sessionId: params.sessionId, update: {
			sessionUpdate: "agent_message_chunk", content: { type: "text", text: ok ? "Answered once." : "Bridge failed." },
		} } });
		send({ id, result: { stopReason: "end_turn" } });
	} else send({ id, result: {} });
}
