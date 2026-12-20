// Unit and stdio JSON-RPC tests for bin/pi-freeflow and lib/pi_freeflow.mjs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	clearPairing,
	executeMcpToolCall,
	FREEFLOW_TOOLS,
	listMcpTools,
	loadPairing,
	normalizeTokenPath,
	runCli,
	savePairing,
	validateTokenFilePath,
} from "../lib/pi_freeflow.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const cliBin = path.join(root, "bin", "pi-freeflow");
const posixOnly = { skip: process.platform === "win32" ? "POSIX-only permission fixtures" : false };

function makeTempDir(t: any, prefix = "pi-freeflow-test-"): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function makeFakeTokenFile(baseDir: string): { pairDir: string; tokenFile: string; secret: string } {
	const pairDir = path.join(baseDir, `freeflow-pair-${crypto.randomUUID()}`);
	fs.mkdirSync(pairDir, { mode: 0o700 });
	fs.chmodSync(pairDir, 0o700);
	const tokenFile = path.join(pairDir, "client.token");
	const secret = `${crypto.randomUUID().toUpperCase()}${crypto.randomUUID().toUpperCase()}`;
	fs.writeFileSync(tokenFile, secret, { mode: 0o600 });
	fs.chmodSync(tokenFile, 0o600);
	return { pairDir, tokenFile, secret };
}

function makeFakeFreeflowBinary(dir: string, scriptBody: string): string {
	const bin = path.join(dir, "fake-freeflow");
	fs.writeFileSync(bin, `#!${process.execPath}\n${scriptBody}`, { mode: 0o755 });
	fs.chmodSync(bin, 0o755);
	return bin;
}

function captureStreams() {
	let out = "";
	let err = "";
	return {
		stdout: { write: (chunk: string) => { out += String(chunk); return true; } },
		stderr: { write: (chunk: string) => { err += String(chunk); return true; } },
		out: () => out,
		err: () => err,
	};
}

test("pairing validation enforces 0700 dir, 0600 regular file, no symlinks, and never stores secret contents", posixOnly, (t) => {
	const dir = makeTempDir(t);
	const stateDir = path.join(dir, "state");
	const env = { PI_FREEFLOW_STATE_DIR: stateDir, PI_FREEFLOW_ALLOW_CUSTOM_TOKEN_DIR: "1" };

	assert.equal(
		normalizeTokenPath("/tmp/freeflow-pair-550e8400-e29b-41d4-a716-446655440000/client.token"),
		"/private/tmp/freeflow-pair-550e8400-e29b-41d4-a716-446655440000/client.token",
	);

	const { pairDir, tokenFile, secret } = makeFakeTokenFile(dir);
	// Standard path check rejects arbitrary directories when custom test flag is absent.
	assert.throws(() => validateTokenFilePath(tokenFile, { env: {} }), /\/private\/tmp\/freeflow-pair-/);

	const saved = savePairing(tokenFile, { env, home: dir });
	assert.equal(saved.tokenFile, tokenFile);
	const rawSaved = fs.readFileSync(saved.stateFile, "utf8");
	assert.ok(!rawSaved.includes(secret), "pairing pointer must never contain token contents");
	assert.equal(fs.lstatSync(saved.stateFile).mode & 0o777, 0o600);

	const loaded = loadPairing({ env, home: dir });
	assert.equal(loaded.state, "paired");
	assert.equal(loaded.tokenFile, tokenFile);

	// Reject symlinks (`O_NOFOLLOW_ANY` parity).
	const linkPath = path.join(pairDir, "symlink.token");
	fs.symlinkSync(tokenFile, linkPath);
	assert.throws(() => validateTokenFilePath(linkPath, { env }), /not a symlink/);

	// Reject group/world-readable token file.
	fs.chmodSync(tokenFile, 0o644);
	assert.throws(() => validateTokenFilePath(tokenFile, { env }), /0600 or 0400/);
	fs.chmodSync(tokenFile, 0o600);

	// Reject group-accessible parent directory.
	fs.chmodSync(pairDir, 0o755);
	assert.throws(() => validateTokenFilePath(tokenFile, { env }), /0700/);
	fs.chmodSync(pairDir, 0o700);

	// Unlinking the token file transitions state to expired.
	fs.unlinkSync(tokenFile);
	const expired = loadPairing({ env, home: dir });
	assert.equal(expired.state, "expired");

	clearPairing({ env, home: dir });
	assert.equal(loadPairing({ env, home: dir }).state, "unpaired");
});

