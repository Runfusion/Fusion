import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

// Mock child_process.spawn before importing process-manager.
vi.mock("node:child_process", () => ({
  spawn: vi.fn(() => {
    const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
    proc.stdin = { write: vi.fn(), end: vi.fn() };
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.killed = false;
    proc.kill = vi.fn(() => {
      proc.killed = true;
    });
    proc.pid = 12345;
    return proc;
  }),
}));

const mocks = vi.hoisted(() => ({
  writeFileSync: vi.fn(),
  unlinkSync: vi.fn(),
  tmpdir: vi.fn(() => "/mock-tmp"),
}));

vi.mock("node:fs", () => ({
  writeFileSync: mocks.writeFileSync,
  unlinkSync: mocks.unlinkSync,
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
}));

vi.mock("node:os", () => ({
  tmpdir: mocks.tmpdir,
}));

import { spawn } from "node:child_process";
import {
  spawnClaude,
  buildClaudeSpawnArgs,
  cleanupSystemPromptFile,
  killAllProcesses,
} from "../process-manager";

function basename(p: string): string {
  return p.split(/[\\/]/).pop() ?? p;
}

describe("system prompt file transport", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.writeFileSync.mockReset();
    mocks.unlinkSync.mockReset();
    mocks.tmpdir.mockReturnValue("/mock-tmp");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes the prompt file via --append-system-prompt-file, not --append-system-prompt", () => {
    spawnClaude("claude-sonnet-4-5-20250929", "You are a helpful assistant.");
    const args = (spawn as any).mock.calls[0][1] as string[];
    const writtenPath = mocks.writeFileSync.mock.calls[0][0] as string;

    expect(mocks.writeFileSync).toHaveBeenCalledWith(writtenPath, "You are a helpful assistant.", "utf-8");
    expect(args).not.toContain("--append-system-prompt");
    const idx = args.indexOf("--append-system-prompt-file");
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe(writtenPath);
    expect(basename(writtenPath)).toMatch(new RegExp(`^pi-claude-cli-sysprompt-${process.pid}-[0-9a-f-]{36}\\.txt$`));
  });

  it("writes a distinct file per spawn so concurrent sessions do not overwrite each other", () => {
    spawnClaude("claude-sonnet-4-5-20250929", "prompt A");
    spawnClaude("claude-sonnet-4-5-20250929", "prompt B");
    const first = mocks.writeFileSync.mock.calls[0][0] as string;
    const second = mocks.writeFileSync.mock.calls[1][0] as string;
    expect(first).not.toBe(second);
    expect(mocks.writeFileSync).toHaveBeenNthCalledWith(1, first, "prompt A", "utf-8");
    expect(mocks.writeFileSync).toHaveBeenNthCalledWith(2, second, "prompt B", "utf-8");
  });

  it("omits both system prompt flags when no prompt is given", () => {
    spawnClaude("claude-sonnet-4-5-20250929");
    const args = (spawn as any).mock.calls[0][1] as string[];
    expect(args).not.toContain("--append-system-prompt");
    expect(args).not.toContain("--append-system-prompt-file");
    expect(mocks.writeFileSync).not.toHaveBeenCalled();
  });

  it("keeps a spawned prompt file until its claude process exits, then removes it", () => {
    spawnClaude("claude-sonnet-4-5-20250929", "prompt A");
    const file = mocks.writeFileSync.mock.calls[0][0] as string;
    const proc = (spawn as any).mock.results[0].value as EventEmitter;

    expect(mocks.unlinkSync).not.toHaveBeenCalled();
    proc.emit("exit", 0, null);
    expect(mocks.unlinkSync).toHaveBeenCalledWith(file);
  });

  it("a finishing turn does not delete another live turn's prompt file", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    spawnClaude("claude-sonnet-4-5-20250929", "slow prompt");
    const slowFile = mocks.writeFileSync.mock.calls[0][0] as string;

    vi.setSystemTime(new Date("2026-01-01T00:02:00Z"));
    cleanupSystemPromptFile();

    expect(mocks.unlinkSync).not.toHaveBeenCalledWith(slowFile);
  });

  it("sweeps stale files created without a spawned process once they pass the read window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    buildClaudeSpawnArgs("claude-sonnet-4-5-20250929", "old prompt");
    const oldFile = mocks.writeFileSync.mock.calls[0][0] as string;

    vi.setSystemTime(new Date("2026-01-01T00:02:00Z"));
    buildClaudeSpawnArgs("claude-sonnet-4-5-20250929", "fresh prompt");
    const freshFile = mocks.writeFileSync.mock.calls[1][0] as string;

    cleanupSystemPromptFile();

    expect(mocks.unlinkSync).toHaveBeenCalledWith(oldFile);
    expect(mocks.unlinkSync).not.toHaveBeenCalledWith(freshFile);
  });
  it("retains a file whose unlink fails temporarily and retries it on a later sweep", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    spawnClaude("claude-sonnet-4-5-20250929", "prompt");
    const file = mocks.writeFileSync.mock.calls[0][0] as string;
    const proc = (spawn as any).mock.results[0].value as EventEmitter;
    mocks.unlinkSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    });

    proc.emit("exit", 0, null);
    expect(mocks.unlinkSync).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date("2026-01-01T00:02:00Z"));
    cleanupSystemPromptFile();
    expect(mocks.unlinkSync).toHaveBeenCalledTimes(2);
    expect(mocks.unlinkSync).toHaveBeenLastCalledWith(file);
  });

  it("removes a partial file and rethrows when writing the prompt fails", () => {
    let partial: string | undefined;
    mocks.writeFileSync.mockImplementationOnce((file: string) => {
      partial = file;
      throw Object.assign(new Error("EFBIG"), { code: "EFBIG" });
    });

    expect(() => buildClaudeSpawnArgs("claude-sonnet-4-5-20250929", "prompt")).toThrow("EFBIG");
    expect(partial).toBeDefined();
    expect(mocks.unlinkSync).toHaveBeenCalledWith(partial);
  });

  it("removes live prompt files synchronously during parent exit teardown", () => {
    spawnClaude("claude-sonnet-4-5-20250929", "prompt");
    const file = mocks.writeFileSync.mock.calls[0][0] as string;

    killAllProcesses();

    expect(mocks.unlinkSync).toHaveBeenCalledWith(file);
  });
});
