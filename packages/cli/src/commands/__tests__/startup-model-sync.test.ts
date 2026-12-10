import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockSpawn } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  spawn: mockSpawn,
}));

import { normalizeOpencodeGoModel, parseOpencodeModelsOutput, refreshOpencodeGoModels, syncStartupModels, toNodecodeModels } from "../startup-model-sync.js";

type MockProcess = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
};

function createSpawnProcess(): MockProcess {
  const proc = new EventEmitter() as MockProcess;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = vi.fn();
  return proc;
}

describe("startup-model-sync", () => {
  beforeEach(() => {
    mockSpawn.mockReset();
  });

  function mockOpenRouterFetchSequence(...responses: Array<{ ok: boolean; status?: number; body?: unknown }>): void {
    const fetchMock = vi.fn();
    for (const response of responses) {
      fetchMock.mockResolvedValueOnce({
        ok: response.ok,
        status: response.status ?? (response.ok ? 200 : 500),
        json: vi.fn().mockResolvedValue(response.body ?? { data: [] }),
      });
    }
    // FNXC:ModelSync 2026-12-10-11:00: OrcaRouter and Nodecode syncs run
    // alongside OpenRouter by default; give trailing calls a benign empty
    // catalog response so single-provider tests do not consume undefined mocks.
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ data: [] }),
    });
    vi.stubGlobal("fetch", fetchMock);
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("syncs OpenRouter and opencode-go models", async () => {
    mockSpawn.mockImplementation(() => {
      const proc = createSpawnProcess();
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from("Models cache refreshed\nopencode/gpt-5\nopencode-go/custom\n"));
        proc.emit("exit", 0);
      });
      return proc;
    });

    mockOpenRouterFetchSequence({
      ok: true,
      body: { data: [{ id: "openai/gpt-4o", name: "GPT-4o", context_length: 128000 }] },
    });

    const registerProvider = vi.fn();
    const log = vi.fn();
    const run = syncStartupModels({
      getSettings: vi.fn().mockResolvedValue({ openrouterModelSync: true, opencodeGoModelSync: true }),
      authStorage: { getApiKey: vi.fn().mockResolvedValue("key") },
      modelRegistry: { registerProvider },
      log,
    });

    await run;

    expect(registerProvider).toHaveBeenCalledWith("openrouter", expect.objectContaining({ models: expect.any(Array) }));
    expect(registerProvider).toHaveBeenCalledWith("opencode-go", expect.objectContaining({
      models: expect.arrayContaining([
        expect.objectContaining({ id: "gpt-5" }),
        expect.objectContaining({ id: "custom" }),
      ]),
    }));
    expect(log).toHaveBeenCalledWith("openrouter", expect.stringContaining("Synced"));
    expect(log).toHaveBeenCalledWith("opencode-go", expect.stringContaining("Synced"));
  });

  it("respects disabled settings", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const registerProvider = vi.fn();

    await syncStartupModels({
      getSettings: vi.fn().mockResolvedValue({ openrouterModelSync: false, opencodeGoModelSync: false, orcarouterModelSync: false, nodecodeModelSync: false }),
      authStorage: { getApiKey: vi.fn() },
      modelRegistry: { registerProvider },
      log: vi.fn(),
    });

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(registerProvider).not.toHaveBeenCalled();
  });

  it("syncs OrcaRouter models as a named OpenAI-compatible provider", async () => {
    mockOpenRouterFetchSequence({ ok: true });

    const registerProvider = vi.fn();
    const log = vi.fn();
    await syncStartupModels({
      getSettings: vi.fn().mockResolvedValue({
        openrouterModelSync: false,
        orcarouterModelSync: true,
        opencodeGoModelSync: false,
      }),
      authStorage: { getApiKey: vi.fn().mockResolvedValue("sk-orca-test") },
      modelRegistry: { registerProvider },
      log,
    });

    const orcaRouterCall = registerProvider.mock.calls.find(([name]) => name === "orcarouter");
    expect(orcaRouterCall).toBeDefined();
    expect(orcaRouterCall?.[1]).toMatchObject({
      baseUrl: "https://api.orcarouter.ai/v1",
      apiKey: "ORCAROUTER_API_KEY",
      api: "openai-completions",
      models: expect.any(Array),
    });
    expect(log).toHaveBeenCalledWith("orcarouter", expect.stringContaining("Synced"));
  });

  it("sends an OrcaRouter bearer token when an API key is stored", async () => {
    mockOpenRouterFetchSequence({ ok: true });

    await syncStartupModels({
      getSettings: vi.fn().mockResolvedValue({
        openrouterModelSync: false,
        orcarouterModelSync: true,
        opencodeGoModelSync: false,
      }),
      authStorage: { getApiKey: vi.fn().mockResolvedValue("sk-orca-secret") },
      modelRegistry: { registerProvider: vi.fn() },
      log: vi.fn(),
    });

    const calls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.some(([url]) => String(url).includes("api.orcarouter.ai"))).toBe(true);
    const orcaCall = calls.find(([url]) => String(url).includes("api.orcarouter.ai"))!;
    expect(orcaCall?.[1]).toEqual({
      headers: { Authorization: "Bearer sk-orca-secret" },
    });
  });

  it("syncs Nodecode chat models, excludes non-chat models, and passes an abort signal", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({
        data: [
          {
            id: "nodecode-cyber-v1",
            name: "Cyber v1 (security model)",
            kind: "chat",
            context_length: 1048576,
            max_output_tokens: 131072,
            pricing: {
              input_per_million: 0.33,
              cached_input_per_million: 0.009,
              output_per_million: 1.32,
            },
          },
          {
            id: "nodecode-decide-v1",
            name: "Decide v1 (classifier model)",
            kind: "chat",
            context_length: 32768,
            max_output_tokens: 8192,
            pricing: {
              input_per_million: 0.04,
              cached_input_per_million: 0.04,
              output_per_million: 0.0,
            },
          },
          {
            id: "nodecode-image-v1",
            name: "Image v1 (image model)",
            kind: "image",
            context_length: null,
            max_output_tokens: null,
          },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const registerProvider = vi.fn();
    const log = vi.fn();
    await syncStartupModels({
      getSettings: vi.fn().mockResolvedValue({
        openrouterModelSync: false,
        orcarouterModelSync: false,
        nodecodeModelSync: true,
        opencodeGoModelSync: false,
      }),
      authStorage: { getApiKey: vi.fn().mockResolvedValue(undefined) },
      modelRegistry: { registerProvider },
      log,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.nodecode.ai/v1/models",
      expect.objectContaining({
        headers: {},
        signal: expect.any(AbortSignal),
      }),
    );
    expect(registerProvider).toHaveBeenCalledWith("nodecode", {
      baseUrl: "https://api.nodecode.ai/v1",
      apiKey: "NODECODE_API_KEY",
      api: "openai-completions",
      models: [
        {
          id: "nodecode-cyber-v1",
          name: "Cyber v1 (security model)",
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 0.33, output: 1.32, cacheRead: 0.009, cacheWrite: 0 },
          contextWindow: 1048576,
          maxTokens: 131072,
        },
        {
          id: "nodecode-decide-v1",
          name: "Decide v1 (classifier model)",
          reasoning: false,
          input: ["text"],
          cost: { input: 0.04, output: 0, cacheRead: 0.04, cacheWrite: 0 },
          contextWindow: 32768,
          maxTokens: 8192,
        },
      ],
    });
    expect(log).toHaveBeenCalledWith("nodecode", expect.stringContaining("Synced 2 models"));
  });

  it("sends Nodecode bearer token when stored and falls back to public catalog on HTTP 401", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: vi.fn().mockResolvedValue({ error: { code: "invalid_api_key" } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({
          data: [
            {
              id: "nodecode-cyber-v1",
              name: "Cyber v1 (security model)",
              kind: "chat",
              context_length: 1048576,
              max_output_tokens: 131072,
            },
          ],
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const registerProvider = vi.fn();
    const log = vi.fn();
    const fixtureToken = ["test", "nodecode", "token"].join("-");
    await syncStartupModels({
      getSettings: vi.fn().mockResolvedValue({
        openrouterModelSync: false,
        orcarouterModelSync: false,
        nodecodeModelSync: true,
        opencodeGoModelSync: false,
      }),
      authStorage: { getApiKey: vi.fn().mockResolvedValue(fixtureToken) },
      modelRegistry: { registerProvider },
      log,
    });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://api.nodecode.ai/v1/models",
      expect.objectContaining({
        headers: { Authorization: `Bearer ${fixtureToken}` },
        signal: expect.any(AbortSignal),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://api.nodecode.ai/v1/models",
      expect.objectContaining({
        headers: {},
        signal: expect.any(AbortSignal),
      }),
    );
    expect(log).toHaveBeenCalledWith("nodecode", expect.stringContaining("HTTP 401"));
    expect(registerProvider).toHaveBeenCalledWith("nodecode", expect.objectContaining({
      baseUrl: "https://api.nodecode.ai/v1",
      models: [expect.objectContaining({ id: "nodecode-cyber-v1", contextWindow: 1048576, maxTokens: 131072 })],
    }));
  });

  it("handles missing pricing fields on authenticated Nodecode model responses", () => {
    const models = toNodecodeModels({
      data: [
        { id: "nodecode-cyber-v1", kind: "chat", context_length: 1048576, max_output_tokens: 131072 },
        { id: "nodecode-image-v1", kind: "image", context_length: null, max_output_tokens: null },
      ],
    });
    expect(models).toHaveLength(1);
    expect(models[0]).toEqual({
      id: "nodecode-cyber-v1",
      name: "nodecode-cyber-v1",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1048576,
      maxTokens: 131072,
    });
  });

  it("sends default OpenRouter attribution headers", async () => {
    mockOpenRouterFetchSequence({ ok: true });

    await syncStartupModels({
      getSettings: vi.fn().mockResolvedValue({ openrouterModelSync: true, opencodeGoModelSync: false }),
      authStorage: { getApiKey: vi.fn().mockResolvedValue(undefined) },
      modelRegistry: { registerProvider: vi.fn() },
      log: vi.fn(),
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/v1/models"),
      expect.objectContaining({
        headers: expect.objectContaining({
          "HTTP-Referer": "https://runfusion.ai",
          "X-Title": "Fusion",
        }),
      }),
    );
  });

  it("uses custom OpenRouter attribution headers", async () => {
    mockOpenRouterFetchSequence({ ok: true });

    await syncStartupModels({
      getSettings: vi.fn().mockResolvedValue({
        openrouterModelSync: true,
        opencodeGoModelSync: false,
        openrouterAppAttribution: { referer: "https://example.com", title: "ExampleApp" },
      }),
      authStorage: { getApiKey: vi.fn().mockResolvedValue(undefined) },
      modelRegistry: { registerProvider: vi.fn() },
      log: vi.fn(),
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          "HTTP-Referer": "https://example.com",
          "X-Title": "ExampleApp",
        }),
      }),
    );
  });

  it("uses OpenRouter user models endpoint when API key is present", async () => {
    mockOpenRouterFetchSequence({ ok: true });

    await syncStartupModels({
      getSettings: vi.fn().mockResolvedValue({ openrouterModelSync: true, opencodeGoModelSync: false }),
      authStorage: { getApiKey: vi.fn().mockResolvedValue("key") },
      modelRegistry: { registerProvider: vi.fn() },
      log: vi.fn(),
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/v1/models/user"),
      expect.any(Object),
    );
  });

  it("falls back to public OpenRouter endpoint when user endpoint fails", async () => {
    const log = vi.fn();
    mockOpenRouterFetchSequence(
      { ok: false, status: 401 },
      { ok: true, body: { data: [] } },
    );

    await syncStartupModels({
      getSettings: vi.fn().mockResolvedValue({ openrouterModelSync: true, opencodeGoModelSync: false }),
      authStorage: { getApiKey: vi.fn().mockResolvedValue("key") },
      modelRegistry: { registerProvider: vi.fn() },
      log,
    });

    const calls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0]?.[0]).toContain("/api/v1/models/user");
    expect(calls[1]?.[0]).toContain("/api/v1/models");
    expect(log).toHaveBeenCalledWith("openrouter", expect.stringContaining("falling back"));
  });

  it("applies OpenRouter model filters as comma-joined query params", async () => {
    mockOpenRouterFetchSequence({ ok: true });

    await syncStartupModels({
      getSettings: vi.fn().mockResolvedValue({
        openrouterModelSync: true,
        opencodeGoModelSync: false,
        openrouterModelFilters: {
          supported_parameters: ["tools", "structured_outputs"],
          output_modalities: ["text"],
        },
      }),
      authStorage: { getApiKey: vi.fn().mockResolvedValue(undefined) },
      modelRegistry: { registerProvider: vi.fn() },
      log: vi.fn(),
    });

    const requestUrl = new URL((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string);
    expect(requestUrl.searchParams.get("supported_parameters")).toBe("tools,structured_outputs");
    expect(requestUrl.searchParams.get("output_modalities")).toBe("text");
  });

  it("passes OpenRouter routing compat and provider headers to model registry", async () => {
    mockOpenRouterFetchSequence({ ok: true });
    const registerProvider = vi.fn();

    await syncStartupModels({
      getSettings: vi.fn().mockResolvedValue({
        openrouterModelSync: true,
        opencodeGoModelSync: false,
        openrouterProviderPreferences: {
          order: ["openai"],
          allow_fallbacks: false,
          sort: "price",
          require_parameters: true,
        },
      }),
      authStorage: { getApiKey: vi.fn().mockResolvedValue("key") },
      modelRegistry: { registerProvider },
      log: vi.fn(),
    });

    expect(registerProvider).toHaveBeenCalledWith(
      "openrouter",
      expect.objectContaining({
        headers: {
          "HTTP-Referer": "https://runfusion.ai",
          "X-Title": "Fusion",
        },
        compat: {
          openRouterRouting: expect.objectContaining({
            order: ["openai"],
            allow_fallbacks: false,
            sort: "price",
            require_parameters: true,
          }),
        },
      }),
    );
  });

  it("returns refresh result for opencode-go happy path", async () => {
    mockSpawn.mockImplementation(() => {
      const proc = createSpawnProcess();
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from("Models cache refreshed\nopencode/gpt-5\n"));
        proc.emit("exit", 0);
      });
      return proc;
    });

    const registerProvider = vi.fn();
    const result = await refreshOpencodeGoModels({ modelRegistry: { registerProvider }, log: vi.fn() });

    expect(result).toEqual({ registeredCount: 1 });
    expect(registerProvider).toHaveBeenCalledWith("opencode-go", expect.objectContaining({
      models: [expect.objectContaining({ id: "gpt-5" })],
    }));
  });

  it("returns no-models reason when cli output has no models", async () => {
    mockSpawn.mockImplementation(() => {
      const proc = createSpawnProcess();
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from("Models cache refreshed\n"));
        proc.emit("exit", 0);
      });
      return proc;
    });

    const result = await refreshOpencodeGoModels({ modelRegistry: { registerProvider: vi.fn() }, log: vi.fn() });
    expect(result).toEqual({ registeredCount: 0, reason: "no-models-from-cli" });
  });

  it("returns cli-failed reason when spawn errors", async () => {
    mockSpawn.mockImplementation(() => {
      const proc = createSpawnProcess();
      queueMicrotask(() => proc.emit("error", new Error("spawn opencode ENOENT")));
      return proc;
    });

    const result = await refreshOpencodeGoModels({ modelRegistry: { registerProvider: vi.fn() }, log: vi.fn() });
    expect(result.registeredCount).toBe(0);
    expect(result.reason).toBe("cli-failed");
    expect(result.error).toContain("ENOENT");
  });

  it("logs failures and continues", async () => {
    mockSpawn.mockImplementation(() => {
      const proc = createSpawnProcess();
      queueMicrotask(() => {
        proc.stderr.emit("data", Buffer.from("provider unavailable"));
        proc.emit("exit", 1);
      });
      return proc;
    });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network")));
    const log = vi.fn();

    const run = syncStartupModels({
      getSettings: vi.fn().mockResolvedValue({ openrouterModelSync: true, opencodeGoModelSync: true }),
      authStorage: { getApiKey: vi.fn().mockResolvedValue(undefined) },
      modelRegistry: { registerProvider: vi.fn() },
      log,
    });

    await run;

    expect(log).toHaveBeenCalledWith("openrouter", expect.stringContaining("Failed to sync models"));
    expect(log).toHaveBeenCalledWith("opencode-go", expect.stringContaining("Failed to sync models"));
  });

  it("parses model ids from opencode CLI output", () => {
    expect(parseOpencodeModelsOutput("Models cache refreshed\nopencode/gpt-5\nfoo\nopencode-go/custom\n")).toEqual([
      "opencode/gpt-5",
      "opencode-go/custom",
    ]);
  });

  it("deduplicates models when CLI emits both prefix forms", async () => {
    mockSpawn.mockImplementation(() => {
      const proc = createSpawnProcess();
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from("opencode/foo\nopencode-go/foo\nopencode/bar\n"));
        proc.emit("exit", 0);
      });
      return proc;
    });

    const registerProvider = vi.fn();
    await refreshOpencodeGoModels({ modelRegistry: { registerProvider }, log: vi.fn() });

    expect(registerProvider).toHaveBeenCalledWith("opencode-go", expect.objectContaining({
      models: [
        expect.objectContaining({ id: "foo" }),
        expect.objectContaining({ id: "bar" }),
      ],
    }));
  });

  it("throws on empty model ID after prefix stripping", () => {
    expect(() => normalizeOpencodeGoModel("opencode/")).toThrow("no model name");
    expect(() => normalizeOpencodeGoModel("opencode-go/")).toThrow("no model name");
  });

  it("accepts apiKey and passes it as env var to spawn", async () => {
    mockSpawn.mockImplementation(() => {
      const proc = createSpawnProcess();
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from("opencode/foo\n"));
        proc.emit("exit", 0);
      });
      return proc;
    });

    const registerProvider = vi.fn();
    await refreshOpencodeGoModels({ modelRegistry: { registerProvider }, log: vi.fn(), apiKey: "test-key" });

    expect(mockSpawn).toHaveBeenCalledWith(
      "opencode",
      ["models", "opencode", "--refresh"],
      expect.objectContaining({
        env: expect.objectContaining({ OPENCODE_API_KEY: "test-key" }),
      }),
    );
  });
});
