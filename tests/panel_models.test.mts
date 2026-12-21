import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  getLegacyPanelCreateCalls,
  getPanelRuntimeCreateCalls,
  setPanelRuntimeError,
  setPanelRuntimeModels,
  useLegacyPanelRuntime,
} from "./fixtures/panel_test_pi_stub.mjs";
import { antigravityPanelModels, formatModelList, loadProfileModels, selectModels } from "../extensions/panel/index.ts";

async function profileDir(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-panel-test-"));
  const agentDir = path.join(root, "agent");
  await mkdir(agentDir);
  await writeFile(path.join(agentDir, "models.json"), '{"providers":{}}\n');
  return agentDir;
}

test("alternate-profile discovery uses the async ModelRuntime API", async () => {
  const agentDir = await profileDir();
  setPanelRuntimeModels([
    { provider: "openai-codex", id: "gpt-6-sol", input: ["text"] },
    {
      provider: "local-provider",
      id: "glm-test",
      input: ["text", "image"],
      contextWindow: 131_072,
      maxTokens: 32_768,
      reasoning: true,
    },
  ]);

  const models = await loadProfileModels(agentDir);

  assert.equal(models.length, 1);
  assert.deepEqual(models[0], {
    provider: "local-provider",
    id: "glm-test",
    key: "local-provider/glm-test",
    family: "glm",
    contextWindow: 131_072,
    maxTokens: 32_768,
    reasoning: true,
    images: true,
    agentDir,
    source: "profile",
  });
  assert.deepEqual(getPanelRuntimeCreateCalls(), [
    {
      authPath: path.join(agentDir, "auth.json"),
      modelsPath: path.join(agentDir, "models.json"),
      allowModelNetwork: false,
    },
  ]);
});

test("Pi 0.80.7 alternate profiles retain the legacy registry fallback", async () => {
  const agentDir = await profileDir();
  useLegacyPanelRuntime([{ provider: "legacy", id: "legacy-model", input: ["text"] }]);

  const models = await loadProfileModels(agentDir);

  assert.equal(models[0]?.key, "legacy/legacy-model");
  assert.deepEqual(getLegacyPanelCreateCalls(), [
    {
      auth: { authPath: path.join(agentDir, "auth.json") },
      modelsPath: path.join(agentDir, "models.json"),
    },
  ]);
});

test("an unavailable alternate profile does not break current-profile discovery", async () => {
  const agentDir = await profileDir();
  setPanelRuntimeError(new Error("bad profile"));

  assert.deepEqual(await loadProfileModels(agentDir), []);
});

const selectionModels = [
  {
    provider: "cloud",
    id: "text-model",
    key: "cloud/text-model",
    family: "glm",
    contextWindow: 100_000,
    maxTokens: 10_000,
    reasoning: true,
    images: false,
    source: "current" as const,
  },
  {
    provider: "cloud",
    id: "vision-model",
    key: "cloud/vision-model",
    family: "gemini",
    contextWindow: 90_000,
    maxTokens: 10_000,
    reasoning: true,
    images: true,
    source: "current" as const,
  },
];

test("image-dependent panel selection excludes text-only models", () => {
  const selected = selectModels(selectionModels, {}, {
    current: "cloud/text-model",
    requiresImages: true,
  });

  assert.deepEqual(selected.selected.map((model) => model.key), ["cloud/vision-model"]);
  assert.equal(selected.current?.key, "cloud/text-model");
});

test("ordinary explicit panel selection retains exact and fuzzy matching", () => {
  const exact = selectModels(selectionModels, {}, { explicit: ["cloud/text-model"] });
  const fuzzy = selectModels(selectionModels, {}, { explicit: ["vision"] });

  assert.deepEqual(exact.selected.map((model) => model.key), ["cloud/text-model"]);
  assert.deepEqual(fuzzy.selected.map((model) => model.key), ["cloud/vision-model"]);
});

test("explicit text-only panel selection fails closed when images are required", () => {
  const selected = selectModels(
    [
      ...selectionModels,
      { ...selectionModels[1], id: "text-model-vision", key: "cloud/text-model-vision" },
    ],
    {},
    {
      explicit: ["cloud/text-model"],
      requiresImages: true,
    },
  );

  assert.deepEqual(selected.selected, []);
  assert.deepEqual(selected.unresolved, ["cloud/text-model"]);
});

