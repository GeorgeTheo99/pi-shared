import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  ANTIGRAVITY_PROVIDER,
  antigravityBaseSlug,
  antigravityEffortRank,
  listAntigravityModels,
  type AntigravityListedModel,
} from "../_shared/antigravity.ts";

interface PanelConfig {
  preferredModels?: string[];
  compareModels?: string[];
  excludeModels?: string[];
  excludedModels?: string[];
  exclusions?: string[];
  defaultCompareCount?: number;
  modelProfileDirs?: string[];
}

interface PanelModel {
  provider: string;
  id: string;
  key: string;
  family: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  images: boolean;
  agentDir?: string;
  source: "current" | "profile";
}

function readJsonSafe(filePath: string): PanelConfig {
  try {
    if (!fs.existsSync(filePath)) return {};
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as PanelConfig;
  } catch {
    return {};
  }
}

function findProjectConfig(cwd: string): string | undefined {
  let current = path.resolve(cwd);
  while (true) {
    const candidate = path.join(current, ".pi", "panel-config.json");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function loadPanelConfig(cwd: string): PanelConfig {
  const userConfig = readJsonSafe(path.join(os.homedir(), ".pi", "panel-config.json"));
  const projectConfigPath = findProjectConfig(cwd);
  const projectConfig = projectConfigPath ? readJsonSafe(projectConfigPath) : {};
  const merged = { ...userConfig, ...projectConfig };
  // Profile directories are a trust boundary: they load another Pi config and
  // its extensions. Do not let repo-controlled project config set them.
  return { ...merged, modelProfileDirs: userConfig.modelProfileDirs };
}

function expandTilde(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
  return input;
}

function defaultProfileDirs(): string[] {
  return [path.join(os.homedir(), ".pi-omlx", "agent"), path.join(os.homedir(), ".pi", "agent")];
}

function familyFor(provider: string, id: string): string {
  const text = `${provider}/${id}`.toLowerCase();
  const checks: Array<[string, string[]]> = [
    ["claude", ["claude", "anthropic", "sonnet", "opus", "haiku"]],
    ["gpt", ["gpt", "openai", "codex", "o1", "o3", "o4"]],
    ["gemini", ["gemini", "google"]],
    ["deepseek", ["deepseek"]],
    ["qwen", ["qwen"]],
    ["glm", ["glm", "zai"]],
    ["gemma", ["gemma"]],
    ["kimi", ["kimi", "moonshot"]],
    ["minimax", ["minimax"]],
    ["mistral", ["mistral", "mixtral"]],
    ["grok", ["grok", "xai"]],
    ["llama", ["llama"]],
  ];
  for (const [family, tokens] of checks) {
    if (tokens.some((token) => text.includes(token))) return family;
  }
  return provider.toLowerCase();
}

function toPanelModel(model: any, source: PanelModel["source"] = "current", agentDir?: string): PanelModel {
  const provider = String(model.provider ?? "");
  const id = String(model.id ?? model.model ?? "");
  const input = Array.isArray(model.input) ? model.input : [];
  return {
    provider,
    id,
    key: `${provider}/${id}`,
    family: familyFor(provider, id),
    contextWindow: Number(model.contextWindow ?? model.context_window ?? 0),
    maxTokens: Number(model.maxTokens ?? model.max_tokens ?? 0),
    reasoning: Boolean(model.reasoning),
    images: input.includes("image"),
    agentDir,
    source,
  };
}

export async function loadProfileModels(agentDir: string): Promise<PanelModel[]> {
  const expanded = expandTilde(agentDir);
  const modelsPath = path.join(expanded, "models.json");
  const authPath = path.join(expanded, "auth.json");
  if (!fs.existsSync(modelsPath)) return [];
  try {
    const sdk = (await import("@earendil-works/pi-coding-agent")) as any;
    if (sdk.ModelRuntime?.create) {
      const runtime = await sdk.ModelRuntime.create({ authPath, modelsPath, allowModelNetwork: false });
      const available = await runtime.getAvailable();
      return available.map((model: any) => toPanelModel(model, "profile", expanded));
    }
    // Pi <= 0.80.7 compatibility. Pi 0.80.8 replaced these factories with
    // the async ModelRuntime API above.
    if (sdk.AuthStorage?.create && sdk.ModelRegistry?.create) {
      const registry = sdk.ModelRegistry.create(sdk.AuthStorage.create(authPath), modelsPath);
      return registry.getAvailable().map((model: any) => toPanelModel(model, "profile", expanded));
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * Antigravity models the signed-in agy account offers. A panelist on one of
 * these runs the unmodified agy CLI with its own tools, not a Pi session.
 */
export function antigravityPanelModels(listed: AntigravityListedModel[]): PanelModel[] {
  return listed.map(({ slug }) => ({
    provider: ANTIGRAVITY_PROVIDER,
    id: slug,
    key: `${ANTIGRAVITY_PROVIDER}/${slug}`,
    family: familyFor(ANTIGRAVITY_PROVIDER, slug),
    contextWindow: 0,
    maxTokens: 0,
    reasoning: true,
    // Panel tasks reach agy as text only.
    images: false,
    source: "current" as const,
  }));
}

async function availablePanelModels(ctx: { modelRegistry: any; cwd: string }): Promise<PanelModel[]> {
  const config = loadPanelConfig(ctx.cwd);
  const models: PanelModel[] = ctx.modelRegistry.getAvailable().map((model: any) => toPanelModel(model));
  const profileDirs = config.modelProfileDirs ?? defaultProfileDirs();
  const [profileModels, antigravityModels] = await Promise.all([
    Promise.all(profileDirs.map((dir) => loadProfileModels(dir))),
    listAntigravityModels(),
  ]);
  for (const items of profileModels) models.push(...items);
  models.push(...antigravityPanelModels(antigravityModels));

  const seen = new Set<string>();
  return models.filter((model) => {
    const identity = `${model.key}\u0000${model.agentDir ?? "current"}`;
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function matchesPattern(model: PanelModel, rawPattern: string): boolean {
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern) return false;
  const fields = [model.key, model.id, model.provider, model.family].map((value) => value.toLowerCase());
  if (fields.includes(pattern)) return true;
  if (pattern.includes("*")) return fields.some((field) => globToRegex(pattern).test(field));
  return fields.some((field) => field.includes(pattern));
}

function resolveModel(models: PanelModel[], pattern: string): PanelModel | undefined {
  const exact = models.find((model) => matchesPattern(model, pattern) && [model.key, model.id].some((value) => value.toLowerCase() === pattern.toLowerCase()));
  return exact ?? models.find((model) => matchesPattern(model, pattern));
}

function uniqueModels(models: PanelModel[]): PanelModel[] {
  const seen = new Set<string>();
  return models.filter((model) => {
    if (seen.has(model.key)) return false;
    seen.add(model.key);
    return true;
  });
}

// Sign in with ChatGPT stores an OAuth credential for the openai provider; an
// API key stored or in the environment bills the API instead.
function hasOpenAISubscriptionAuth(agentDir: string | undefined): boolean {
  const dir = expandTilde(agentDir || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"));
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf8")) as Record<string, { type?: unknown } | undefined>;
    return auth.openai?.type === "oauth";
  } catch {
    return false;
  }
}

function isSubscriptionGpt(model: PanelModel): boolean {
  return model.provider === "openai-codex" || (model.provider === "openai" && hasOpenAISubscriptionAuth(model.agentDir));
}

// claude-bridge runs Claude Code on the Claude subscription; the anthropic
// provider bills an API key, or extra usage when signed in.
function isSubscriptionClaude(model: PanelModel): boolean {
  return model.provider === "claude-bridge";
}

function modelScore(model: PanelModel, currentFamily?: string, preferredRank = 999): number {
  const preference = preferredRank < 999 ? 100_000 - preferredRank * 1_000 : 0;
  const differentFamily = currentFamily && model.family !== currentFamily ? 10_000 : 0;
  const subscription = isSubscriptionGpt(model);
  // Prefer Sign in with ChatGPT over the legacy openai-codex route to the same plan.
  const subscriptionGpt = subscription ? (model.provider === "openai" ? 21_000 : 20_000) : 0;
  const apiRoutedGptPenalty = model.family === "gpt" && !subscription ? -20_000 : 0;
  const subscriptionClaude = isSubscriptionClaude(model) ? 20_000 : 0;
  // Gemini on the Antigravity plan beats API-billed Gemini routes.
  const subscriptionGemini = model.provider === ANTIGRAVITY_PROVIDER && model.family === "gemini" ? 20_000 : 0;
  const apiRoutedClaudePenalty =
    model.family === "claude" && !isSubscriptionClaude(model) && model.provider !== ANTIGRAVITY_PROVIDER ? -20_000 : 0;
  const reasoning = model.reasoning ? 500 : 0;
  const agyEffort = model.provider === ANTIGRAVITY_PROVIDER ? antigravityEffortRank(model.id) : 0;
  return preference + differentFamily + subscriptionGpt + apiRoutedGptPenalty + subscriptionClaude + apiRoutedClaudePenalty + subscriptionGemini + reasoning + agyEffort + Math.floor(model.contextWindow / 10_000) + Math.floor(model.maxTokens / 10_000);
}

function modelIsExcluded(model: PanelModel, config: PanelConfig): boolean {
  const exclusions = [...(config.excludeModels ?? []), ...(config.excludedModels ?? []), ...(config.exclusions ?? [])];
  return exclusions.some((pattern) => matchesPattern(model, pattern));
}

function orderedCandidates(models: PanelModel[], config: PanelConfig, current?: PanelModel, mode = "single"): PanelModel[] {
  const candidates = models.filter((model) => !modelIsExcluded(model, config));
  const preferred = mode === "compare" ? config.compareModels ?? config.preferredModels ?? [] : config.preferredModels ?? [];

  // Score each model once: scoring reads the profile's auth.json.
  const scores = new Map(candidates.map((model) => {
    const rank = preferred.findIndex((pattern) => matchesPattern(model, pattern));
    return [model, modelScore(model, current?.family, rank < 0 ? 999 : rank)] as const;
  }));
  return [...candidates].sort((a, b) => scores.get(b)! - scores.get(a)!);
}

export function selectModels(
  models: PanelModel[],
  config: PanelConfig,
  options: { current?: string; explicit?: string[]; mode?: string; count?: number; requiresImages?: boolean },
) {
  const current = options.current ? resolveModel(models, options.current) : undefined;
  const mode = options.mode === "compare" ? "compare" : "single";
  const eligible = options.requiresImages ? models.filter((model) => model.images) : models;
  const ordered = orderedCandidates(eligible, config, current, mode).filter((model) => model.key !== current?.key);
  const explicitPatterns = options.explicit?.map((pattern) => pattern.trim()).filter(Boolean) ?? [];
  const resolvedExplicit: PanelModel[] = [];
  const unresolvedExplicit: string[] = [];
  for (const pattern of explicitPatterns) {
    const normalized = pattern.toLowerCase();
    const exactKey = models.find((model) => model.key.toLowerCase() === normalized);
    if (exactKey) {
      const selectableExact = ordered.find((model) => model.key === exactKey.key);
      if (selectableExact) resolvedExplicit.push(selectableExact);
      else unresolvedExplicit.push(pattern);
      continue;
    }
    const exactId = ordered.find((model) => model.id.toLowerCase() === normalized);
    if (exactId) {
      resolvedExplicit.push(exactId);
      continue;
    }
    if (models.some((model) => model.id.toLowerCase() === normalized)) {
      unresolvedExplicit.push(pattern);
      continue;
    }
    const resolved = resolveModel(ordered, pattern);
    if (resolved) resolvedExplicit.push(resolved);
    else unresolvedExplicit.push(pattern);
  }
  const explicit = uniqueModels(resolvedExplicit);
  if (explicitPatterns.length > 0) return { selected: explicit, current, mode, unresolved: unresolvedExplicit };

  const count = Math.max(1, Math.min(8, options.count ?? config.defaultCompareCount ?? (mode === "compare" ? 3 : 1)));

  if (mode === "single") {
    const selected = ordered.find((model) => model.family !== current?.family) ?? ordered[0];
    return { selected: selected ? [selected] : [], current, mode, unresolved: [] };
  }

  const selected: PanelModel[] = [];
  const families = new Set<string>();
  for (const model of ordered) {
    if (selected.length >= count) break;
    if (!families.has(model.family)) {
      selected.push(model);
      families.add(model.family);
    }
  }
  // openai/X and openai-codex/X both run as the same subscription model, and
  // anthropic/X and claude-bridge/X as the same Claude model, so count them once.
  // Antigravity slugs name an effort tier (gemini-4-neon-high), which is the same model.
  const baseId = (model: PanelModel) => (model.provider === ANTIGRAVITY_PROVIDER ? antigravityBaseSlug(model.id) : model.id);
  const sameModel = (a: PanelModel, b: PanelModel) =>
    a.key === b.key ||
    (baseId(a) === baseId(b) &&
      ((isSubscriptionGpt(a) && isSubscriptionGpt(b)) ||
        (a.family === "claude" && b.family === "claude") ||
        (a.provider === ANTIGRAVITY_PROVIDER && b.provider === ANTIGRAVITY_PROVIDER)));
  for (const model of ordered) {
    if (selected.length >= count) break;
    if (!selected.some((item) => sameModel(item, model))) selected.push(model);
  }
  return { selected, current, mode, unresolved: [] };
}

function formatModel(model: PanelModel): string {
  const context = model.contextWindow ? ` ctx:${Math.round(model.contextWindow / 1000)}K` : "";
  const thinking = model.reasoning ? " thinking" : "";
  const imageCapability = model.images ? " vision" : " text-only";
  const profile = model.agentDir ? ` profile:${model.agentDir}` : model.provider === ANTIGRAVITY_PROVIDER ? " agy" : "";
  return `${model.key} (${model.family}${context}${thinking}${imageCapability}${profile})`;
}

export function formatModelList(models: PanelModel[], search?: string): string {
  const filtered = search ? models.filter((model) => matchesPattern(model, search)) : models;
  if (filtered.length === 0) return search ? `No panel models matched: ${search}` : "No available panel models.";
  const grouped = new Map<string, PanelModel[]>();
  for (const model of filtered) grouped.set(model.family, [...(grouped.get(model.family) ?? []), model]);
  const lines = [`Available panel models: ${filtered.length}`];
  for (const [family, items] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`\n## ${family}`);
    for (const model of items.sort((a, b) => a.key.localeCompare(b.key))) lines.push(`- ${formatModel(model)}`);
  }
  return lines.join("\n");
}

function panelPrompt(args: string): string {
  const trimmed = args.trim();
  return `Use the panel skill to run a second-opinion Pi panel for the current conversation.\n\nOriginal /panel arguments: ${trimmed || "(none)"}\n\nFollow the panel workflow: list/select models with panel_models or panel_select, then call subagent_run with agent=panelist. If the task requires inspecting an image, call panel_select with requiresImages=true and give the selected vision-capable child the exact local image path and question. If --compare is present, call subagent_parallel with panelist tasks using different task-specific models and synthesize the results. If no explicit task is provided, summarize the latest relevant user request, decisions, code/files, and open question from this conversation into the panelist prompt.`;
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("panel", {
    description: "Ask an alternate-model Pi panelist for a second opinion, or compare multiple models",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      const models = await availablePanelModels(ctx);

      if (["--help", "help", "-h"].includes(trimmed)) {
        pi.sendMessage({
          customType: "panel",
          display: true,
          content: [
            "Usage:",
            "  /panel                       Second opinion on the current conversation",
            "  /panel <task>                Second opinion on an explicit task/question",
            "  /panel <model> <task>        Use a specific model pattern",
            "  /panel --compare [task]      Compare 2-3 different model families",
            "  /panel --list [search]       List available models",
            "",
            "Optional config: ~/.pi/panel-config.json and .pi/panel-config.json",
          ].join("\n"),
        });
        return;
      }

      if (trimmed === "--list" || trimmed === "models" || trimmed.startsWith("--list ") || trimmed.startsWith("models ")) {
        const search = trimmed.replace(/^--list\s*/, "").replace(/^models\s*/, "").trim() || undefined;
        pi.sendMessage({ customType: "panel", display: true, content: formatModelList(models, search) });
        return;
      }

      if (ctx.isIdle()) pi.sendUserMessage(panelPrompt(trimmed));
      else pi.sendUserMessage(panelPrompt(trimmed), { deliverAs: "followUp" });
    },
  });

  pi.registerTool({
    name: "panel_models",
    label: "Panel Models",
    exposure: "deferred",
    description: "List available Pi models, plus Antigravity (agy) models when agy is installed and signed in, grouped by model family for the /panel second-opinion workflow.",
    parameters: Type.Object({
      search: Type.Optional(Type.String({ description: "Optional model/provider/family search pattern" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const models = await availablePanelModels(ctx);
      return {
        content: [{ type: "text", text: formatModelList(models, params.search) }],
        details: { models: models.filter((model) => !params.search || matchesPattern(model, params.search)) },
      };
    },
  });

  pi.registerTool({
    name: "panel_select",
    label: "Panel Select",
    exposure: "deferred",
    description: "Select alternate models for the /panel second-opinion workflow using runtime model discovery, optional panel config, and an image-capability requirement for vision tasks.",
    parameters: Type.Object({
      mode: Type.Optional(Type.String({ description: "single or compare. Defaults to single." })),
      currentModel: Type.Optional(Type.String({ description: "Current model as provider/model. Defaults to the active session model." })),
      models: Type.Optional(Type.Array(Type.String(), { description: "Explicit model patterns to resolve and use." })),
      count: Type.Optional(Type.Number({ description: "Number of models for compare mode. Defaults to config or 3." })),
      requiresImages: Type.Optional(Type.Boolean({ description: "Require selected models to accept image input. Use for image-dependent tasks." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const allModels = await availablePanelModels(ctx);
      const config = loadPanelConfig(ctx.cwd);
      const currentModel = params.currentModel ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
      const { selected, current, mode, unresolved } = selectModels(allModels, config, {
        current: currentModel,
        explicit: params.models,
        mode: params.mode,
        count: params.count,
        requiresImages: params.requiresImages,
      });

      const text = selected.length
        ? [
            `Panel mode: ${mode}`,
            current ? `Current model: ${formatModel(current)}` : undefined,
            params.requiresImages ? "Required capability: vision" : undefined,
            unresolved.length ? `Unresolved explicit pattern(s): ${unresolved.join(", ")}` : undefined,
            "Selected model(s):",
            ...selected.map((model) => `- ${formatModel(model)}`),
            "",
            "Use these values as `model` overrides in `subagent_run` or per-task overrides in `subagent_parallel`; include `agentDir` for any selected model that has a profile.",
          ]
            .filter(Boolean)
            .join("\n")
        : unresolved.length
          ? `No explicit panel model pattern matched${params.requiresImages ? " with vision capability" : ""}: ${unresolved.join(", ")}`
          : `No available models matched the panel selection criteria${params.requiresImages ? " with vision capability" : ""}.`;

      return { content: [{ type: "text", text }], details: { selected, current, mode, unresolved, config } };
    },
  });
}
