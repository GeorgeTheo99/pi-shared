#!/usr/bin/env node
// Zero-dependency stdio JSON-RPC MCP server spawned per session by `agy acp`.
// Exposes Pi project memory (`memory_read`, `memory_write`) and one-shot
// consultation of other Pi models (`ask_pi_model`) with recursion prevention.
// index.ts prefers `tools/pi-shared-mcp/server.mjs --profile=session` and uses
// this standalone server only when that is absent.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { ANTIGRAVITY_NO_NEST_ENV } from "../_shared/antigravity.ts";
import { MAX_MEMORY_CHARS, readProjectMemory, writeProjectMemory } from "../_shared/project-memory.ts";

const DEFAULT_ASK_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_CHARS = 100_000;
const MAX_STDERR_CHARS = 16_000;
const VALID_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const ANTIGRAVITY_MODEL_RE = /^antigravity(?:[:/]|$)/i;
const ANTHROPIC_CLAUDE_RE = /^anthropic\/(claude-.+)$/i;
const CLAUDE_BRIDGE_RE = /^claude-bridge\//i;
// Launcher shortcuts that are not launcher.json routes: `pi claude` and `pi fable|opus|sonnet|haiku`
// (newest claude-bridge model of that family). The launcher resolves or rejects them itself.
const CLAUDE_SHORTCUTS = new Set(["claude", "fable", "opus", "sonnet", "haiku"]);

const TOOLS = [
	{
		name: "memory_read",
		description: "Read the current machine-local Pi project memory file for this project, or for the repository containing `path`.",
		inputSchema: {
			type: "object",
			properties: {
				path: {
					type: "string",
					description: "A directory or file inside the repository whose memory to read; defaults to the current project.",
				},
			},
			additionalProperties: false,
		},
		annotations: { readOnlyHint: true },
	},
	{
		name: "memory_write",
		description: `Edit the machine-local Pi project memory file (Markdown, ${MAX_MEMORY_CHARS} characters max). set_section creates or replaces a "## " section (empty content removes it); replace swaps one exact, unique piece of text.`,
		inputSchema: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["set_section", "replace"] },
				path: {
					type: "string",
					description: "A directory or file inside the repository the fact is about; defaults to the current project.",
				},
				section: { type: "string", description: "set_section: section title, without the leading ##." },
				content: { type: "string", description: "set_section: Markdown body for the section; empty removes the section." },
				old_text: { type: "string", description: "replace: exact text that occurs once in the memory." },
				new_text: { type: "string", description: "replace: replacement text; empty deletes old_text." },
			},
			required: ["action"],
			additionalProperties: false,
		},
	},
	{
		name: "ask_pi_model",
		description: "Run a one-shot prompt against another Pi model or launcher alias (such as `openai`, `qwen`, `fable`, `claude-bridge/claude-opus-5-5`, or `openai/gpt-5.4`) via headless Pi with no tools or session history. Antigravity models are rejected to prevent recursion.",
		inputSchema: {
			type: "object",
			properties: {
				model: {
					type: "string",
					description: "Model ID containing `/` (passed to `--model`) or a Pi launcher alias without `/` (for example `openai`, `qwen`, or `fable`/`opus`/`sonnet`/`haiku` for the newest claude-bridge model of that family). Antigravity models are blocked.",
				},
				prompt: {
					type: "string",
					description: "The prompt text to send to the model.",
				},
				thinking: {
					type: "string",
					enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
					description: "Optional thinking level passed to `--thinking`.",
				},
			},
			required: ["model", "prompt"],
			additionalProperties: false,
		},
		annotations: { readOnlyHint: true },
	},
];

