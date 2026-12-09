import { Type } from "typebox";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const MAX_OPTIONS = 12;
const CUSTOM_OPTION_BASE_LABEL = "✎ Type something else";
// A dialog taller than the terminal makes the TUI redraw glitch, so longer explanations belong in chat.
const MAX_DIALOG_LINES = 12;
const MAX_DIALOG_CHARS = 800;
const LONG_DIALOG_ERROR = `The question, details and custom prompt together exceed ${MAX_DIALOG_LINES} lines or ${MAX_DIALOG_CHARS} characters, which is too long for a dialog`;

interface AskUserDetails {
	question: string;
	details?: string;
	options: string[];
	answer: string | null;
	cancelled: boolean;
	wasCustom: boolean;
	selectedIndex?: number;
	error?: string;
}

function normalizeOptions(options: string[] | undefined): string[] {
	return [...new Set((options ?? []).map((option) => option.trim()).filter(Boolean))].slice(0, MAX_OPTIONS);
}

function customOptionLabel(existing: Set<string>): string {
	let label = CUSTOM_OPTION_BASE_LABEL;
	while (existing.has(label)) label += "…";
	return label;
}

/** Everything the user needs to answer, since the dialog is the only part of the turn they are sure to see. */
function dialogText(...parts: (string | undefined)[]): string {
	return parts.filter(Boolean).join("\n\n");
}

function isTooLong(text: string): boolean {
	return text.length > MAX_DIALOG_CHARS || text.split("\n").length > MAX_DIALOG_LINES;
}

function textResult(text: string, details: AskUserDetails) {
	return {
		content: [{ type: "text" as const, text }],
		details,
	};
}

function dialogOptions(timeoutMs: number | undefined, signal: AbortSignal | undefined) {
	return {
		signal,
		...(typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
			? { timeout: timeoutMs }
			: {}),
	};
}

