/**
 * Actionable re-authentication hints for expired tokens and rejected credentials.
 *
 * Classifies auth failures across Pi native providers, CLI subscription bridges
 * (Claude Code / Antigravity), and Model Gateway routes so users always get a
 * specific, copy-pasteable command instead of a raw 401 payload.
 */

import { RETIRED_OPENAI_PROVIDER } from "./openai-subscription.ts";

export interface AuthHintContext {
	errorMessage: string;
	provider?: string;
	model?: string;
	baseUrl?: string;
	isUsingOAuth?: boolean;
	surface?: "in-pi" | "headless";
}

const ALREADY_ANNOTATED_RE = /How to re-authenticate\b/i;

const AUTH_STATUS_401_RE = /(?:error\s*\(\s*401\s*\)|\bstatus(?:\s+code)?[\s:=]+401\b|\bHTTP\s+401\b|\b401\s+Unauthorized\b)/i;

const AUTH_SIGNAL_RE = new RegExp(
	[
		"\\b(?:token_expired|invalid_grant|refresh_token_reused|refresh_token_expired|invalid_refresh_token|authentication_error|invalid_api_key|chatgpt_signed_out|consumer_credential_required)\\b",
		"provided authentication token is expired",
		"oauth token refresh failed",
		"no api key for provider",
		"missing or invalid model-gateway client key",
		"chatgpt plan is signed out",
		"sign in with chatgpt",
		"\\bnot logged in\\b",
		"\\bnot authenticated\\b",
		"\\bre-authenticate\\b",
		"\\bsession expired\\b",
		"\\btoken (?:has )?expired\\b",
		"\\bcredentials? (?:have )?expired\\b",
		"\\bapi key (?:is )?(?:invalid|expired|missing)\\b",
		"\\binvalid x-api-key\\b",
		"\\bincorrect api key\\b",
		"\\bplease run\\s+`?(?:claude auth login|agy login|/login)",
	].join("|"),
	"i",
);

const GATEWAY_URL_RE = /(?:^https?:\/\/(?:127\.0\.0\.1|localhost):9111(?:\/|$)|\/model-gateway(?:\/|$))/i;
const GATEWAY_ERROR_RE = /\b(?:model-gateway|chatgpt_signed_out|chatgpt plan is signed out)\b/i;
const GATEWAY_CLIENT_KEY_RE = /\b(?:missing or invalid model-gateway client key|consumer_credential_required)\b/i;
const CHATGPT_PLAN_RE = /\b(?:chatgpt_signed_out|chatgpt plan|sign in with chatgpt|chatgpt)\b/i;
const DATABRICKS_RE = /\b(?:databricks|workspace)\b/i;
const OPENAI_OAUTH_RE = /\b(?:token_expired|provided authentication token is expired|oauth|refresh_token|invalid_grant|chatgpt)\b/i;

const KNOWN_CLOUD_PROVIDERS: Array<[RegExp, string]> = [
	[/\bopenai\b/i, "OpenAI"],
	[/\banthropic\b|\bclaude\b/i, "Anthropic"],
	[/\bgoogle\b|\bgemini\b/i, "Google"],
	[/\bfireworks\b/i, "Fireworks"],
	[/\bopenrouter\b/i, "OpenRouter"],
	[/\bmoonshot\b|\bkimi\b/i, "Moonshot"],
	[/\bzai_coding\b|\bz\.ai\b|\bzhipu/i, "Z.ai"],
];

export function isAuthErrorMessage(errorMessage: string | undefined): boolean {
	if (!errorMessage) return false;
	const trimmed = errorMessage.trim();
	if (!trimmed) return false;
	return AUTH_STATUS_401_RE.test(trimmed) || AUTH_SIGNAL_RE.test(trimmed);
}

function isGatewayRoute(provider: string | undefined, baseUrl: string | undefined, errorMessage: string): boolean {
	const p = (provider ?? "").trim().toLowerCase();
	if (p === "ls99-models" || p === "model-gateway" || p.endsWith("-gateway")) return true;
	if (baseUrl && GATEWAY_URL_RE.test(baseUrl)) return true;
	if (p === "openai" || p === "anthropic" || p === "claude-bridge" || p === "antigravity") {
		return false;
	}
	return GATEWAY_ERROR_RE.test(errorMessage);
}

function detectGatewayUpstreamLabel(errorMessage: string, model: string | undefined): string | undefined {
	for (const [pattern, label] of KNOWN_CLOUD_PROVIDERS) {
		if (pattern.test(errorMessage)) return label;
	}
	if (model) {
		for (const [pattern, label] of KNOWN_CLOUD_PROVIDERS) {
			if (pattern.test(model)) return label;
		}
		if (/^gpt-/i.test(model)) return "OpenAI";
	}
	return undefined;
}

