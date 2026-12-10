import { spawn } from "node:child_process";

const OPENROUTER_PUBLIC_MODELS_URL = "https://openrouter.ai/api/v1/models";
const OPENROUTER_USER_MODELS_URL = "https://openrouter.ai/api/v1/models/user";
const OPENROUTER_DEFAULT_REFERER = "https://runfusion.ai";
const OPENROUTER_DEFAULT_TITLE = "Fusion";
const ORCAROUTER_MODELS_URL = "https://api.orcarouter.ai/v1/models";
const ORCAROUTER_DEFAULT_BASE_URL = "https://api.orcarouter.ai/v1";
const NODECODE_MODELS_URL = "https://api.nodecode.ai/v1/models";
const NODECODE_DEFAULT_BASE_URL = "https://api.nodecode.ai/v1";
const NODECODE_MODELS_TIMEOUT_MS = 10_000;
const OPENCODE_MODELS_TIMEOUT_MS = 15_000;

type ModelConfig = {
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  contextWindow: number;
  maxTokens: number;
};

interface ModelRegistryLike {
  registerProvider: (name: string, config: {
    baseUrl: string;
    api: string;
    apiKey?: string;
    models: ModelConfig[];
    headers?: Record<string, string>;
    compat?: { openRouterRouting?: OpenRouterProviderPreferences };
  }) => void;
}

interface AuthStorageLike {
  getApiKey: (provider: string) => Promise<string | undefined>;
}

interface OpenRouterModelFilters {
  supported_parameters?: string[];
  output_modalities?: string[];
}

interface OpenRouterProviderPreferences {
  order?: string[];
  ignore?: string[];
  only?: string[];
  allow_fallbacks?: boolean;
  sort?: "price" | "throughput" | "latency";
  require_parameters?: boolean;
}

interface SettingsLike {
  openrouterModelSync?: boolean;
  orcarouterModelSync?: boolean;
  nodecodeModelSync?: boolean;
  opencodeGoModelSync?: boolean;
  openrouterAppAttribution?: { referer?: string; title?: string };
  openrouterModelFilters?: OpenRouterModelFilters;
  openrouterProviderPreferences?: OpenRouterProviderPreferences;
}

interface StartupSyncOptions {
  getSettings: () => Promise<SettingsLike>;
  authStorage: AuthStorageLike;
  modelRegistry: ModelRegistryLike;
  log: (scope: string, message: string) => void;
}

export type OpencodeGoRefreshResult = {
  registeredCount: number;
  reason?: "no-models-from-cli" | "cli-failed" | "disabled-by-settings";
  error?: string;
};

function parseCost(value?: string): number {
  const n = parseFloat(value || "0");
  return Number.isNaN(n) ? 0 : n * 1_000_000;
}

function toOpenRouterModels(json: {
  data?: Array<{
    id: string;
    name: string;
    context_length?: number;
    top_provider?: { max_completion_tokens?: number };
    pricing?: Record<string, string>;
    architecture?: { modality?: string; input_modalities?: string[] };
  }>;
}): ModelConfig[] {
  return (json.data || []).map((model) => {
    const id = (model.id || "").toLowerCase();
    const name = (model.name || "").toLowerCase();
    const reasoning = id.includes(":thinking")
      || id.includes("-r1")
      || id.includes("/r1")
      || id.includes("o1-")
      || id.includes("o3-")
      || id.includes("o4-")
      || id.includes("reasoner")
      || name.includes("thinking")
      || name.includes("reasoner");
    const hasVision = model.architecture?.input_modalities?.includes("image")
      ?? model.architecture?.modality?.includes("multimodal")
      ?? false;

    return {
      id: model.id,
      name: model.name || model.id,
      reasoning,
      input: hasVision ? ["text", "image"] : ["text"],
      cost: {
        input: parseCost(model.pricing?.prompt),
        output: parseCost(model.pricing?.completion),
        cacheRead: parseCost(model.pricing?.input_cache_read),
        cacheWrite: parseCost(model.pricing?.input_cache_write),
      },
      contextWindow: model.context_length || 128000,
      maxTokens: model.top_provider?.max_completion_tokens || 16384,
    };
  });
}