const askUserTool = defineTool({
	name: "ask_user",
	label: "Ask User",
	description:
		`Ask the user an interactive multiple-choice question (max ${MAX_DIALOG_LINES} lines / ${MAX_DIALOG_CHARS} chars across question, details, and custom_prompt). Stand-alone only: include any exact commands/steps in details. For longer explanations, write a normal reply ending with 'Reply "proceed"'. Dismissing or timing out aborts the agent loop — never assume an answer.`,
	promptSnippet: "Ask the user a short standalone question with selectable options",
	promptGuidelines: [
		`Use ask_user only when blocked on an explicit user decision or user-only action (keep within ${MAX_DIALOG_LINES} lines / ${MAX_DIALOG_CHARS} chars; put exact commands in details). For longer plans, reply in prose asking for 'proceed'.`,
		"Call ask_user via native tool calls only (never emit `<ask_user>` XML). If dismissed/timed out, stop and wait for the next user message.",
	],
	parameters: Type.Object({
		question: Type.String({
			description: "The question to show the user. It must make sense without anything outside this call: do not refer to a command, step, or plan that is not written out in question or details.",
		}),
		details: Type.Optional(
			Type.String({
				description: "Shown verbatim under the question. Required when the user must run, do, or approve something: the exact commands (one per line, each on a single line where possible), where to run them, and the result to expect; or the exact command or change being approved. Keep it short; a longer explanation belongs in a chat reply that ends by asking the user to reply \"proceed\".",
			}),
		),
		options: Type.Optional(
			Type.Array(Type.String(), {
				description: `Selectable answer options. Up to ${MAX_OPTIONS} non-empty unique options are shown.`,
			}),
		),
		allow_custom: Type.Optional(
			Type.Boolean({
				description: "Allow the user to type a custom answer instead of selecting one of the options. Defaults to false when options are supplied, true when no options are supplied.",
			}),
		),
		custom_prompt: Type.Optional(
			Type.String({ description: "Prompt to show when collecting a custom answer" }),
		),
		timeout_ms: Type.Optional(
			Type.Number({ description: "Optional timeout in milliseconds. Timeout is treated as cancellation." }),
		),
	}),
	executionMode: "sequential",
	// Asks the user, so codemode scripts must not call it (Pi 0.99+).
	exposure: "model-only",

	async execute(_toolCallId, params, signal, _onUpdate, ctx) {
		const question = params.question.trim();
		const detailsText = params.details?.trim() || undefined;
		const options = normalizeOptions(params.options);
		const allowCustom = params.allow_custom ?? options.length === 0;
		const prompt = dialogText(question, detailsText);
		const inputPrompt = dialogText(prompt, params.custom_prompt?.trim());
		const baseDetails: AskUserDetails = {
			question,
			...(detailsText ? { details: detailsText } : {}),
			options,
			answer: null,
			cancelled: false,
			wasCustom: false,
		};

		// Build a tool result that returns control to the user when they decline,
		// dismiss, or time out the prompt. ctx.abort() halts the agent loop so the
		// model cannot continue assuming an answer.
		const cancelledResult = (details: AskUserDetails) => {
			try {
				ctx.abort();
			} catch {
				// ctx.abort() should always be safe inside a running tool, but ignore any
				// runner-side error so we still return a well-formed tool result.
			}
			return textResult(
				"User did not answer the question (declined, dismissed, or timed out). The agent loop has been aborted and control is returned to the user. Do NOT assume an answer, do NOT pick a default, and do NOT continue the prior task. Wait for the user's next message before taking any further action.",
				details,
			);
		};

		if (!question) {
			return textResult("Error: question is required", {
				...baseDetails,
				error: "question is required",
			});
		}

		if (isTooLong(inputPrompt)) {
			return textResult(
				`Error: ${LONG_DIALOG_ERROR}. Nothing was shown to the user. Write the explanation as your normal reply instead, end it with "Reply \"proceed\" (with any adjustments) when you want me to do this.", and end the turn without calling ask_user.`,
				{ ...baseDetails, error: "question too long for a dialog" },
			);
		}

		if (!ctx.hasUI) {
			return textResult("Error: interactive UI is not available; ask the user directly in chat instead.", {
				...baseDetails,
				error: "interactive UI is not available",
			});
		}

		if (options.length === 0 && !allowCustom) {
			return textResult("Error: at least one option is required when custom answers are disabled", {
				...baseDetails,
				error: "no options provided",
			});
		}

		if (options.length === 0) {
			const answer = await ctx.ui.input(
				inputPrompt,
				"Type your answer",
				dialogOptions(params.timeout_ms, signal),
			);
			const trimmed = answer?.trim();
			if (!trimmed) {
				return cancelledResult({ ...baseDetails, cancelled: true, wasCustom: true });
			}
			return textResult(`User answered: ${trimmed}`, {
				...baseDetails,
				answer: trimmed,
				wasCustom: true,
			});
		}

		const existing = new Set(options);
		const customLabel = customOptionLabel(existing);
		const displayedOptions = allowCustom ? [...options, customLabel] : options;
		const selected = await ctx.ui.select(prompt, displayedOptions, dialogOptions(params.timeout_ms, signal));

		if (!selected) {
			return cancelledResult({ ...baseDetails, cancelled: true });
		}

		if (selected === customLabel) {
			const answer = await ctx.ui.input(
				inputPrompt,
				"Type your answer",
				dialogOptions(params.timeout_ms, signal),
			);
			const trimmed = answer?.trim();
			if (!trimmed) {
				return cancelledResult({ ...baseDetails, cancelled: true, wasCustom: true });
			}
			return textResult(`User answered: ${trimmed}`, {
				...baseDetails,
				answer: trimmed,
				wasCustom: true,
			});
		}

		const selectedIndex = options.indexOf(selected) + 1;
		return textResult(`User selected: ${selectedIndex}. ${selected}`, {
			...baseDetails,
			answer: selected,
			selectedIndex,
		});
	},

	renderCall(args, theme) {
		const options = normalizeOptions(args.options);
		const lines = [theme.fg("toolTitle", theme.bold("ask_user ")) + theme.fg("muted", args.question ?? "")];
		// Keeps the commands or steps in the transcript after the dialog closes.
		const detailsText = args.details?.trim();
		if (detailsText) {
			// execute refuses an over-long dialog and the model re-sends it as a chat reply, so don't print it twice.
			const tooLong = isTooLong(dialogText(args.question?.trim(), detailsText, args.custom_prompt?.trim()));
			if (tooLong) lines.push(theme.fg("dim", "  (too long for a dialog; not shown)"));
			else lines.push(...detailsText.split("\n").map((line) => `  ${line}`));
		}
		if (options.length) {
			lines.push(theme.fg("dim", `  Options: ${options.map((option, index) => `${index + 1}. ${option}`).join(", ")}`));
		}
		if (args.allow_custom) lines.push(theme.fg("dim", "  Custom answer allowed"));
		return new Text(lines.join("\n"), 0, 0);
	},

	renderResult(result, _options, theme) {
		const details = result.details as AskUserDetails | undefined;
		if (!details) {
			const first = result.content[0];
			return new Text(first?.type === "text" ? first.text : "", 0, 0);
		}
		if (details.error) return new Text(theme.fg("error", details.error), 0, 0);
		if (details.cancelled || details.answer === null) return new Text(theme.fg("warning", "Cancelled"), 0, 0);
		if (details.wasCustom) return new Text(theme.fg("success", "✓ ") + theme.fg("accent", details.answer), 0, 0);
		const prefix = details.selectedIndex ? `${details.selectedIndex}. ` : "";
		return new Text(theme.fg("success", "✓ ") + theme.fg("accent", `${prefix}${details.answer}`), 0, 0);
	},
});

export default function askUser(pi: ExtensionAPI) {
	pi.registerTool(askUserTool);
}