function loginCommand(provider: string, surface: "in-pi" | "headless"): string {
	if (surface === "in-pi") return `/login ${provider}`;
	const start = provider === "openai" ? "pi --provider openai" : "pi";
	return `${start}   # then run: /login ${provider}`;
}

export function formatAuthRecoveryHint(ctx: AuthHintContext): string | undefined {
	const message = (ctx.errorMessage ?? "").trim();
	if (!message || ALREADY_ANNOTATED_RE.test(message) || !isAuthErrorMessage(message)) {
		return undefined;
	}

	const surface = ctx.surface ?? "in-pi";
	const provider = (ctx.provider ?? "").trim().toLowerCase();
	// Never synthesize a generic /login command for a retired provider.
	if (provider === RETIRED_OPENAI_PROVIDER) return undefined;

	if (isGatewayRoute(ctx.provider, ctx.baseUrl, message)) {
		if (GATEWAY_CLIENT_KEY_RE.test(message)) {
			return [
				"How to re-authenticate (Model Gateway client key):",
				"  pi-shared setup --with model-gateway",
				"(Or inspect gateway client keys on the gateway host with: model-gateway consumer list)",
			].join("\n");
		}
		if (CHATGPT_PLAN_RE.test(message)) {
			return [
				"How to re-authenticate (Model Gateway ChatGPT plan):",
				"  model-gateway chatgpt login",
				"Or in Myai: Settings → Models → Sign in with ChatGPT",
			].join("\n");
		}
		if (DATABRICKS_RE.test(message)) {
			return [
				"How to re-authenticate (Model Gateway Databricks workspace):",
				"  model-gateway workspace repair",
			].join("\n");
		}
		const label = detectGatewayUpstreamLabel(message, ctx.model);
		const title = label ? `Model Gateway — ${label} API key` : "Model Gateway provider";
		const target = label ? `the ${label} API key` : "the provider's API key";
		return [
			`How to re-authenticate (${title}):`,
			"  model-gateway admin",
			`Then open Connections and update ${target} (or update its file under ~/.config/model-gateway/secrets/ and run: model-gateway restart).`,
		].join("\n");
	}

	if (provider === "openai") {
		const isOAuth = ctx.isUsingOAuth === true || OPENAI_OAUTH_RE.test(message);
		if (isOAuth) {
			return [
				"How to re-authenticate (Pi direct OpenAI / ChatGPT subscription):",
				`  ${loginCommand("openai", surface)}`,
				'(Choose "Sign in with ChatGPT". This login is separate from Model Gateway.)',
			].join("\n");
		}
		return [
			"How to re-authenticate (Pi direct OpenAI):",
			`  ${loginCommand("openai", surface)}`,
			"(Sign in with ChatGPT, save an API key, or update OPENAI_API_KEY.)",
		].join("\n");
	}

	if (provider === "claude-bridge") {
		return [
			"How to re-authenticate (Claude Code subscription via claude-bridge):",
			"  claude auth login",
			"(Run in a terminal; claude-bridge uses Claude Code's login, not Pi's /login.)",
		].join("\n");
	}

	if (provider === "antigravity") {
		return [
			"How to re-authenticate (Google Antigravity / agy):",
			"  agy login",
		].join("\n");
	}

	if (provider === "anthropic") {
		return [
			"How to re-authenticate (Pi direct Anthropic):",
			`  ${loginCommand("anthropic", surface)}`,
			"(Or set ANTHROPIC_API_KEY. For Claude subscription quota via claude-bridge, run `claude auth login` in a terminal instead.)",
		].join("\n");
	}

	if (provider) {
		return [
			`How to re-authenticate (${ctx.provider}):`,
			`  ${loginCommand(ctx.provider!, surface)}`,
			"(Or update its configured API key / environment variable.)",
		].join("\n");
	}

	return [
		"How to re-authenticate:",
		surface === "headless" ? "  pi   # then run: /login" : "  /login",
		"(For Model Gateway routes, run `model-gateway chatgpt login` or `model-gateway admin`.)",
	].join("\n");
}

export function appendAuthRecoveryHint(
	errorMessage: string,
	ctx: Omit<AuthHintContext, "errorMessage">,
): string {
	const hint = formatAuthRecoveryHint({ ...ctx, errorMessage });
	if (!hint) return errorMessage;
	return `${errorMessage.trimEnd()}\n\n${hint}`;
}
