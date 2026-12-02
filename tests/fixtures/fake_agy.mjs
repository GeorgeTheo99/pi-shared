#!/usr/bin/env node
// Stand-in for the Antigravity CLI in headless stream-json mode. It records its
// argv, cwd and stdin to FAKE_AGY_RECORD, then answers per FAKE_AGY_MODE.
import fs from "node:fs";

const mode = process.env.FAKE_AGY_MODE ?? "success";
if (mode === "signed-out") {
	// Exits before reading stdin, the way a startup failure does.
	process.stderr.write("Error: Please sign in. Launch the CLI without arguments to sign in.\n");
	process.exit(1);
}
const timeline = process.env.FAKE_AGY_TIMELINE;
if (timeline) fs.appendFileSync(timeline, `start ${Date.now()}\n`);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	input += chunk;
});
process.stdin.on("end", () => {
	if (process.env.FAKE_AGY_RECORD) {
		fs.writeFileSync(process.env.FAKE_AGY_RECORD, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), input }));
	}
	const id = "conv-1";
	const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
	const usage = { input_tokens: 1200, output_tokens: 30, thinking_tokens: 10, cache_read_tokens: 800, total_tokens: 1230 };
	emit({ event: "init", conversation_id: id, init: { model: "gemini-4-neon-high", cwd: process.cwd(), tools: ["run_command"] } });
	emit({ event: "step_update", step_update: { conversation_id: id, step_index: 0, state: "DONE", step_type: "user_input" } });
	emit({ event: "step_update", step_update: { conversation_id: id, step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "ls" } } } });
	emit({ event: "step_update", step_update: { conversation_id: id, step_index: 1, state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", output: "a.txt\n" } } });
	emit({ event: "step_update", step_update: { conversation_id: id, step_index: 2, state: "ACTIVE", step_type: "agent_response", text_delta: "Found " } });
	emit({ event: "step_update", step_update: { conversation_id: id, step_index: 2, state: "DONE", step_type: "agent_response", text_delta: "a.txt\n", usage } });
	const result = { conversation_id: id, status: "SUCCESS", response: "Found a.txt\n", duration_seconds: 1, num_turns: 1, usage };
	if (mode === "denied") result.denied_actions = [{ action: "write_file", display_name: "Edit" }, { action: "write_file", display_name: "Edit" }];
	if (mode === "empty") Object.assign(result, { response: "", denied_actions: [{ action: "command", display_name: "Bash" }] });
	if (mode === "error") Object.assign(result, { status: "ERROR", response: "", error: "invalid model selection" });
	const finish = () => {
		emit({ event: "result", result });
		if (timeline) fs.appendFileSync(timeline, `end ${Date.now()}\n`);
		process.exitCode = mode === "error" ? 1 : 0;
	};
	if (process.env.FAKE_AGY_DELAY_MS) setTimeout(finish, Number(process.env.FAKE_AGY_DELAY_MS));
	else finish();
});
