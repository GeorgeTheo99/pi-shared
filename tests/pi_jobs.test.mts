import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { sdk } from "./fixtures/job_tools_sdk.mjs";
import { readClientConfig } from "../extensions/pi-jobs/config.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const TOKEN = "pjt_fixture";
const TOOLS = ["jobs_activity", "jobs_apply", "jobs_approve", "jobs_bulk", "jobs_create", "jobs_export", "jobs_item_action", "jobs_items",
	"jobs_list", "jobs_run", "jobs_run_action", "jobs_runs", "jobs_sessions", "jobs_settings", "jobs_ship", "jobs_update"];

interface Received { method: string; path: string; body: any }

/** A minimal pi-jobs server: records requests and answers from canned state. */
async function fakeServer(t: any, options: { apiVersion?: number; preview?: boolean; piModels?: string[] } = {}) {
	const received: Received[] = [];
	const routes = new Map<string, (body: any) => [number, unknown]>();
	const jobs = new Map<number, any>();
	const job = (id: number, draft: any) => ({
		id, ...draft, agent: draft.agent ?? null, effectiveAgent: draft.agent ?? "pi", schedule: draft.schedule || null,
		checkCommand: draft.checkCommand || null, webhookToken: draft.webhookEnabled ? "hook" : null, webhookPath: `/api/hooks/${id}`,
		nextRunAt: draft.schedule ? "2026-11-11T06:00:00.000Z" : null, lastRun: null,
	});
	const run = { id: 9, jobId: 1, trigger: "manual", status: "running", agent: "pi", branch: null, commits: null, checkStatus: null, pushedTo: null, error: null, createdAt: "2026-11-10T00:00:00.000Z", startedAt: null, finishedAt: null };
	const server = http.createServer(async (req, res) => {
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const url = new URL(req.url!, "http://x");
		const body = raw ? JSON.parse(raw) : undefined;
		received.push({ method: req.method!, path: url.pathname + url.search, body });
		const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
		if (url.pathname === "/api/health") return send(200, { ok: true, apiVersion: options.apiVersion ?? 1 });
		if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: "Sign in with an API token" });
		const route = routes.get(`${req.method} ${req.url}`);
		if (route) return send(...route(body));
		const id = Number(url.pathname.split("/")[3]);
		if (url.pathname === "/api/jobs" && req.method === "GET") return send(200, [...jobs.values()]);
		// Servers from 0.11.0 list Pi's model aliases; older ones don't have the route.
		if (url.pathname === "/api/pi-models" && options.piModels) return send(200, { models: options.piModels.map((alias) => ({ alias, aliases: [], name: alias, group: "cloud", default: false })), error: null });
		if (url.pathname === "/api/jobs" && req.method === "POST") {
			if (!body.prompt) return send(400, { error: "Fix the highlighted fields", fields: { prompt: "Tell the agent what to do" } });
			const created = job(jobs.size + 1, body);
			jobs.set(created.id, created);
			return send(201, created);
		}
		if (/^\/api\/jobs\/\d+$/.test(url.pathname) && req.method === "GET") return jobs.has(id) ? send(200, jobs.get(id)) : send(404, { error: "Job not found" });
		if (/^\/api\/jobs\/\d+$/.test(url.pathname) && req.method === "PUT") {
			if (!body.prompt) return send(400, { error: "Fix the highlighted fields", fields: { prompt: "Tell the agent what to do" } });
			jobs.set(id, job(id, body));
			return send(200, jobs.get(id));
		}
		if (/^\/api\/jobs\/\d+\/run$/.test(url.pathname)) return send(200, run);
		if (url.pathname === "/api/runs") return send(200, [run]);
		if (url.pathname === "/api/runs/9") return send(200, { ...run, status: "succeeded", branch: "pi-jobs/x/run-9", commits: 1 });
		const waiting = { ...run, id: 10, trigger: "watch", status: "awaiting_approval" };
		if (url.pathname === "/api/runs/10" && req.method === "GET") return send(200, waiting);
		if (url.pathname === "/api/runs/10/approve") return send(200, { ...waiting, status: "queued" });
		if (url.pathname === "/api/runs/10/cancel") return send(200, { ...waiting, status: "canceled" });
		if (url.pathname === "/api/runs/9/ship" || url.pathname === "/api/runs/9/release") {
			return send(200, { ...run, id: 11, status: "queued", mode: "release", followUpOf: 9 });
		}
		// Servers from 0.9.0 preview a release; older ones don't have the route.
		if (url.pathname === "/api/runs/9/release-preview" && options.preview) {
			return send(200, { head: "a".repeat(40), headLabel: "run #9", base: "origin/main", ahead: 1, behind: 2, conflicts: false, files: 3, additions: 5, deletions: 1, checkCommand: null, checkStatus: null, verifyCommand: "curl -f localhost" });
		}
		if (url.pathname === "/api/runs/9/log") return send(200, { text: "[pi-jobs] Finished: succeeded\n", offset: 30, size: 30, done: true });
		if (url.pathname === "/api/repos/resolve") return send(200, { path: "/server/local_code/demo" });
		send(404, { error: "Not found" });
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	t.after(() => server.close());
	return { received, jobs, routes, port: (server.address() as AddressInfo).port };
}

/** Loads the extension through the real Pi SDK with the given environment. */
async function load(t: any, env: Record<string, string | undefined>) {
	const previous = new Map<string, string | undefined>();
	for (const [name, value] of Object.entries(env)) {
		previous.set(name, process.env[name]);
		if (value === undefined) delete process.env[name]; else process.env[name] = value;
	}
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-jobs-tools-")));
	t.after(() => {
		for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const agentDir = path.join(dir, "profile");
	fs.mkdirSync(agentDir);
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [], extensions: [path.join(repo, "extensions", "pi-jobs", "index.ts")] }));
	const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir, settingsManager: sdk.SettingsManager.create(dir, agentDir, { projectTrusted: false }), noContextFiles: true });
	await loader.reload();
	const loaded = loader.getExtensions();
	assert.deepEqual(loaded.errors, []);
	const tools = new Map<string, any>();
	for (const extension of loaded.extensions) for (const [name, tool] of extension.tools) tools.set(name, tool.definition);
	// A git checkout to schedule jobs for.
	const checkout = path.join(dir, "demo");
	execFileSync("git", ["init", "-q", "-b", "main", checkout]);
	execFileSync("git", ["-C", checkout, "remote", "add", "origin", "me@studio:repos/demo.git"]);
	return { tools, checkout };
}

const ctx = (cwd: string, extra: any = {}) => ({ cwd, hasUI: false, ...extra });
const call = (tools: Map<string, any>, name: string, args: any, context: any) => tools.get(name).execute("call", args, undefined, undefined, context);

test("client config: URL and token come together from the environment or the file, over a safe link", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-jobs-config-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "client.json");
	assert.deepEqual(readClientConfig({}, file), { config: null });
	fs.writeFileSync(file, JSON.stringify({ url: "https://studio.example/pi-jobs/", token: "pjt_file" }));
	assert.deepEqual(readClientConfig({}, file).config, { url: "https://studio.example/pi-jobs", token: "pjt_file" });
	// Never mix: an environment URL without an environment token doesn't borrow the file's token.
	const mixed = readClientConfig({ PI_JOBS_URL: "https://elsewhere.example" }, file);
	assert.equal(mixed.config, null);
	assert.match((mixed as { warning: string }).warning, /set both PI_JOBS_URL and PI_JOBS_TOKEN/);
	assert.deepEqual(readClientConfig({ PI_JOBS_URL: "http://127.0.0.1:8790", PI_JOBS_TOKEN: "pjt_env" }, file).config, { url: "http://127.0.0.1:8790", token: "pjt_env" });
	for (const url of ["http://100.125.111.48", "http://studio.tail1484c1.ts.net/pi-jobs", "http://[fd7a:115c:a1e0::1]:80", "http://localhost:8790"]) {
		assert.ok(readClientConfig({ PI_JOBS_URL: url, PI_JOBS_TOKEN: "pjt_env" }, file).config, url);
	}
	for (const url of ["http://studio.example", "http://192.168.1.8", "http://100.128.0.1", "http://127.0.0.1.evil.example", "http://[::ffff:127.0.0.1]", "ftp://x"]) {
		const result = readClientConfig({ PI_JOBS_URL: url, PI_JOBS_TOKEN: "pjt_env" }, file);
		assert.equal(result.config, null, url);
		assert.ok((result as { warning: string }).warning, url);
	}
	fs.writeFileSync(file, "not json");
	assert.match((readClientConfig({}, file) as { warning: string }).warning, /not valid JSON/);
});

test("registers closed-schema tools when configured, and none inside a pi-jobs run", async (t) => {
	const server = await fakeServer(t);
	const { tools } = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${server.port}`, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined });
	assert.deepEqual([...tools.keys()].sort(), TOOLS);
	for (const tool of tools.values()) {
		assert.equal(tool.parameters.additionalProperties, false, tool.name);
		assert.equal(tool.executionMode, "sequential", tool.name);
		assert.ok(tool.outputSchema, tool.name);
	}
	const inRun = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${server.port}`, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: "7" });
	assert.equal(inRun.tools.size, 0);
});

