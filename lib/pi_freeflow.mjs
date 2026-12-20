// Zero-dependency Freeflow pairing helper and lazy stdio MCP broker.
//
// Keeps Freeflow's 15-minute ephemeral pairing model compatible with Pi and
// Antigravity startup-connected MCP servers without modifying desktop-engine:
//   - `pi-freeflow mcp` answers `initialize` and `tools/list` even when
//     Freeflow is closed or unpaired, resolving the paired token-file path on
//     each `tools/call` and blocking locally on `wait` up to `timeout` seconds.
//   - `pi-freeflow pair [PATH]` validates a private Freeflow token-file path
//     (from `PATH` or the macOS clipboard, clearing the clipboard afterward)
//     and records ONLY the file path in `<agent-dir>/freeflow-pairing.json`
//     (mode 0600) — never reading or storing the secret token itself.
//   - `pi-freeflow status [--json]` and `pi-freeflow unpair` inspect or clear
//     the saved pairing pointer.

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export const SERVER_NAME = "freeflow";
export const SERVER_VERSION = "0.1.0";
export const SUPPORTED_PROTOCOLS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
export const DEFAULT_PROTOCOL = "2025-11-25";
export const PAIRING_FILENAME = "freeflow-pairing.json";
export const DEFAULT_WAIT_TIMEOUT_SECONDS = 60;
export const MAX_WAIT_TIMEOUT_SECONDS = 600;
const CALL_TIMEOUT_MS = 26_000;
const POLL_INTERVAL_MS = 500;
const MAX_LINE_BYTES = 1_048_576;

const STANDARD_PAIR_FILE_RE =
	/^\/private\/tmp\/freeflow-pair-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/client\.token$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FAILED_STATUSES = new Set([
	"error",
	"failed",
	"denied",
	"declined",
	"interrupted",
	"limited",
	"timed_out",
	"needs_approval",
]);
const ACTIVE_WAIT_STATUSES = new Set(["running", "awaiting_approval"]);

const FIELDS = {
	application: { type: "string", minLength: 1, maxLength: 256 },
	snapshot: { type: "string", format: "uuid" },
	element: { type: "integer", minimum: 0, maximum: 255 },
	text: { type: "string", maxLength: 4096 },
	role: { type: "string", minLength: 1, maxLength: 256 },
	label: { type: "string", minLength: 1, maxLength: 256 },
	timeout: { type: "integer", minimum: 1, maximum: 600 },
	task: { type: "string", minLength: 1 },
	id: { type: "string", minLength: 1 },
};

function acceptField(name, value) {
	switch (name) {
		case "element":
			return Number.isInteger(value) && value >= 0 && value <= 255;
		case "timeout":
			return Number.isInteger(value) && value >= 1 && value <= MAX_WAIT_TIMEOUT_SECONDS;
		case "application":
			return typeof value === "string" && value.trim().length > 0 && Buffer.byteLength(value, "utf8") <= 256;
		case "snapshot":
			return typeof value === "string" && UUID_RE.test(value);
		case "text":
			return typeof value === "string" && Buffer.byteLength(value, "utf8") <= 4096;
		case "role":
		case "label":
			return typeof value === "string" && [...value].length >= 1 && [...value].length <= 256;
		case "task":
		case "id":
			return typeof value === "string" && value.length > 0;
		default:
			return false;
	}
}

function defineTool(name, description, required = [], optional = []) {
	const fields = [...required, ...optional];
	const properties = {};
	for (const field of fields) properties[field] = FIELDS[field];
	return {
		name,
		description,
		required,
		fields,
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties,
			required,
		},
	};
}