function withOpenRouterFilters(baseUrl: string, filters?: OpenRouterModelFilters): string {
  const url = new URL(baseUrl);
  if (filters?.supported_parameters?.length) {
    url.searchParams.set("supported_parameters", filters.supported_parameters.join(","));
  }
  if (filters?.output_modalities?.length) {
    url.searchParams.set("output_modalities", filters.output_modalities.join(","));
  }
  return url.toString();
}

function hasOpenRouterRoutingPreferences(preferences?: OpenRouterProviderPreferences): preferences is OpenRouterProviderPreferences {
  return Boolean(
    preferences
      && Object.values(preferences).some((value) => {
        if (Array.isArray(value)) {
          return value.length > 0;
        }
        return value !== undefined;
      }),
  );
}

async function syncOpenRouterModels(options: StartupSyncOptions, settings: SettingsLike): Promise<void> {
  const { authStorage, modelRegistry, log } = options;
  const apiKey = await authStorage.getApiKey("openrouter");
  const referer = settings.openrouterAppAttribution?.referer ?? OPENROUTER_DEFAULT_REFERER;
  const title = settings.openrouterAppAttribution?.title ?? OPENROUTER_DEFAULT_TITLE;
  const headers: Record<string, string> = {};
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  if (referer !== "") {
    headers["HTTP-Referer"] = referer;
  }
  if (title !== "") {
    headers["X-Title"] = title;
  }

  const fetchModels = async (url: string) => {
    const response = await fetch(withOpenRouterFilters(url, settings.openrouterModelFilters), { headers });
    return response;
  };

  const primaryUrl = apiKey ? OPENROUTER_USER_MODELS_URL : OPENROUTER_PUBLIC_MODELS_URL;
  let response = await fetchModels(primaryUrl);

  if (!response.ok && apiKey && primaryUrl === OPENROUTER_USER_MODELS_URL) {
    log("openrouter", `OpenRouter /models/user returned HTTP ${response.status}; falling back to public catalog`);
    response = await fetchModels(OPENROUTER_PUBLIC_MODELS_URL);
  }

  if (!response.ok) {
    log("openrouter", `Failed to sync models: HTTP ${response.status}`);
    return;
  }

  const json = await response.json() as {
    data?: Array<{
      id: string;
      name: string;
      context_length?: number;
      top_provider?: { max_completion_tokens?: number };
      pricing?: Record<string, string>;
      architecture?: { modality?: string; input_modalities?: string[] };
    }>;
  };

  const models = toOpenRouterModels(json);
  modelRegistry.registerProvider("openrouter", {
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "OPENROUTER_API_KEY",
    api: "openai-completions",
    models,
    headers: Object.keys(headers).filter((key) => key !== "Authorization").length > 0
      ? Object.fromEntries(Object.entries(headers).filter(([key]) => key !== "Authorization"))
      : undefined,
    compat: hasOpenRouterRoutingPreferences(settings.openrouterProviderPreferences)
      ? { openRouterRouting: settings.openrouterProviderPreferences }
      : undefined,
  });
  log("openrouter", `Synced ${models.length} models from OpenRouter API`);
}

