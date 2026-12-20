import { describe, it, expect, vi, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

import { runAiMerge } from "../merge/merger-ai.js";
import { withBranchWriteProvenance } from "./branch-write-provenance-store-stub.js";

/*
 * F21 regression: a finished card whose branch holds commits was parked failed with
 * "branch had no net changes vs main" when its merge pass left the clean-room HEAD unchanged.
 * An unchanged HEAD is not evidence that the branch is empty; the branch still differs from the
 * integration tip, so the merge pass must be retried and must never be laundered into the
 * empty-branch failure lane.
 *
 * This module uses execFileSync with argv arrays (no shell) so the real-git fixture runs the same
 * on Windows and POSIX hosts.
 */

const RM = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as const;
const tracked = new Set<string>();

process.env.GIT_AUTHOR_NAME = "t";
process.env.GIT_AUTHOR_EMAIL = "t@t.t";
process.env.GIT_COMMITTER_NAME = "t";
process.env.GIT_COMMITTER_EMAIL = "t@t.t";
afterAll(() => {
  for (const dir of tracked) {
    try { rmSync(dir, RM); } catch { /* best effort */ }
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
}

/** A repo on `main` with one base commit + a task branch carrying one change. */
function initRepoWithBranch(branch = "fusion/fn-1"): { dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "fusion-f21-empty-merge-test-"));
  tracked.add(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "base.txt"), "base\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "base"]);

  git(dir, ["checkout", "-q", "-b", branch]);
  writeFileSync(join(dir, "feature.txt"), "feature work\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "feat: work"]);

  git(dir, ["checkout", "-q", "main"]);
  return { dir };
}

function realMergeAgent(branch: string) {
  return vi.fn(async (cwd: string) => {
    execFileSync("git", ["merge", "--squash", branch], { cwd, stdio: "pipe" });
    execFileSync("git", ["add", "-A"], { cwd, stdio: "pipe" });
    execFileSync("git", ["commit", "-q", "-m", "squash: feature"], { cwd, stdio: "pipe" });
  });
}

function makeStore(dir: string) {
  void dir;
  const task: any = {
    id: "FN-1",
    column: "in-review",
    status: null,
    branch: "fusion/fn-1",
    worktree: null,
    title: "do the thing",
    steps: [],
    enabledWorkflowSteps: [],
    baseBranch: undefined,
  };
  const logs: string[] = [];
  const store: any = {
    getTask: vi.fn(async () => task),
    getStaleReviewCallbackWaiverReceipts: vi.fn().mockResolvedValue([]),
    getProjectId: vi.fn().mockReturnValue("test-project"),
    getSettings: vi.fn(async () => ({ merger: { mode: "ai", maxReviewPasses: 1 } })),
    updateTask: vi.fn(withBranchWriteProvenance(async (_id: string, patch: Record<string, unknown>) => {
      Object.assign(task, patch);
      return task;
    })),
    updateTaskAtomic: vi.fn(async (_id: string, updater: (current: typeof task) => Record<string, unknown> | undefined) => {
      const patch = await updater(task);
      if (patch) Object.assign(task, patch);
      return task;
    }),
    moveTask: vi.fn(async (_id: string, column: string) => { task.column = column; return task; }),
    moveTaskIf: vi.fn(async (_id: string, column: string, predicate: (live: typeof task) => boolean | Promise<boolean>, options?: unknown) => {
      if (!await predicate(task)) return { moved: false, task };
      const movedTask = await store.moveTask(_id, column, options);
      return { moved: true, task: movedTask };
    }),
    emit: vi.fn(),
    logEntry: vi.fn(async (_id: string, message: string) => { logs.push(message); }),
    appendAgentLog: vi.fn(async (_id: string, message: string) => { logs.push(message); }),
    emitUsageEvent: vi.fn().mockResolvedValue(undefined),
    getBranchGroup: vi.fn(() => null),
    listTasksByBranchGroup: vi.fn(async () => [task]),
    recordRunAuditEvent: vi.fn(),
  };
  return { store, task, logs };
}

describe("runAiMerge empty-agent-noop guard (F21)", () => {
  it("retries the merge pass when the merge agent leaves HEAD unchanged on a branch with net changes", async () => {
    const { dir } = initRepoWithBranch();
    const { store, task, logs } = makeStore(dir);
    const realMerge = realMergeAgent("fusion/fn-1");
    let calls = 0;
    const mergeAgent = vi.fn(async (cwd: string, prompt: string) => {
      calls += 1;
      if (calls === 1) return; // transient no-op: leave HEAD at tipSha
      await realMerge(cwd, prompt);
    });
    const mainBefore = git(dir, ["rev-parse", "main"]);

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent,
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.merged).toBe(true);
    expect(mergeAgent).toHaveBeenCalledTimes(2);
    expect(git(dir, ["rev-parse", "main"])).not.toBe(mainBefore);
    expect(task.status).not.toBe("failed");
    expect(logs.some((line) => /without a squash commit .* retrying the merge pass/i.test(line))).toBe(true);
    expect(store.recordRunAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ mutationType: "task:empty-merge-finalize-blocked-no-landed-proof" }),
    );
  });

  it("does not fail a branch with net changes as no-net-changes when the merge agent never commits", async () => {
    const { dir } = initRepoWithBranch();
    const { store, task } = makeStore(dir);
    const mainBefore = git(dir, ["rev-parse", "main"]);
    const mergeAgent = vi.fn(async () => { /* never creates the squash commit */ });

    await expect(runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent,
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    })).rejects.toThrow(/without creating the squash commit/i);

    expect(mergeAgent.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(git(dir, ["rev-parse", "main"])).toBe(mainBefore);
    expect(task.status).not.toBe("failed");
    expect(task.error ?? "").not.toContain("no net changes");
    expect(store.recordRunAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ mutationType: "task:empty-merge-finalize-blocked-no-landed-proof" }),
    );
  });

  it("still refuses a zero-commits-ahead branch as a no-op without running the merge agent", async () => {
    const { dir } = initRepoWithBranch();
    git(dir, ["branch", "-f", "fusion/fn-1", "main"]);
    const { store } = makeStore(dir);
    const mainBefore = git(dir, ["rev-parse", "main"]);
    const mergeAgent = vi.fn(async () => { /* would build a squash if reached */ });

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent,
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(mergeAgent).not.toHaveBeenCalled();
    expect(result.noOp).toBe(true);
    expect(result.merged).toBe(false);
    expect(git(dir, ["rev-parse", "main"])).toBe(mainBefore);
  });

  it("treats a binary merge conflict as unresolved work, not an empty branch", async () => {
    const { dir } = initRepoWithBranch();
    git(dir, ["checkout", "-q", "fusion/fn-1"]);
    // Remove the fixture's unrelated feature.txt so only the conflicted binary decides the
    // merged tree; otherwise a tree difference from feature.txt would mask the conflict.
    rmSync(join(dir, "feature.txt"));
    writeFileSync(join(dir, "bin.dat"), Buffer.from([0, 1, 2, 3, 10]));
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "branch binary change"]);
    git(dir, ["checkout", "-q", "main"]);
    writeFileSync(join(dir, "bin.dat"), Buffer.from([0, 9, 9, 9, 10]));
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "main binary change"]);
    const { store, task } = makeStore(dir);
    const mainBefore = git(dir, ["rev-parse", "main"]);

    await expect(runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(async () => { /* nothing lands */ }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    })).rejects.toThrow(/without creating the squash commit/i);

    expect(git(dir, ["rev-parse", "main"])).toBe(mainBefore);
    expect(task.status).not.toBe("failed");
    expect(task.error ?? "").not.toContain("no net changes");
  });

  it("still blocks a net-zero reverted branch with no landed proof as operator review required", async () => {
    const { dir } = initRepoWithBranch();
    git(dir, ["checkout", "-q", "fusion/fn-1"]);
    rmSync(join(dir, "feature.txt"));
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "revert: undo the work (net-zero vs main)"]);
    git(dir, ["checkout", "-q", "main"]);
    const { store, task } = makeStore(dir);
    const mainBefore = git(dir, ["rev-parse", "main"]);

    const result = await runAiMerge(store, dir, "FN-1", { manual: true }, {
      mergeAgent: vi.fn(async () => { /* nothing lands */ }),
      reviewAgent: vi.fn(async () => "REVIEW_VERDICT: approve"),
    });

    expect(result.merged).toBe(false);
    expect(result.noOp).toBe(false);
    expect(result.error).toContain("operator review required");
    expect(task).toMatchObject({ column: "in-review", status: "failed", error: expect.stringContaining("operator review required") });
    expect(git(dir, ["rev-parse", "main"])).toBe(mainBefore);
  });
});