export const FREEFLOW_TOOLS = [
	defineTool("permissions", "Check OS grants and active full-desktop pairing mode."),
	defineTool("apps", "List visible applications and windows on the shared desktop."),
	defineTool("inspect", "Read accessibility controls of the frontmost or named desktop application.", [], ["application"]),
	defineTool("verify", "Inspect the frontmost or named application and match an exact role and label.", ["role", "label"], ["application"]),
	defineTool("screenshot", "Capture the shared full desktop (excluding Freeflow and protected credential apps)."),
	defineTool("press", "Invoke AXPress once on an inspected element.", ["snapshot", "element"]),
	defineTool("set_text", "Replace an editable field's text.", ["snapshot", "element", "text"]),
	defineTool("click", "Click a visible pressable element's center.", ["snapshot", "element"]),
	defineTool("type", "Type text into a focused editable field.", ["snapshot", "element", "text"]),
	defineTool("raise", "Ask macOS to raise the inspected window.", ["snapshot"]),
	defineTool("run", "Start a full-desktop task in Freeflow and return its ID.", ["task"], ["timeout", "role", "label", "application"]),
	defineTool("status", "Check a task's status.", ["id"]),
	defineTool("result", "Get a task's result.", ["id"]),
	defineTool("cancel", "Cancel a task.", ["id"]),
	defineTool("steer", "Give a running task further instructions.", ["id", "task"]),
	defineTool(
		"wait",
		"Block until a Freeflow task leaves running/awaiting_approval or timeout seconds elapse (default 60s, max 600s).",
		["id"],
		["timeout"],
	),
];

const TOOL_MAP = new Map();
for (const tool of FREEFLOW_TOOLS) {
	TOOL_MAP.set(tool.name, tool);
	TOOL_MAP.set(`freeflow_${tool.name}`, tool);
}

export function listMcpTools() {
	return FREEFLOW_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

export function resolveTool(rawName) {
	return typeof rawName === "string" ? TOOL_MAP.get(rawName) ?? null : null;
}

export function validateToolArgs(tool, rawArgs) {
	if (rawArgs === undefined || rawArgs === null) rawArgs = {};
	if (typeof rawArgs !== "object" || Array.isArray(rawArgs)) return null;
	for (const req of tool.required) {
		if (!(req in rawArgs)) return null;
	}
	for (const [key, value] of Object.entries(rawArgs)) {
		if (!tool.fields.includes(key) || !acceptField(key, value)) return null;
	}
	return rawArgs;
}

export function isFailedResult(result) {
	if (!result || typeof result !== "object") return true;
	const status = typeof result.status === "string" ? result.status : "";
	return (result.error !== undefined && result.error !== null) || FAILED_STATUSES.has(status);
}

export function resolveStateDir(env = process.env, home = os.homedir()) {
	const dir = (env.PI_FREEFLOW_STATE_DIR || env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent")).trim();
	if (!path.isAbsolute(dir) || /[\x00-\x1f\x7f]/.test(dir)) {
		throw new Error("Freeflow state directory must be an absolute path.");
	}
	return dir;
}

export function pairingStatePath(env = process.env, home = os.homedir()) {
	return path.join(resolveStateDir(env, home), PAIRING_FILENAME);
}

export function normalizeTokenPath(rawPath) {
	if (typeof rawPath !== "string") return "";
	const trimmed = rawPath.trim();
	if (trimmed.startsWith("/tmp/")) return `/private${trimmed}`;
	if (trimmed.startsWith("/var/")) return `/private${trimmed}`;
	return trimmed;
}

/**
 * Validate a Freeflow pairing token-file path using lstat only — never reading
 * the file's secret contents or following symlinks.
 */
export function validateTokenFilePath(rawPath, { env = process.env, uid = process.getuid?.() } = {}) {
	const normalized = normalizeTokenPath(rawPath);
	if (!normalized || !path.isAbsolute(normalized) || /[\x00-\x1f\x7f]/.test(normalized)) {
		throw new Error("Expected an absolute Freeflow pairing file path (/private/tmp/freeflow-pair-<UUID>/client.token).");
	}
	const allowCustomDir = env.PI_FREEFLOW_ALLOW_CUSTOM_TOKEN_DIR === "1";
	if (!allowCustomDir && !STANDARD_PAIR_FILE_RE.test(normalized)) {
		throw new Error("Expected a Freeflow pairing file path matching /private/tmp/freeflow-pair-<UUID>/client.token.");
	}

	let dirStat;
	let fileStat;
	try {
		dirStat = fs.lstatSync(path.dirname(normalized));
		fileStat = fs.lstatSync(normalized);
	} catch (error) {
		if (error && error.code === "ENOENT") {
			const missing = new Error("Freeflow pairing file does not exist (session may have expired or been stopped).");
			missing.code = "ENOENT";
			throw missing;
		}
		throw new Error("Unable to inspect Freeflow pairing file path.");
	}

	if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
		throw new Error("Freeflow pairing parent directory must be a real private directory, not a symlink.");
	}
	if (uid !== undefined && dirStat.uid !== uid) {
		throw new Error("Freeflow pairing directory is not owned by the current user.");
	}
	if ((dirStat.mode & 0o777) !== 0o700) {
		throw new Error("Freeflow pairing directory must have mode 0700.");
	}

	if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
		throw new Error("Freeflow pairing file must be a regular file, not a symlink.");
	}
	if (uid !== undefined && fileStat.uid !== uid) {
		throw new Error("Freeflow pairing file is not owned by the current user.");
	}
	const fileMode = fileStat.mode & 0o777;
	if (fileMode !== 0o600 && fileMode !== 0o400) {
		throw new Error("Freeflow pairing file must have owner-only permissions (0600 or 0400).");
	}
	if (fileStat.nlink !== 1 || fileStat.size < 32 || fileStat.size > 514) {
		throw new Error("Freeflow pairing file failed link-count or size checks.");
	}
	return normalized;
}