function send(message) {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function toolText(text, isError = false) {
	return isError
		? { content: [{ type: "text", text }], isError: true }
		: { content: [{ type: "text", text }] };
}

function baseCwd() {
	return process.env.PI_ANTIGRAVITY_CWD?.trim() || process.env.PI_SHARED_MCP_CWD?.trim() || process.cwd();
}

function askTimeoutMs() {
	const raw = Number(process.env.PI_ANTIGRAVITY_ASK_TIMEOUT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_ASK_TIMEOUT_MS;
}

function validateAskPiModelArgs(args) {
	const model = typeof args?.model === "string" ? args.model.trim() : "";
	if (!model) throw new Error("ask_pi_model requires a non-empty `model` string.");
	if (model.startsWith("-") || /\s/.test(model)) {
		throw new Error(`Invalid model identifier for ask_pi_model: ${JSON.stringify(model)}`);
	}
	if (ANTIGRAVITY_MODEL_RE.test(model)) {
		throw new Error(`Refusing to invoke Antigravity model ${JSON.stringify(model)} from ask_pi_model to prevent recursive nesting.`);
	}

	const prompt = typeof args?.prompt === "string" ? args.prompt : "";
	if (!prompt.trim()) throw new Error("ask_pi_model requires a non-empty `prompt` string.");

	let thinking;
	if (args?.thinking !== undefined && args?.thinking !== null && args?.thinking !== "") {
		if (typeof args.thinking !== "string" || !VALID_THINKING.has(args.thinking.trim())) {
			throw new Error(`Invalid thinking level: ${JSON.stringify(args.thinking)}. Expected one of: ${[...VALID_THINKING].join(", ")}.`);
		}
		thinking = args.thinking.trim();
	}

	return { model, prompt, thinking };
}

function expandHome(value) {
	return value.replace(/^~(?=$|\/)/, os.homedir());
}

function loadsClaudeBridge(agentDir) {
	try {
		const settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
		return Array.isArray(settings?.packages) && settings.packages.some((entry) => {
			const source = typeof entry === "string" ? entry : entry?.source;
			return typeof source === "string" && source.includes("pi-claude-bridge");
		});
	} catch {
		return false;
	}
}

function findClaudeBridgeAgentDir(env = process.env) {
	const candidates = [];
	const current = env.PI_CODING_AGENT_DIR?.trim();
	if (current) candidates.push(expandHome(current));
	const defaultDir = path.join(os.homedir(), ".pi", "agent");
	if (!candidates.includes(defaultDir)) candidates.push(defaultDir);
	return candidates.find((dir) => loadsClaudeBridge(dir));
}

function readLauncherRoutes(env = process.env) {
	const configPath = expandHome(env.PI_LAUNCHER_CONFIG?.trim() || path.join(os.homedir(), ".pi", "launcher.json"));
	try {
		const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
		if (parsed && typeof parsed === "object" && parsed.routes && typeof parsed.routes === "object" && !Array.isArray(parsed.routes)) {
			return Object.keys(parsed.routes);
		}
	} catch {
		// No readable launcher config: caller falls back to explicit --model.
	}
	return undefined;
}

function resolvePiInvocation({ model, prompt, thinking }, env = process.env) {
	const common = ["-p", "--no-session", "--no-tools", "--no-context-files"];
	const thinkingArgs = thinking ? ["--thinking", thinking] : [];
	const childEnv = {
		...env,
		[ANTIGRAVITY_NO_NEST_ENV]: "1",
	};

	let resolvedModel = model;
	const bridgeDir = findClaudeBridgeAgentDir(env);
	const anthropicMatch = ANTHROPIC_CLAUDE_RE.exec(resolvedModel);
	if (anthropicMatch && bridgeDir) {
		resolvedModel = `claude-bridge/${anthropicMatch[1]}`;
	}

	if (resolvedModel.includes("/")) {
		if (CLAUDE_BRIDGE_RE.test(resolvedModel) && bridgeDir) {
			const current = env.PI_CODING_AGENT_DIR?.trim();
			if (!current || !loadsClaudeBridge(expandHome(current))) {
				childEnv.PI_CODING_AGENT_DIR = bridgeDir;
			}
		}
		return {
			resolvedModel,
			argv: [...common, "--model", resolvedModel, ...thinkingArgs, prompt],
			env: childEnv,
		};
	}

	const shortcut = resolvedModel.toLowerCase();
	if (CLAUDE_SHORTCUTS.has(shortcut)) {
		return {
			resolvedModel: shortcut,
			argv: [shortcut, ...common, ...thinkingArgs, prompt],
			env: childEnv,
		};
	}

	const routes = readLauncherRoutes(env);
	if (routes !== undefined) {
		if (!routes.includes(resolvedModel)) {
			const sample = ["claude", "fable", ...routes.filter((r) => r !== "antigravity")].slice(0, 8).join(", ");
			throw new Error(
				`Unknown Pi alias ${JSON.stringify(resolvedModel)}. Use a configured alias (${sample}) or an explicit provider/model (for example \`claude-bridge/claude-opus-5-5\` or \`openai/gpt-5.4\`).`,
			);
		}
		return {
			resolvedModel,
			argv: [resolvedModel, ...common, ...thinkingArgs, prompt],
			env: childEnv,
		};
	}

	// Without a launcher config, pass --model so stock Pi fails closed instead of
	// treating an unknown alias as literal prompt text.
	return {
		resolvedModel,
		argv: [...common, "--model", resolvedModel, ...thinkingArgs, prompt],
		env: childEnv,
	};
}

function runAskPiModel(args) {
	const validated = validateAskPiModelArgs(args);
	const piBin = process.env.PI_ANTIGRAVITY_PI_BIN?.trim() || "pi";
	const { argv, env: childEnv, resolvedModel } = resolvePiInvocation(validated, process.env);
	const timeoutMs = askTimeoutMs();
	const cwd = baseCwd();

	return new Promise((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		let stdoutTruncated = false;
		let settled = false;
		let timedOut = false;

		const child = spawn(piBin, argv, {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: childEnv,
		});

		const timer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill("SIGTERM");
			} catch {}
			const killTimer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {}
			}, 1_000);
			killTimer.unref();
		}, timeoutMs);
		timer.unref();

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");

		child.stdout.on("data", (chunk) => {
			if (stdout.length < MAX_OUTPUT_CHARS) {
				const remaining = MAX_OUTPUT_CHARS - stdout.length;
				if (chunk.length > remaining) {
					stdout += chunk.slice(0, remaining);
					stdoutTruncated = true;
				} else {
					stdout += chunk;
				}
			} else {
				stdoutTruncated = true;
			}
		});

		child.stderr.on("data", (chunk) => {
			stderr += chunk;
			if (stderr.length > MAX_STDERR_CHARS) {
				stderr = stderr.slice(-MAX_STDERR_CHARS);
			}
		});

		const finish = (error, text) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (error) reject(error);
			else resolve(text);
		};

		child.on("error", (error) => {
			finish(new Error(`Failed to spawn Pi (${piBin}): ${error.message}`));
		});

		child.on("exit", (code, signal) => {
			const cleanOut = stdout.trim();
			const cleanErr = stderr.trim();
			if (timedOut) {
				finish(new Error(`ask_pi_model timed out after ${Math.round(timeoutMs / 1000)}s${cleanErr ? `: ${cleanErr}` : ""}`));
				return;
			}
			if (code !== 0) {
				const reason = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
				const detail = cleanErr || cleanOut;
				finish(new Error(`Pi (${resolvedModel}) failed (${reason})${detail ? `: ${detail}` : ""}`));
				return;
			}
			const output = stdoutTruncated
				? `${cleanOut}\n\n[Output truncated at ${MAX_OUTPUT_CHARS} characters]`
				: cleanOut || "(empty response)";
			finish(null, output);
		});
	});
}

