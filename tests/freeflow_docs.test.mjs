import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const freeflowGuide = readFileSync(new URL("../docs/freeflow.md", import.meta.url), "utf8");
const peekabooGuide = readFileSync(new URL("../docs/peekaboo.md", import.meta.url), "utf8");
const instructions = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8");
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

test("Freeflow ships as an official MCP reference and broker, not a global extension or skill", () => {
	assert.equal(existsSync(new URL("../extensions/freeflow", import.meta.url)), false);
	assert.equal(existsSync(new URL("../skills/freeflow", import.meta.url)), false);
	assert.equal(existsSync(new URL("../bin/pi-freeflow", import.meta.url)), true);
	assert.equal(existsSync(new URL("../lib/pi_freeflow.mjs", import.meta.url)), true);
	assert.ok(!freeflowGuide.startsWith("---"));
	assert.match(freeflowGuide, /\[Peekaboo\]\(peekaboo\.md\)/);
	assert.match(peekabooGuide, /\[Freeflow\]\(freeflow\.md\)/);
	assert.match(instructions, /docs\/freeflow\.md/);
	assert.match(readme, /docs\/freeflow\.md/);
});

test("Freeflow MCP example uses codemode exposure and covers 600s delegated tasks", () => {
	const blocks = [...freeflowGuide.matchAll(/```json\n([\s\S]*?)\n```/g)];
	assert.equal(blocks.length, 1);
	const server = JSON.parse(blocks[0][1]).mcpServers.freeflow;
	assert.equal(server.command, "/Users/you/.local/bin/pi-freeflow");
	assert.deepEqual(server.args, ["mcp"]);
	assert.equal(server.timeout, 630);
	assert.equal(server.exposure, "codemode");
	assert.equal(server.env, undefined);
});

test("Freeflow and Peekaboo enforce single-active-controller non-concurrency and privacy boundaries", () => {
	assert.match(instructions, /never run Peekaboo and Freeflow concurrently/);
	assert.match(peekabooGuide, /never run two desktop controllers concurrently/);
	for (const boundary of [
		"never run Peekaboo or another desktop controller concurrently",
		"pi-freeflow pair",
		"only the file path",
		"symlinks are rejected",
		"needs_approval",
		"unverified",
		"passed",
		"never poll `status` in repeated model turns",
		"Allow client screenshots",
	]) {
		assert.ok(freeflowGuide.includes(boundary), `Missing Freeflow boundary: ${boundary}`);
	}
});
