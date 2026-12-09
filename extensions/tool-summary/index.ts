import { randomUUID } from "node:crypto";
import { StringEnum } from "../_shared/string-enum.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	ageImageRef,
	ageToolResultImages,
	agingToolResultImages,
	imagePlaceholderText,
	candidateForToolResult,
	deterministicReduce,
	deterministicReductionCanPreserve,
	IMAGE_RETENTION_DISABLED,
	isValidImageRetention,
	makeSummaryReplacement,
	MAX_IMAGE_RETENTION,
	reducerFlavor,
	replacementIsWorthwhile,
	summaryBodyBudget,
	toolContentHash,
	type SummaryCandidate,
} from "./policy.ts";
import {
	defaultToolSummaryConfig,
	estimatedContextSavings,
	makeCompletedSummaryRecord,
	makeExposureRecord,
	makeSkippedSummaryRecord,
	restoreToolSummaryState,
	TOOL_SUMMARY_COMPLETE_TYPE,
	TOOL_SUMMARY_CONFIG_TYPE,
	TOOL_SUMMARY_EXPOSURE_TYPE,
	TOOL_SUMMARY_SKIP_TYPE,
	type CompletedSummaryRecord,
	type RestoredToolSummaryState,
	type ToolSummaryConfig,
	updatedConfig,
} from "./state.ts";
import { executeRecall, isToolResultMessage } from "./recall.ts";
import {
	CACHE_IDLE_MS,
	contextUnderPressure,
	IMAGE_CONTEXT_CHARS,
	messageContextChars,
	selectEditsToApply,
	type PendingEdit,
} from "./cache-batching.ts";

const MIN_CONFIGURED_THRESHOLD = 4_001;
const MAX_CONFIGURED_THRESHOLD = 1_000_000;

type SessionEntryLike = {
	type: string;
	id?: string;
	customType?: string;
	data?: unknown;
	message?: unknown;
};

type JobOrigin = {
	generation: number;
	sessionId: string;
	sessionFile: string | undefined;
	epoch: string;
	sourceEntryId: string;
};

type PendingExposure = {
	candidate: SummaryCandidate;
	origin: JobOrigin;
};

type StagedEdit = PendingEdit & { apply: () => void };