test("MCP tool catalog exposes all 16 Freeflow tools and accepts clean + freeflow_ aliases", async (t) => {
	assert.equal(FREEFLOW_TOOLS.length, 16);
	const names = listMcpTools().map((tool: any) => tool.name);
	assert.deepEqual(names, [
		"permissions", "apps", "inspect", "verify", "screenshot",
		"press", "set_text", "click", "type", "raise",
		"run", "status", "result", "cancel", "steer", "wait",
	]);

	const dir = makeTempDir(t);
	const stateDir = path.join(dir, "state");
	const stateLog = path.join(dir, "calls.json");
	const bin = makeFakeFreeflowBinary(dir, `
		const fs = require("node:fs");
		const [, , flag, tokenFile, method, rawJson] = process.argv;
		const args = JSON.parse(rawJson || "{}");
		const prev = fs.existsSync(${JSON.stringify(stateLog)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(stateLog)}, "utf8")) : [];
		prev.push({ flag, tokenFile, method, args });
		fs.writeFileSync(${JSON.stringify(stateLog)}, JSON.stringify(prev));
		if (method === "permissions") {
			process.stdout.write(JSON.stringify({ status: "ok", mode: "Delegate", scope: "desktop", pixels: true, permissions: { accessibility: true } }) + "\\n");
		} else if (method === "screenshot") {
			process.stdout.write(JSON.stringify({ status: "ok", mimeType: "image/jpeg", data: "ZmFrZS1qcGVn" }) + "\\n");
		} else if (method === "inspect") {
			process.stdout.write(JSON.stringify({ status: "ok", snapshot: { id: "550e8400-e29b-41d4-a716-446655440000", elements: [] } }) + "\\n");
		} else {
			process.stdout.write(JSON.stringify({ status: "ok", method, args }) + "\\n");
		}
	`);
	const env = {
		PI_FREEFLOW_STATE_DIR: stateDir,
		PI_FREEFLOW_ALLOW_CUSTOM_TOKEN_DIR: "1",
		PI_FREEFLOW_BIN: bin,
	};

	// Unpaired call returns actionable guidance without crashing.
	const unpaired = await executeMcpToolCall("permissions", {}, { env, home: dir });
	assert.equal(unpaired.result?.isError, true);
	assert.match(unpaired.result?.content[0].text, /not_paired/);

	// Pair and call via clean name and `freeflow_` alias.
	const firstPair = makeFakeTokenFile(dir);
	savePairing(firstPair.tokenFile, { env, home: dir });

	const perms = await executeMcpToolCall("permissions", {}, { env, home: dir });
	assert.equal(perms.result?.isError, false);
	assert.match(perms.result?.content[0].text, /"mode":"Delegate"/);

	const aliased = await executeMcpToolCall("freeflow_inspect", { application: "Safari" }, { env, home: dir });
	assert.equal(aliased.result?.isError, false);
	assert.match(aliased.result?.content[0].text, /550e8400-e29b-41d4-a716-446655440000/);

	// Screenshot returns native MCP image block.
	const shot = await executeMcpToolCall("screenshot", {}, { env, home: dir });
	assert.equal(shot.result?.isError, undefined);
	assert.deepEqual(shot.result?.content, [{ type: "image", mimeType: "image/jpeg", data: "ZmFrZS1qcGVn" }]);

	// Re-pairing after unlink rotates seamlessly without restarting.
	fs.unlinkSync(firstPair.tokenFile);
	const expiredCall = await executeMcpToolCall("apps", {}, { env, home: dir });
	assert.equal(expiredCall.result?.isError, true);
	assert.match(expiredCall.result?.content[0].text, /pairing_expired/);

	const secondPair = makeFakeTokenFile(dir);
	savePairing(secondPair.tokenFile, { env, home: dir });
	const afterRepair = await executeMcpToolCall("apps", {}, { env, home: dir });
	assert.equal(afterRepair.result?.isError, false);

	const calls = JSON.parse(fs.readFileSync(stateLog, "utf8"));
	assert.equal(calls[0].tokenFile, firstPair.tokenFile);
	assert.equal(calls[calls.length - 1].tokenFile, secondPair.tokenFile);

	// Invalid tool or arguments return JSON-RPC -32602.
	assert.equal((await executeMcpToolCall("unknown_tool", {}, { env, home: dir })).rpcError?.code, -32602);
	assert.equal((await executeMcpToolCall("press", { snapshot: "not-a-uuid", element: 0 }, { env, home: dir })).rpcError?.code, -32602);
});

