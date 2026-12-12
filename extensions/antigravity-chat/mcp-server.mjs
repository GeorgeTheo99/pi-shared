#!/usr/bin/env node
// Zero-dependency stdio JSON-RPC MCP server spawned per session by `agy acp`.
// Exposes Pi project memory (`memory_read`, `memory_write`) and one-shot
// consultation of other models (`ask_pi_model`) with recursion prevention.
// index.ts prefers `tools/pi-shared-mcp/server.mjs --profile=session` and uses
// this standalone server only when that is absent.

import { createInterface } from "node:readline";
import { askPiModel, VALID_THINKING } from "../_shared/ask-pi-model.ts";
import { MAX_MEMORY_CHARS, readProjectMemory, writeProjectMemory } from "../_shared/project-memory.ts";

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
		description: "One-shot consultation of another model (`openai`, `astra`, `fable`, `carbon`, `antigravity/<slug>`). Gemini models in `agy` default to read-only headless `agy`; set `viaApi: true` only when asked for API.",
		inputSchema: {
			type: "object",
			properties: {
				model: {
					type: "string",
					description: "provider/model, Antigravity model (`antigravity/<slug>` or Gemini short name like `carbon`), Pi launcher alias, or subscription family/version shortcut (e.g. claude, fable, fable52, astra, astra62, sol).",
				},
				prompt: {
					type: "string",
					description: "The prompt text to send to the model.",
				},
				thinking: {
					type: "string",
					enum: [...VALID_THINKING],
					description: "Optional thinking level passed to `--thinking` (or `--effort` for Antigravity).",
				},
				viaApi: {
					type: "boolean",
					description: "Set true ONLY when the user explicitly asks to use the API/gateway route for a Gemini model, including when `agy` discovery fails.",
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
		const output = await askPiModel(args, { cwd: baseCwd(), env: process.env });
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