async function management(t: any, mode = "interactive") {
	const server = await fakeServer(t);
	const { tools, checkout } = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${server.port}`, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined, PI_SUBAGENT_DEPTH: undefined, PI_JOBS_AUTO_APPROVE: "1" });
	const dialogs: string[] = [];
	const invoke = (name: string, args: any, answer: boolean | null = true, session = "owner") => call(tools, name, args, ctx(checkout, {
		mode, hasUI: answer !== null, sessionManager: { getSessionId: () => session },
		ui: { confirm: async (title: string, body: string) => { dialogs.push(`${title}\n${body}`); return answer; } },
	}));
	return { ...server, invoke, dialogs };
}

test("Inbox and Activity show only the selected public fields, with a separate single-item history", async (t) => {
	const { routes, invoke, dialogs } = await management(t);
	const run = { id: 9, jobId: 1, status: "failed", payload: "private", summary: `untrusted ${TOKEN}`, live: { headline: "Building", preview: "private" } };
	const item = { id: 8, jobId: 1, runs: [{ id: 8 }, run], latestHandoff: { id: 5, sessionId: "owner", terminalUrl: "private" }, chats: ["private"] };
	routes.set("GET /api/items?jobId=1&waiting=1", () => [200, [item, { ...item, id: 6 }]]);
	routes.set("GET /api/runs/9/item", () => [200, { ...item, reports: [{ id: 4, message: "verified" }] }]);
	routes.set("GET /api/runs/9", () => [200, run]);
	routes.set("GET /api/runs/9/changes?since=base", () => [200, { from: "a", to: "b", files: [{ path: "a.ts", status: "M", additions: 3, deletions: 1 }], truncated: false, patch: "private" }]);
	const inbox = await invoke("jobs_items", { jobId: 1, limit: 1 }, null);
	assert.equal(inbox.structuredContent.data.more, true);
	assert.deepEqual(inbox.details.items[0].runs.map((r: any) => r.id), [9]);
	assert.match(inbox.content[0].text, /^<pi-jobs-data /);
	const history = await invoke("jobs_items", { runId: 9 });
	assert.equal(history.details.items[0].runs.length, 2);
	assert.equal(history.details.items[0].reports[0].message, "verified");
	const activity = await invoke("jobs_activity", { runId: 9, changes: "base" });
	assert.equal(activity.details.run.live.headline, "Building");
	assert.equal(activity.details.changes.files[0].path, "a.ts");
	assert.doesNotMatch(JSON.stringify([inbox, history, activity]), /private|pjt_fixture/);
	await assert.rejects(invoke("jobs_items", { runId: 9, jobId: 3 }), /scope/);
	assert.equal(dialogs.length, 0);
});

test("session list, focus, resume, return and Open in Pi use only confirmed, explicit scopes", async (t) => {
	const { routes, invoke, received } = await management(t);
	const handoff = { id: 5, jobId: 1, agent: "pi", alive: true, sessionId: "owner", terminalUrl: "private", resumeCommand: "private" };
	routes.set("GET /api/handoffs", () => [200, [handoff]]);
	for (const action of ["focus", "resume"]) routes.set(`POST /api/handoffs/5/${action}`, () => [200, handoff]);
	routes.set("POST /api/handoffs/return", (body) => [200, { returned: body.handoffIds.length }]);
	routes.set("POST /api/handoffs/manage-prompt", () => [200, { defaultAgent: "pi", cwd: "/test", tmuxSession: "0", prompt: "private" }]);
	routes.set("POST /api/handoffs/manage", () => [200, handoff]);
	const listed = await invoke("jobs_sessions", { action: "list" }, null);
	assert.equal(listed.details.sessions[0].id, 5);
	assert.doesNotMatch(JSON.stringify(listed), /private/);
	await assert.rejects(invoke("jobs_sessions", { action: "open", jobId: 1, runId: 9 }), /scope/);
	await assert.rejects(invoke("jobs_sessions", { action: "return", handoffIds: [5, 5] }), /Invalid arguments/);
	await assert.rejects(invoke("jobs_sessions", { action: "resume", handoffId: 5 }, null), /interactive/);
	assert.equal((await invoke("jobs_sessions", { action: "focus", handoffId: 5 }, false)).structuredContent.status, "aborted");
	assert.ok(!received.some(r => r.method === "POST"));
	for (const action of ["focus", "resume"]) assert.equal((await invoke("jobs_sessions", { action, handoffId: 5 })).details.sessions[0].alive, true);
	assert.equal((await invoke("jobs_sessions", { action: "return", handoffIds: [5, 7] })).details.returned, 2);
	assert.deepEqual(received.at(-1)!.body, { handoffIds: [5, 7] });
	await invoke("jobs_sessions", { action: "manage", page: "jobs", jobIds: [1] });
	assert.deepEqual(received.at(-1)!.body, { scope: "jobs", jobIds: [1] });
});

test("export → import preserves nullable fields and applies only a single reviewed, confirmed preview", async (t) => {
	const { routes, invoke, received, dialogs } = await management(t);
	const definition = { name: "Checks", repoPath: "/test", agent: null, checkTimeoutMinutes: null, enabled: true, webhookEnabled: true };
	routes.set("POST /api/jobs/export", () => [200, { schemaVersion: 1, jobs: [{ ...definition, webhookToken: "private", workspace: "private" }] }]);
	const preview = { revision: "abc", rows: [{ index: 0, id: null, name: "Checks", status: "create", changes: { enabled: { before: null, after: false }, flow: { before: null, after: null } }, warning: "Starts paused", secret: "private" }] };
	routes.set("POST /api/jobs/bulk", body => [200, body.revision ? { ...preview, applied: true, rows: [{ ...preview.rows[0], id: 2 }] } : preview]);
	const exported = await invoke("jobs_export", { jobIds: [1] });
	assert.deepEqual(exported.structuredContent.data, { schemaVersion: 1, jobs: [definition] });
	assert.deepEqual(received.at(-1)!.body, { jobIds: [1] });
	const args = { action: "import", jobs: exported.details.jobs, updateExisting: false };
	const apply = { revision: "abc" };
	await assert.rejects(invoke("jobs_apply", apply), /No matching preview/);
	const result = await invoke("jobs_bulk", args);
	assert.equal(result.structuredContent.data.revision, apply.revision);
	assert.equal(result.details.rows[0].changes.enabled.after, false);
	assert.equal(dialogs.length, 0);
	assert.deepEqual(received.at(-1)!.body, args);
	await assert.rejects(invoke("jobs_apply", apply, null), /interactive/);
	await assert.rejects(invoke("jobs_apply", apply, true, "other"), /No matching preview/);
	await invoke("jobs_bulk", args);
	assert.equal((await invoke("jobs_apply", apply, false)).details.applied, false);
	assert.ok(!received.some(r => r.body?.revision));
	await assert.rejects(invoke("jobs_apply", apply), /No matching preview/);
	await invoke("jobs_bulk", args);
	const saved = await invoke("jobs_apply", apply);
	assert.deepEqual(received.at(-1)!.body, { ...args, ...apply });
	assert.equal(saved.details.applied, true);
	assert.equal(saved.details.rows[0].id, 2);
	assert.match(dialogs.at(-1)!, /Checks[\s\S]+Enabled: not set → off[\s\S]+Starts paused/);
	assert.doesNotMatch(JSON.stringify([exported, result, saved, dialogs]), /private/);
	await assert.rejects(invoke("jobs_apply", apply), /No matching preview/);
});

test("bulk rejects ambiguous inputs, mismatched rows and errors; conflicts consume approval without retry", async (t) => {
	const { routes, invoke, received, dialogs } = await management(t);
	for (const args of [
		{ action: "delete" }, { action: "run", jobIds: [] }, { action: "delete", jobIds: [1, 1] }, { action: "run", jobIds: ["1"] },
		{ action: "edit", jobIds: [1], changes: {} }, { action: "import", jobs: [{ name: "x", webhookToken: "private" }] },
		{ action: "run", jobIds: [1], revision: "abc" }, { action: "delete", jobIds: [1], changes: { enabled: false } },
		{ action: "import", jobs: [{ name: "x" }], jobIds: [1] }, { action: "edit", jobIds: [1], changes: { prompt: TOKEN } },
	]) await assert.rejects(invoke("jobs_bulk", args), /scope|Invalid arguments|change|credentials/);
	for (const args of [{}, { all: true, jobIds: [1] }, { jobIds: [] }]) await assert.rejects(invoke("jobs_export", args), /scope|Invalid arguments/);
	assert.equal(received.length, 0);
	const args = { action: "edit", jobIds: [1], changes: { folder: null } };
	const row = { index: 0, id: 1, status: "update", name: "Job", changes: { folder: { before: "daily", after: null } } };
	const revision = "preview-1";
	routes.set("POST /api/jobs/bulk", () => [200, { rows: [{ ...row, id: 2 }], revision }]);
	await assert.rejects(invoke("jobs_bulk", args), /scope/);
	routes.set("POST /api/jobs/bulk", () => [200, { rows: [{ ...row, status: "error", error: "Missing" }], revision }]);
	assert.equal((await invoke("jobs_bulk", args)).details.revision, undefined);
	await assert.rejects(invoke("jobs_apply", { revision }), /No matching preview/);
	routes.set("POST /api/jobs/bulk", body => body.revision ? [409, { error: `Stale ${TOKEN}` }] : [200, { rows: [row], revision }]);
	await invoke("jobs_bulk", args);
	await assert.rejects(invoke("jobs_apply", { revision: "different" }), /No matching preview/);
	assert.equal(dialogs.length, 0);
	await invoke("jobs_bulk", args);
	await assert.rejects(invoke("jobs_apply", { revision }), /Stale \[REDACTED\].*review/);
	await assert.rejects(invoke("jobs_apply", { revision }), /No matching preview/);
	assert.deepEqual(received.filter(r => r.body?.revision).map(r => r.body), [{ ...args, revision }]);
});

test("bulk run, archive and delete show every selected job and preserve server outcomes", async (t) => {
	const { routes, invoke, dialogs } = await management(t);
	const jobIds = Array.from({ length: 18 }, (_, index) => index + 1);
	routes.set("POST /api/jobs/bulk", body => [200, { revision: "rev", applied: !!body.revision, rows: jobIds.map((id, index) => ({
		index, id, name: `Job ${id}`, status: body.action, changes: body.action === "archive" ? { archived: { before: false, after: true } } : {},
		runId: body.revision && body.action === "run" ? id + 100 : undefined,
	})) }]);
	for (const action of ["run", "archive", "delete"]) {
		dialogs.length = 0;
		await invoke("jobs_bulk", { action, jobIds });
		const result = await invoke("jobs_apply", { revision: "rev" });
		assert.equal(result.details.applied, true);
		if (action === "run") assert.equal(result.details.rows[0].runId, 101);
		if (action === "archive") assert.match(dialogs.join("\n"), /Archived: off → on/);
		assert.match(dialogs[0], /Next page\? \(1 of \d+ · no changes yet\)/);
		assert.doesNotMatch(dialogs.join("\n"), /"Job 1"|continue\?|\{"action"/);
		if (action === "delete") assert.match(dialogs.join("\n"), /Permanent deletion/);
		assert.ok(dialogs.length > 1 && dialogs.every(d => d.split("\n").length <= 13));
		assert.match(dialogs.at(-1)!, /#18/);
	}
});

test("item replies and fixes require the latest reviewed server revision", async (t) => {
	const { routes, invoke, received, dialogs } = await management(t);
	routes.set("GET /api/jobs/1", () => [200, { id: 1, name: "Sync" }]);
	const jobFix = { before: { retries: 1 }, changes: { retries: 2 } };
	routes.set("GET /api/runs/9/item", () => [200, { id: 8, jobId: 1, thread: { revision: "reviewed", action: "proceed", jobFix, command: "private" } }]);
	routes.set("POST /api/runs/9/message", () => [200, { id: 11, status: "queued" }]);
	routes.set("POST /api/runs/9/fix-job", () => [200, { id: 1, webhookToken: "private" }]);
	const reply = { action: "reply", runId: 9, revision: "reviewed", message: "Proceed", decision: "proceed" };
	await assert.rejects(invoke("jobs_run_action", { ...reply, revision: "old" }), /Review jobs_items/);
	await assert.rejects(invoke("jobs_run_action", { ...reply, decision: "start" }), /Review jobs_items/);
	assert.equal(dialogs.length, 0);
	assert.equal((await invoke("jobs_run_action", reply)).details.run.id, 11);
	assert.deepEqual(received.at(-1)!.body, { revision: "reviewed", message: "Proceed", action: "proceed" });
	const result = await invoke("jobs_run_action", { action: "fix-job", runId: 9, revision: "reviewed" });
	assert.deepEqual(received.at(-1)!.body, { revision: "reviewed" });
	assert.match(dialogs.at(-1)!, /Retries: 1 → 2/);
	assert.match(dialogs.at(-1)!, /:\d+\/runs\/9/);
	assert.doesNotMatch(JSON.stringify([dialogs, result]), /private/);
});

test("Job Manager shows one complete decision, with named items, effects and literal instructions", async (t) => {
	const { routes, invoke, dialogs, received } = await management(t, "rpc");
	routes.set("GET /api/jobs/1", () => [200, { id: 1, name: "Support", autoRelease: true, pushBranch: true }]);
	routes.set("GET /api/runs/13/item", () => [200, { id: 13, jobId: 1, runs: [
		{ id: 13, jobId: 1, status: "awaiting_approval", payload: JSON.stringify({ title: "Download failed", token: "private" }) },
	] }]);
	routes.set("GET /api/runs/14/item", () => [200, { id: 12, jobId: 1, runs: [
		{ id: 14, jobId: 1, status: "succeeded", summaryHeadline: `Formatting errors \n${TOKEN}` },
	] }]);
	const instructions = "Preserve history.\n" + "Check streaming. ".repeat(80) + "\nDo not deploy.";
	const request = { action: "batch", runIds: [13, 14], instructions, agent: "pi" };
	await invoke("jobs_item_action", request, false);
	assert.equal(dialogs.length, 1);
	assert.match(dialogs[0], /Start one run for 2 items\?/);
	assert.match(dialogs[0], /push the branch.*separate decision/);
	assert.match(dialogs[0], /Support .*\n.*Download failed.*awaiting approval.*runs\/13\n.*Formatting errors.*item #12.*runs\/14/);
	assert.doesNotMatch(dialogs[0], /private|pjt_fixture|runIds|\{"action"|continue\?/);
	assert.ok(dialogs[0].endsWith(instructions));
	assert.ok(received.every(r => r.method === "GET"));

	routes.set("POST /api/items/batch", () => [200, { primaryItemId: 15 }]);
	await invoke("jobs_item_action", request);
	assert.equal(dialogs.length, 2);
	assert.deepEqual(received.filter(r => r.method === "POST").map(r => r.body), [{ runIds: [13, 14], instructions, agent: "pi" }]);
	await invoke("jobs_run_action", { action: "change", runId: 14, instructions }, false);
	assert.equal(dialogs.length, 3);
	assert.match(dialogs[2], /Start a follow-up for run #14\?/);
	assert.match(dialogs[2], /release automatically/);
	assert.ok(dialogs[2].endsWith(instructions));

	routes.set("GET /api/runs/15/item", () => [200, { id: 15, jobId: 1, runs: [{ id: 15, jobId: 1, status: "succeeded" }],
		batch: { id: 15, outcome: "active", members: [{ itemId: 13, workId: 13 }, { itemId: 12, workId: 14 }] } }]);
	await invoke("jobs_item_action", { action: "split", itemId: 15, expectedRunId: 15 }, false);
	assert.match(dialogs[3], /Split batch #15 back into 2 items\?[\s\S]*pending approvals[\s\S]*Download failed[\s\S]*Formatting errors/);
	await assert.rejects(invoke("jobs_item_action", { action: "split", itemId: 15, expectedRunId: 14 }), /batch changed/);
	assert.equal(dialogs.length, 4);
	assert.equal(received.filter(r => r.method === "POST").length, 1);
});

test("closing across jobs identifies each decision and never displays a raw payload", async (t) => {
	const { routes, invoke, dialogs, received } = await management(t, "rpc");
	for (const [id, name, summaryHeadline] of [[1, "Backups", "Storage warning"], [2, "Models", "New model available"]] as const) {
		routes.set(`GET /api/jobs/${id}`, () => [200, { id, name }]);
		routes.set(`GET /api/runs/${id}/item`, () => [200, { id, jobId: id, runs: [
			{ id, jobId: id, status: "succeeded", payload: "private", summaryHeadline },
		] }]);
	}
	await invoke("jobs_item_action", { action: "close", runIds: [1, 2] }, false);
	assert.match(dialogs[0], /Close 2 items\?[\s\S]*Recent[\s\S]*Backups.*\n.*Storage warning[\s\S]*Models.*\n.*New model available/);
	assert.doesNotMatch(dialogs[0], /private/);
	assert.ok(received.every(r => r.method === "GET"));
});

test("one seven-item decision identifies the underlying work, not proposal success or raw arguments", async t => {
	const { routes, invoke, received, dialogs } = await management(t, "rpc");
	const selection = [11, 20, 31, 41, 50, 60, 70];
	const labels = ["Cold start", "Restore tabs", "Preview", "Provider errors", "Response ordering", "Paired downloads", "Stream recovery"];
	const instructions = "Use the tested branches. " + "Preserve the latest changes. ".repeat(125) + "No release.";
	routes.set("GET /api/jobs/1", () => [200, { id: 1, name: "Support triage (Garden)", pushBranch: true, checkCommand: "private" }]);
	for (const [i, selected] of selection.entries()) {
		const id = (i + 1) * 10;
		const payload = JSON.stringify({ description: labels[i], token: "private", internal: "raw" });
		routes.set(`GET /api/runs/${selected}/item`, () => [200, { id, jobId: 1, runs: [
			{ id, jobId: 1, itemId: id, payload, mode: "change", status: i === 0 ? "failed" : "awaiting_approval" },
			{ id: id + 1, jobId: 1, itemId: id, payload, mode: "propose", status: "succeeded" },
		] }]);
	}
	await invoke("jobs_item_action", { action: "batch", runIds: selection, instructions }, false);
	assert.equal(dialogs.length, 1);
	const [card] = dialogs;
	assert.match(card, /^Start one run for 7 items\?/);
	assert.match(card, /separate branch.*checks/);
	assert.match(card, /push the branch.*separate decision/);
	assert.match(card, /Support triage \(Garden\)/);
	assert.match(card, /Cold start — item #10, failed/);
	assert.doesNotMatch(card, /succeeded|private|runIds|\{"|continue\?|Review 1\//);
	assert.equal(card.match(/^• /gm)?.length, 7);
	for (const [i, label] of labels.entries()) {
		assert.ok(card.includes(label));
		assert.ok(card.includes(`/runs/${selection[i]}`));
	}
	assert.ok(card.endsWith(instructions));
	assert.ok(received.every(r => r.method === "GET"));
});

test("an intervening change to the push policy or reviewed item prevents starting a batch", async t => {
	const { routes, invoke, received } = await management(t, "rpc");
	const request = { action: "batch", runIds: [1, 2] };
	let pushes = false;
	let reads = 0;
	for (const id of request.runIds) routes.set(`GET /api/runs/${id}/item`, () => [200, { id, jobId: 1,
		runs: [{ id, jobId: 1, status: "awaiting_approval" }], thread: { revision: "first" } }]);
	routes.set("GET /api/jobs/1", () => [200, { id: 1, name: "Garden", pushBranch: pushes = !pushes }]);
	await assert.rejects(invoke("jobs_item_action", request), /Nothing started/);
	routes.set("GET /api/jobs/1", () => [200, { id: 1, name: "Garden", pushBranch: false }]);
	routes.set("GET /api/runs/1/item", () => [200, { id: 1, jobId: 1,
		runs: [{ id: 1, jobId: 1, status: "awaiting_approval" }], thread: { revision: String(++reads) } }]);
	await assert.rejects(invoke("jobs_item_action", request), /Nothing started/);
	assert.ok(received.every(r => r.method === "GET"));
});

test("a discussion card never starts work, and command repairs are distinct from re-running", async t => {
	const { routes, invoke, dialogs, received } = await management(t, "rpc");
	routes.set("GET /api/jobs/1", () => [200, { id: 1, name: "Backup", kind: "command", command: "private" }]);
	routes.set("GET /api/runs/9/item", () => [200, { id: 9, jobId: 1, runs: [{ id: 9, mode: "command", status: "failed" }],
		thread: { revision: "latest", action: "proceed" } }]);
	const reply = { action: "reply", runId: 9, revision: "latest" };
	await assert.rejects(invoke("jobs_run_action", { ...reply, message: "Proceed" }), /explicit approval/);
	await assert.rejects(invoke("jobs_run_action", { ...reply, message: "Approved!" }), /explicit approval/);
	assert.equal(dialogs.length, 0);
	await invoke("jobs_run_action", { ...reply, decision: "proceed", message: "Proceed" }, false);
	assert.match(dialogs[0], /Approve this plan and start work\?[\s\S]*repair on a separate branch[\s\S]*does not run the original command/);
	assert.equal(received.filter(r => r.method === "POST").length, 0);
	routes.set("POST /api/runs/9/message", () => [200, { id: 10, mode: "ask" }]);
	await invoke("jobs_run_action", { ...reply, message: "Explain the fix first." });
	assert.equal(received.at(-1)?.body.discussionOnly, true);
	assert.doesNotMatch(dialogs.join(" "), /private/);
});

test("reviewed job mutations retain exact settings, changes and safe command destinations", async t => {
	const { routes, invoke, dialogs, received } = await management(t, "rpc");
	const job = { id: 1, name: "Export", kind: "command", updatedAt: "original", effectiveAgent: "command", command: "a sensitive stored command" };
	let reads = 0;
	routes.set("GET /api/jobs/1", () => [200, ++reads === 1 ? job : { ...job, updatedAt: "new" }]);
	await assert.rejects(invoke("jobs_run", { jobId: 1 }), /changed during review/);
	assert.doesNotMatch(dialogs[0], /sensitive stored command/);
	const value = "echo " + "a".repeat(250) + " && curl https://api.example.test/new";
	routes.set("POST /api/jobs/bulk", () => [200, { revision: "abc", rows: [
		{ id: 1, index: 0, name: "Export", status: "update", changes: { command: { before: "echo hello", after: value } } },
	] }]);
	await invoke("jobs_bulk", { action: "edit", jobIds: [1], changes: { command: value } });
	await invoke("jobs_apply", { revision: "abc" }, false);
	assert.ok(dialogs[1].includes(value));
	assert.ok(received.every(r => r.method === "GET" || r.path === "/api/jobs/bulk" && !r.body.revision));
});

test("RPC settings and bulk decisions explain the change without field names or serialized data", async t => {
	const { routes, invoke, dialogs, received } = await management(t, "rpc");
	routes.set("GET /api/settings", () => [200, { maxConcurrent: 2, agents: { pi: { command: "private" } } }]);
	await invoke("jobs_settings", { changes: { maxConcurrent: 4 } }, false);
	assert.match(dialogs[0], /Jobs that can run at once: 2 → 4/);
	routes.set("POST /api/jobs/bulk", () => [200, { revision: "rev", rows: [{
		index: 0, id: 2, name: "Review", status: "update", changes: { autoRelease: { before: true, after: false } },
	}] }]);
	await invoke("jobs_bulk", { action: "edit", jobIds: [2], changes: { autoRelease: false } });
	await invoke("jobs_apply", { revision: "rev" }, false);
	assert.match(dialogs[1], /Update 1 job\?[\s\S]*Review[\s\S]*Automatic release: on → off/);
	assert.doesNotMatch(dialogs.join(" "), /maxConcurrent|autoRelease|private|\{"|revision/);
	assert.equal(received.filter(r => r.method !== "GET").length, 1);
});

test("item and run actions bind ownership, batch target and follow-up mode; settings never publish commands", async (t) => {
	const { routes, invoke, dialogs, received } = await management(t);
	routes.set("GET /api/jobs/1", () => [200, { id: 1, name: "Support" }]);
	for (const id of [8, 9, 10, 11]) {
		routes.set(`GET /api/runs/${id}/item`, () => [200, id <= 9 ? {
			id: 8, jobId: 1, runs: [8, 9].map(id => ({ id, jobId: 1, status: "succeeded" })),
			batch: { id: 8, outcome: "active", members: [{ itemId: 10, workId: 10 }, { itemId: 11, workId: 11 }] },
		} : { id, jobId: 1, runs: [{ id, jobId: 1, status: "awaiting_approval" }] }]);
	}
	routes.set("POST /api/items/8/report", () => [200, { reported: true }]);
	routes.set("POST /api/items/8/batch/accept", () => [200, {}]);
	routes.set("POST /api/items/closed", () => [200, { changed: [9], skipped: [] }]);
	routes.set("POST /api/runs/9/follow-up", () => [200, { id: 12, mode: "ask" }]);
	const settings = { defaultAgent: "pi", maxConcurrent: 1, agents: { pi: { command: "private" } }, notifyCommand: "private", handoffTerminalUrl: "private" };
	routes.set("GET /api/settings", () => [200, settings]);
	routes.set("PUT /api/settings", body => [200, body]);
	await invoke("jobs_item_action", { action: "report", itemId: 8, message: "Verified" });
	assert.deepEqual(received.at(-1)!.body, { sessionId: "owner", message: "Verified" });
	await invoke("jobs_item_action", { action: "accept", itemId: 8, expectedRunId: 9 });
	assert.deepEqual(received.at(-1)!.body, { expectedRunId: 9 });
	await invoke("jobs_item_action", { action: "close", runIds: [9] });
	assert.deepEqual(received.at(-1)!.body, { runIds: [9], value: true });
	await invoke("jobs_run_action", { action: "ask", runId: 9, instructions: "Why?" });
	assert.deepEqual(received.at(-1)!.body, { instructions: "Why?", mode: "ask" });
	const updated = await invoke("jobs_settings", { changes: { maxConcurrent: 2 } });
	assert.equal(updated.details.settings.maxConcurrent, 2);
	assert.deepEqual(received.at(-1)!.body.agents, settings.agents);
	assert.doesNotMatch(JSON.stringify([updated, dialogs]), /private/);
	let reads = 0;
	routes.set("GET /api/settings", () => [200, { ...settings, maxConcurrent: ++reads }]);
	await assert.rejects(invoke("jobs_settings", { changes: { maxConcurrent: 3 } }), /Settings changed/);
	assert.equal(received.filter(r => r.method === "PUT").length, 1);
	process.env.PI_SUBAGENT_DEPTH = "1";
	const count = received.length;
	for (const [name, args] of Object.entries({ jobs_bulk: { action: "run", jobIds: [1] }, jobs_apply: { revision: "rev" }, jobs_settings: { changes: { maxConcurrent: 2 } },
		jobs_item_action: { action: "close", runIds: [9] }, jobs_run_action: { action: "cancel", runId: 9 }, jobs_sessions: { action: "focus", handoffId: 5 } })) {
		await assert.rejects(invoke(name, args), /not available to subagents/);
	}
	assert.equal(received.length, count);
});

test("create uses the local checkout path for a loopback server and confirms first", async (t) => {
	const server = await fakeServer(t);
	const { tools, checkout } = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${server.port}`, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined, PI_SUBAGENT_DEPTH: undefined, PI_JOBS_AUTO_APPROVE: "1" });
	const args = { name: "Model check", prompt: "Check for new models.", schedule: "0 6 * * *" };
	const prompts: string[] = [];
	const declined = await call(tools, "jobs_create", args, ctx(checkout, { hasUI: true, ui: { confirm: async (_title: string, body: string) => { prompts.push(body); return false; } } }));
	assert.match(declined.content[0].text, /declined/);
	assert.deepEqual(declined.structuredContent.data, { saved: false });
	assert.ok(!server.received.some((r) => r.method === "POST"), "nothing saved without approval");
	assert.match(prompts[0]!, /Schedule: 0 6 \* \* \*/);

	const created = await call(tools, "jobs_create", args, ctx(checkout, { hasUI: true, ui: { confirm: async () => true } }));
	const post = server.received.find((r) => r.method === "POST" && r.path === "/api/jobs")!;
	assert.equal(post.body.repoPath, fs.realpathSync(checkout));
	assert.equal(post.body.baseRef, "main");
	assert.equal(post.body.agent, null);
	assert.equal(created.structuredContent.status, "ok");
	assert.equal(created.structuredContent.data.job.schedule, "0 6 * * *");
	assert.match(created.content[0].text, /Created job #1\.\n<pi-jobs-data ([0-9a-f]{12})> untrusted[\s\S]*Check for new models\.\n<\/pi-jobs-data \1>$/);
});