function writeAtomicPrivateJson(targetPath, data) {
	const dir = path.dirname(targetPath);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.tmp`);
	const payload = `${JSON.stringify(data, null, 2)}\n`;
	try {
		const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
		try {
			fs.writeFileSync(fd, payload, "utf8");
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		fs.chmodSync(tmpPath, 0o600);
		fs.renameSync(tmpPath, targetPath);
	} finally {
		if (fs.existsSync(tmpPath)) {
			try { fs.unlinkSync(tmpPath); } catch {}
		}
	}
}

export function savePairing(tokenFile, { env = process.env, home = os.homedir(), now = new Date() } = {}) {
	const validated = validateTokenFilePath(tokenFile, { env });
	const stateFile = pairingStatePath(env, home);
	const record = {
		schemaVersion: 1,
		tokenFile: validated,
		pairedAt: now.toISOString(),
	};
	writeAtomicPrivateJson(stateFile, record);
	return { stateFile, ...record };
}

export function clearPairing({ env = process.env, home = os.homedir() } = {}) {
	const stateFile = pairingStatePath(env, home);
	try {
		fs.unlinkSync(stateFile);
		return { removed: true, stateFile };
	} catch (error) {
		if (error && error.code === "ENOENT") return { removed: false, stateFile };
		throw error;
	}
}

export function loadPairing({ env = process.env, home = os.homedir() } = {}) {
	const primary = pairingStatePath(env, home);
	const loaded = loadPairingAt(primary, { env });
	if (loaded.state !== "unpaired" || env.PI_FREEFLOW_STATE_DIR) return loaded;
	const sharedDefault = path.join(home, ".pi", "agent", PAIRING_FILENAME);
	if (path.resolve(sharedDefault) !== path.resolve(primary)) {
		const fallback = loadPairingAt(sharedDefault, { env });
		if (fallback.state !== "unpaired") return fallback;
	}
	return loaded;
}

function loadPairingAt(stateFile, { env = process.env } = {}) {
	let raw;
	try {
		const info = fs.lstatSync(stateFile);
		if (!info.isFile() || info.isSymbolicLink()) {
			return { state: "invalid", stateFile, reason: "Pairing pointer is not a regular file." };
		}
		const uid = process.getuid?.();
		if (uid !== undefined && info.uid !== uid) {
			return { state: "invalid", stateFile, reason: "Pairing pointer is not owned by the current user." };
		}
		if ((info.mode & 0o077) !== 0) {
			return { state: "invalid", stateFile, reason: "Pairing pointer must be owner-only (0600)." };
		}
		raw = fs.readFileSync(stateFile, "utf8");
	} catch (error) {
		if (error && error.code === "ENOENT") return { state: "unpaired", stateFile };
		return { state: "invalid", stateFile, reason: "Unable to read pairing pointer." };
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { state: "invalid", stateFile, reason: "Pairing pointer contains invalid JSON." };
	}
	if (!parsed || typeof parsed !== "object" || typeof parsed.tokenFile !== "string") {
		return { state: "invalid", stateFile, reason: "Pairing pointer is missing tokenFile." };
	}
	try {
		const tokenFile = validateTokenFilePath(parsed.tokenFile, { env });
		return {
			state: "paired",
			stateFile,
			tokenFile,
			pairedAt: typeof parsed.pairedAt === "string" ? parsed.pairedAt : null,
		};
	} catch (error) {
		if (error && error.code === "ENOENT") {
			return {
				state: "expired",
				stateFile,
				tokenFile: parsed.tokenFile,
				pairedAt: typeof parsed.pairedAt === "string" ? parsed.pairedAt : null,
				reason: error.message,
			};
		}
		return { state: "invalid", stateFile, reason: error instanceof Error ? error.message : String(error) };
	}
}

function isSafeExecutable(candidate, uid = process.getuid?.()) {
	try {
		const info = fs.statSync(candidate);
		if (!info.isFile()) return false;
		if ((info.mode & 0o002) !== 0) return false; // Refuse world-writable binaries.
		if (uid !== undefined && info.uid !== uid && info.uid !== 0) return false;
		fs.accessSync(candidate, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export function resolveFreeflowBinary({ env = process.env, home = os.homedir() } = {}) {
	const explicit = (env.PI_FREEFLOW_BIN || env.FREEFLOW_BIN || "").trim();
	if (explicit) {
		if (!path.isAbsolute(explicit) || /[\x00-\x1f\x7f]/.test(explicit)) {
			throw new Error("PI_FREEFLOW_BIN / FREEFLOW_BIN must be an absolute executable path.");
		}
		if (!isSafeExecutable(explicit)) {
			throw new Error(`Configured Freeflow binary is missing or unsafe: ${explicit}`);
		}
		return explicit;
	}
	const candidates = [
		"/Applications/Freeflow.app/Contents/MacOS/freeflow",
		path.join(home, ".local", "bin", "freeflow"),
		"/opt/homebrew/bin/freeflow",
		"/usr/local/bin/freeflow",
	];
	for (const candidate of candidates) {
		if (isSafeExecutable(candidate)) return candidate;
	}
	return null;
}

export function invokeFreeflowCli(binary, tokenFile, method, args = {}, { signal, timeoutMs = CALL_TIMEOUT_MS } = {}) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Freeflow request cancelled."));
			return;
		}
		const payload = JSON.stringify(args);
		const child = spawn(binary, ["--token-file", tokenFile, method, payload], {
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				HOME: os.homedir(),
				PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
				LANG: "en_US.UTF-8",
			},
		});
		const stdoutChunks = [];
		const stderrChunks = [];
		let stdoutBytes = 0;
		let settled = false;

		const finish = (fn, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (signal) signal.removeEventListener("abort", onAbort);
			fn(value);
		};

		const onAbort = () => {
			child.kill("SIGTERM");
			setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 500).unref();
			finish(reject, new Error("Freeflow request cancelled."));
		};
		if (signal) signal.addEventListener("abort", onAbort, { once: true });

		const timer = setTimeout(() => {
			child.kill("SIGTERM");
			setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 500).unref();
			finish(reject, new Error(`Freeflow '${method}' timed out after ${Math.round(timeoutMs / 1000)}s.`));
		}, timeoutMs);
		timer.unref();

		child.stdout.on("data", (chunk) => {
			stdoutBytes += chunk.length;
			if (stdoutBytes > 20 * 1024 * 1024) {
				child.kill("SIGKILL");
				finish(reject, new Error("Freeflow response exceeded size limit."));
				return;
			}
			stdoutChunks.push(chunk);
		});
		child.stderr.on("data", (chunk) => {
			if (stderrChunks.length < 16) stderrChunks.push(chunk);
		});
		child.on("error", (error) => finish(reject, error));
		child.on("close", (code) => {
			const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
			const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
			if (stdout) {
				try {
					const parsed = JSON.parse(stdout);
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
						finish(resolve, { result: parsed, exitCode: code ?? 0 });
						return;
					}
				} catch {
					// Fall through to error handling below.
				}
			}
			const detail = stderr || `Freeflow CLI exited with code ${code ?? "unknown"}.`;
			finish(reject, new Error(detail));
		});
	});
}

function sleepAbortable(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Freeflow wait cancelled."));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error("Freeflow wait cancelled."));
		};
		const timer = setTimeout(() => {
			if (signal) signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		if (signal) signal.addEventListener("abort", onAbort, { once: true });
	});
}

function unpairedResult(pairing, binaryMissing = false) {
	if (binaryMissing) {
		return {
			isError: true,
			content: [{
				type: "text",
				text: JSON.stringify({
					status: "error",
					error: "binary_not_found",
					message:
						"Freeflow CLI executable not found. Install the built `freeflow` binary at ~/.local/bin/freeflow (or set PI_FREEFLOW_BIN).",
				}),
			}],
		};
	}
	const errorCode = pairing.state === "expired" ? "pairing_expired" : "not_paired";
	const detail = pairing.state === "expired"
		? "The previous 15-minute Freeflow pairing session ended or was stopped."
		: pairing.state === "invalid"
			? `Saved Freeflow pairing state is invalid (${pairing.reason}).`
			: "Freeflow is not paired with Pi.";
	return {
		isError: true,
		content: [{
			type: "text",
			text: JSON.stringify({
				status: "error",
				error: errorCode,
				message: `${detail} In Freeflow → Settings → Agent access, choose a mode, click 'Allow client for 15 minutes' → 'Copy pairing file path', then run \`pi-freeflow pair\`.`,
			}),
		}],
	};
}