function formatChars(value: number) {
	if (value < 1_000) return `${value} chars`;
	if (value < 1_000_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}K chars`;
	return `${(value / 1_000_000).toFixed(1)}M chars`;
}

function statusText(
	state: RestoredToolSummaryState,
	activeSummaries: Iterable<CompletedSummaryRecord> = state.summaries.values(),
	deferred = 0,
) {
	const savings = estimatedContextSavings(activeSummaries);
	const imageRetention =
		state.config.imageRetention === IMAGE_RETENTION_DISABLED
			? "off"
			: `newest ${state.config.imageRetention}`;
	return [
		`tool-summary ${state.config.mode} (deterministic)`,
		`thresholds: standard ${formatChars(state.config.standardThreshold)}, high-fidelity ${formatChars(state.config.highFidelityThreshold)}`,
		`image retention: ${imageRetention}`,
		`summaries: ${savings.count}; deferred for prompt cache: ${deferred}; raw exposures: ${state.exposures.size}; not worthwhile: ${state.skips.size}`,
		`estimated active-branch savings: ${formatChars(savings.savedChars)}`,
	].join("\n");
}

function setStatus(ctx: ExtensionContext, config: ToolSummaryConfig) {
	if (!ctx.hasUI) return;
	ctx.ui.setStatus("tool-summary", `tool-summary ${config.mode}`);
}

function notify(
	ctx: ExtensionContext,
	message: string,
	level: "info" | "warning" | "error" = "info",
) {
	if (ctx.hasUI) ctx.ui.notify(message, level);
}

function parseSize(value: string) {
	const match = value.trim().match(/^(\d+(?:\.\d+)?)([km]?)(?:b|chars?)?$/i);
	if (!match) return undefined;
	const amount = Number(match[1]);
	const suffix = match[2]?.toLowerCase();
	const multiplier = suffix === "m" ? 1_000_000 : suffix === "k" ? 1_000 : 1;
	const resolved = Math.round(amount * multiplier);
	if (
		!Number.isSafeInteger(resolved) ||
		resolved < MIN_CONFIGURED_THRESHOLD ||
		resolved > MAX_CONFIGURED_THRESHOLD
	) {
		return undefined;
	}
	return resolved;
}

function findSourceEntryId(ctx: ExtensionContext, candidate: SummaryCandidate) {
	const branch = ctx.sessionManager.getBranch() as SessionEntryLike[];
	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const entry = branch[index];
		if (entry?.type !== "message" || !entry.id || !isToolResultMessage(entry.message)) continue;
		if (entry.message.toolCallId !== candidate.toolCallId) continue;
		if (toolContentHash(entry.message.content) === candidate.rawHash) return entry.id;
		// A formerly image-bearing result is a candidate only after all of its
		// images aged out of provider context; compare the same aged form.
		const aged = structuredClone(entry.message);
		if (ageToolResultImages([aged], 0) > 0 && toolContentHash(aged.content) === candidate.rawHash) return entry.id;
	}
	return undefined;
}

export default function toolSummaryExtension(pi: ExtensionAPI) {
	let state = restoreToolSummaryState([]);
	let disposed = false;
	let generation = 0;
	const pendingExposures = new Map<string, PendingExposure>();
	// Provider-visible context edits (summary keys and aged image keys). Once
	// applied, an edit stays applied so the prompt prefix remains stable.
	const appliedEdits = new Set<string>();
	let lastContextAt: number | undefined;

	const resetCacheTracking = () => {
		appliedEdits.clear();
		lastContextAt = undefined;
	};

	const clearPendingExposures = () => {
		pendingExposures.clear();
	};

	const restore = (ctx: ExtensionContext) => {
		state = restoreToolSummaryState(ctx.sessionManager.getBranch() as SessionEntryLike[]);
		setStatus(ctx, state.config);
	};

	const persistConfig = (ctx: ExtensionContext, config: ToolSummaryConfig) => {
		state.config = config;
		// Policy changes already alter the prefix; the next call re-stages and
		// applies every edit at once instead of trusting stale applied keys.
		resetCacheTracking();
		pi.appendEntry(TOOL_SUMMARY_CONFIG_TYPE, { ...config });
		setStatus(ctx, config);
	};

	const originValid = (ctx: ExtensionContext, origin: JobOrigin) => {
		if (disposed || generation !== origin.generation || state.config.epoch !== origin.epoch) return false;
		if (ctx.sessionManager.getSessionId() !== origin.sessionId) return false;
		if (ctx.sessionManager.getSessionFile() !== origin.sessionFile) return false;
		return (ctx.sessionManager.getBranch() as SessionEntryLike[]).some(
			(entry) => entry.id === origin.sourceEntryId,
		);
	};

	const activeSummaryRecords = (ctx: ExtensionContext) => {
		const manager = ctx.sessionManager as ExtensionContext["sessionManager"] & {
			buildContextEntries?: () => SessionEntryLike[];
			buildSessionProjection?: () => { messages: unknown[] };
		};
		// Count only summaries matching model-visible content, not omitted or
		// replaced originals. Older Pi releases have no canonical projection API.
		const messages = manager.buildSessionProjection?.().messages ??
			(manager.buildContextEntries?.() ?? (manager.getBranch() as SessionEntryLike[]))
				.flatMap((entry) => entry.type === "message" ? [entry.message] : []);
		const active = new Map<string, CompletedSummaryRecord>();
		for (const message of messages) {
			if (!isToolResultMessage(message)) continue;
			const candidate = candidateForToolResult(message, {
				standard: state.config.standardThreshold,
				highFidelity: state.config.highFidelityThreshold,
			});
			if (!candidate) continue;
			const summary = state.summaries.get(candidate.key);
			if (summary) active.set(candidate.key, summary);
		}
		return active.values();
	};

	const persistSkipped = (
		ctx: ExtensionContext,
		candidate: SummaryCandidate,
		origin: JobOrigin,
		reason: "not-worthwhile" | "required-evidence-overflow" = "not-worthwhile",
	) => {
		if (!originValid(ctx, origin) || state.config.mode === "off") return undefined;
		const frozen = state.summaries.get(candidate.key);
		if (frozen || state.skips.has(candidate.key)) return undefined;
		const skipped = makeSkippedSummaryRecord(state.config, {
			key: candidate.key,
			toolCallId: candidate.toolCallId,
			toolName: candidate.toolName,
			rawHash: candidate.rawHash,
			rawChars: candidate.rawChars,
			reason,
		});
		pi.appendEntry(TOOL_SUMMARY_SKIP_TYPE, skipped);
		state.skips.set(candidate.key, skipped);
		return undefined;
	};

	const persistCompleted = (
		ctx: ExtensionContext,
		candidate: SummaryCandidate,
		origin: JobOrigin,
		replacement: string,
	) => {
		if (!originValid(ctx, origin) || state.config.mode === "off") return undefined;
		const frozen = state.summaries.get(candidate.key);
		if (frozen) return frozen;
		if (state.skips.has(candidate.key)) return undefined;
		if (!replacementIsWorthwhile(candidate.rawChars, replacement)) {
			return persistSkipped(ctx, candidate, origin);
		}
		const record = makeCompletedSummaryRecord(state.config, {
			key: candidate.key,
			toolCallId: candidate.toolCallId,
			toolName: candidate.toolName,
			rawHash: candidate.rawHash,
			rawChars: candidate.rawChars,
			rawLines: candidate.rawLines,
			replacement,
			source: "deterministic",
		});
		pi.appendEntry(TOOL_SUMMARY_COMPLETE_TYPE, record);
		state.summaries.set(candidate.key, record);
		return record;
	};

	const reduceCandidate = (
		ctx: ExtensionContext,
		candidate: SummaryCandidate,
		sourceEntryId: string,
	): CompletedSummaryRecord | undefined => {
		const completed = state.summaries.get(candidate.key);
		if (completed) return completed;
		if (state.skips.has(candidate.key)) return undefined;
		if (state.config.mode !== "on") return undefined;

		const origin: JobOrigin = {
			generation,
			sessionId: ctx.sessionManager.getSessionId(),
			sessionFile: ctx.sessionManager.getSessionFile(),
			epoch: state.config.epoch,
			sourceEntryId,
		};
		if (!originValid(ctx, origin)) return undefined;

		const bodyBudget = summaryBodyBudget(candidate, "deterministic");
		if (!deterministicReductionCanPreserve(candidate.rawText, bodyBudget)) {
			return persistSkipped(ctx, candidate, origin, "required-evidence-overflow");
		}
		const body = deterministicReduce(
			candidate.rawText,
			bodyBudget,
			reducerFlavor(candidate.toolName),
		);
		const replacement = makeSummaryReplacement(candidate, body, "deterministic");
		return persistCompleted(ctx, candidate, origin, replacement);
	};

	pi.on("session_start", async (_event, ctx) => {
		disposed = false;
		generation += 1;
		clearPendingExposures();
		resetCacheTracking();
		restore(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		generation += 1;
		clearPendingExposures();
		resetCacheTracking();
		restore(ctx);
	});

	// Compaction and model switches change or invalidate the cached prefix, so
	// the next call can apply every pending edit for free.
	pi.on("session_compact", async () => {
		lastContextAt = undefined;
	});

	pi.on("model_select", async () => {
		lastContextAt = undefined;
	});

	pi.on("session_shutdown", async () => {
		disposed = true;
		generation += 1;
		clearPendingExposures();
	});

	pi.on("context", async (event, ctx) => {
		const now = Date.now();
		const cacheCold = lastContextAt === undefined || now - lastContextAt >= CACHE_IDLE_MS;
		lastContextAt = now;
		if (state.config.mode === "off") return;
		let changed = false;
		// Edits already sent to the provider are reapplied unchanged; new ones wait
		// until they are worth a prompt-cache miss (see cache-batching.ts).
		const pending: StagedEdit[] = [];
		const stage = (key: string, messageIndex: number, savedChars: number, apply: () => void) => {
			if (appliedEdits.has(key)) {
				apply();
				changed = true;
			} else {
				pending.push({ key, messageIndex, savedChars, apply });
			}
		};
		// Age older tool-result images before summary policy so a formerly
		// image-bearing message never blocks text summarization forever.
		if (state.config.mode === "on") {
			for (const ref of agingToolResultImages(event.messages, state.config.imageRetention)) {
				const part = ref.content[ref.index] as { mimeType: string; data: string };
				const placeholder = imagePlaceholderText(ref.toolName, ref.toolCallId, part.mimeType, part.data.length);
				stage(ref.key, ref.messageIndex, Math.max(0, IMAGE_CONTEXT_CHARS - placeholder.length), () => ageImageRef(ref));
			}
		}
		const stageSummary = (
			message: { content: unknown },
			messageIndex: number,
			candidate: SummaryCandidate,
			completed: CompletedSummaryRecord | undefined,
		) => {
			if (!completed || !replacementIsWorthwhile(candidate.rawChars, completed.replacement)) return false;
			stage(candidate.key, messageIndex, candidate.rawChars - completed.replacement.length, () => {
				message.content = [{ type: "text", text: completed.replacement }];
			});
			return true;
		};

		for (const [messageIndex, rawMessage] of event.messages.entries()) {
			if (!isToolResultMessage(rawMessage)) continue;
			const candidate = candidateForToolResult(rawMessage, {
				standard: state.config.standardThreshold,
				highFidelity: state.config.highFidelityThreshold,
			});
			if (!candidate) continue;

			if (stageSummary(rawMessage, messageIndex, candidate, state.summaries.get(candidate.key))) continue;
			if (state.skips.has(candidate.key) || state.config.mode === "pause") continue;

			const sourceEntryId = findSourceEntryId(ctx, candidate);
			if (!sourceEntryId) continue;
			if (!state.exposures.has(candidate.key)) {
				if (!pendingExposures.has(candidate.key)) {
					pendingExposures.set(candidate.key, {
						candidate,
						origin: {
							generation,
							sessionId: ctx.sessionManager.getSessionId(),
							sessionFile: ctx.sessionManager.getSessionFile(),
							epoch: state.config.epoch,
							sourceEntryId,
						},
					});
				}
				// Commit exposure only when the corresponding assistant response finishes.
				// Until then retries continue to receive the exact raw result.
				continue;
			}

			const completed = reduceCandidate(ctx, candidate, sourceEntryId);
			stageSummary(rawMessage, messageIndex, candidate, completed);
		}

		if (pending.length > 0) {
			const messageChars = event.messages.map(messageContextChars);
			const flushAll = cacheCold || contextUnderPressure(messageChars, ctx.model?.contextWindow);
			const selected = selectEditsToApply(pending, messageChars, flushAll);
			for (const edit of pending) {
				if (!selected.has(edit.key)) continue;
				edit.apply();
				appliedEdits.add(edit.key);
				changed = true;
			}
		}
		return changed ? { messages: event.messages } : undefined;
	});

	pi.on("message_end", async (event, ctx) => {
		const assistant = event.message as { role?: unknown; stopReason?: unknown } | undefined;
		if (
			!assistant ||
			typeof assistant !== "object" ||
			assistant.role !== "assistant" ||
			assistant.stopReason === "error" ||
			assistant.stopReason === "aborted" ||
			state.config.mode !== "on"
		) {
			return;
		}
		for (const [key, pending] of [...pendingExposures]) {
			if (!originValid(ctx, pending.origin)) {
				pendingExposures.delete(key);
				continue;
			}
			if (state.exposures.has(key)) {
				pendingExposures.delete(key);
				continue;
			}
			try {
				const exposure = makeExposureRecord(state.config, {
					key: pending.candidate.key,
					toolCallId: pending.candidate.toolCallId,
					toolName: pending.candidate.toolName,
					rawHash: pending.candidate.rawHash,
				});
				pi.appendEntry(TOOL_SUMMARY_EXPOSURE_TYPE, exposure);
				state.exposures.set(key, exposure);
				pendingExposures.delete(key);
				reduceCandidate(ctx, pending.candidate, pending.origin.sourceEntryId);
			} catch {
				// Keep the pending marker so the next raw provider response can retry
				// durable exposure instead of substituting without evidence.
			}
		}
	});

	pi.registerCommand("tool-summary", {
		description: "Control oversized tool-result summaries. Usage: /tool-summary on|pause|off|status|threshold|images|reset",
		handler: async (rawArgs, ctx) => {
			const args = rawArgs.trim().split(/\s+/).filter(Boolean);
			const action = (args.shift() ?? "status").toLowerCase();
			if (action === "status") {
				const active = [...activeSummaryRecords(ctx)];
				const applied = active.filter((record) => appliedEdits.has(record.key));
				notify(ctx, statusText(state, applied, active.length - applied.length));
				return;
			}
			if (action === "on" || action === "pause" || action === "off") {
				if (action === "pause" || action === "off") {
					const savings = estimatedContextSavings(
						[...activeSummaryRecords(ctx)].filter((record) => appliedEdits.has(record.key)),
					);
					generation += 1;
					clearPendingExposures();
					if (action === "off") {
						notify(
							ctx,
							`Tool summaries are off. Raw results will return to provider context; estimated active-branch growth is ${formatChars(savings.savedChars)}.`,
							"warning",
						);
					}
				}
				persistConfig(ctx, updatedConfig(state.config, { mode: action }));
				if (action !== "off") notify(ctx, `Tool summaries ${action === "on" ? "enabled" : "paused"}.`);
				return;
			}
			if (action === "reset") {
				generation += 1;
				clearPendingExposures();
				const config = updatedConfig(state.config, { epoch: randomUUID() });
				state = { config, exposures: new Map(), summaries: new Map(), skips: new Map() };
				persistConfig(ctx, config);
				notify(ctx, "Stored tool summaries and raw-exposure markers were reset for this branch.", "warning");
				return;
			}
			if (action === "threshold") {
				if (args.length === 0) {
					notify(ctx, `Standard: ${formatChars(state.config.standardThreshold)}; high-fidelity: ${formatChars(state.config.highFidelityThreshold)}.`);
					return;
				}
				let standard = state.config.standardThreshold;
				let highFidelity = state.config.highFidelityThreshold;
				if (args[0]?.toLowerCase() === "reset") {
					const defaults = defaultToolSummaryConfig();
					standard = defaults.standardThreshold;
					highFidelity = defaults.highFidelityThreshold;
				} else if (args.length === 1) {
					const value = parseSize(args[0]!);
					if (value === undefined) {
						notify(ctx, "Invalid threshold. Use at least 4001 characters, for example 8k.", "error");
						return;
					}
					standard = value;
				} else if (args.length === 2 && (args[0] === "standard" || args[0] === "high" || args[0] === "high-fidelity")) {
					const value = parseSize(args[1]!);
					if (value === undefined) {
						notify(ctx, "Invalid threshold. Use at least 4001 characters, for example 16k.", "error");
						return;
					}
					if (args[0] === "standard") standard = value;
					else highFidelity = value;
				} else if (args.length === 2) {
					const first = parseSize(args[0]!);
					const second = parseSize(args[1]!);
					if (first === undefined || second === undefined) {
						notify(ctx, "Invalid thresholds. Usage: /tool-summary threshold [standard|high] <size>, or <standard> <high>.", "error");
						return;
					}
					standard = first;
					highFidelity = second;
				} else {
					notify(ctx, "Usage: /tool-summary threshold [standard|high] <size>, <standard> <high>, or reset.", "error");
					return;
				}
				if (standard > highFidelity) {
					notify(ctx, "The standard threshold cannot exceed the high-fidelity threshold.", "error");
					return;
				}
				generation += 1;
				clearPendingExposures();
				persistConfig(ctx, updatedConfig(state.config, { standardThreshold: standard, highFidelityThreshold: highFidelity }));
				notify(ctx, `Tool-summary thresholds updated: standard ${formatChars(standard)}, high-fidelity ${formatChars(highFidelity)}.`);
				return;
			}
			if (action === "images") {
				if (args.length === 0) {
					const current =
						state.config.imageRetention === IMAGE_RETENTION_DISABLED
							? "off"
							: `newest ${state.config.imageRetention}`;
					notify(ctx, `Tool-result image retention: ${current}.`);
					return;
				}
				let retention: number | undefined;
				const argument = args[0]!.toLowerCase();
				if (argument === "off") retention = IMAGE_RETENTION_DISABLED;
				else if (argument === "reset") retention = defaultToolSummaryConfig().imageRetention;
				else if (/^\d+$/.test(argument)) retention = Number(argument);
				if (retention === undefined || !isValidImageRetention(retention)) {
					notify(ctx, `Usage: /tool-summary images <0-${MAX_IMAGE_RETENTION}>|off|reset`, "error");
					return;
				}
				persistConfig(ctx, updatedConfig(state.config, { imageRetention: retention }));
				notify(
					ctx,
					retention === IMAGE_RETENTION_DISABLED
						? "Tool-result image aging is off; all images stay in provider context."
						: `Tool-result image retention set to the newest ${retention}; older images are replaced with placeholders in provider context.`,
				);
				return;
			}
			notify(ctx, "Usage: /tool-summary on|pause|off|status|threshold ...|images ...|reset", "error");
		},
	});

	pi.registerTool({
		name: "tool_result_recall",
		label: "Tool Result Recall",
		exposure: "deferred",
		description: "Recall an original active-branch tool result by exact toolCallId using search, head, tail, line-range, or json-pointer. JSON Pointer requires explicit source=text plus original contentIndex (zero-based), or source=details. JSON text preserves number lexemes; details fidelity is limited to stored JavaScript values. Cannot recover upstream truncation. Output is never summarized recursively; JSON recall is bounded to 50,000 serialized characters/bytes and 2,000 lines, with oversized selections refused.",
		promptSnippet: "Recall exact text from a summarized tool result by toolCallId",
		promptGuidelines: [
			"Use tool_result_recall only when an oversized tool-result summary omits an exact value needed for the task.",
			"Prefer search, a narrow line-range, or an explicit-source json-pointer with tool_result_recall instead of recalling an entire large result.",
		],
		parameters: Type.Object({
			toolCallId: Type.String({ description: "Exact toolCallId shown in the stored summary" }),
			operation: StringEnum(["search", "head", "tail", "line-range", "json-pointer"] as const),
			source: Type.Optional(StringEnum(["text", "details"] as const)),
			contentIndex: Type.Optional(Type.Number({ description: "Required with source=text: zero-based index in the original content array (including non-text parts)" })),
			pointer: Type.Optional(Type.String({ maxLength: 4096, description: "Required for json-pointer: RFC 6901 pointer, empty string selects root; /a~1b escapes slash, ~0 escapes tilde" })),

			query: Type.Optional(Type.String({ description: "Literal search text for operation=search" })),
			caseSensitive: Type.Optional(Type.Boolean({ default: false })),
			lineCount: Type.Optional(Type.Number({ description: "Lines for head/tail (default 120, maximum 2000)" })),
			startLine: Type.Optional(Type.Number({ description: "1-based start for line-range" })),
			endLine: Type.Optional(Type.Number({ description: "Inclusive 1-based end for line-range" })),
			maxMatches: Type.Optional(Type.Number({ description: "Search matches to return (default 40, maximum 100)" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			return executeRecall(params, ctx);
		},
	});
}
