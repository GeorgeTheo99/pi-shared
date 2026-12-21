/** Loaded explicitly by pi astra exp, never by package discovery. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const MODEL = "gpt-6.3-astra";
const INSTRUCTIONS = `<persistent_mode>
Work through the user's requested outcome without waiting for another prompt between stages.
For substantial tasks, verify the result against the requirements, challenge the first solution,
and try a different approach when evidence shows it falls short. Follow pending work through to
completion using available wait tools. Respect explicit time limits, stop requests, approvals
and scope. Do not start unrelated work or automations. Give concise updates during long tasks.
Finish when the requested outcome is verified, a genuine blocker requires the user, or the user
asks you to stop. Simple questions still deserve direct answers.
</persistent_mode>`;

export function persistentPayload(payload: unknown, now = new Date()) {
	if (!payload || typeof payload !== "object" || !("model" in payload) || payload.model !== MODEL ||
		!("input" in payload) || !Array.isArray(payload.input)) return;
	// Codex CLI 0.163's Persistent requests disable fixed effort and add a developer
	// instruction and UTC reminder. The subscription endpoint rejects the public
	// API's hosted clock. Do not claim a server deadline or reset one per tool.
	const time = now.toISOString().slice(0, 19).replace("T", " ");
	const input = [...payload.input];
	const firstUser = input.findIndex(item => item?.role === "user");
	input.splice(firstUser < 0 ? 0 : firstUser, 0, { role: "developer", content: INSTRUCTIONS });
	input.push({ role: "developer", content: `<current_time_reminder>It is ${time} UTC.</current_time_reminder>` });
	const include = "include" in payload && Array.isArray(payload.include) ? payload.include : [];
	return {
		...payload, input, reasoning: { effort: "disabled", context: "all_turns" },
		include: [...new Set([...include, "reasoning.encrypted_content"])],
	};
}

function supported(ctx: ExtensionContext) {
	const model = ctx.model;
	return model?.provider === "openai" && model.id === MODEL && model.api === "openai-responses" &&
		ctx.modelRegistry.isUsingOAuth(model);
}

export default function astraExp(pi: ExtensionAPI) {
	let enabled = true;
	function status(ctx: ExtensionContext) {
		ctx.ui.setStatus("astra-exp", enabled && supported(ctx) ? "∞ Persistent (exp)" : undefined);
	}
	pi.on("session_start", (_, ctx) => status(ctx));
	pi.on("model_select", (_, ctx) => status(ctx));
	pi.on("before_provider_request", (event, ctx) => {
		if (enabled && supported(ctx)) return persistentPayload(event.payload);
	});
	pi.registerCommand("persistent", {
		description: "Toggle experimental Astra persistence for this Pi process",
		handler: async (args, ctx) => {
			if (!supported(ctx)) return ctx.ui.notify("Select GPT-6.3 Astra on ChatGPT first.", "warning");
			if (args.trim()) return ctx.ui.notify("Use /persistent without arguments to toggle.", "warning");
			enabled = !enabled;
			status(ctx);
			ctx.ui.notify(enabled ? "Persistent (exp) on" : "Persistent off", "info");
		},
	});
}