export async function executeMcpToolCall(rawName, rawArgs, { env = process.env, home = os.homedir(), signal } = {}) {
	const tool = resolveTool(rawName);
	if (!tool) return { rpcError: { code: -32602, message: "Invalid tool call" } };
	const args = validateToolArgs(tool, rawArgs);
	if (!args) return { rpcError: { code: -32602, message: "Invalid tool arguments" } };

	let binary;
	try {
		binary = resolveFreeflowBinary({ env, home });
	} catch (error) {
		return {
			result: {
				isError: true,
				content: [{
					type: "text",
					text: JSON.stringify({ status: "error", error: "invalid_binary", message: error.message }),
				}],
			},
		};
	}
	if (!binary) return { result: unpairedResult({ state: "unpaired" }, true) };

	const pairing = loadPairing({ env, home });
	if (pairing.state !== "paired") {
		if (pairing.state === "expired") {
			try { clearPairing({ env, home }); } catch {}
		}
		return { result: unpairedResult(pairing, false) };
	}

	try {
		if (tool.name === "wait") {
			const timeoutSeconds = args.timeout ?? DEFAULT_WAIT_TIMEOUT_SECONDS;
			const deadline = Date.now() + timeoutSeconds * 1000;
			while (true) {
				const { result } = await invokeFreeflowCli(
					binary,
					pairing.tokenFile,
					"status",
					{ id: args.id },
					{ signal },
				);
				const failed = isFailedResult(result);
				const status = typeof result.status === "string" ? result.status : "";
				if (failed || !ACTIVE_WAIT_STATUSES.has(status) || Date.now() + POLL_INTERVAL_MS >= deadline) {
					return {
						result: {
							isError: failed,
							content: [{ type: "text", text: JSON.stringify(result) }],
						},
					};
				}
				await sleepAbortable(Math.min(POLL_INTERVAL_MS, Math.max(50, deadline - Date.now())), signal);
			}
		}

		const { result } = await invokeFreeflowCli(binary, pairing.tokenFile, tool.name, args, { signal });
		const failed = isFailedResult(result);
		if (!failed && tool.name === "screenshot" && typeof result.data === "string") {
			const mimeType = typeof result.mimeType === "string" ? result.mimeType : "image/jpeg";
			return {
				result: {
					content: [{ type: "image", mimeType, data: result.data }],
				},
			};
		}
		return {
			result: {
				isError: failed,
				content: [{ type: "text", text: JSON.stringify(result) }],
			},
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			result: {
				isError: true,
				content: [{
					type: "text",
					text: JSON.stringify({
						status: "error",
						error: "unavailable",
						message: message || "Freeflow unavailable or pairing failed. Check the host and task status before retrying.",
					}),
				}],
			},
		};
	}
}