/*
FNXC:OrcaRouterProvider 2026-08-21-14:00:
Fusion ships OrcaRouter as a named OpenAI-compatible gateway provider, mirroring
the OpenRouter catalog-sync pattern. OrcaRouter exposes a public `/v1/models`
catalog (same OpenAI shape as OpenRouter), so the same `toOpenRouterModels`
mapping is reused — the catalog returns prefixed model IDs
(`anthropic/claude-sonnet-5`, `deepseek/deepseek-v4-flash-0731`) that OrcaRouter
accepts verbatim on `POST /v1/chat/completions`. Registration uses
`api: "openai-completions"` and resolves its key from the `ORCAROUTER_API_KEY`
environment variable so operators can store a key without touching the
dashboard. Sync is gated by `orcarouterModelSync` (default true), and requests
carry the key only when present.
*/
async function syncOrcaRouterModels(options: StartupSyncOptions): Promise<void> {
  const { authStorage, modelRegistry, log } = options;
  const apiKey = await authStorage.getApiKey("orcarouter");
  const headers: Record<string, string> = {};
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const response = await fetch(ORCAROUTER_MODELS_URL, { headers });

  if (!response.ok) {
    log("orcarouter", `Failed to sync models: HTTP ${response.status}`);
    return;
  }

  const json = await response.json() as {
    data?: Array<{
      id: string;
      name: string;
      context_length?: number;
      top_provider?: { max_completion_tokens?: number };
      pricing?: Record<string, string>;
      architecture?: { modality?: string; input_modalities?: string[] };
    }>;
  };

  const models = toOpenRouterModels(json);
  modelRegistry.registerProvider("orcarouter", {
    baseUrl: ORCAROUTER_DEFAULT_BASE_URL,
    apiKey: "ORCAROUTER_API_KEY",
    api: "openai-completions",
    models,
  });
  log("orcarouter", `Synced ${models.length} models from OrcaRouter API`);
}

type NodecodeCatalogEntry = {
  id: string;
  name?: string;
  kind?: string;
  context_length?: number | null;
  max_output_tokens?: number | null;
  top_provider?: { max_completion_tokens?: number };
  pricing?: {
    input_per_million?: number | string;
    output_per_million?: number | string;
    cached_input_per_million?: number | string;
    cache_write_per_million?: number | string;
    prompt?: string;
    completion?: string;
    input_cache_read?: string;
    input_cache_write?: string;
  };
  architecture?: { modality?: string; input_modalities?: string[] };
};

function parsePerMillionCost(perMillion?: number | string, perToken?: string): number {
  if (typeof perMillion === "number" && Number.isFinite(perMillion)) {
    return perMillion;
  }
  if (typeof perMillion === "string" && perMillion.trim() !== "") {
    const parsed = Number.parseFloat(perMillion);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return parseCost(perToken);
}

/*
FNXC:NodecodeProvider 2026-12-10-11:00:
Fusion ships Nodecode as a named OpenAI-compatible provider, mirroring the
OrcaRouter startup catalog-sync pattern. Nodecode exposes a public `/v1/models`
catalog that includes both `kind: "chat"` models (such as `nodecode-cyber-v1`)
and non-chat entries (`kind: "image"` with null token limits), plus per-million
pricing fields on unauthenticated responses. Filtering to chat rows avoids
registering image-only endpoints in chat model pickers. Requests carry a bounded
AbortController deadline covering both headers and JSON body read so a stalled
response cannot block subsequent startup syncs, and an authenticated request
that returns a non-OK status falls back to the public catalog.
*/
export function toNodecodeModels(json: { data?: NodecodeCatalogEntry[] }): ModelConfig[] {
  return (json.data || [])
    .filter((model) => {
      if (!model || typeof model.id !== "string" || model.id.trim() === "") {
        return false;
      }
      if (typeof model.kind === "string" && model.kind.toLowerCase() !== "chat") {
        return false;
      }
      return true;
    })
    .map((model) => {
      const id = model.id.toLowerCase();
      const name = (model.name || "").toLowerCase();
      const reasoning = id === "nodecode-cyber-v1"
        || id.includes(":thinking")
        || id.includes("reasoner")
        || name.includes("thinking")
        || name.includes("reasoner");
      const hasVision = model.architecture?.input_modalities?.includes("image")
        ?? model.architecture?.modality?.includes("multimodal")
        ?? (id === "nodecode-cyber-v1");

      return {
        id: model.id,
        name: model.name || model.id,
        reasoning,
        input: hasVision ? ["text", "image"] : ["text"],
        cost: {
          input: parsePerMillionCost(model.pricing?.input_per_million, model.pricing?.prompt),
          output: parsePerMillionCost(model.pricing?.output_per_million, model.pricing?.completion),
          cacheRead: parsePerMillionCost(model.pricing?.cached_input_per_million, model.pricing?.input_cache_read),
          cacheWrite: parsePerMillionCost(model.pricing?.cache_write_per_million, model.pricing?.input_cache_write),
        },
        contextWindow: typeof model.context_length === "number" && model.context_length > 0
          ? model.context_length
          : 128000,
        maxTokens: typeof model.max_output_tokens === "number" && model.max_output_tokens > 0
          ? model.max_output_tokens
          : (model.top_provider?.max_completion_tokens || 16384),
      };
    });
}

async function fetchNodecodeCatalog(
  headers: Record<string, string>,
): Promise<{ ok: boolean; status: number; json?: { data?: NodecodeCatalogEntry[] } }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), NODECODE_MODELS_TIMEOUT_MS);
  try {
    const response = await fetch(NODECODE_MODELS_URL, { headers, signal: controller.signal });
    if (!response.ok) {
      return { ok: false, status: response.status };
    }
    const json = await response.json() as { data?: NodecodeCatalogEntry[] };
    return { ok: true, status: response.status, json };
  } finally {
    clearTimeout(timeout);
  }
}

