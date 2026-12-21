import fs from "node:fs";
import path from "node:path";

export const RETIRED_OPENAI_PROVIDER = "openai-codex";
export const CHATGPT_LOGIN_REQUIRED = "Use /login openai and choose Sign in with ChatGPT. No API request was made.";
export const RETIRED_OPENAI_ROUTE = "This provider is retired. Use openai/<model> with /login openai (Sign in with ChatGPT).";

export function isGptModelId(modelId: string): boolean {
	return /^(?:gpt|chatgpt|o[1-9])(?:[-.]|$)/i.test(modelId);
}

// A stale login is a billing guard only: never use it as a provider or credential.
export function chatGPTLogin(agentDir: string): "oauth" | "retired" | undefined {
	try {
		const auth = JSON.parse(fs.readFileSync(path.join(agentDir, "auth.json"), "utf8")) as Record<string, { type?: unknown }>;
		if (auth.openai?.type === "oauth") return "oauth";
		if (Object.hasOwn(auth, RETIRED_OPENAI_PROVIDER)) return "retired";
	} catch {
		// No readable credential.
	}
}

export function clearOpenAIEnv(env: NodeJS.ProcessEnv): void {
	delete env.OPENAI_API_KEY;
	delete env.OPENAI_BASE_URL;
}