export async function serveMcp({
	input = process.stdin,
	output = process.stdout,
	env = process.env,
	home = os.homedir(),
} = {}) {
	let initialized = false;
	const inflight = new Map();
	const pending = new Set();

	const send = (payload) => {
		output.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
	};
	const failure = (id, code, message) => send({ id, error: { code, message } });
	const validId = (id) => typeof id === "string" || (typeof id === "number" && Number.isFinite(id));

	async function handleLine(rawLine) {
		if (Buffer.byteLength(rawLine, "utf8") > MAX_LINE_BYTES) {
			process.exit(65);
		}
		const trimmed = rawLine.trim();
		if (!trimmed) return;
		let request;
		try {
			request = JSON.parse(trimmed);
		} catch {
			failure(null, -32700, "Parse error");
			return;
		}
		if (!request || typeof request !== "object" || Array.isArray(request)) {
			failure(null, -32600, "Invalid request");
			return;
		}
		const { id, method, params: rawParams } = request;
		if (request.jsonrpc !== "2.0" || typeof method !== "string") {
			failure(validId(id) ? id : null, -32600, "Invalid request");
			return;
		}
		if (id === undefined) {
			if (method === "notifications/cancelled" && rawParams && typeof rawParams === "object") {
				inflight.get(rawParams.requestId)?.abort();
			}
			return;
		}
		if (!validId(id)) {
			failure(null, -32600, "Invalid id");
			return;
		}
		const params = rawParams && typeof rawParams === "object" && !Array.isArray(rawParams) ? rawParams : {};

		switch (method) {
			case "initialize": {
				const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
				if (initialized || !requested) {
					failure(id, -32602, "Invalid initialization");
					return;
				}
				initialized = true;
				send({
					id,
					result: {
						protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : DEFAULT_PROTOCOL,
						capabilities: { tools: { listChanged: false } },
						serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
					},
				});
				return;
			}
			case "ping": {
				send({ id, result: {} });
				return;
			}
			case "tools/list": {
				if (!initialized) {
					failure(id, -32601, "Not initialized");
					return;
				}
				send({ id, result: { tools: listMcpTools() } });
				return;
			}
			case "tools/call": {
				if (!initialized) {
					failure(id, -32601, "Not initialized");
					return;
				}
				const controller = new AbortController();
				inflight.set(id, controller);
				try {
					const outcome = await executeMcpToolCall(params.name, params.arguments, {
						env,
						home,
						signal: controller.signal,
					});
					if (outcome.rpcError) {
						failure(id, outcome.rpcError.code, outcome.rpcError.message);
					} else {
						send({ id, result: outcome.result });
					}
				} finally {
					inflight.delete(id);
				}
				return;
			}
			default:
				failure(id, -32601, initialized ? "Method not found" : "Not initialized");
		}
	}

	const rl = createInterface({ input, crlfDelay: Infinity });
	let shuttingDown = false;
	let resolveDone;
	const done = new Promise((resolve) => { resolveDone = resolve; });

	async function shutdown() {
		if (shuttingDown) return;
		shuttingDown = true;
		for (const controller of inflight.values()) controller.abort();
		await Promise.allSettled([...pending]);
		resolveDone();
	}

	rl.on("line", (line) => {
		const task = handleLine(line).catch((error) => {
			process.stderr.write(`pi-freeflow: ${error instanceof Error ? error.message : String(error)}\n`);
		});
		pending.add(task);
		void task.finally(() => pending.delete(task));
	});
	rl.on("close", () => void shutdown());
	process.once("SIGTERM", () => { rl.close(); void shutdown(); });
	process.once("SIGINT", () => { rl.close(); void shutdown(); });
	await done;
}