async function syncNodecodeModels(options: StartupSyncOptions): Promise<void> {
  const { authStorage, modelRegistry, log } = options;
  const apiKey = await authStorage.getApiKey("nodecode");
  const headers: Record<string, string> = {};
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  let result = await fetchNodecodeCatalog(headers);
  if (!result.ok && apiKey) {
    log("nodecode", `Nodecode authenticated /models returned HTTP ${result.status}; falling back to public catalog`);
    result = await fetchNodecodeCatalog({});
  }

  if (!result.ok || !result.json) {
    log("nodecode", `Failed to sync models: HTTP ${result.status}`);
    return;
  }

  const models = toNodecodeModels(result.json);
  modelRegistry.registerProvider("nodecode", {
    baseUrl: NODECODE_DEFAULT_BASE_URL,
    apiKey: "NODECODE_API_KEY",
    api: "openai-completions",
    models,
  });
  log("nodecode", `Synced ${models.length} models from Nodecode API`);
}

export function normalizeOpencodeGoModel(modelId: string): ModelConfig {
  const trimmed = modelId.trim();
  // Strip the provider prefix (opencode/ or opencode-go/) — the Pi SDK
  // already routes requests by provider, and the OpenCode API expects the
  // bare model name (e.g. "deepseek-v4-flash", not "opencode-go/deepseek-v4-flash").
  const bareModel = trimmed.startsWith("opencode-go/")
    ? trimmed.slice("opencode-go/".length)
    : trimmed.startsWith("opencode/")
      ? trimmed.slice("opencode/".length)
      : trimmed;

  if (!bareModel) {
    throw new Error(`Invalid opencode-go model ID: "${modelId}" has no model name after provider prefix`);
  }

  return {
    id: bareModel,
    name: bareModel,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
  };
}

export function parseOpencodeModelsOutput(stdout: string): string[] {
  const ids = new Set<string>();
  const matches = stdout.matchAll(/\bopencode(?:-go)?\/[A-Za-z0-9._:-]+\b/g);
  for (const match of matches) {
    if (match[0]) {
      ids.add(match[0]);
    }
  }
  return [...ids];
}

