/**
 * Surfaces path-specific, copy-pasteable re-authentication instructions when a
 * settled provider turn fails due to an expired token or rejected credential.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatAuthRecoveryHint, type AuthHintContext } from "../_shared/auth-hints.ts";

type PendingAuthFailure = Omit<AuthHintContext, "surface">;

interface ErrorAssistantMessage {
	role?: string;
	stopReason?: string;
	errorMessage?: string;
	provider?: string;
	model?: string;
}

function resolveModelMeta(
	ctx: ExtensionContext,
	provider: string | undefined,
	modelId: string | undefined,
): { baseUrl?: string; isUsingOAuth?: boolean } {
	const active = ctx.model;
	if (active && (!provider || active.provider === provider) && (!modelId || active.id === modelId)) {
		return {
			baseUrl: active.baseUrl,
			isUsingOAuth: ctx.modelRegistry.isUsingOAuth(active),
		};
	}
	if (provider && modelId) {
		const found = ctx.modelRegistry.getAll().find((m) => m.provider === provider && m.id === modelId);
		if (found) {
			return {
				baseUrl: found.baseUrl,
				isUsingOAuth: ctx.modelRegistry.isUsingOAuth(found),
			};
		}
	}
	return {};
}

function extractSettledAssistantError(
	messages: readonly unknown[],
	ctx: ExtensionContext,
): PendingAuthFailure | undefined {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i] as ErrorAssistantMessage | undefined;
		if (!msg || msg.role !== "assistant") continue;
		if (msg.stopReason !== "error" || typeof msg.errorMessage !== "string" || !msg.errorMessage.trim()) {
			return undefined;
		}
		const provider = typeof msg.provider === "string" && msg.provider ? msg.provider : ctx.model?.provider;
		const model = typeof msg.model === "string" && msg.model ? msg.model : ctx.model?.id;
		const meta = resolveModelMeta(ctx, provider, model);
		return {
			errorMessage: msg.errorMessage,
			provider,
			model,
			baseUrl: meta.baseUrl,
			isUsingOAuth: meta.isUsingOAuth,
		};
	}
	return undefined;
}

export default function authHints(pi: ExtensionAPI) {
	let pendingFailure: PendingAuthFailure | undefined;

	pi.on("session_start", () => {
		pendingFailure = undefined;
	});

	pi.on("agent_start", () => {
		pendingFailure = undefined;
	});

	// A failed model request may still be retried by Pi; record the latest
	// assistant outcome here and only notify once agent_settled confirms it stopped.
	pi.on("agent_end", (event, ctx) => {
		pendingFailure = extractSettledAssistantError(event.messages, ctx);
	});

	pi.on("agent_settled", (event, ctx) => {
		const failure = pendingFailure;
		pendingFailure = undefined;
		if (event.aborted || !failure || !ctx.hasUI) return;
		const hint = formatAuthRecoveryHint({ ...failure, surface: "in-pi" });
		if (hint) ctx.ui.notify(hint, "warning");
	});
}