function readClipboardPath() {
	if (process.platform !== "darwin") {
		throw new Error("Pass the Freeflow pairing file path explicitly: pi-freeflow pair /private/tmp/freeflow-pair-<UUID>/client.token");
	}
	const raw = execFileSync("/usr/bin/pbpaste", [], {
		encoding: "utf8",
		env: { LANG: "en_US.UTF-8", PATH: "/usr/bin:/bin" },
		timeout: 3_000,
		maxBuffer: 64 * 1024,
	}).trim();
	// Never echo raw clipboard contents on mismatch — the clipboard could hold a password or key.
	const normalized = normalizeTokenPath(raw);
	if (!STANDARD_PAIR_FILE_RE.test(normalized)) {
		throw new Error(
			"Clipboard does not contain a Freeflow pairing file path (/private/tmp/freeflow-pair-<UUID>/client.token). " +
			"In Freeflow → Settings → Agent access, click 'Copy pairing file path' first, or pass the path explicitly.",
		);
	}
	return normalized;
}

function clearClipboard() {
	if (process.platform !== "darwin") return;
	try {
		execFileSync("/usr/bin/pbcopy", [], {
			input: "",
			env: { LANG: "en_US.UTF-8", PATH: "/usr/bin:/bin" },
			timeout: 3_000,
		});
	} catch {
		// Best-effort clipboard scrub after reading a pairing path.
	}
}