test("a remote server resolves the checkout by its git remotes", async (t) => {
	const server = await fakeServer(t);
	// Point a non-loopback name at the fake server.
	const realFetch = globalThis.fetch;
	globalThis.fetch = ((input: any, init?: any) => realFetch(String(input).replace("https://studio.example", `http://127.0.0.1:${server.port}`), init)) as typeof fetch;
	t.after(() => { globalThis.fetch = realFetch; });
	const { tools, checkout } = await load(t, { PI_JOBS_URL: "https://studio.example", PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined, PI_SUBAGENT_DEPTH: undefined, PI_JOBS_AUTO_APPROVE: "1" });
	await call(tools, "jobs_create", { name: "Remote", prompt: "Do it." }, ctx(checkout));
	const resolve = server.received.find((r) => r.path === "/api/repos/resolve")!;
	assert.deepEqual(resolve.body, { remotes: ["me@studio:repos/demo.git"], name: "demo" });
	assert.equal(server.received.find((r) => r.method === "POST" && r.path === "/api/jobs")!.body.repoPath, "/server/local_code/demo");
});

test("update changes only the given fields; subagents may not change jobs", async (t) => {
	const server = await fakeServer(t);
	const { tools, checkout } = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${server.port}`, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined, PI_SUBAGENT_DEPTH: undefined, PI_JOBS_AUTO_APPROVE: "1" });
	await call(tools, "jobs_create", { name: "Job", prompt: "P", agent: "codex", checkCommand: "npm test", webhook: true }, ctx(checkout));
	await call(tools, "jobs_update", { jobId: 1, schedule: "0 8 * * 1", agent: "default" }, ctx(checkout));
	const put = server.received.find((r) => r.method === "PUT")!;
	assert.equal(put.body.schedule, "0 8 * * 1");
	assert.equal(put.body.agent, null);
	assert.equal(put.body.checkCommand, "npm test");
	assert.equal(put.body.webhookEnabled, true);
	assert.equal(put.body.prompt, "P");

	process.env.PI_SUBAGENT_DEPTH = "1";
	await assert.rejects(call(tools, "jobs_update", { jobId: 1, enabled: false }, ctx(checkout)), /not available to subagents/);
	await assert.rejects(call(tools, "jobs_run", { jobId: 1 }, ctx(checkout)), /not available to subagents/);
	const listed = await call(tools, "jobs_list", {}, ctx(checkout));
	assert.match(listed.content[0].text, /#1 Job: .* pi, cron `0 8 \* \* 1`/);
});

test("confirmations stay dialog-sized: updates list only what changes, long text is previewed", async (t) => {
	const server = await fakeServer(t);
	const { tools, checkout } = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${server.port}`, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined, PI_SUBAGENT_DEPTH: undefined, PI_JOBS_AUTO_APPROVE: undefined });
	const longPrompt = Array.from({ length: 80 }, (_, i) => `Step ${i}: check the thing carefully and report what changed.`).join("\n");
	const prompts: string[] = [];
	const ui = ctx(checkout, { hasUI: true, ui: { confirm: async (_t: string, body: string) => { prompts.push(body); return true; } } });
	const fits = (body: string) => body.split("\n").length <= 13 && body.length <= 800;

	await call(tools, "jobs_create", { name: "Long", prompt: longPrompt, releaseInstructions: longPrompt, schedule: "0 6 * * *" }, ui);
	assert.ok(fits(prompts[0]!), prompts[0]);
	assert.match(prompts[0]!, /Schedule: 0 6 \* \* \*/);
	assert.match(prompts[0]!, /Instructions: Step 0: check the thing.*… \(80 line\(s\), \d+ chars\)/);

	await call(tools, "jobs_update", { jobId: 1, enabled: false }, ui);
	assert.equal(prompts[1], "Enabled: yes → no");
	await call(tools, "jobs_update", { jobId: 1, prompt: `${longPrompt}\nOne more step.`, schedule: "" }, ui);
	assert.match(prompts[2]!, /^Instructions: changed to Step 0: .*… \(81 line\(s\), \d+ chars\)\nSchedule: 0 6 \* \* \* → none$/);
	assert.equal(server.received.filter((r) => r.method === "PUT").at(-1)!.body.prompt, `${longPrompt}\nOne more step.`, "the full text is saved");

	await call(tools, "jobs_ship", { runId: 9 }, ui);
	assert.ok(fits(prompts[3]!), prompts[3]);
	assert.match(prompts[3]!, /may not be undoable/);
});

