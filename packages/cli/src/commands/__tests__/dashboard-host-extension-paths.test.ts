import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
  let settings: Record<string, unknown> = {};
  let globalSettings: Record<string, unknown> = {};
  let latestTui: FakeDashboardTui | undefined;
  let resolveTuiReady: ((tui: FakeDashboardTui) => void) | undefined;
  let tuiReady = new Promise<FakeDashboardTui>((resolve) => { resolveTuiReady = resolve; });

  class FakeDashboardTui {
    settingsPayloads: Array<Record<string, unknown>> = [];
    callbackPayloads: Array<Record<string, unknown>> = [];
    callbacks: Record<string, unknown> = {};
    interactiveData: Record<string, unknown> = {};
    boardScopedProjectPath: string | null = null;

    constructor() {
      latestTui = this;
      resolveTuiReady?.(this);
    }

    start = vi.fn(async () => undefined);
    stop = vi.fn(async () => undefined);
    setLoadingStatus = vi.fn();
    setSystemInfo = vi.fn();
    setReady = vi.fn();
    setTaskStats = vi.fn();
    setInteractiveData = vi.fn((data: Record<string, unknown>) => { this.interactiveData = data; });
    onBoardScopeChange = vi.fn();
    hydrateVitestKillSettings = vi.fn();
    log = vi.fn();
    setCallbacks = vi.fn((callbacks: Record<string, unknown>) => {
      this.callbackPayloads.push(callbacks);
      this.callbacks = callbacks;
    });
    setSettings = vi.fn((payload: Record<string, unknown>) => { this.settingsPayloads.push(payload); });
  }

  class FakeLogSink {
    setTUI = vi.fn();
    captureConsole = vi.fn();
    log = vi.fn();
    warn = vi.fn();
    error = vi.fn();
    getRecentEntries = vi.fn(() => []);
  }

  const listeners = new Map<string, Array<(...args: any[]) => void>>();
  const store: Record<string, any> = {
    on: (event: string, listener: (...args: any[]) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return store;
    },
    listenerCount: (event: string) => listeners.get(event)?.length ?? 0,
  };
  Object.assign(store, {
    init: vi.fn(async () => undefined),
    watch: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    getAsyncLayer: vi.fn(() => ({})),
    getFusionDir: vi.fn(() => "/repo/.fusion"),
    getRootDir: vi.fn(() => "/repo"),
    getSettings: vi.fn(async () => settings),
    updateSettings: vi.fn(async (patch: Record<string, unknown>) => {
      settings = { ...settings, ...patch };
    }),
    getGlobalSettingsStore: vi.fn(() => ({
      getSettings: vi.fn(async () => globalSettings),
      updateSettings: vi.fn(async () => undefined),
    })),
    getPluginStore: vi.fn(() => ({ init: vi.fn(async () => undefined) })),
    healthCheck: vi.fn(async () => ({ ok: true })),
    isBackendMode: vi.fn(() => false),
    listTasks: vi.fn(async () => []),
  });

  const appListeners = new Map<string, Array<(...args: any[]) => void>>();
  const app: Record<string, any> = {
    on: (event: string, listener: (...args: any[]) => void) => {
      appListeners.set(event, [...(appListeners.get(event) ?? []), listener]);
      return app;
    },
  };
  Object.assign(app, {
    listen: vi.fn(() => {
      queueMicrotask(() => appListeners.get("listening")?.forEach((listener) => listener()));
      return app;
    }),
    address: vi.fn(() => ({ port: 0 })),
    close: vi.fn(),
  });

  return {
    FakeDashboardTui,
    FakeLogSink,
    app,
    store,
    latestTui: () => latestTui,
    waitForTui: () => tuiReady,
    setSettings: (next: Record<string, unknown>) => { settings = next; },
    setGlobalSettings: (next: Record<string, unknown>) => { globalSettings = next; },
    reset: () => {
      settings = {};
      globalSettings = {};
      latestTui = undefined;
      resolveTuiReady = undefined;
      tuiReady = new Promise<FakeDashboardTui>((resolve) => { resolveTuiReady = resolve; });
      vi.clearAllMocks();
    },
  };
});

