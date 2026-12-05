import assert from "node:assert/strict";
import test from "node:test";

import { truncateUtf8Head } from "../extensions/_shared/text-bounds.ts";

for (const maxBytes of [64, 100, 1024, 4096]) {
	test(`UTF-8 truncation stays within the exact ${maxBytes}-byte cap`, () => {
		const output = truncateUtf8Head("🙂é漢字".repeat(5000), maxBytes, "live output");
		assert.ok(Buffer.byteLength(output, "utf8") <= maxBytes);
		assert.match(output, /truncated/);
	});
}

test("tool allowlists drop MCP with --no-mcp only on runtimes that support it", async () => {
	const { supportsNoMcpFlag, toolAllowlistArgs } = await import("../extensions/_shared/pi-agent-runner.ts");
	assert.deepEqual(toolAllowlistArgs(["read", "ls"], "1.3.0"), ["--tools", "read,ls", "--no-mcp"]);
	assert.deepEqual(toolAllowlistArgs(["read", "mcp__radius__*"], "1.3.0"), ["--tools", "read,mcp__radius__*"]);
	assert.deepEqual(toolAllowlistArgs(["read", "ask_parent"], "1.0.4"), ["--tools", "read,ask_parent", "--no-mcp"]);
	// Pre-1.0.4 runtimes reject --no-mcp and already exclude MCP tools under --tools.
	assert.deepEqual(toolAllowlistArgs(["read"], "1.0.3"), ["--tools", "read"]);
	assert.deepEqual(toolAllowlistArgs(["read"], undefined), ["--tools", "read"]);
	for (const [version, expected] of [["0.99.9", false], ["1.0.3", false], ["1.0.4", true], ["1.1.0", true], ["2.0.0", true], ["garbage", false]] as const) {
		assert.equal(supportsNoMcpFlag(version), expected, version);
	}
});

test("runPiAgent streams live child thinking headlines, formatted tool titles, and tool counts", async () => {
	const { runPiAgent } = await import("../extensions/_shared/pi-agent-runner.ts");
	const { loadSubagentConfig } = await import("../extensions/_shared/subagent-config.ts");
	const { createSubagentExecutionGroup } = await import("../extensions/_shared/subagent-scheduler.ts");
	const cwd = process.cwd();
	const updates: Array<{
		activeTool?: string;
		activeToolKind?: string;
		activeToolTitle?: string;
		toolCount?: number;
		thinkingSummary?: string;
	}> = [];

	const fakeChildScript = `
const events = [
	{ type: "message_update", message: { role: "assistant", content: [{ type: "thinking", thinking: "**Inspecting Activity View**\\n\\nChecking hooks." }] } },
	{ type: "tool_execution_start", toolCallId: "tc-1", toolName: "read", args: { path: ${JSON.stringify(cwd + "/extensions/activity-view/index.ts")}, offset: 1, limit: 20 } },
	{ type: "tool_execution_end", toolCallId: "tc-1", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false },
	{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Done." }], usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0 } }, stopReason: "stop" } },
];
for (const ev of events) console.log(JSON.stringify(ev));
`;

	const config = loadSubagentConfig();
	const group = createSubagentExecutionGroup(config, "telemetry-test");
	try {
		const res = await runPiAgent({
			config,
			group,
			defaultCwd: cwd,
			agents: [{ name: "scout", description: "scout", systemPrompt: "test", source: "shared", filePath: "" }],
			agentName: "scout",
			task: "Inspect activity view",
			invocation: { command: process.execPath, args: ["-e", fakeChildScript] },
			onUpdate: (partial) => {
				updates.push({
					activeTool: partial.activeTool,
					activeToolKind: partial.activeToolKind,
					activeToolTitle: partial.activeToolTitle,
					toolCount: partial.toolCount,
					thinkingSummary: partial.thinkingSummary,
				});
			},
		});
		assert.equal(res.status, "completed");
		assert.equal(res.toolCount, 1);
		assert.equal(updates.some((u) => u.thinkingSummary === "Inspecting Activity View"), true);
		assert.equal(
			updates.some(
				(u) =>
					u.activeTool === "read" &&
					u.activeToolKind === "read" &&
					u.activeToolTitle === "extensions/activity-view/index.ts:1-20" &&
					u.toolCount === 1,
			),
			true,
		);
	} finally {
		await group.drain();
	}
});
