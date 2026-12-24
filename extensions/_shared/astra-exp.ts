/** Loaded explicitly by pi astra exp, never by package discovery. */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const MODEL = "gpt-6.3-astra";
const FALLBACK = `Work through the user's requested outcome without waiting for another prompt between stages.
For substantial tasks, verify the result against the requirements, challenge the first solution,
and try a different approach when evidence shows it falls short. Follow pending work through to
completion using available wait tools. Respect explicit time limits, stop requests, approvals
and scope. Do not start unrelated work or automations. Give concise updates during long tasks.
Finish when the requested outcome is verified, a genuine blocker requires the user, or the user
asks you to stop. Simple questions still deserve direct answers.`;

interface Profile {
	instructions: string;
	lite: boolean;
	budget?: { duration: number; refresh?: number; instructions: string; template: string };
}

const fallback: Profile = { instructions: FALLBACK, lite: true };
const seconds = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
const guidance = (value: unknown): value is string => typeof value === "string" && value.length <= 32_768;

// Read once per session. Only trust the user's own Codex catalog, never a project-relative file.
export function readProfile(home = process.env.CODEX_HOME || join(homedir(), ".codex")): Profile {
	if (!isAbsolute(home)) return fallback;
	try {
		const fd = openSync(join(home, "models_cache.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		let catalog;
		try {
			const file = fstatSync(fd);
			if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o022) || file.size > 8_388_608) return fallback;
			catalog = JSON.parse(readFileSync(fd, "utf8"));
		} finally {
			closeSync(fd);
		}
		const model = catalog.models.find((entry: { slug?: string }) => entry?.slug === MODEL);
		const messages = model?.model_messages;
		const raw = messages?.persistent_instructions;
		const profile: Profile = {
			lite: model?.use_responses_lite !== false,
			instructions: guidance(raw) ? raw.trim()
				.replaceAll("{{ approval_request_channel }}", "")
				.replaceAll("{{ async_message_tool }}", "commentary")
				.replace(/^Call `update_up_next` before sleep\..*$/gm, "")
				.replaceAll("`functions.send_message_to_user_async` when available, or commentary otherwise,", "commentary") : FALLBACK,
		};
		const budget = messages?.persistent_turn_budget;
		if (seconds(budget?.budget_seconds) && guidance(budget.instructions) && guidance(budget.deadline_template)
			&& budget.deadline_template.includes("{{ deadline }}")) {
			profile.budget = {
				duration: budget.budget_seconds * 1000,
				refresh: seconds(budget.refresh_interval_seconds) ? budget.refresh_interval_seconds * 1000 : undefined,
				instructions: budget.instructions.replaceAll("clock.curr_time", "the UTC reminders") +
					" Respect user time limits, scope, stop requests and approval requirements.",
				template: budget.deadline_template,
			};
		}
		return profile;
	} catch {
		return fallback;
	}
}

const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ") + " UTC";
const developer = (content: string) => ({ role: "developer", content });

// Codex 0.179: Persistent is `disabled` on the subscription wire. The deadline is
// model-visible guidance, not the public API's hosted clock or a Pi runtime limit.
export class PersistentWindow {
	private start?: number;
	private pending = true;
	private lastReminder?: number;
	// Replay only our additions; never retain a copy of prompts, tool output or reasoning.
	private history = new Map<string, { before?: string; after: string[] }>();

	private readonly profile: Profile;

	constructor(profile: Profile) {
		this.profile = profile;
	}

	begin(now = Date.now()) {
		this.start = now;
		this.pending = true;
	}

	compact() {
		this.history.clear();
		this.lastReminder = undefined;
		this.pending = true;
	}

	payload(payload: unknown, now = Date.now()) {
		if (!payload || typeof payload !== "object" || !("model" in payload) || payload.model !== MODEL ||
			!("input" in payload) || !Array.isArray(payload.input)) return;
		const { instructions, budget, lite } = this.profile;
		const source = payload.input;
		let users = 0;
		const keys = source.map(item => {
			if (item?.role === "user") return `user:${++users}`;
			if (item?.type === "function_call_output" || item?.type === "custom_tool_call_output") return `tool:${item.call_id}`;
		});
		const boundary = keys.findLast(key => key !== undefined);
		if (!boundary) return;
		const root = users ? `user:${users}` : boundary;
		const entry = (key: string) => {
			if (!this.history.has(key)) this.history.set(key, { after: [] });
			return this.history.get(key)!;
		};
		this.start ??= now;
		if (budget) {
			const renew = budget.refresh !== undefined && now - this.start >= budget.refresh;
			if (renew) this.start = now;
			const deadline = budget.template.replaceAll("{{ deadline }}", utc(this.start + budget.duration));
			if (this.pending) entry(root).before = `<developer_instructions>${budget.instructions}</developer_instructions>\n\n${deadline}`;
			else if (renew) entry(boundary).after.push(`<developer_instructions>${deadline} This replaces the previous task deadline.</developer_instructions>`);
		}
		this.pending = false;
		if (!this.history.get(boundary)?.after.some(text => text.startsWith("<current_time_reminder>")) &&
			(this.lastReminder === undefined || now - this.lastReminder >= 1000)) {
			entry(boundary).after.push(`<current_time_reminder>It is ${utc(now)}.</current_time_reminder>`);
			this.lastReminder = now;
		}
		const input = [];
		let standing = false;
		for (const [index, item] of source.entries()) {
			const key = keys[index];
			const extra = key ? this.history.get(key) : undefined;
			if ((item?.role === "user" || (!users && key)) && !standing && instructions) {
				input.push(developer(`<persistent_mode>\n${instructions}\n</persistent_mode>`));
				standing = true;
			}
			if (extra?.before) input.push(developer(extra.before));
			input.push(item);
			if (extra) for (const text of extra.after) input.push(developer(text));
		}
		const include = "include" in payload && Array.isArray(payload.include) ? payload.include : [];
		return {
			...payload, input, reasoning: { effort: "disabled", ...(lite && { context: "all_turns" }) },
			include: [...new Set([...include, "reasoning.encrypted_content"])],
		};
	}
}

function supported(ctx: ExtensionContext) {
	const model = ctx.model;
	return model?.provider === "openai" && model.id === MODEL && model.api === "openai-responses" &&
		ctx.modelRegistry.isUsingOAuth(model);
}

export default function astraExp(pi: ExtensionAPI) {
	let enabled = true;
	let window = new PersistentWindow(fallback);
	function reset() {
		window = new PersistentWindow(readProfile());
	}
	function status(ctx: ExtensionContext) {
		ctx.ui.setStatus("astra-exp", enabled && supported(ctx) ? "∞ Persistent (exp)" : undefined);
	}
	pi.on("session_start", (_, ctx) => { reset(); status(ctx); });
	pi.on("session_tree", reset);
	pi.on("session_compact", () => window.compact());
	pi.on("model_select", (_, ctx) => { reset(); status(ctx); });
	pi.on("before_agent_start", () => { window.begin(); });
	pi.on("before_provider_request", (event, ctx) => {
		if (enabled && supported(ctx)) return window.payload(event.payload);
	});
	pi.registerCommand("persistent", {
		description: "Toggle experimental Astra persistence for this Pi process",
		handler: async (args, ctx) => {
			if (!supported(ctx)) return ctx.ui.notify("Select GPT-6.3 Astra on ChatGPT first.", "warning");
			if (args.trim()) return ctx.ui.notify("Use /persistent without arguments to toggle.", "warning");
			enabled = !enabled;
			reset();
			status(ctx);
			ctx.ui.notify(enabled ? "Persistent (exp) on" : "Persistent off", "info");
		},
	});
}