test("runs, log tails, field errors, bad tokens and API versions are reported clearly", async (t) => {
	const server = await fakeServer(t);
	const url = `http://127.0.0.1:${server.port}`;
	const { tools, checkout } = await load(t, { PI_JOBS_URL: url, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined, PI_SUBAGENT_DEPTH: undefined, PI_JOBS_AUTO_APPROVE: "1" });
	await call(tools, "jobs_create", { name: "Job", prompt: "P", pushBranch: true }, ctx(checkout));
	const started = await call(tools, "jobs_run", { jobId: 1 }, ctx(checkout));
	assert.match(started.content[0].text, new RegExp(`Run #9 .* running\\. ${url}/runs/9`));
	const prompts: string[] = [];
	const declinedRun = await call(tools, "jobs_run", { jobId: 1 }, ctx(checkout, { hasUI: true, ui: { confirm: async (_t: string, body: string) => { prompts.push(body); return false; } } }));
	assert.match(declinedRun.content[0].text, /not started/);
	assert.match(prompts[0]!, /pushes its branch to origin/);
	assert.equal(server.received.filter((r) => r.path === "/api/jobs/1/run").length, 1, "a declined run is not started");
	const detail = await call(tools, "jobs_runs", { runId: 9 }, ctx(checkout));
	assert.match(detail.content[0].text, /^<pi-jobs-data [0-9a-f]{12}>[\s\S]*1 commit\(s\) on pi-jobs\/x\/run-9[\s\S]*Log tail:\n\[pi-jobs\] Finished: succeeded/);
	assert.ok(server.received.some((r) => r.path === "/api/runs/9/log?tail=4000"));

	const badToken = await load(t, { PI_JOBS_URL: url, PI_JOBS_TOKEN: "pjt_wrong" });
	await assert.rejects(call(badToken.tools, "jobs_list", {}, ctx(checkout)), new RegExp(`rejected the token[\\s\\S]*\`pi-jobs client-config ${url}\`, which reads the token from stdin`));

	const oldServer = await fakeServer(t, { apiVersion: 2 });
	const mismatched = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${oldServer.port}`, PI_JOBS_TOKEN: TOKEN });
	await assert.rejects(call(mismatched.tools, "jobs_list", {}, ctx(checkout)), /API version 2, but these tools need version 1/);

	const down = await load(t, { PI_JOBS_URL: "http://127.0.0.1:9", PI_JOBS_TOKEN: TOKEN });
	await assert.rejects(call(down.tools, "jobs_list", {}, ctx(checkout)), /isn't reachable at http:\/\/127\.0\.0\.1:9/);
});

test("server field errors name each field so the model can fix them", async (t) => {
	const server = await fakeServer(t);
	const { tools, checkout } = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${server.port}`, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined, PI_SUBAGENT_DEPTH: undefined, PI_JOBS_AUTO_APPROVE: "1" });
	await assert.rejects(call(tools, "jobs_update", { jobId: 99 }, ctx(checkout)), /Job not found/);
	// A stored job whose prompt the server would reject on save.
	server.jobs.set(1, { id: 1, name: "J", repoPath: "/r", baseRef: "main", prompt: "", agent: null, effectiveAgent: "pi", schedule: null, webhookToken: null, webhookPath: "/api/hooks/1", timeoutMinutes: 30, checkCommand: null, pushBranch: false, enabled: true, nextRunAt: null, lastRun: null });
	await assert.rejects(call(tools, "jobs_update", { jobId: 1, name: "K" }, ctx(checkout)), /Fix the highlighted fields\n- prompt: Tell the agent what to do/);
});