test("blocking wait polls locally until task finishes or hits needs_approval, and supports cancellation", async (t) => {
	const dir = makeTempDir(t);
	const stateDir = path.join(dir, "state");
	const counterFile = path.join(dir, "count.txt");
	const bin = makeFakeFreeflowBinary(dir, `
		const fs = require("node:fs");
		const [, , , , method, rawJson] = process.argv;
		const args = JSON.parse(rawJson || "{}");
		const n = fs.existsSync(${JSON.stringify(counterFile)}) ? Number(fs.readFileSync(${JSON.stringify(counterFile)}, "utf8")) + 1 : 1;
		fs.writeFileSync(${JSON.stringify(counterFile)}, String(n));
		if (args.id === "job-approve") {
			process.stdout.write(JSON.stringify({ id: args.id, status: n < 2 ? "running" : "needs_approval", requests: n }) + "\\n");
			process.exit(n < 2 ? 0 : 1);
		}
		if (args.id === "job-forever") {
			process.stdout.write(JSON.stringify({ id: args.id, status: "running", requests: n }) + "\\n");
			process.exit(0);
		}
		const states = ["running", "awaiting_approval", "passed"];
		const status = states[Math.min(n - 1, states.length - 1)];
		process.stdout.write(JSON.stringify({ id: args.id, status, requests: n, summary: status === "passed" ? "Done" : "" }) + "\\n");
	`);
	const env = {
		PI_FREEFLOW_STATE_DIR: stateDir,
		PI_FREEFLOW_ALLOW_CUSTOM_TOKEN_DIR: "1",
		PI_FREEFLOW_BIN: bin,
	};
	const pair = makeFakeTokenFile(dir);
	savePairing(pair.tokenFile, { env, home: dir });

	const completed = await executeMcpToolCall("wait", { id: "job-1", timeout: 10 }, { env, home: dir });
	assert.equal(completed.result?.isError, false);
	const parsed = JSON.parse(completed.result!.content[0].text);
	assert.equal(parsed.status, "passed");
	assert.equal(parsed.requests, 3);

	fs.unlinkSync(counterFile);
	const needsApproval = await executeMcpToolCall("wait", { id: "job-approve", timeout: 10 }, { env, home: dir });
	assert.equal(needsApproval.result?.isError, true);
	assert.equal(JSON.parse(needsApproval.result!.content[0].text).status, "needs_approval");

	const controller = new AbortController();
	setTimeout(() => controller.abort(), 120);
	const cancelled = await executeMcpToolCall("wait", { id: "job-forever", timeout: 30 }, {
		env,
		home: dir,
		signal: controller.signal,
	});
	assert.equal(cancelled.result?.isError, true);
	assert.match(cancelled.result!.content[0].text, /cancelled/i);
});

test("CLI subcommands pair, status --json, unpair, and bin/pi-freeflow mcp stdio work end-to-end", posixOnly, async (t) => {
	const dir = makeTempDir(t);
	const stateDir = path.join(dir, "state");
	const bin = makeFakeFreeflowBinary(dir, `
		const [, , , , method] = process.argv;
		if (method === "permissions") {
			process.stdout.write(JSON.stringify({ status: "ok", mode: "Inspect", scope: "desktop", pixels: false, permissions: { screenRecording: true } }) + "\\n");
		} else {
			process.stdout.write(JSON.stringify({ status: "ok", apps: [{ application: "Finder" }] }) + "\\n");
		}
	`);
	const env = {
		...process.env,
		PI_FREEFLOW_STATE_DIR: stateDir,
		PI_FREEFLOW_ALLOW_CUSTOM_TOKEN_DIR: "1",
		PI_FREEFLOW_BIN: bin,
	};
	const pair = makeFakeTokenFile(dir);

	const pairStreams = captureStreams();
	const pairCode = await runCli(["pair", pair.tokenFile], {
		env,
		home: dir,
		stdout: pairStreams.stdout as any,
		stderr: pairStreams.stderr as any,
	});
	assert.equal(pairCode, 0, pairStreams.err());
	assert.match(pairStreams.out(), /Paired with Freeflow \(mode: Inspect/);

	const statusStreams = captureStreams();
	const statusCode = await runCli(["status", "--json"], {
		env,
		home: dir,
		stdout: statusStreams.stdout as any,
		stderr: statusStreams.stderr as any,
	});
	assert.equal(statusCode, 0);
	const statusReport = JSON.parse(statusStreams.out());
	assert.equal(statusReport.pairingState, "paired");
	assert.equal(statusReport.host.mode, "Inspect");

	// Exercise the actual bin/pi-freeflow shell launcher over stdio JSON-RPC.
	const child = spawn(cliBin, ["mcp"], { stdio: ["pipe", "pipe", "pipe"], env });
	t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
	const rl = createInterface({ input: child.stdout });
	t.after(() => rl.close());
	const responses = new Map<number, any>();
	const waiters = new Map<number, (msg: any) => void>();
	rl.on("line", (line) => {
		const msg = JSON.parse(line);
		if (typeof msg.id === "number") {
			const waiter = waiters.get(msg.id);
			if (waiter) {
				waiters.delete(msg.id);
				waiter(msg);
			} else {
				responses.set(msg.id, msg);
			}
		}
	});
	const rpc = (id: number, method: string, params: Record<string, unknown> = {}) =>
		new Promise<any>((resolve) => {
			if (responses.has(id)) {
				const msg = responses.get(id);
				responses.delete(id);
				resolve(msg);
				return;
			}
			waiters.set(id, resolve);
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});

	const init = await rpc(1, "initialize", { protocolVersion: "2025-06-18" });
	assert.equal(init.result.serverInfo.name, "freeflow");
	child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

	const listed = await rpc(2, "tools/list");
	assert.equal(listed.result.tools.length, 16);

	const apps = await rpc(3, "tools/call", { name: "apps", arguments: {} });
	assert.equal(apps.result.isError, false);
	assert.match(apps.result.content[0].text, /Finder/);

	child.stdin.end();
	await new Promise((resolve) => child.once("close", resolve));

	const unpairStreams = captureStreams();
	assert.equal(await runCli(["unpair"], {
		env,
		home: dir,
		stdout: unpairStreams.stdout as any,
		stderr: unpairStreams.stderr as any,
	}), 0);
	assert.match(unpairStreams.out(), /Unpaired Freeflow/);
});
