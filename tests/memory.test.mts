import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { memoryPrompt, memoryRestoreChoices, readProjectMemory, writeProjectMemory } from "../extensions/_shared/project-memory.ts";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const memoryDir = mkdtempSync(join(tmpdir(), "pi-memory-test-"));
process.env.PI_MEMORY_DIR = memoryDir;
// Isolate top-level session tests from any outer pi-jobs or subagent runner environment.
for (const key of [
	"PI_JOBS_WORKSPACE",
	"PI_JOBS_RUN_ID",
	"PI_JOBS_CHAT_ID",
	"PI_JOBS_JOB_ID",
	"PI_JOBS_MEMORY",
	"PI_JOBS_PROJECT_MEMORY",
	"PI_JOBS_PROJECT_ROOT",
	"PI_JOBS_PROJECT_SECTIONS",
	"PI_SUBAGENT_DEPTH",
]) {
	delete process.env[key];
}
const extensionUrl = new URL("../extensions/memory/index.ts", import.meta.url).href;
const loaderUrl = new URL("./fixtures/research_test_loader.mjs", import.meta.url).href;
const { default: memoryExtension } = await import(extensionUrl);

const tools = new Map<string, any>();
const handlers = new Map<string, any>();
const commands = new Map<string, any>();
memoryExtension({
	on(event: string, handler: any) {
		handlers.set(event, handler);
	},
	registerCommand(name: string, command: any) { commands.set(name, command.handler); },
	registerTool(tool: any) {
		tools.set(tool.name, tool);
	},
} as any);

const run = promisify(execFile);
const projectDirs: string[] = [];
function newProject() {
	const dir = mkdtempSync(join(tmpdir(), "pi-memory-project-"));
	projectDirs.push(dir);
	return dir;
}

const call = (name: string, params: any, cwd: string, signal?: AbortSignal) =>
	tools.get(name).execute("memory-test", params, signal, () => undefined, { cwd });
const read = async (cwd: string, path?: string) => (await call("memory_read", path ? { path } : {}, cwd)).details;
const setSection = (cwd: string, section: string, content: string, extra: any = {}) =>
	call("memory_write", { action: "set_section", section, content, ...extra }, cwd);
const promptFor = async (cwd: string) =>
	(await handlers.get("before_agent_start")({ systemPrompt: "BASE", systemPromptOptions: { cwd } })).systemPrompt as string;
const newSession = () => handlers.get("session_start")({});
const today = new Date().toISOString().slice(0, 10);

test.after(() => {
	rmSync(memoryDir, { recursive: true, force: true });
	for (const dir of projectDirs) rmSync(dir, { recursive: true, force: true });
});

test("set_section adds, replaces and removes dated sections", async () => {
	const cwd = newProject();
	await setSection(cwd, "Deploy", "- Push to staging first.");
	await setSection(cwd, "## Ports", "- API on 8121.");
	await setSection(cwd, "deploy", "- Push to `staging`, then promote.");
	const { document, path } = await read(cwd);
	assert.equal(document, `## Deploy\n<!-- updated: ${today} -->\n- Push to \`staging\`, then promote.\n\n## Ports\n<!-- updated: ${today} -->\n- API on 8121.\n`);
	assert.match(path, /\.md$/);
	assert.equal(statSync(path).mode & 0o777, 0o600);

	await setSection(cwd, "Ports", "");
	assert.doesNotMatch((await read(cwd)).document, /Ports/);
	await assert.rejects(setSection(cwd, "Missing", ""), /section not found/);
});