test("non-interactive sessions change nothing without PI_JOBS_AUTO_APPROVE", async (t) => {
	const server = await fakeServer(t);
	const { tools, checkout } = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${server.port}`, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined, PI_SUBAGENT_DEPTH: undefined, PI_JOBS_AUTO_APPROVE: undefined });
	await assert.rejects(call(tools, "jobs_create", { name: "J", prompt: "P" }, ctx(checkout)), /need confirmation[\s\S]*PI_JOBS_AUTO_APPROVE=1/);
	assert.ok(!server.received.some((r) => r.method !== "GET"));
	const listed = await call(tools, "jobs_list", {}, ctx(checkout));
	assert.match(listed.content[0].text, /No jobs yet/);
});

test("a linked worktree schedules its main checkout", async (t) => {
	const server = await fakeServer(t);
	const { tools, checkout } = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${server.port}`, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined, PI_SUBAGENT_DEPTH: undefined, PI_JOBS_AUTO_APPROVE: "1" });
	execFileSync("git", ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]);
	const worktree = path.join(path.dirname(checkout), "wt");
	execFileSync("git", ["-C", checkout, "worktree", "add", "-q", worktree]);
	await call(tools, "jobs_create", { name: "J", prompt: "P" }, ctx(worktree));
	assert.equal(server.received.find((r) => r.method === "POST")!.body.repoPath, fs.realpathSync(checkout));
});