test("image-dependent selection does not reuse the current or excluded model", () => {
  const onlyCurrent = selectModels([selectionModels[1]], {}, {
    current: "cloud/vision-model",
    requiresImages: true,
  });
  const excluded = selectModels(selectionModels, { excludeModels: ["vision-model"] }, {
    current: "cloud/text-model",
    requiresImages: true,
  });
  const explicitCurrent = selectModels(selectionModels, {}, {
    current: "cloud/vision-model",
    explicit: ["cloud/vision-model"],
    requiresImages: true,
  });
  const explicitExcluded = selectModels(selectionModels, { excludeModels: ["vision-model"] }, {
    explicit: ["cloud/vision-model"],
    requiresImages: true,
  });

  assert.deepEqual(onlyCurrent.selected, []);
  assert.deepEqual(excluded.selected, []);
  assert.deepEqual(explicitCurrent.selected, []);
  assert.deepEqual(explicitCurrent.unresolved, ["cloud/vision-model"]);
  assert.deepEqual(explicitExcluded.selected, []);
  assert.deepEqual(explicitExcluded.unresolved, ["cloud/vision-model"]);
});

test("panel model lists disclose vision capability", () => {
  const formatted = formatModelList(selectionModels);

  assert.match(formatted, /cloud\/text-model \(glm ctx:100K thinking text-only\)/);
  assert.match(formatted, /cloud\/vision-model \(gemini ctx:90K thinking vision\)/);
});

function gptModel(provider: string, id: string, agentDir: string) {
  return {
    provider, id, key: `${provider}/${id}`, family: "gpt", contextWindow: 272_000, maxTokens: 128_000,
    reasoning: true, images: true, agentDir, source: "profile" as const,
  };
}

async function signedInProfile(auth: Record<string, unknown>): Promise<string> {
  const agentDir = await profileDir();
  await writeFile(path.join(agentDir, "auth.json"), JSON.stringify(auth));
  return agentDir;
}

test("GPT panel choices prefer Sign in with ChatGPT and treat an OpenAI API key as API-routed", async () => {
  const subscription = await signedInProfile({ openai: { type: "oauth" }, "openai-codex": { type: "oauth" } });
  const apiKey = await signedInProfile({ openai: { type: "api_key", key: "test-only" } });
  const glm = { ...selectionModels[0], family: "glm" };
  const pick = (models: ReturnType<typeof gptModel>[]) =>
    selectModels([glm, ...models], {}, { current: glm.key }).selected.map((model) => model.key);

  assert.deepEqual(pick([gptModel("openai", "gpt-6-astra", apiKey), gptModel("openai", "gpt-6-sol", subscription)]),
    ["openai/gpt-6-sol"]);
  assert.deepEqual(pick([gptModel("openai", "gpt-6-astra", apiKey)]), ["openai/gpt-6-astra"]);
});

test("retired panel entries are absent even with explicit or preferred selection", async () => {
  const dir = await signedInProfile({ "openai-codex": { type: "oauth" } });
  const retired = gptModel("openai-codex", "gpt-6-sol", dir);
  const models = [retired, selectionModels[0]];
  assert.doesNotMatch(formatModelList(models), /openai-codex/);
  assert.deepEqual(selectModels([retired], {}, {}).selected, []);
  const explicit = selectModels(models, {}, { explicit: [retired.key] });
  assert.deepEqual(explicit.selected, []);
  assert.deepEqual(explicit.unresolved, [retired.key]);
  const compare = selectModels(models, { compareModels: [retired.key] }, { mode: "compare", count: 3 });
  assert.deepEqual(compare.selected, [selectionModels[0]]);
});

function claudeModel(provider: string, id: string, contextWindow = 200_000) {
  return {
    provider, id, key: `${provider}/${id}`, family: "claude", contextWindow, maxTokens: 64_000,
    reasoning: true, images: true, source: "current" as const,
  };
}

test("Claude panel choices prefer claude-bridge over the anthropic provider", () => {
  const glm = { ...selectionModels[0], family: "glm" };
  const pick = (models: ReturnType<typeof claudeModel>[]) =>
    selectModels([glm, ...models], {}, { current: glm.key }).selected.map((model) => model.key);

  // The anthropic entry's larger context would otherwise win.
  assert.deepEqual(pick([claudeModel("anthropic", "claude-opus-5-5", 1_000_000), claudeModel("claude-bridge", "claude-opus-5-5")]),
    ["claude-bridge/claude-opus-5-5"]);
});

test("compare mode counts anthropic/X and claude-bridge/X as one model", () => {
  const models = [claudeModel("anthropic", "claude-opus-5-5"), claudeModel("claude-bridge", "claude-opus-5-5"),
    claudeModel("claude-bridge", "claude-sonnet-5-5")];
  const keys = selectModels(models, {}, { mode: "compare", count: 3 }).selected.map((model) => model.key);
  assert.deepEqual(keys.sort(), ["claude-bridge/claude-opus-5-5", "claude-bridge/claude-sonnet-5-5"]);
});

