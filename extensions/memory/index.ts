import { StringEnum } from "../_shared/string-enum.ts";
import { Type } from "typebox";
import { defineTool, type ExtensionAPI, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import {
	MAX_MEMORY_CHARS,
	describeMemory,
	detectProject,
	formatMemoryPromptSection,
	getProjectMemoryDir,
	readMemoryDocument,
	readProjectMemory,
	writeProjectMemory,
} from "../_shared/project-memory.ts";
import { structuredTool } from "../_shared/structured-result.ts";

const memoryReadSchema = Type.Object({
	project: Type.Object({ id: Type.String(), name: Type.String() }, { additionalProperties: false }),
	document: Type.String(),
	chars: Type.Number(),
	limit: Type.Number(),
}, { additionalProperties: false });

const memoryRead = defineTool({
	name: "memory_read",
	label: "Memory Read",
	description: "Read the current machine-local memory file for this project, or for the repository containing `path`.",
	promptSnippet: "memory_read to read the current project memory file",
	parameters: Type.Object({
		path: Type.Optional(Type.String({ description: "A directory or file inside the repository whose memory to read; defaults to the current project" })),
	}),
	async execute(_id, params, _signal, _onUpdate, ctx) {
		const result = readProjectMemory(ctx.cwd, params.path);
		return {
			content: [{ type: "text" as const, text: result.text }],
			details: result.details,
		};
	},
});

const memoryWrite = defineTool({
	name: "memory_write",
	label: "Memory Write",
	description: `Edit the machine-local project memory file (Markdown, ${MAX_MEMORY_CHARS} characters max). set_section creates or replaces a "## " section (empty content removes it); replace swaps one exact, unique piece of text.`,
	promptSnippet: "memory_write to keep the curated project memory accurate",
	promptGuidelines: [
		"Follow the policy in the Project memory section when using memory_write: curated, durable, not derivable from the repo, never secrets.",
	],
	parameters: Type.Object({
		action: StringEnum(["set_section", "replace"] as const),
		path: Type.Optional(Type.String({ description: "A directory or file inside the repository the fact is about; defaults to the current project" })),
		section: Type.Optional(Type.String({ description: "set_section: section title, without the leading ##" })),
		content: Type.Optional(Type.String({ description: "set_section: Markdown body for the section; empty removes the section" })),
		old_text: Type.Optional(Type.String({ description: "replace: exact text that occurs once in the memory" })),
		new_text: Type.Optional(Type.String({ description: "replace: replacement text; empty deletes old_text" })),
	}),
	async execute(_id, params, signal, _onUpdate, ctx) {
		const result = await writeProjectMemory(ctx.cwd, params, {
			signal,
			wrapMutation: withFileMutationQueue,
		});
		return {
			content: [{ type: "text" as const, text: result.text }],
			details: result.details,
		};
	},
});

export default function memoryExtension(pi: ExtensionAPI) {
	// One snapshot per session keeps the system prompt, and so the prompt
	// cache, stable when memory changes mid-session; compaction refreshes it.
	let snapshot: { cwd: string; section: string } | undefined;
	pi.on("session_start", async () => {
		snapshot = undefined;
	});
	pi.on("session_compact", async () => {
		snapshot = undefined;
	});

	pi.on("before_agent_start", async (event) => {
		const { cwd } = event.systemPromptOptions;
		if (snapshot?.cwd !== cwd) {
			try {
				const location = detectProject(cwd);
				snapshot = { cwd, section: formatMemoryPromptSection(location, readMemoryDocument(location)) };
			} catch (error) {
				// Not cached: a transient failure should not persist for the whole session.
				const section = `## Project memory (unavailable)\n\n${error instanceof Error ? error.message : String(error)}\nmemory_read and memory_write will fail until this is resolved; tell the user instead of recreating memory.`;
				return { systemPrompt: `${event.systemPrompt}\n\n${section}` };
			}
		}
		return { systemPrompt: `${event.systemPrompt}\n\n${snapshot.section}` };
	});

	pi.registerTool(structuredTool(memoryRead, memoryReadSchema, (result) => ({
		data: { project: result.details.project, document: result.details.document, chars: result.details.chars, limit: result.details.limit },
	})));
	pi.registerTool(memoryWrite);

	pi.registerCommand("memory", {
		description: "Show the machine-local project memory. Args: path, help.",
		handler: async (args, ctx) => {
			const mode = args.trim().toLowerCase();
			const location = detectProject(ctx.cwd);
			let content: string;
			if (mode === "path") content = location.path;
			else if (mode === "help") content = `Usage: /memory [path]. Project memory is one Markdown file per repository under ${getProjectMemoryDir()}, edited with memory_write or by hand.`;
			else {
				try {
					content = describeMemory(location, readMemoryDocument(location));
				} catch (error) {
					content = error instanceof Error ? error.message : String(error);
				}
			}
			pi.sendMessage({ customType: "memory", content, display: true });
		},
	});
}