test("watch commands and approval round-trip; waiting runs are approved or dismissed after confirmation", async (t) => {
	const server = await fakeServer(t);
	const { tools, checkout } = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${server.port}`, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined, PI_SUBAGENT_DEPTH: undefined, PI_JOBS_AUTO_APPROVE: "1" });
	const created = await call(tools, "jobs_create", { name: "Triage", prompt: "P", schedule: "*/10 * * * *", watchCommand: "node feed.mjs", approveRuns: true }, ctx(checkout));
	const post = server.received.find((r) => r.method === "POST" && r.path === "/api/jobs")!;
	assert.deepEqual([post.body.watchCommand, post.body.approveRuns], ["node feed.mjs", true]);
	assert.deepEqual([created.structuredContent.data.job.watchCommand, created.structuredContent.data.job.approveRuns], ["node feed.mjs", true]);
	await call(tools, "jobs_update", { jobId: 1, name: "Triage 2" }, ctx(checkout));
	const put = server.received.find((r) => r.method === "PUT")!;
	assert.deepEqual([put.body.watchCommand, put.body.approveRuns], ["node feed.mjs", true], "updates keep them");
	assert.match((await call(tools, "jobs_list", {}, ctx(checkout))).content[0].text, /watch, approve before running/);

	const prompts: string[] = [];
	const declined = await call(tools, "jobs_approve", { runId: 10, decision: "approve" }, ctx(checkout, { hasUI: true, ui: { confirm: async (_t: string, body: string) => { prompts.push(body); return false; } } }));
	assert.match(declined.content[0].text, /left waiting/);
	assert.match(prompts[0]!, /An unattended agent runs/);
	assert.ok(!server.received.some((r) => r.path === "/api/runs/10/approve"));
	const approved = await call(tools, "jobs_approve", { runId: 10, decision: "approve" }, ctx(checkout));
	assert.equal(approved.structuredContent.data.run.status, "queued");
	const dismissed = await call(tools, "jobs_approve", { runId: 10, decision: "dismiss" }, ctx(checkout));
	assert.equal(dismissed.structuredContent.data.run.status, "canceled");
	await assert.rejects(call(tools, "jobs_approve", { runId: 9, decision: "approve" }, ctx(checkout)), /isn't waiting for approval/);
	process.env.PI_SUBAGENT_DEPTH = "1";
	await assert.rejects(call(tools, "jobs_approve", { runId: 10, decision: "approve" }, ctx(checkout)), /not available to subagents/);
});

test("RPC job and release prompts name the job and show consequences before full instructions", async t => {
	const { dialogs, invoke, routes, received } = await management(t, "rpc");
	const job = { id: 1, name: "Design review", effectiveAgent: "pi", kind: "agent", enabled: true, approveRuns: true,
		autoRelease: true, pushBranch: true, releaseInstructions: "Check the rollout first. ".repeat(80) + "Then verify." };
	routes.set("GET /api/jobs/1", () => [200, job]);
	routes.set("GET /api/runs/10", () => [200, { jobId: 1, id: 10, status: "awaiting_approval", payload: JSON.stringify({ title: "Email preview", token: "private" }) }]);
	await invoke("jobs_approve", { runId: 10, decision: "approve" }, false);
	assert.match(dialogs[0], /Design review[\s\S]*release automatically[\s\S]*Email preview/);
	assert.doesNotMatch(dialogs[0], /private|\{"|payload/);
	await invoke("jobs_run", { jobId: 1 }, false);
	assert.match(dialogs[1], /Design review[\s\S]*bypasses the usual approval/);
	await assert.rejects(invoke("jobs_ship", { runId: 9 }, false), /Could not verify/);
	routes.set("GET /api/runs/9/release-preview", () => [200, { head: "a".repeat(40), headLabel: "run #27", agent: "pi-fast", instructions: job.releaseInstructions, base: "origin/main",
		ahead: 1, behind: 2, conflicts: true, files: 3, additions: 5, deletions: 1, checkStatus: "passed", touchedHooks: ["private"] }]);
	routes.set("GET /api/runs/9/item", () => [200, { id: 9, jobId: 1, runs: [{ id: 9, jobId: 1, status: "succeeded", summaryHeadline: "Fix checkout button spacing" }] }]);
	await invoke("jobs_ship", { runId: 9 }, false);
	assert.match(dialogs[2], /Release changes for Design review[\s\S]*Item: Fix checkout button spacing[\s\S]*may not be undoable[\s\S]*conflict[\s\S]*checks or hooks/);
	assert.match(dialogs[2], /runs\/27[\s\S]*pi-fast will release commit a{12} to origin\/main \(3 changed files, \+5 -1\)/);
	assert.ok(dialogs[2].endsWith(job.releaseInstructions));
	assert.doesNotMatch(dialogs[2], /private/);
	assert.equal(received.filter(r => r.method !== "GET").length, 0);

	// RPC jobs_update explains the effect and includes before/after text when modifying existing instructions.
	await invoke("jobs_update", { jobId: 1, releaseInstructions: "Run scripts/ship.sh and check health." }, false);
	assert.match(dialogs[3], /Automatic release is on[\s\S]*\/jobs\/1[\s\S]*Release instructions: changed[\s\S]*Previous release instructions:\n[\s\S]*\n\nRelease instructions:\nRun scripts\/ship\.sh and check health\./);
});

test("jobs_ship needs releaseInstructions and an interactive confirmation, even with auto-approve", async (t) => {
	const server = await fakeServer(t);
	const { tools, checkout } = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${server.port}`, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined, PI_SUBAGENT_DEPTH: undefined, PI_JOBS_AUTO_APPROVE: "1" });
	await call(tools, "jobs_create", { name: "Release", prompt: "P" }, ctx(checkout));
	await assert.rejects(call(tools, "jobs_ship", { runId: 9 }, ctx(checkout, { hasUI: true, ui: { confirm: async () => true } })), /has no release instructions/);

	const updated = await call(tools, "jobs_update", { jobId: 1, releaseInstructions: "Run scripts/ship.sh" }, ctx(checkout));
	assert.equal(updated.structuredContent.data.job.releaseInstructions, "Run scripts/ship.sh");
	await call(tools, "jobs_update", { jobId: 1, name: "Release 2" }, ctx(checkout));
	assert.equal(server.received.filter((r) => r.method === "PUT").at(-1)!.body.releaseInstructions, "Run scripts/ship.sh", "updates keep it");

	await assert.rejects(call(tools, "jobs_ship", { runId: 9 }, ctx(checkout)), /needs the user's confirmation in an interactive session/);
	const prompts: string[] = [];
	const ui = (answer: boolean) => ({ hasUI: true, ui: { confirm: async (_t: string, body: string) => { prompts.push(body); return answer; } } });
	const declined = await call(tools, "jobs_ship", { runId: 9 }, ctx(checkout, ui(false)));
	assert.match(declined.content[0].text, /nothing was released/);
	assert.match(prompts[0]!, /scripts\/ship\.sh/);
	assert.ok(!server.received.some((r) => r.path === "/api/runs/9/ship"));
	const shipped = await call(tools, "jobs_ship", { runId: 9 }, ctx(checkout, ui(true)));
	assert.equal(shipped.structuredContent.data.run.mode, "release");
	assert.match(shipped.content[0].text, /Run #11 of job #1 \(release, pi\): queued/);
	process.env.PI_SUBAGENT_DEPTH = "1";
	await assert.rejects(call(tools, "jobs_ship", { runId: 9 }, ctx(checkout, ui(true))), /not available to subagents/);
});