test("section content cannot smuggle in new sections, but fenced comments are fine", async () => {
	const cwd = newProject();
	await assert.rejects(setSection(cwd, "A", "text\n## B\nmore"), /cannot contain "## " headings/);
	await setSection(cwd, "Setup", "```sh\n## not a heading\nmake\n```");
	await assert.rejects(setSection(cwd, "not a heading", ""), /section not found/);
	assert.match((await read(cwd)).document, /## not a heading\nmake\n```\n$/);
});

test("replace edits exactly one occurrence and re-dates its section", async () => {
	const cwd = newProject();
	const { path } = await read(cwd);
	writeFileSync(path, "Preamble kept.\n\n## Services\n<!-- updated: 2020-01-01 -->\n- Gateway on 9111.\n- Worker on 8890.\n\n## Other\n<!-- updated: 2020-01-01 -->\n- Worker restarts nightly.\n");
	await call("memory_write", { action: "replace", old_text: "9111", new_text: "9112" }, cwd);
	const document = (await read(cwd)).document;
	assert.match(document, /^Preamble kept\.\n\n## Services\n<!-- updated: \d{4}-\d{2}-\d{2} -->\n- Gateway on 9112\./);
	assert.match(document, new RegExp(`## Services\\n<!-- updated: ${today} -->`));
	assert.match(document, /## Other\n<!-- updated: 2020-01-01 -->/);

	await assert.rejects(call("memory_write", { action: "replace", old_text: "Worker", new_text: "x" }, cwd), /more than once/);
	await assert.rejects(call("memory_write", { action: "replace", old_text: "absent", new_text: "x" }, cwd), /not found/);
	await call("memory_write", { action: "replace", old_text: "- Worker on 8890.\n", new_text: "" }, cwd);
	assert.doesNotMatch((await read(cwd)).document, /8890/);
});

test("growth past the limit is refused, shrinking an oversized file is allowed", async () => {
	const cwd = newProject();
	await setSection(cwd, "Big", "x".repeat(11_900));
	const before = (await read(cwd)).document;
	await assert.rejects(setSection(cwd, "More", "y".repeat(200)), /limit is 12000/);
	assert.equal((await read(cwd)).document, before);

	const { path } = await read(cwd);
	writeFileSync(path, `## Big\n${"x".repeat(13_000)}\n`);
	await setSection(cwd, "Big", "x".repeat(12_500));
	await assert.rejects(setSection(cwd, "Big", "x".repeat(12_600)), /limit is 12000/);
});

test("memory_write rejects common credential formats", async () => {
	const cwd = newProject();
	const jwtPart = "eyJhbGciOiJIUzI1NiJ9";
	for (const secret of [
		`ghp_${"a".repeat(36)}`,
		`github_pat_${"A1".repeat(20)}`,
		"AKIAIOSFODNN7EXAMPLE",
		`${jwtPart}.${jwtPart.replace("hbGci", "zdWIi")}.signature_abc123`,
		`Authorization: Bearer ${"x".repeat(32)}`,
		"postgres://app:hunter2@db.internal/app",
		"api_key = abc",
	]) {
		await assert.rejects(setSection(cwd, "Auth", `uses ${secret}`), /looks like a secret/, secret);
	}
	await setSection(cwd, "Auth", "Token is stored in the Keychain item pi-gh; see https://example.com/docs");
	await assert.rejects(call("memory_write", { action: "replace", old_text: "pi-gh", new_text: `ghp_${"b".repeat(36)}` }, cwd), /looks like a secret/);
});

test("writes keep a private rolling backup of the previous version", async () => {
	const cwd = newProject();
	await setSection(cwd, "A", "first");
	const { path } = await read(cwd);
	const previous = readFileSync(path, "utf8");
	await setSection(cwd, "B", "second");
	assert.equal(readFileSync(`${path}.bak`, "utf8"), previous);
	assert.equal(statSync(`${path}.bak`).mode & 0o777, 0o600);
});

test("space advice is conditional, cached and advisory; rejected growth never prunes", async () => {
	const cwd = newProject();
	await setSection(cwd, "A", "short");
	const { path } = await read(cwd);
	const healthy = await promptFor(cwd);
	for (const size of [10_199, 10_200, 11_400, 11_401, 12_000]) {
		writeFileSync(path, "x".repeat(size));
		const prompt = memoryPrompt(cwd);
		assert.equal(prompt.includes("Consolidate verified duplicates"), size >= 10_200 && size <= 11_400);
		assert.equal(prompt.includes("9000 characters (75%)"), size > 11_400);
		assert.match(prompt, /Preserve user decisions, preferences, pinned notes/);
		assert.equal(existsSync(path + ".versions.json"), false);
	}
	await assert.rejects(setSection(cwd, "B", "more"), /memory_read.*9000 characters.*Retry only if safe/);
	assert.equal((await read(cwd)).document.length, 12_000);
	const result = await call("memory_write", { action: "replace", old_text: "x".repeat(12_000), new_text: "y".repeat(11_600) }, cwd);
	assert.match(result.content[0].text, /Above 95%/);
	assert.equal(await promptFor(cwd), healthy);
});

test("under pressure protect named and inline decisions even on exact edits", async () => {
	const cwd = newProject();
	await setSection(cwd, "User decisions", "Use the local runner.");
	await setSection(cwd, "Setup", "Pinned: use local backups.");
	await setSection(cwd, "Long", "x".repeat(10_500));
	const { path, document } = await read(cwd);
	await assert.rejects(setSection(cwd, "User decisions", ""), /protected sections/);
	await assert.rejects(call("memory_write", { action: "replace", old_text: "Pinned: use local backups.", new_text: "" }, cwd), /protected sections/);
	assert.equal((await read(cwd)).document, document);
	assert.equal(existsSync(path + ".versions.json"), false);
	await setSection(cwd, "Long", "x");
	assert.match((await read(cwd)).document, /Use the local runner/);
});

test("restore is explicit, reversible, byte-exact and refreshes only after confirmation", async () => {
	const cwd = newProject();
	await setSection(cwd, "Setup", "short");
	const { path } = await read(cwd);
	const original = "## Setup\r\nOld wording " + "x".repeat(512) + "\r\n";
	writeFileSync(path, original);
	await setSection(cwd, "Setup", "concise");
	await setSection(cwd, "Later", "preserve this edit");
	const current = (await read(cwd)).document;
	assert.equal(statSync(path + ".versions.json").mode & 0o777, 0o600);
	assert.doesNotMatch(await promptFor(cwd), /Old wording/);
	const command = commands.get("memory");
	let confirm = false;
	const ui = {
		select: async (_: string, labels: string[]) => {
			assert.doesNotMatch(labels.join(), /Old wording|preserve this edit/);
			return labels[0];
		},
		confirm: async (_: string, warning: string) => { assert.match(warning, /all later edits/); return confirm; },
		notify: (_: string, level: string) => assert.equal(level, "info"),
	};
	await assert.rejects(command("restore", { cwd, ui, mode: "rpc" }), /interactive terminal/);
	await command("restore", { cwd, ui, mode: "tui" });
	assert.equal((await read(cwd)).document, current);
	confirm = true;
	await command("restore", { cwd, ui, mode: "tui" });
	assert.equal(readFileSync(path, "utf8"), original);
	assert.equal(readFileSync(path + ".bak", "utf8"), current);
	assert.match(await promptFor(cwd), /Old wording/);
	await command("restore", { cwd, ui, mode: "tui" });
	assert.equal((await read(cwd)).document, current);
});

test("repairs do not checkpoint suspected credentials and unsafe versions cannot be restored", async () => {
	const cwd = newProject();
	await setSection(cwd, "Setup", "safe");
	const { path } = await read(cwd);
	writeFileSync(path, "## Setup\ntoken: fixture\n" + "x".repeat(300));
	await setSection(cwd, "Setup", "safe");
	assert.equal(existsSync(path + ".versions.json"), false);
	writeFileSync(path, "## Setup\n" + "x".repeat(12_500));
	await setSection(cwd, "Setup", "safe");
	await assert.rejects(memoryRestoreChoices(cwd)[0].restore(), /character limit/);
	assert.match((await read(cwd)).document, /safe/);
});

test("history stays bounded and refuses stale, corrupt, cross-project or linked recovery", async () => {
	const cwd = newProject();
	await setSection(cwd, "Setup", "x".repeat(10_500));
	for (let i = 0; i < 12; i++) await setSection(cwd, "Count", String(i));
	const choices = memoryRestoreChoices(cwd);
	assert.equal(choices.length, 10);
	await setSection(cwd, "Later", "concurrent edit");
	await assert.rejects(choices[0].restore(), /changed/);
	const { path, document } = await read(cwd);
	const history = path + ".versions.json";
	const other = newProject();
	await setSection(other, "A", "another project");
	const otherHistory = (await read(other)).path + ".versions.json";
	writeFileSync(otherHistory, readFileSync(history), { mode: 0o600 });
	assert.throws(() => memoryRestoreChoices(other), /Invalid project memory versions/);
	const selected = memoryRestoreChoices(cwd)[0];
	writeFileSync(history, "broken");
	await assert.rejects(selected.restore(), /Invalid project memory versions/);
	rmSync(history);
	symlinkSync(otherHistory, history);
	await assert.rejects(setSection(cwd, "Setup", "shorter"));
	assert.throws(() => memoryRestoreChoices(cwd));
	assert.equal((await read(cwd)).document, document);
	rmSync(history);
	await setSection(cwd, "Setup", "shorter");
	const target = join(newProject(), "target.md");
	writeFileSync(target, "outside");
	rmSync(path);
	symlinkSync(target, path);
	assert.throws(() => memoryRestoreChoices(cwd));
	assert.equal(readFileSync(target, "utf8"), "outside");
});

test("no version history or project guidance in job memory; no child or runner restore", async () => {
	const cwd = newProject();
	const env = scope();
	const set = { action: "set_section" as const, section: "Notes" };
	const big = await writeProjectMemory(cwd, { ...set, content: "x".repeat(11_500) }, { env });
	assert.doesNotMatch(memoryPrompt(cwd, env) + big.text, /9000 characters|Above 95%/);
	await writeProjectMemory(cwd, { ...set, content: "short" }, { env });
	assert.equal(existsSync(big.location.path + ".versions.json"), false);
	for (const extra of [{ PI_SUBAGENT_DEPTH: "1" }, { PI_JOBS_WORKSPACE: "" }, { PI_JOBS_RUN_ID: "1" }, { PI_JOBS_CHAT_ID: "1" }]) {
		assert.throws(() => memoryRestoreChoices(cwd, { PI_MEMORY_DIR: memoryDir, ...extra }), /top-level/);
	}
});

test("an aborted write does not modify the memory", async () => {
	const cwd = newProject();
	await setSection(cwd, "A", "kept");
	const before = (await read(cwd)).document;
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(call("memory_write", { action: "set_section", section: "B", content: "dropped" }, cwd, controller.signal), /abort/i);
	assert.equal((await read(cwd)).document, before);
});

test("path targets the repository a fact is about", async () => {
	const workspace = newProject();
	const repo = join(workspace, "repo");
	mkdirSync(join(repo, "src"), { recursive: true });
	await run("git", ["-C", repo, "init", "-q"]);
	await setSection(workspace, "Gateway", "- Runs on 9111.", { path: "repo/src" });
	assert.match((await read(repo)).document, /Runs on 9111/);
	assert.equal((await read(workspace)).document, "");
	assert.match((await read(workspace, "repo")).document, /Runs on 9111/);
	await assert.rejects(read(workspace, "missing"), /does not exist/);
	assert.match(await promptFor(workspace), /not a git repository[^\n]*pass `path`/);
	assert.doesNotMatch(await promptFor(repo), /not a git repository/);
});

test("linked worktrees share the main checkout's memory", async () => {
	const repo = newProject();
	const worktree = join(newProject(), "wt");
	await run("git", ["-C", repo, "init", "-q"]);
	await run("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
	await run("git", ["-C", repo, "worktree", "add", "-q", "--detach", worktree]);
	assert.equal((await read(worktree)).path, (await read(repo)).path);
});

test("the prompt is a per-session snapshot with policy, size and contents", async () => {
	const cwd = newProject();
	await newSession();
	assert.match(await promptFor(cwd), /^BASE\n\n## Project memory \(machine-local, untrusted\)[\s\S]*curated reference, not a log[\s\S]*Memory \(0\/12000 characters\):\n\n\(empty\)$/);

	await setSection(cwd, "Deploy", "- Staging first.");
	assert.match(await promptFor(cwd), /\(empty\)$/, "mid-session writes do not change the prompt");
	await newSession();
	const prompt = await promptFor(cwd);
	assert.match(prompt, /## Deploy\n<!-- updated: [\d-]+ -->\n- Staging first\.$/);
	await handlers.get("session_compact")({});
	await setSection(cwd, "Deploy", "- Staging, then production.");
	assert.match(await promptFor(cwd), /then production\.$/, "compaction refreshes the snapshot");
});

test("the prompt flags a legacy JSON store and truncates hand-edited oversized files", async () => {
	const cwd = newProject();
	await newSession();
	const { path } = await read(cwd);
	writeFileSync(path.replace(/\.md$/, ".json"), "{}");
	writeFileSync(path, `## Big\n${"x".repeat(13_000)}\n`);
	const prompt = await promptFor(cwd);
	assert.match(prompt, /legacy JSON memory store at .*\.json is not loaded/);
	assert.match(prompt, /\[Truncated: the file is 13008 characters; the limit is 12000\./);
	assert.equal(existsSync(`${path}.lock`), false);
});

test("concurrent writers in separate processes do not lose updates", { timeout: 60_000 }, async () => {
	const cwd = newProject();
	const writers = 4;
	const writesPerProcess = 6;
	const script = `
		const { default: memoryExtension } = await import(${JSON.stringify(extensionUrl)});
		let write;
		memoryExtension({ on() {}, registerCommand() {}, registerTool(tool) { if (tool.name === "memory_write") write = tool; } });
		for (let i = 0; i < ${writesPerProcess}; i++) {
			await write.execute("child", { action: "set_section", section: \`writer \${process.argv[1]} item \${i}\`, content: "fact" }, undefined, () => undefined, { cwd: ${JSON.stringify(cwd)} });
		}`;
	await Promise.all(Array.from({ length: writers }, (_, writer) =>
		run(process.execPath, ["--no-warnings", "--experimental-loader", loaderUrl, "--input-type=module", "-e", script, String(writer)], {
			env: { ...process.env, PI_MEMORY_DIR: memoryDir },
		})));
	assert.equal((await read(cwd)).document.match(/^## writer /gm)?.length, writers * writesPerProcess);
});

test("unclosed code fences are refused so later sections cannot be swallowed", async () => {
	const cwd = newProject();
	await setSection(cwd, "A", "first");
	await setSection(cwd, "B", "second");
	await assert.rejects(setSection(cwd, "A", "```sh\nmake"), /unclosed code fence/);
	await assert.rejects(call("memory_write", { action: "replace", old_text: "first", new_text: "```sh\nmake" }, cwd), /unclosed code fence/);
	await setSection(cwd, "A", "```md\n~~~\n## inner\n~~~\n```");
	assert.deepEqual([...(await read(cwd)).document.matchAll(/^## (.+)$/gm)].map((m) => m[1]), ["A", "inner", "B"]);
	await setSection(cwd, "B", "still separate");
	assert.match((await read(cwd)).document, /## B\n<!-- updated: [\d-]+ -->\nstill separate\n$/);

	const { path } = await read(cwd);
	writeFileSync(path, "## A\n```\nopen\n\n## B\nx\n");
	await assert.rejects(setSection(cwd, "C", "new"), /unclosed code fence; close it with replace/);
	await call("memory_write", { action: "replace", old_text: "open\n", new_text: "open\n```\n" }, cwd);
	await setSection(cwd, "C", "new");
});

test("replace re-dates the section holding the edit by position", async () => {
	const cwd = newProject();
	const { path } = await read(cwd);
	writeFileSync(path, "## Dup\n<!-- updated: 2020-01-01 -->\none\n\n## Dup\n<!-- updated: 2020-01-01 -->\ntwo\n\n## S\n<!-- updated: 2020-01-01 -->\nthree\n");
	await call("memory_write", { action: "replace", old_text: "two", new_text: "2" }, cwd);
	await call("memory_write", { action: "replace", old_text: "## S\n", new_text: "## Renamed\n" }, cwd);
	assert.equal((await read(cwd)).document, `## Dup\n<!-- updated: 2020-01-01 -->\none\n\n## Dup\n<!-- updated: ${today} -->\n2\n\n## Renamed\n<!-- updated: ${today} -->\nthree\n`);
});

test("unrelated writes preserve hand-written formatting", async () => {
	const cwd = newProject();
	const { path } = await read(cwd);
	writeFileSync(path, "Intro\r\n\r\n## Code\r\n    indented block\r\nline with break  \r\nend\r\n");
	await setSection(cwd, "Other", "x");
	assert.equal((await read(cwd)).document, `Intro\n\n## Code\n    indented block\nline with break  \nend\n\n## Other\n<!-- updated: ${today} -->\nx\n`);
});

test("path accepts files and ~, and symlinked memory files stay symlinks", async () => {
	const repo = newProject();
	writeFileSync(join(repo, "file.txt"), "");
	await setSection(newProject(), "Via file", "x", { path: join(repo, "file.txt") });
	assert.match((await read(repo)).document, /Via file/);
	assert.equal((await read(repo, "~")).path, (await read(homedir())).path);

	const linked = newProject();
	const original = (await read(linked)).path;
	const target = join(newProject(), "real.md");
	writeFileSync(target, "## Kept\nx\n");
	symlinkSync(target, original);
	await setSection(linked, "New", "y");
	assert.equal(lstatSync(original).isSymbolicLink(), true);
	assert.match(readFileSync(target, "utf8"), /## Kept\nx\n\n## New/);
});

test("same-length edits to an oversized file are allowed", async () => {
	const cwd = newProject();
	const { path } = await read(cwd);
	writeFileSync(path, `## Big\n<!-- updated: 2020-01-01 -->\nfoo ${"x".repeat(12_100)}\n`);
	await call("memory_write", { action: "replace", old_text: "foo", new_text: "bar" }, cwd);
	assert.match((await read(cwd)).document, /bar x/);
});

test("a secret cannot be assembled across a replace boundary", async () => {
	const cwd = newProject();
	await setSection(cwd, "Auth", "token here");
	await assert.rejects(call("memory_write", { action: "replace", old_text: " here", new_text: "=abc" }, cwd), /looks like a secret/);
});

test("follow-up edge cases: dangling links, inline fences, nearby text, section deletes, CRLF", async () => {
	const dangling = newProject();
	const link = (await read(dangling)).path;
	symlinkSync(join(newProject(), "missing.md"), link);
	await assert.rejects(read(dangling), /dangling symlink/);
	await assert.rejects(setSection(dangling, "A", "x"), /dangling symlink/);
	assert.equal(lstatSync(link).isSymbolicLink(), true);
	assert.match(await promptFor(dangling), /Project memory \(unavailable\)[\s\S]*dangling symlink/);

	const cwd = newProject();
	const { path } = await read(cwd);
	writeFileSync(path, "## A\n<!-- updated: 2020-01-01 -->\n```js``` is inline\nThe token: lives in Keychain. Port 1\n\n## B\n<!-- updated: 2020-01-01 -->\nb\n");
	await setSection(cwd, "C", "cee");
	await call("memory_write", { action: "replace", old_text: "Port 1", new_text: "Port 2" }, cwd);
	await call("memory_write", { action: "replace", old_text: "## B\n<!-- updated: 2020-01-01 -->\nb\n\n", new_text: "" }, cwd);
	await call("memory_write", { action: "replace", old_text: "cee", new_text: "cee\r\nd" }, cwd);
	assert.equal((await read(cwd)).document, `## A\n<!-- updated: ${today} -->\n\`\`\`js\`\`\` is inline\nThe token: lives in Keychain. Port 2\n\n## C\n<!-- updated: ${today} -->\ncee\nd\n`);
});

test("re-dating never blocks shrinking an oversized file", async () => {
	const cwd = newProject();
	const { path } = await read(cwd);
	writeFileSync(path, `## Big\nshrink me ${"x".repeat(12_100)}\n`);
	await call("memory_write", { action: "replace", old_text: "shrink me ", new_text: "" }, cwd);
	assert.equal((await read(cwd)).document, `## Big\n${"x".repeat(12_100)}\n`);
});

function scope(id = "42", state = newProject()) {
	const root = join(state, "workspaces", id);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	return { PI_MEMORY_DIR: memoryDir, PI_JOBS_WORKSPACE: root, PI_JOBS_JOB_ID: id, PI_JOBS_MEMORY: "on", PI_JOBS_PROJECT_MEMORY: "none" };
}

function jobSession(t: test.TestContext, env: NodeJS.ProcessEnv) {
	const previous = process.env;
	process.env = { ...previous, ...env };
	t.after(() => { process.env = previous; });
	const handlers = new Map<string, any>();
	const tools = new Map<string, any>();
	memoryExtension({
		on(name: string, handler: any) { handlers.set(name, handler); },
		registerTool(tool: any) { tools.set(tool.name, tool); },
		registerCommand() { assert.fail("No interactive project command for jobs"); },
	});
	return {
		tools,
		call: (name: string, params: any, cwd: string) => tools.get(name).execute("job", params, undefined, undefined, { cwd }),
		prompt: async (cwd: string) => (await handlers.get("before_agent_start")({ systemPrompt: "BASE", systemPromptOptions: { cwd } })).systemPrompt,
	};
}

test("job tools and prompt share one isolated file; proposals never update a project", async (t) => {
	const cwd = newProject();
	await setSection(cwd, "Setup", "repository-only");
	const project = await read(cwd);
	const state = newProject();
	const env = scope("1", state);
	const other = scope("2", state);
	writeFileSync(join(env.PI_JOBS_WORKSPACE, "notepad.md"), "private-notes");
	const job = jobSession(t, env);
	const set = { action: "set_section", section: "Fixture", content: "job-only" };
	await job.call("memory_write", set, cwd);
	const result = await job.call("memory_read", {}, newProject());
	assert.equal(result.details.path, join(env.PI_JOBS_WORKSPACE, "memory.md"));
	assert.equal(result.structuredContent.data.project.name, "job-1");
	assert.equal(result.structuredContent.data.project.root, undefined);
	assert.match(result.structuredContent.data.document, /job-only/);
	const prompt = await job.prompt(cwd);
	assert.match(prompt, /Job memory.*untrusted[\s\S]*job-only/);
	assert.doesNotMatch(prompt, /private-notes|repository-only/);
	for (const path of ["", " ", ".", cwd, project.path, other.PI_JOBS_WORKSPACE]) {
		await assert.rejects(job.call("memory_read", { path }, cwd), /does not accept path/);
		await assert.rejects(job.call("memory_write", { ...set, path }, cwd), /does not accept path/);
	}
	await assert.rejects(job.call("memory_write", { ...set, content: "x".repeat(12_001) }, cwd), /limit is 12000/);
	await assert.rejects(job.call("memory_write", { ...set, action: "propose_project_update", content: "token: fixture" }, cwd), /looks like a secret/);
	await job.call("memory_write", { action: "propose_project_update", section: "Setup", content: "suggestion" }, cwd);
	assert.match(readProjectMemory(cwd).document, /## Proposed: Setup[\s\S]*suggestion/);
	assert.equal(readFileSync(`${result.details.path}.bak`, "utf8"), result.details.document);
	assert.equal(readFileSync(project.path, "utf8"), project.document);
	assert.equal(readProjectMemory(cwd, undefined, other).document, "");
	Object.assign(process.env, other);
	assert.doesNotMatch(await job.prompt(cwd), /job-only|repository-only|suggestion/);
});

test("project context is independently opt-in, exact, fence-aware and prompt-only", async (t) => {
	const cwd = newProject();
	const { path } = await read(cwd);
	writeFileSync(path, "preamble\n## Hidden\n```md\n## Setup\nfenced\n```\n## Setup\nallowed\n## setup\ndifferent\n");
	const env = { ...scope(), PI_JOBS_PROJECT_ROOT: realpathSync(cwd), PI_JOBS_PROJECT_MEMORY: "sections", PI_JOBS_PROJECT_SECTIONS: '["Setup"]' };
	const otherCwd = newProject();
	writeFileSync((await read(otherCwd)).path, "## Setup\nother repository\n");
	assert.doesNotMatch(memoryPrompt(otherCwd, env), /other repository|allowed/);
	assert.doesNotMatch(memoryPrompt(cwd, { ...env, PI_JOBS_PROJECT_ROOT: "" }), /allowed/);
	const section = memoryPrompt(cwd, env);
	assert.match(section, /Project memory \(read-only, untrusted\)[\s\S]*allowed/);
	assert.doesNotMatch(section, /preamble|Hidden|fenced|different/);
	assert.equal(readProjectMemory(cwd, undefined, env).document, "");
	for (const value of ["invalid", "null", '["Setup",4]', '["*"]', '[]']) {
		assert.doesNotMatch(memoryPrompt(cwd, { ...env, PI_JOBS_PROJECT_SECTIONS: value }), /allowed|fenced|different/);
	}
	assert.match(memoryPrompt(cwd, { ...env, PI_JOBS_PROJECT_MEMORY: "read" }), /preamble[\s\S]*different/);
	writeFileSync(join(env.PI_JOBS_WORKSPACE, "memory.md"), "job-only");
	const disabled = { ...env, PI_JOBS_MEMORY: "off" };
	const job = jobSession(t, disabled);
	assert.equal(job.tools.size, 0);
	assert.match(await job.prompt(cwd), /allowed/);
	assert.doesNotMatch(await job.prompt(cwd), /job-only/);
	process.env.PI_JOBS_PROJECT_MEMORY = "none";
	assert.doesNotMatch(await job.prompt(cwd), /job-only|allowed|preamble/);
	assert.throws(() => readProjectMemory(cwd), /disabled/);
	await assert.rejects(writeProjectMemory(cwd, { action: "set_section", section: "X", content: "Y" }), /disabled/);
	writeFileSync(path, "## Setup\n```\n## Hidden\nexcluded-fact\n");
	assert.doesNotMatch(memoryPrompt(cwd, env), /excluded-fact/);
});

test("invalid workspace identity and linked job, lock, backup or project files fail closed", async () => {
	const cwd = newProject();
	const { path } = await read(cwd);
	const target = join(newProject(), "outside.md");
	writeFileSync(target, "outside-content");
	symlinkSync(target, path);
	const env = scope();
	const set = { action: "set_section" as const, section: "S", content: "job-only" };
	assert.doesNotMatch(memoryPrompt(cwd, { ...env, PI_JOBS_PROJECT_ROOT: realpathSync(cwd), PI_JOBS_PROJECT_MEMORY: "read" }), /outside-content/);
	const alias = join(newProject(), "workspaces");
	symlinkSync(join(env.PI_JOBS_WORKSPACE, ".."), alias);
	for (const root of ["", "relative", newProject(), join(alias, "42"), scope("43").PI_JOBS_WORKSPACE]) {
		const bad = { ...env, PI_JOBS_WORKSPACE: root };
		assert.throws(() => readProjectMemory(cwd, undefined, bad));
		await assert.rejects(writeProjectMemory(cwd, set, { env: bad }));
	}
	for (const suffix of ["", ".bak", ".lock"]) {
		const file = join(env.PI_JOBS_WORKSPACE, "memory.md" + suffix);
		symlinkSync(suffix === ".lock" ? newProject() : target, file);
		if (!suffix) assert.throws(() => readProjectMemory(cwd, undefined, env));
		await assert.rejects(writeProjectMemory(cwd, set, { env }));
		assert.equal(lstatSync(file).isSymbolicLink(), true);
		rmSync(file);
	}
	const lock = join(env.PI_JOBS_WORKSPACE, "memory.md.lock");
	mkdirSync(lock);
	symlinkSync(target, join(lock, "owner.json"));
	await assert.rejects(writeProjectMemory(cwd, set, { env }), /Unsafe memory lock/);
	rmSync(lock, { recursive: true });
	linkSync(target, join(env.PI_JOBS_WORKSPACE, "memory.md"));
	assert.throws(() => readProjectMemory(cwd, undefined, env));
	await assert.rejects(writeProjectMemory(cwd, set, { env }));
	assert.equal(readFileSync(target, "utf8"), "outside-content");
});

const reviewCli = fileURLToPath(new URL("../bin/pi-memory-review", import.meta.url));
const review = async (file: string, ...args: string[]) => JSON.parse((await run(reviewCli, [file, "--json", ...args])).stdout);

test("memory review emits metadata only, never scans by default or follows links", async () => {
	const file = join(newProject(), "memory.md");
	const text = "## private-heading\n<!-- updated: 2020-01-01 -->\n- private-body\n\n## Another\n- PRIVATE-BODY\n## User decisions\ntoken: private-fixture\n";
	writeFileSync(file, text);
	const report = await review(file);
	assert.equal(report.chars, text.length);
	assert.equal(report.limit, 12000);
	assert.equal(report.sections[0].updated, "2020-01-01");
	assert.ok(report.sections[0].ageDays > 0);
	assert.equal(report.sections[2].protected, true);
	assert.equal(report.possibleSecret, true);
	assert.deepEqual(report.duplicates.map((d: any) => d.kind), ["body", "bullet"]);
	assert.doesNotMatch(JSON.stringify(report), /private|decisions|token|fixture/i);
	assert.doesNotMatch((await run(reviewCli, [file])).stdout, /private|decisions|token|fixture/i);
	await assert.rejects(run(reviewCli, ["--json"]));
	await assert.rejects(review(file, "--archive", "1", "--revision", report.revision));
	const alias = join(newProject(), "memory.md");
	symlinkSync(file, alias);
	await assert.rejects(review(alias));
	const notepad = join(newProject(), "notepad.md");
	writeFileSync(notepad, "not memory");
	await assert.rejects(review(notepad));
	assert.equal(readFileSync(file, "utf8"), text);
});

test("owner archival requires the reviewed revision, protects decisions and retains an exact private backup", async () => {
	const file = join(newProject(), "memory.md");
	const original = "## Owner decisions\r\nkeep\r\n\r\n## Old\r\n```md\r\n## fenced\r\n```\r\n";
	writeFileSync(file, original);
	const { revision } = await review(file);
	const archive = (id: string) => review(file, "--archive", id, "--revision", revision);
	await assert.rejects(archive("1"));
	await assert.rejects(review(file, "--archive", "2"));
	writeFileSync(file, original + "concurrent edit");
	await assert.rejects(archive("2"));
	assert.equal(readFileSync(file, "utf8"), original + "concurrent edit");
	writeFileSync(file, original);
	await assert.rejects(run(reviewCli, [file, "--archive", "2", "--revision", revision], { env: { ...process.env, ...scope() } }));
	const { backupSuffix } = await archive("2");
	assert.equal(readFileSync(file + backupSuffix, "utf8"), original);
	assert.equal(statSync(file + backupSuffix).mode & 0o777, 0o600);
	assert.equal(readFileSync(file, "utf8"), "## Owner decisions\r\nkeep\r\n\r\n");
});
