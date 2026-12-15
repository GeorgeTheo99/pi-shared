import { StringEnum } from "../_shared/string-enum.ts";
import { Type } from "typebox";
import { defineTool, type ExtensionAPI, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import {
	MAX_MEMORY_CHARS,
	describeMemory,
	detectProject,
	memoryPrompt,
	memoryRestoreChoices,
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

const editFields = {
	section: Type.Optional(Type.String({ description: "set_section: section title, without the leading ##" })),
	content: Type.Optional(Type.String({ description: "set_section: Markdown body for the section; empty removes the section" })),
	old_text: Type.Optional(Type.String({ description: "replace: exact text that occurs once in the memory" })),
	new_text: Type.Optional(Type.String({ description: "replace: replacement text; empty deletes old_text" })),
};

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
		...editFields,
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

const jobWrite = defineTool({
	...memoryWrite,
	description: `Edit only this job's Markdown memory (${MAX_MEMORY_CHARS} characters max). set_section creates/replaces a section, empty removes it. replace swaps unique text. propose_project_update saves a section and content in job memory for owner review, never in project memory. No path allowed.`,
	promptSnippet: "memory_write to maintain this job's memory only",
	promptGuidelines: ["Use memory_write only for durable job facts or project update proposals; never store secrets."],
	parameters: Type.Object({
		...editFields,
		action: StringEnum(["set_section", "replace", "propose_project_update"] as const),
		path: Type.Optional(Type.String({ description: "Forbidden in jobs; omit this field" })),
	}),
	async execute(id, params, signal, update, ctx) {
		const { action } = params;
		if (action !== "propose_project_update") return memoryWrite.execute(id, { ...params, action }, signal, update, ctx);
		if (!params.section?.trim() || !params.content?.trim()) throw new Error("A proposal requires section and content");
		return memoryWrite.execute(id, { ...params, action: "set_section", section: `Proposed: ${params.section}` }, signal, update, ctx);
	},
});

export default function memoryExtension(pi: ExtensionAPI) {
	const job = process.env.PI_JOBS_WORKSPACE !== undefined;
	// One snapshot per session keeps the system prompt, and so the prompt
	// cache, stable when memory changes mid-session; compaction refreshes it.
	let snapshot: { key: string; section: string } | undefined;
	pi.on("session_start", async () => {
		snapshot = undefined;
	});
	pi.on("session_compact", async () => {
		snapshot = undefined;
	});

	pi.on("before_agent_start", async (event) => {
		const { cwd } = event.systemPromptOptions;
		const env = process.env;
		const key = JSON.stringify([cwd, env.PI_JOBS_WORKSPACE, env.PI_JOBS_JOB_ID, env.PI_JOBS_MEMORY, env.PI_JOBS_PROJECT_ROOT, env.PI_JOBS_PROJECT_MEMORY, env.PI_JOBS_PROJECT_SECTIONS]);
		if (snapshot?.key !== key) {
			try {
				snapshot = { key, section: memoryPrompt(cwd) };
			} catch (error) {
				// Not cached: a transient failure should not persist for the whole session.
				if (job) return { systemPrompt: `${event.systemPrompt}\n\n## Job memory unavailable\n\nDo not access job or project memory directly.` };
				const section = `## Project memory (unavailable)\n\n${error instanceof Error ? error.message : String(error)}\nmemory_read and memory_write will fail until this is resolved; tell the user instead of recreating memory.`;
				return { systemPrompt: `${event.systemPrompt}\n\n${section}` };
			}
		}
		return { systemPrompt: `${event.systemPrompt}\n\n${snapshot.section}` };
	});

	if (job && process.env.PI_JOBS_MEMORY !== "on") return;
	const read = job ? {
		...memoryRead,
		description: "Read this job's memory only. No path allowed.",
		promptSnippet: "memory_read to read this job's memory",
		parameters: Type.Object({ path: Type.Optional(Type.String({ description: "Forbidden in jobs; omit this field" })) }),
	} : memoryRead;
	pi.registerTool(structuredTool(read, memoryReadSchema, (result) => ({
		data: { project: result.details.project, document: result.details.document, chars: result.details.chars, limit: result.details.limit },
	})));
	if (job) {
		pi.registerTool(jobWrite);
		return;
	}
	pi.registerTool(memoryWrite);

	pi.registerCommand("memory", {
		description: "Show the machine-local project memory. Args: path, restore, help.",
		handler: async (args, ctx) => {
			const mode = args.trim().toLowerCase();
			if (mode === "restore") {
				if (ctx.mode !== "tui") throw new Error("/memory restore requires an interactive terminal");
				try {
					const choices = memoryRestoreChoices(ctx.cwd);
					if (!choices.length) return ctx.ui.notify("No saved project memory versions to restore.", "info");
					const selected = await ctx.ui.select("Restore project memory (newest first)", choices.map(c => c.label));
					const choice = choices.find(c => c.label === selected);
					if (!choice || !await ctx.ui.confirm("Replace project memory?", `${choice.label}\nThis rolls back all later edits. The current file will be saved as a recoverable version.`)) return;
					await choice.restore();
					snapshot = undefined;
					ctx.ui.notify("Project memory restored. The previous version is available in /memory restore.", "info");
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
				return;
			}
			const location = detectProject(ctx.cwd);
			let content: string;
			if (mode === "path") content = location.path;
			else if (mode === "help") content = `Usage: /memory [path|restore|help]. Project memory is one Markdown file per repository under ${getProjectMemoryDir()}, edited with memory_write or by hand.`;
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