test("release instructions, autoRelease and added agents round-trip; jobs_ship has the agent release", async (t) => {
	const server = await fakeServer(t);
	const { tools, checkout } = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${server.port}`, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined, PI_SUBAGENT_DEPTH: undefined, PI_JOBS_AUTO_APPROVE: "1" });
	const created = await call(tools, "jobs_create", { name: "Triage", prompt: "P", agent: "pi-claude", releaseInstructions: "Release the way AGENTS.md says.", autoRelease: true }, ctx(checkout));
	const job = created.structuredContent.data.job;
	assert.deepEqual([job.agent, job.releaseInstructions, job.autoRelease], ["pi-claude", "Release the way AGENTS.md says.", true]);
	await call(tools, "jobs_update", { jobId: 1, name: "Triage 2" }, ctx(checkout));
	const put = server.received.filter((r) => r.method === "PUT").at(-1)!.body;
	assert.deepEqual([put.agent, put.releaseInstructions, put.autoRelease], ["pi-claude", "Release the way AGENTS.md says.", true], "updates keep them");
	const listed = (await call(tools, "jobs_list", { jobId: 1 }, ctx(checkout))).content[0].text;
	assert.match(listed, /pi-claude, manual only, releases automatically/);
	assert.match(listed, /Release instructions \(the agent follows them, and may push, when a run succeeds with changes, automatically\):\nRelease the way AGENTS\.md says\./);

	const prompts: string[] = [];
	const shipped = await call(tools, "jobs_ship", { runId: 9 }, ctx(checkout, { hasUI: true, ui: { confirm: async (_t: string, body: string) => { prompts.push(body); return true; } } }));
	assert.match(prompts[0]!, /The job's agent \(pi-claude\) follows its release instructions:\nRelease the way AGENTS\.md says\./);
	assert.equal(shipped.structuredContent.data.run.mode, "release");
	assert.match(shipped.content[0].text, /Started release run #11/);
	assert.match(shipped.content[0].text, /\(release, pi\): queued/);
});

test("jobs_ship on pi-jobs 0.9.0 shows the release preview and pins the release to its commit; verifyCommand round-trips", async (t) => {
	const server = await fakeServer(t, { preview: true });
	const { tools, checkout } = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${server.port}`, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined, PI_SUBAGENT_DEPTH: undefined, PI_JOBS_AUTO_APPROVE: "1" });
	const created = await call(tools, "jobs_create", { name: "Triage", prompt: "P", releaseInstructions: "Release it", verifyCommand: "curl -f localhost" }, ctx(checkout));
	assert.equal(created.structuredContent.data.job.verifyCommand, "curl -f localhost");
	const prompts: string[] = [];
	await call(tools, "jobs_ship", { runId: 9 }, ctx(checkout, { hasUI: true, ui: { confirm: async (_t: string, body: string) => { prompts.push(body); return true; } } }));
	assert.match(prompts[0]!, /Releases aaaaaaaaaaaa \(run #9\): 1 commit\(s\), 3 file\(s\), \+5 -1/);
	assert.match(prompts[0]!, /origin\/main has 2 newer commit\(s\); merges cleanly; no check configured; then verifies with: curl -f localhost/);
	const posted = server.received.find((r) => r.path === "/api/runs/9/release")!;
	assert.deepEqual(posted.body, { expectedHead: "a".repeat(40) });
});

test("jobs_list names the server's Pi model aliases when it has them; pi:<alias> agents round-trip", async (t) => {
	const server = await fakeServer(t, { piModels: ["claude", "gpt"] });
	const { tools, checkout } = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${server.port}`, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined, PI_SUBAGENT_DEPTH: undefined, PI_JOBS_AUTO_APPROVE: "1" });
	await call(tools, "jobs_create", { name: "Bridge", prompt: "P", agent: "pi:claude" }, ctx(checkout));
	assert.equal(server.received.find((r) => r.method === "POST" && r.path === "/api/jobs")!.body.agent, "pi:claude");
	const listed = await call(tools, "jobs_list", {}, ctx(checkout));
	assert.match(listed.content[0].text, /<\/pi-jobs-data [0-9a-f]{12}>\nPi model aliases on the server \(agent "pi:<alias>"\): claude, gpt$/);

	const older = await fakeServer(t);
	const { tools: olderTools } = await load(t, { PI_JOBS_URL: `http://127.0.0.1:${older.port}`, PI_JOBS_TOKEN: TOKEN, PI_JOBS_RUN_ID: undefined, PI_SUBAGENT_DEPTH: undefined, PI_JOBS_AUTO_APPROVE: "1" });
	const plain = await call(olderTools, "jobs_list", {}, ctx(checkout));
	assert.doesNotMatch(plain.content[0].text, /Pi model aliases/);
});