export const USAGE = `Usage:
  pi-freeflow mcp                 Run the stdio MCP broker for Pi and Antigravity
  pi-freeflow pair [TOKEN_FILE]   Pair using TOKEN_FILE or the macOS clipboard (clears clipboard)
  pi-freeflow status [--json]     Check Freeflow CLI binary and current pairing status
  pi-freeflow unpair              Clear the saved Freeflow pairing pointer
`;

export async function runCli(
	argv = process.argv.slice(2),
	{ env = process.env, home = os.homedir(), stdout = process.stdout, stderr = process.stderr } = {},
) {
	const [cmd, ...rest] = argv;
	if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
		stdout.write(USAGE);
		return 0;
	}
	if (cmd === "mcp") {
		if (rest.length > 0) {
			stderr.write(`Unexpected arguments for 'mcp'.\n${USAGE}`);
			return 64;
		}
		await serveMcp({ env, home });
		return 0;
	}
	if (cmd === "pair") {
		if (rest.length > 1) {
			stderr.write(`Expected at most one pairing file path.\n${USAGE}`);
			return 64;
		}
		let saved;
		try {
			const fromClipboard = rest.length === 0;
			const candidate = fromClipboard ? readClipboardPath() : rest[0];
			saved = savePairing(candidate, { env, home });
			if (fromClipboard) clearClipboard();
		} catch (error) {
			stderr.write(`pi-freeflow: ${error instanceof Error ? error.message : String(error)}\n`);
			return 1;
		}

		let binary;
		try {
			binary = resolveFreeflowBinary({ env, home });
		} catch (error) {
			stderr.write(`Pairing pointer saved, but binary check failed: ${error instanceof Error ? error.message : String(error)}\n`);
			return 1;
		}
		if (!binary) {
			stdout.write(
				"Saved Freeflow pairing pointer (Warning: `freeflow` CLI binary not yet installed at ~/.local/bin/freeflow).\n",
			);
			return 0;
		}
		try {
			const { result } = await invokeFreeflowCli(binary, saved.tokenFile, "permissions", {}, { timeoutMs: 10_000 });
			if (isFailedResult(result)) {
				stderr.write(`Pairing pointer saved, but Freeflow rejected the handshake (${result.error ?? result.status ?? "error"}).\n`);
				return 1;
			}
			const perms = result.permissions && typeof result.permissions === "object" ? result.permissions : {};
			const grants = Object.entries(perms).map(([k, v]) => `${k}=${String(v)}`).join(", ");
			stdout.write(
				`Paired with Freeflow (mode: ${result.mode ?? "unknown"}, scope: ${result.scope ?? "desktop"}, screenshots: ${result.pixels ? "on" : "off"}${grants ? `, ${grants}` : ""}).\n`,
			);
			return 0;
		} catch (error) {
			stderr.write(
				`Pairing pointer saved, but Freeflow handshake failed: ${error instanceof Error ? error.message : String(error)}\n`,
			);
			return 1;
		}
	}
	if (cmd === "unpair") {
		if (rest.length > 0) {
			stderr.write(`Unexpected arguments for 'unpair'.\n${USAGE}`);
			return 64;
		}
		const { removed } = clearPairing({ env, home });
		stdout.write(removed ? "Unpaired Freeflow.\n" : "Freeflow was not paired.\n");
		return 0;
	}
	if (cmd === "status") {
		const asJson = rest.length === 1 && rest[0] === "--json";
		if (rest.length > 0 && !asJson) {
			stderr.write(`Usage: pi-freeflow status [--json]\n`);
			return 64;
		}
		let binary = null;
		let binaryError = null;
		try {
			binary = resolveFreeflowBinary({ env, home });
		} catch (error) {
			binaryError = error instanceof Error ? error.message : String(error);
		}
		const pairing = loadPairing({ env, home });
		let host = null;
		let hostError = null;
		if (binary && pairing.state === "paired") {
			try {
				const { result } = await invokeFreeflowCli(binary, pairing.tokenFile, "permissions", {}, { timeoutMs: 8_000 });
				host = result;
			} catch (error) {
				hostError = error instanceof Error ? error.message : String(error);
			}
		}
		const report = {
			binary,
			binaryPresent: Boolean(binary),
			...(binaryError ? { binaryError } : {}),
			pairingState: pairing.state,
			stateFile: pairing.stateFile,
			...(pairing.pairedAt ? { pairedAt: pairing.pairedAt } : {}),
			...(pairing.reason ? { reason: pairing.reason } : {}),
			...(host ? { host } : {}),
			...(hostError ? { hostError } : {}),
		};
		if (asJson) {
			stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		} else {
			stdout.write(`Binary: ${binary ?? (binaryError ? `invalid (${binaryError})` : "not found (expected ~/.local/bin/freeflow)")}\n`);
			stdout.write(`Pairing: ${pairing.state}${pairing.pairedAt ? ` (paired at ${pairing.pairedAt})` : ""}${pairing.reason ? ` — ${pairing.reason}` : ""}\n`);
			if (host) {
				stdout.write(`Host: mode=${host.mode ?? "unknown"}, scope=${host.scope ?? "desktop"}, screenshots=${host.pixels ? "on" : "off"}, status=${host.status ?? "ok"}\n`);
			} else if (hostError) {
				stdout.write(`Host: unreachable (${hostError})\n`);
			}
		}
		return binary && pairing.state === "paired" && host && !isFailedResult(host) ? 0 : 1;
	}

	stderr.write(`Unknown subcommand: ${cmd}\n${USAGE}`);
	return 64;
}

const isMain = (() => {
	try {
		return Boolean(process.argv[1]) && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;
	} catch {
		return false;
	}
})();

if (isMain) {
	runCli().then(
		(code) => process.exit(code),
		(error) => {
			process.stderr.write(`pi-freeflow: ${error instanceof Error ? error.message : String(error)}\n`);
			process.exit(1);
		},
	);
}