vi.mock("@fusion/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fusion/core")>();
  class NoopStore {
    init = vi.fn(async () => undefined);
    on = vi.fn();
    close = vi.fn(async () => undefined);
  }
  return {
    ...actual,
    createTaskStoreForBackend: vi.fn(async () => ({ taskStore: harness.store, shutdown: vi.fn(async () => undefined) })),
    AutomationStore: NoopStore,
    AgentStore: class extends NoopStore { listAgents = vi.fn(async () => []); },
    PluginLoader: class { loadAllPlugins = vi.fn(async () => ({ loaded: 0, errors: 0 })); getPluginSkills = vi.fn(() => []); },
    MissionStore: NoopStore,
    CentralCore: class {
      init = vi.fn(async () => undefined);
      listProjects = vi.fn(async () => []);
      listNodes = vi.fn(async () => []);
    },
    setHostTaskStore: vi.fn(),
    setDiagnosticDbHealthCheck: vi.fn(),
    setDiagnosticStoreListenerCheck: vi.fn(),
  };
});

vi.mock("@fusion/dashboard", () => {
  const ctor = vi.fn(function () { return {}; });
  return {
    createServer: vi.fn(() => harness.app),
    refreshAllCustomProviderModels: vi.fn(async () => ({ refreshed: 0, failed: 0, skipped: 0 })),
    stopAllDevServers: vi.fn(async () => undefined),
    AttachTicketStore: ctor,
    CliInputAttributionLog: ctor,
    CliConfirmAdvanceRegistry: ctor,
    CliRelaunchRegistry: ctor,
    GitHubClient: ctor,
    createDashboardMissionForgeReader: vi.fn(() => ({})),
    resolveGitLabClient: vi.fn(async () => ({ ok: false })),
    createSkillsAdapter: vi.fn(() => ({})),
    getCliPackageVersion: vi.fn(() => "0.0.0-test"),
    isUnresolvedCliPackageVersion: vi.fn(() => false),
    getProjectSettingsPath: vi.fn(() => "/repo/.fusion/settings.json"),
    loadTlsCredentialsFromEnv: vi.fn(() => undefined),
    registerGithubTrackingHook: vi.fn(),
  };
});

vi.mock("../dashboard-tui/index.js", () => ({
  DashboardTUI: harness.FakeDashboardTui,
  DashboardLogSink: harness.FakeLogSink,
  isTTYAvailable: vi.fn(() => true),
}));

vi.mock("../dashboard-startup-chain.js", () => ({
  DASHBOARD_STARTUP_STATUS: {
    initializingTaskStore: "Initializing task store…",
    initializingAgentStore: "Initializing agent store…",
    startingAgents: "Starting agents…",
    loadingExtensions: "Loading extensions…",
    startingEngine: "Starting engine…",
  },
  runTuiStartupPrelude: vi.fn(async (tui: { start: () => Promise<void>; setLoadingStatus: (status: string) => void }) => {
    await tui.start();
    tui.setLoadingStatus("Initializing task store…");
  }),
}));

const { runDashboard } = await import("../dashboard.js");

describe("runDashboard host extension paths", () => {
  beforeEach(() => harness.reset());

  it("includes the Claude CLI extension in host extension paths when useClaudeCli is enabled", async () => {
    harness.setGlobalSettings({ useClaudeCli: true });
    const { getHostExtensionPaths, setHostExtensionPaths } = await import("@fusion/engine");
    await runDashboard(0, { noEngine: true, noAuth: true });
    try {
      expect(getHostExtensionPaths().some((p) => /pi-claude-cli[\\/]index\.ts$/.test(p))).toBe(true);
    } finally {
      setHostExtensionPaths([]);
    }
  });
});