test("Antigravity models are listed as text-only agy panel models", () => {
  const [gemini, claude] = antigravityPanelModels([
    { slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
    { slug: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
  ]);
  assert.deepEqual(
    { key: gemini.key, provider: gemini.provider, family: gemini.family, images: gemini.images },
    { key: "antigravity/gemini-4-neon-high", provider: "antigravity", family: "gemini", images: false },
  );
  assert.equal(claude.family, "claude");
  assert.match(formatModelList([gemini]), /antigravity\/gemini-4-neon-high \(gemini thinking text-only agy\)/);
});

test("Gemini panel choices prefer the Antigravity plan over API-billed Gemini", () => {
  const glm = { ...selectionModels[0], family: "glm" };
  const apiGemini = { ...selectionModels[1], provider: "cloud", id: "gemini-4-neon", key: "cloud/gemini-4-neon", images: false };
  const [agyGemini] = antigravityPanelModels([{ slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }]);
  const picked = selectModels([glm, apiGemini, agyGemini], {}, { current: glm.key }).selected.map((model) => model.key);
  assert.deepEqual(picked, ["antigravity/gemini-4-neon-high"]);
  // Vision tasks never go to agy, which receives text only.
  const vision = selectModels([glm, { ...apiGemini, images: true }, agyGemini], {}, { current: glm.key, requiresImages: true });
  assert.deepEqual(vision.selected.map((model) => model.key), ["cloud/gemini-4-neon"]);
});

test("Claude via Antigravity ranks below claude-bridge but above the anthropic API", () => {
  const glm = { ...selectionModels[0], family: "glm" };
  const [agyClaude] = antigravityPanelModels([{ slug: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" }]);
  const pick = (models: any[]) => selectModels([glm, ...models], {}, { current: glm.key }).selected.map((model) => model.key);
  assert.deepEqual(pick([claudeModel("anthropic", "claude-opus-5-5"), agyClaude]), ["antigravity/claude-opus-5-5-high"]);
  assert.deepEqual(pick([agyClaude, claudeModel("claude-bridge", "claude-opus-5-5")]), ["claude-bridge/claude-opus-5-5"]);
});

test("compare mode counts effort tiers of one Antigravity model, and its Claude, as one model", () => {
  const agy = antigravityPanelModels([
    { slug: "gemini-4-neon-high", name: "" },
    { slug: "gemini-4-neon-low", name: "" },
    { slug: "claude-opus-5-5-high", name: "" },
  ]);
  const keys = selectModels([...agy, claudeModel("claude-bridge", "claude-opus-5-5")], {}, { mode: "compare", count: 4 })
    .selected.map((model) => model.key);
  assert.deepEqual(keys.sort(), ["antigravity/gemini-4-neon-high", "claude-bridge/claude-opus-5-5"]);
});

test("explicit fuzzy panel selection prefers Antigravity Carbon (high) over API Carbon and lower effort tiers", () => {
  const apiCarbon = {
    provider: "ls99-models",
    id: "google/gemini-4-carbon",
    key: "ls99-models/google/gemini-4-carbon",
    family: "gemini",
    contextWindow: 1_000_000,
    maxTokens: 64_000,
    reasoning: true,
    images: true,
    source: "current" as const,
  };
  const agy = antigravityPanelModels([
    { slug: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
    { slug: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
    { slug: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
    { slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
    { slug: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  ]);
  const all = [apiCarbon, ...agy];

  // Fuzzy patterns prefer Antigravity and break effort ties in favor of -high.
  assert.deepEqual(selectModels(all, {}, { explicit: ["carbon"] }).selected.map((m) => m.key), ["antigravity/gemini-4-carbon-high"]);
  assert.deepEqual(selectModels(all, {}, { explicit: ["gemini-4-carbon"] }).selected.map((m) => m.key), ["antigravity/gemini-4-carbon-high"]);
  assert.deepEqual(selectModels(all, {}, { explicit: ["neon"] }).selected.map((m) => m.key), ["antigravity/gemini-4-neon-high"]);

  // Explicit API provider/model key still honors the API route.
  assert.deepEqual(
    selectModels(all, {}, { explicit: ["ls99-models/google/gemini-4-carbon"] }).selected.map((m) => m.key),
    ["ls99-models/google/gemini-4-carbon"],
  );

  // Exact ID with multiple providers prefers the subscription provider (claude-bridge over anthropic).
  const claudes = [claudeModel("anthropic", "claude-opus-5-5", 1_000_000), claudeModel("claude-bridge", "claude-opus-5-5")];
  assert.deepEqual(selectModels(claudes, {}, { explicit: ["claude-opus-5-5"] }).selected.map((m) => m.key), ["claude-bridge/claude-opus-5-5"]);
});