async function handleToolCall(name, args) {
	if (name === "memory_read") {
		const result = readProjectMemory(baseCwd(), typeof args?.path === "string" ? args.path : undefined);
		return toolText(result.text);
	}
	if (name === "memory_write") {
		const result = await writeProjectMemory(baseCwd(), {
			action: args?.action,
			path: typeof args?.path === "string" ? args.path : undefined,
			section: typeof args?.section === "string" ? args.section : undefined,
			content: typeof args?.content === "string" ? args.content : undefined,
			old_text: typeof args?.old_text === "string" ? args.old_text : undefined,
			new_text: typeof args?.new_text === "string" ? args.new_text : undefined,
		});
		return toolText(result.text);
	}
	if (name === "ask_pi_model") {
		const output = await runAskPiModel(args);
		return toolText(output);
	}
	throw new Error(`Unknown tool: ${String(name)}`);
}

async function handleRequest(message) {
	const { id, method, params } = message;
	if (id === undefined || id === null) return; // JSON-RPC notifications require no response.

	if (method === "initialize") {
		send({
			id,
			result: {
				protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2024-11-05",
				capabilities: { tools: {} },
				serverInfo: { name: "pi-session", version: "0.1.0" },
			},
		});
		return;
	}

	if (method === "ping") {
		send({ id, result: {} });
		return;
	}

	if (method === "tools/list") {
		send({ id, result: { tools: TOOLS } });
		return;
	}

	if (method === "tools/call") {
		const toolName = params?.name;
		const toolArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
		try {
			const result = await handleToolCall(toolName, toolArgs);
			send({ id, result });
		} catch (error) {
			const text = error instanceof Error ? error.message : String(error);
			send({ id, result: toolText(text, true) });
		}
		return;
	}

	send({ id, error: { code: -32601, message: `Unsupported method: ${String(method)}` } });
}

createInterface({ input: process.stdin }).on("line", (rawLine) => {
	const line = rawLine.trim();
	if (!line) return;
	let parsed;
	try {
		parsed = JSON.parse(line);
	} catch {
		send({ id: null, error: { code: -32700, message: "Parse error" } });
		return;
	}
	void handleRequest(parsed).catch((error) => {
		if (parsed && parsed.id !== undefined && parsed.id !== null) {
			send({ id: parsed.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
		}
	});
});