export async function discoverOpencodeGoModels(apiKey?: string): Promise<string[]> {
  return await new Promise<string[]>((resolve, reject) => {
    const env: Record<string, string> = { ...process.env as Record<string, string> };
    if (apiKey) {
      env.OPENCODE_API_KEY = apiKey;
    }
    const proc = spawn("opencode", ["models", "opencode", "--refresh"], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`Timed out after ${OPENCODE_MODELS_TIMEOUT_MS}ms`));
    }, OPENCODE_MODELS_TIMEOUT_MS);

    proc.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });

    proc.once("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(stderr.trim() || `opencode exited with code ${code}`));
        return;
      }
      resolve(parseOpencodeModelsOutput(stdout));
    });
  });
}

export async function refreshOpencodeGoModels(options: {
  modelRegistry: ModelRegistryLike;
  log: (scope: string, message: string) => void;
  apiKey?: string;
}): Promise<OpencodeGoRefreshResult> {
  try {
    const { modelRegistry, log, apiKey } = options;
    const modelIds = await discoverOpencodeGoModels(apiKey);
    if (modelIds.length === 0) {
      log("opencode-go", "No models discovered from opencode CLI refresh");
      return { registeredCount: 0, reason: "no-models-from-cli" };
    }

    const normalized = modelIds.map(normalizeOpencodeGoModel);
    // Deduplicate: CLI can emit both "opencode/foo" and "opencode-go/foo"
    // which normalize to the same bare ID.
    const seen = new Set<string>();
    const models = normalized.filter((m) => {
      if (seen.has(m.id)) return false;
      seen.add(m.id);
      return true;
    });
    modelRegistry.registerProvider("opencode-go", {
      baseUrl: "https://api.opencode.ai/v1",
      apiKey: "OPENCODE_API_KEY",
      api: "openai-completions",
      models,
    });
    log("opencode-go", `Synced ${models.length} models from opencode CLI`);
    return { registeredCount: models.length };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.log("opencode-go", `Failed to sync models: ${message}`);
    return { registeredCount: 0, reason: "cli-failed", error: message };
  }
}

export async function syncStartupModels(options: StartupSyncOptions): Promise<void> {
  const settings = await options.getSettings();

  if (settings.openrouterModelSync !== false) {
    try {
      await syncOpenRouterModels(options, settings);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.log("openrouter", `Failed to sync models: ${message}`);
    }
  }

  if (settings.orcarouterModelSync !== false) {
    try {
      await syncOrcaRouterModels(options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.log("orcarouter", `Failed to sync models: ${message}`);
    }
  }

  if (settings.nodecodeModelSync !== false) {
    try {
      await syncNodecodeModels(options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.log("nodecode", `Failed to sync models: ${message}`);
    }
  }

  if (settings.opencodeGoModelSync !== false) {
    const opencodeGoApiKey = await options.authStorage.getApiKey("opencode-go") ?? await options.authStorage.getApiKey("opencode");
    await refreshOpencodeGoModels({ modelRegistry: options.modelRegistry, log: options.log, apiKey: opencodeGoApiKey });
  }
}

/**
 * Shared handler for the onApiKeySaved callback used by serve, daemon, and
 * dashboard. Resolves the opencode-go API key from auth storage (falling back
 * to the "opencode" provider ID) and triggers a model refresh, respecting the
 * opencodeGoModelSync setting.
 */
export async function handleOpencodeGoApiKeySaved(
  dashboardLegacyCredentialStorage: AuthStorageLike,
  store: { getSettings: () => Promise<SettingsLike> },
  modelRegistry: ModelRegistryLike,
  log: (scope: string, message: string) => void,
): Promise<OpencodeGoRefreshResult | undefined> {
  const settings = await store.getSettings();
  if (settings.opencodeGoModelSync === false) {
    return { registeredCount: 0, reason: "disabled-by-settings" };
  }
  const opencodeGoKey = await dashboardLegacyCredentialStorage.getApiKey("opencode-go") ?? await dashboardLegacyCredentialStorage.getApiKey("opencode");
  return await refreshOpencodeGoModels({ modelRegistry, log, apiKey: opencodeGoKey });
}