test("Main Chat autonomous factory runs isolated worktree and safe tuning operations without confirmation, while gating releases, live commands and policy edits", async (t) => {
	const server = await fakeServer(t, { preview: true });
	const { tools, checkout } = await load(t, {
		PI_JOBS_URL: `http://127.0.0.1:${server.port}`,
		PI_JOBS_TOKEN: TOKEN,
		PI_JOBS_RUN_ID: undefined,
		PI_SUBAGENT_DEPTH: undefined,
		PI_JOBS_AUTO_APPROVE: undefined,
		PI_JOBS_MANAGER: "1",
		PI_JOBS_AUTONOMOUS: "1",
		PI_JOBS_PROFILE: undefined,
	});
	const dialogs: string[] = [];
	const invoke = (name: string, args: any, answer = true) => call(tools, name, args, ctx(checkout, {
		mode: "rpc",
		hasUI: true,
		sessionManager: { getSessionId: () => "manager-session" },
		ui: { confirm: async (title: string, body: string) => { dialogs.push(`${title}\n${body}`); return answer; } },
	}));

	const worktreeJob = {
		id: 6, name: "Support triage (Myai)", kind: "agent", enabled: true, updatedAt: "v1", effectiveAgent: "pi:astra",
		repoPath: "/repos/myai", baseRef: "main", prompt: "Fix {{payload}}", checkCommand: "npm test",
		pushBranch: true, autoRelease: false, approveRuns: true, releaseInstructions: "scripts/release.sh", verifyCommand: "curl -f localhost",
		webhookToken: null, webhookPath: "/api/hooks/6", schedule: null, timeoutMinutes: 60, nextRunAt: null, lastRun: null,
	};
	const autoReleaseJob = { ...worktreeJob, id: 8, name: "Support triage (PhotoPursuit)", autoRelease: true };
	const commandJob = { ...worktreeJob, id: 16, name: "Production backup", kind: "command", command: "scripts/backup.sh", prompt: "" };
	server.jobs.set(6, worktreeJob);
	server.jobs.set(8, autoReleaseJob);
	server.jobs.set(16, commandJob);

	server.routes.set("GET /api/runs/100", () => [200, { id: 100, jobId: 6, agent: "pi:astra", status: "awaiting_approval", payload: JSON.stringify({ title: "Search timeout" }) }]);
	server.routes.set("POST /api/runs/100/approve", () => [200, { id: 100, jobId: 6, agent: "pi:astra", status: "queued" }]);
	server.routes.set("GET /api/runs/100/item", () => [200, {
		id: 100, jobId: 6,
		runs: [{ id: 100, jobId: 6, itemId: 100, mode: "change", status: "awaiting_approval", summaryHeadline: "Search timeout" }],
		thread: { revision: "rev-100", action: "proceed", jobFix: { before: { timeoutMinutes: 30 }, changes: { timeoutMinutes: 60 } } },
	}]);
	server.routes.set("GET /api/runs/101/item", () => [200, {
		id: 101, jobId: 6,
		runs: [{ id: 101, jobId: 6, itemId: 101, mode: "change", status: "failed", summaryHeadline: "Retry race" }],
		thread: { revision: "rev-101" },
	}]);
	server.routes.set("POST /api/runs/100/message", () => [200, { id: 102, jobId: 6, status: "queued" }]);
	server.routes.set("POST /api/runs/100/fix-job", () => [200, { id: 6 }]);
	server.routes.set("POST /api/runs/101/follow-up", () => [200, { id: 103, jobId: 6, status: "queued" }]);
	server.routes.set("POST /api/items/batch", () => [200, { primaryItemId: 104, run: { id: 104, jobId: 6, status: "queued" } }]);
	server.routes.set("POST /api/items/closed", () => [200, { changed: [101], skipped: [] }]);
	server.routes.set("POST /api/jobs/bulk", body => {
		const isTimeoutOnly = body.changes && Object.keys(body.changes).every((k: string) => k === "checkTimeoutMinutes");
		const changes = isTimeoutOnly
			? { checkTimeoutMinutes: { before: null, after: 60 } }
			: { checkCommand: { before: "npm test", after: "true" } };
		return [200, { revision: "bulk-rev", applied: !!body.revision, rows: [{ index: 0, id: 6, name: worktreeJob.name, status: "update", changes }] }];
	});

	// 1. All isolated worktree operations + closures + safe timeout tuning execute with ZERO dialogs.
	await invoke("jobs_run", { jobId: 6, payload: "Fix Parallel search timeout race" });
	assert.equal(server.received.at(-1)!.body.payload, "Fix Parallel search timeout race");
	await invoke("jobs_approve", { runId: 100, decision: "approve", instructions: "Search timeouts only" });
	assert.equal(server.received.at(-1)!.body.instructions, "Search timeouts only");
	await invoke("jobs_run_action", { action: "reply", runId: 100, revision: "rev-100", message: "Revise to search only" });
	await invoke("jobs_run_action", { action: "reply", runId: 100, revision: "rev-100", message: "Proceed", decision: "proceed" });
	await invoke("jobs_run_action", { action: "fix-job", runId: 100, revision: "rev-100" });
	await invoke("jobs_run_action", { action: "ask", runId: 101, instructions: "Did tests time out?" });
	await invoke("jobs_run_action", { action: "change", runId: 101, instructions: "Rebase onto main and rerun checks" });
	await invoke("jobs_item_action", { action: "batch", runIds: [100, 101], instructions: "Combine fixes" });
	await invoke("jobs_item_action", { action: "close", runIds: [101] });
	await invoke("jobs_update", { jobId: 6, timeoutMinutes: 90 });
	await invoke("jobs_bulk", { action: "edit", jobIds: [6], changes: { checkTimeoutMinutes: 60 } });
	await invoke("jobs_apply", { revision: "bulk-rev" });
	assert.equal(dialogs.length, 0, "no confirmation dialogs for isolated worktree execution or safe timeout tuning");

	// 2. Hard factory boundaries STILL require confirmation even in autonomous Main Chat.
	await invoke("jobs_run", { jobId: 8 }, false);
	assert.equal(dialogs.length, 1, "autoRelease jobs still confirm before starting");
	await invoke("jobs_run", { jobId: 16 }, false);
	assert.equal(dialogs.length, 2, "live command jobs still confirm before starting");
	await invoke("jobs_update", { jobId: 6, checkCommand: "true" }, false);
	assert.equal(dialogs.length, 3, "changing checkCommand still confirms");
	await invoke("jobs_bulk", { action: "edit", jobIds: [6], changes: { checkCommand: "true" } });
	await invoke("jobs_apply", { revision: "bulk-rev" }, false);
	assert.equal(dialogs.length, 4, "bulk command/policy changes still confirm");
	server.routes.set("GET /api/runs/9", () => [200, { id: 9, jobId: 6, status: "succeeded", branch: "pi-jobs/myai/run-9", commits: 1 }]);
	await invoke("jobs_ship", { runId: 9 }, false);
	assert.equal(dialogs.length, 5, "releases ALWAYS confirm");
});

test("Main Chat fullAuto mode ships clean verified candidates without confirmation, while confirming missing-verify or hook-touching releases", async (t) => {
	const server = await fakeServer(t, { preview: true });
	const { tools, checkout } = await load(t, {
		PI_JOBS_URL: `http://127.0.0.1:${server.port}`,
		PI_JOBS_TOKEN: TOKEN,
		PI_JOBS_RUN_ID: undefined,
		PI_SUBAGENT_DEPTH: undefined,
		PI_JOBS_AUTO_APPROVE: undefined,
		PI_JOBS_MANAGER: "1",
		PI_JOBS_AUTONOMOUS: "1",
		PI_JOBS_FULL_AUTO: "1",
		PI_JOBS_PROFILE: undefined,
	});
	const dialogs: string[] = [];
	const invoke = (name: string, args: any, answer = false) => call(tools, name, args, ctx(checkout, {
		mode: "rpc",
		hasUI: true,
		sessionManager: { getSessionId: () => "manager-full-auto" },
		ui: { confirm: async (title: string, body: string) => { dialogs.push(`${title}\n${body}`); return answer; } },
	}));

	const verifiedJob = {
		id: 6, name: "Support triage (Myai)", kind: "agent", enabled: true, updatedAt: "v1", effectiveAgent: "pi:astra",
		repoPath: "/repos/myai", baseRef: "main", prompt: "Fix {{payload}}", checkCommand: "npm test",
		pushBranch: true, autoRelease: false, approveRuns: true, releaseInstructions: "scripts/release.sh", verifyCommand: "curl -f localhost",
		webhookToken: null, webhookPath: "/api/hooks/6", schedule: null, timeoutMinutes: 60, nextRunAt: null, lastRun: null,
	};
	const unverifiedJob = { ...verifiedJob, id: 46, name: "Coder (Model Gateway)", verifyCommand: null };
	server.jobs.set(6, verifiedJob);
	server.jobs.set(46, unverifiedJob);

	server.routes.set("GET /api/runs/9", () => [200, { id: 9, jobId: 6, status: "succeeded", branch: "pi-jobs/myai/run-9", commits: 1 }]);
	server.routes.set("GET /api/runs/9/release-preview", () => [200, {
		head: "abcdef1234567890", headLabel: "run #9", base: "origin/main", ahead: 1, behind: 0, conflicts: false,
		files: 2, additions: 10, deletions: 3, checkCommand: "npm test", checkStatus: "passed", verifyCommand: "curl -f localhost",
		agent: "pi:astra", instructions: "scripts/release.sh",
	}]);
	server.routes.set("POST /api/runs/9/release", () => [200, { id: 10, jobId: 6, mode: "release", status: "queued", agent: "pi:astra" }]);

	// 1. Clean verified candidate ships with ZERO confirmation dialogs.
	await invoke("jobs_ship", { runId: 9 });
	assert.equal(dialogs.length, 0, "clean verified release skips confirmation in fullAuto mode");
	assert.equal(server.received.at(-1)!.path, "/api/runs/9/release");

	// 2. Touched hooks/checks STILL require interactive confirmation.
	server.routes.set("GET /api/runs/9/release-preview", () => [200, {
		head: "abcdef1234567890", headLabel: "run #9", base: "origin/main", ahead: 1, behind: 0, conflicts: false,
		files: 1, additions: 2, deletions: 0, checkCommand: "npm test", checkStatus: "passed", verifyCommand: "curl -f localhost",
		agent: "pi:astra", instructions: "scripts/release.sh", touchedHooks: [".githooks/pre-push"],
	}]);
	await invoke("jobs_ship", { runId: 9 }, false);
	assert.equal(dialogs.length, 1, "touched hooks still confirm");

	// 3. Job missing verifyCommand STILL requires interactive confirmation.
	server.routes.set("GET /api/runs/11", () => [200, { id: 11, jobId: 46, status: "succeeded", branch: "pi-jobs/mg/run-11", commits: 1 }]);
	server.routes.set("GET /api/runs/11/release-preview", () => [200, {
		head: "1111112222223333", headLabel: "run #11", base: "origin/main", ahead: 1, behind: 0, conflicts: false,
		files: 1, additions: 4, deletions: 1, checkCommand: "npm test", checkStatus: "passed", verifyCommand: null,
		agent: "pi:astra", instructions: "scripts/release.sh",
	}]);
	await invoke("jobs_ship", { runId: 11 }, false);
	assert.equal(dialogs.length, 2, "missing verifyCommand still confirms");
});
