import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

const fsSpies = vi.hoisted(() => ({ writeFileSync: vi.fn(), unlinkSync: vi.fn() }));
vi.mock("node:fs", () => ({
  existsSync: () => true,
  writeFileSync: fsSpies.writeFileSync,
  unlinkSync: fsSpies.unlinkSync,
}));

vi.mock("node:child_process", () => ({
  spawn: vi.fn(() => {
    const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = vi.fn();
    proc.pid = 4242;
    return proc;
  }),
}));

vi.mock("@agentclientprotocol/sdk", () => ({
  PROTOCOL_VERSION: 1,
  ndJsonStream: vi.fn(() => ({})),
  ClientSideConnection: vi.fn(function (this: Record<string, unknown>) {
    this.initialize = vi.fn(async () => ({ protocolVersion: 1 }));
    this.newSession = vi.fn(async () => ({ sessionId: "s1" }));
    this.prompt = vi.fn(async () => ({ stopReason: "end_turn" }));
  }),
}));

const { MockStream } = vi.hoisted(() => {
  const MockStream: unknown = vi.fn(function (this: Record<string, unknown>) {
    this._events = [] as unknown[];
    this.push = vi.fn((e: unknown) => { (this._events as unknown[]).push(e); });
    this.end = vi.fn();
  });
  return { MockStream };
});

vi.mock("@earendil-works/pi-ai", () => ({
  AssistantMessageEventStream: MockStream,
  calculateCost: vi.fn(),
}));

vi.mock("node:path", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:path")>();
  return {
    ...actual,
    isAbsolute: (p: string) => actual.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p),
  };
});

import { spawn } from "node:child_process";
import { streamViaAcp } from "../acp-driver.js";

const MODEL = { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" } as never;
const CTX = { messages: [{ role: "user", content: "hi" }] } as never;
const baseOpts = { cwd: "/tmp", mcpServers: [], bridgeEnv: { HOME: "/h", PATH: "/b" } };
const flush = () => new Promise((r) => setTimeout(r, 30));

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
function setPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { ...originalPlatform, value: platform });
}

async function spawnArgsFor(bridgePath: string) {
  vi.mocked(spawn).mockClear();
  streamViaAcp(MODEL, CTX, { ...baseOpts, bridgePath });
  await flush();
  return vi.mocked(spawn).mock.calls[0] as unknown as [string, string[], Record<string, unknown>];
}

describe("ACP bridge spawn on Windows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", originalPlatform);
  });

  it("runs a .cmd bridge through a shell and quotes a path with spaces", async () => {
    setPlatform("win32");
    const bridgePath = "C:\\Program Files\\Fusion\\claude-code-cli-acp.cmd";
    const [command, , options] = await spawnArgsFor(bridgePath);

    expect(options.shell).toBe(true);
    expect(command).toBe(`"${bridgePath}"`);
  });

  it("runs a .bat bridge through a shell (case-insensitive extension)", async () => {
    setPlatform("win32");
    const bridgePath = "C:\\tools\\bridge.BAT";
    const [command, , options] = await spawnArgsFor(bridgePath);

    expect(options.shell).toBe(true);
    expect(command).toBe(`"${bridgePath}"`);
  });

  it("spawns a Windows .exe bridge without a shell", async () => {
    setPlatform("win32");
    const bridgePath = "C:\\tools\\claude-code-cli-acp.exe";
    const [command, , options] = await spawnArgsFor(bridgePath);

    expect(options.shell).toBeFalsy();
    expect(command).toBe(bridgePath);
  });

  it("spawns a .cmd bridge without a shell on non-Windows", async () => {
    setPlatform("linux");
    const bridgePath = "/usr/local/bin/claude-code-cli-acp.cmd";
    const [command, , options] = await spawnArgsFor(bridgePath);

    expect(options.shell).toBeFalsy();
    expect(command).toBe(bridgePath);
  });
  it("terminates the shell bridge process tree with taskkill on Windows", async () => {
    setPlatform("win32");
    vi.mocked(spawn).mockClear();
    streamViaAcp(MODEL, CTX, { ...baseOpts, bridgePath: "C:\\tools\\bridge.cmd" });
    await flush();
    const taskkillCall = vi.mocked(spawn).mock.calls.find(([cmd]) => /taskkill\.exe$/i.test(String(cmd)));
    expect(taskkillCall).toBeDefined();
    expect(taskkillCall?.[1]).toEqual(expect.arrayContaining(["/F", "/T", "/PID", "4242"]));
  });

  it("refuses a Windows script path containing cmd.exe expansion characters", async () => {
    setPlatform("win32");
    vi.mocked(spawn).mockClear();
    const stream = streamViaAcp(MODEL, CTX, { ...baseOpts, bridgePath: "C:\\tools\\%PATH%\\bridge.cmd" }) as unknown as { _events: Array<Record<string, unknown>> };
    await flush();
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
    expect(stream._events.some((e) => JSON.stringify(e).includes("cmd.exe would expand"))).toBe(true);
  });
});
