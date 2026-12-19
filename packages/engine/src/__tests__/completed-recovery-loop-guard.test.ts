import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_CODING_WORKFLOW_IR } from "@fusion/core";
import "./executor-test-helpers.js";
import { TaskExecutor } from "../executor.js";
import { createMockStore } from "./executor-test-helpers.js";

/*
A completed card whose workflow-graph re-entry keeps failing on the same conflict/stale-base
reason (for example a close-out commit that cannot be rebased onto a moved main) stayed in the
WIP lane as failed and was re-dispatched by completed-task recovery every maintenance sweep.
Each pass ran the remediation session again and grew the branch. Recovery now bounds consecutive
identical-signature re-entries and parks the card with a clear operator-visible reason.
*/

const MAX_COMPLETED_RECOVERY_REENTRIES = 3;
const COMPLETED_RECOVERY_LOOP_PAUSE_REASON = "completed-recovery-loop-exhausted";
const NOW = "2026-07-30T00:00:00.000Z";
const GRAPH_FAILURE = "Workflow graph terminated with failure at node 'script-gate-remediation'";
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function completedTaskInProgress(overrides: Record<string, unknown> = {}) {
  const worktree = mkdtempSync(join(tmpdir(), "fusion-recovery-loop-"));
  tempDirs.push(worktree);
  return {
    id: "FN-RECOVERY-LOOP",
    title: "Completed card stuck on a conflicting close-out",
    description: "Completed work stranded in progress after a graph failure",
    column: "in-progress",
    status: "failed",
    error: GRAPH_FAILURE,
    worktree,
    branch: "fusion/fn-recovery-loop",
    steps: [{ name: "Implement", status: "done" }],
    currentStep: 0,
    dependencies: [],
    log: [],
    executionMode: "normal",
    enabledWorkflowSteps: ["plan-review", "code-review"],
    workflowStepResults: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function harness(taskOverrides: Record<string, unknown> = {}) {
  const store = createMockStore();
  let task: Record<string, unknown> = completedTaskInProgress(taskOverrides);
  let graphError = typeof task.error === "string" ? task.error : GRAPH_FAILURE;
  store.getTaskWorkflowSelectionAsync = vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: [] }));
  store.getWorkflowDefinition = vi.fn(async () => ({ ir: BUILTIN_CODING_WORKFLOW_IR }));
  store.getTask.mockImplementation(async () => ({ ...task }));
  store.updateTask.mockImplementation(async (_id: string, updates: Record<string, unknown>) => {
    task = { ...task, ...updates };
    return task;
  });
  store.updateTaskAtomic = vi.fn(async (
    _id: string,
    updater: (current: Record<string, unknown>) => Record<string, unknown> | null | Promise<Record<string, unknown> | null>,
  ) => {
    const patch = await updater({ ...task });
    if (patch) task = { ...task, ...patch };
    return { ...task };
  });
  store.moveTask.mockImplementation(async (_id: string, to: string) => {
    task = { ...task, column: to };
    return { ...task };
  });
  store.recordRunAuditEvent = vi.fn().mockResolvedValue(undefined);
  store.logEntry = vi.fn().mockResolvedValue(undefined);

  const executor = new TaskExecutor(store as never, "/repo");
  const executeWorkflowGraph = vi
    .spyOn(executor as unknown as { executeWorkflowGraph: (...a: unknown[]) => Promise<unknown> }, "executeWorkflowGraph")
    .mockImplementation(async () => {
      // A re-entered graph that hits the same conflict/gate failure again leaves the card failed in place.
      task = { ...task, status: "failed", error: graphError };
    });
  const handoffTaskToReview = vi
    .spyOn(executor as unknown as { handoffTaskToReview: (...a: unknown[]) => Promise<unknown> }, "handoffTaskToReview")
    .mockResolvedValue(undefined);
  const captureModifiedFiles = vi
    .spyOn(executor as unknown as { captureModifiedFiles: (...a: unknown[]) => Promise<string[]> }, "captureModifiedFiles")
    .mockResolvedValue([]);
  vi.spyOn(executor as unknown as { shouldDeferCompletionForGlobalPause: (...a: unknown[]) => Promise<boolean> }, "shouldDeferCompletionForGlobalPause")
    .mockResolvedValue(false);
  vi.spyOn(executor as unknown as { persistTokenUsage: (...a: unknown[]) => Promise<void> }, "persistTokenUsage")
    .mockResolvedValue(undefined);
  vi.spyOn(executor as unknown as { clearCompletedTaskWatchdog: (...a: unknown[]) => void }, "clearCompletedTaskWatchdog")
    .mockImplementation(() => undefined);
  vi.spyOn(executor as unknown as { signalTaskComplete: (...a: unknown[]) => void }, "signalTaskComplete")
    .mockImplementation(() => undefined);

  return {
    store,
    executor,
    executeWorkflowGraph,
    handoffTaskToReview,
    captureModifiedFiles,
    task: () => task,
    setGraphError: (next: string) => { graphError = next; task = { ...task, status: "failed", error: next }; },
  };
}

describe("completed-task recovery loop guard", () => {
  it("stops re-entering the graph after the same failed recovery signature repeats and parks with a clear reason", async () => {
    const h = harness();
    const results: boolean[] = [];
    for (let i = 0; i < MAX_COMPLETED_RECOVERY_REENTRIES + 2; i++) {
      const current = await h.store.getTask(h.task().id as string);
      results.push(await h.executor.recoverCompletedTask(current as never));
    }

    expect(h.executeWorkflowGraph).toHaveBeenCalledTimes(MAX_COMPLETED_RECOVERY_REENTRIES);
    expect(results.slice(0, MAX_COMPLETED_RECOVERY_REENTRIES)).toEqual(
      Array.from({ length: MAX_COMPLETED_RECOVERY_REENTRIES }, () => true),
    );
    expect(results.slice(MAX_COMPLETED_RECOVERY_REENTRIES)).toEqual(
      Array.from({ length: 2 }, () => false),
    );
    const final = h.task();
    expect(final.paused).toBe(true);
    expect(final.pausedReason).toBe(COMPLETED_RECOVERY_LOOP_PAUSE_REASON);
    expect(final.status).toBe("failed");
    expect(final.error).toContain("COMPLETED_RECOVERY_LOOP_EXHAUSTED");
    expect(final.error).toContain("script-gate-remediation");
    const logged = (h.store.logEntry as ReturnType<typeof vi.fn>).mock.calls.some(
      (call) => typeof call[1] === "string" && call[1].includes("COMPLETED_RECOVERY_LOOP_EXHAUSTED"),
    );
    expect(logged).toBe(true);
  });

  it.each([
    ["failure error", (task: Record<string, unknown>) => { task.error = "Workflow graph terminated with failure at node 'script-gate'"; }],
    ["step statuses", (task: Record<string, unknown>) => {
      task.steps = [{ name: "Implement", status: "done" }, { name: "Follow-up", status: "skipped" }];
    }],
    ["workflow step results", (task: Record<string, unknown>) => {
      task.workflowStepResults = [
        { workflowStepId: "plan-review", workflowStepName: "Plan Review", phase: "pre-merge", status: "passed", verdict: "APPROVE", reviewKind: "plan" },
      ];
    }],
    ["IR pin node", (task: Record<string, unknown>) => { task.workflowIrPinNodeId = "script-gate"; }],
  ])("resets the streak when %s changes", async (_label, mutate) => {
    const h = harness();
    await h.executor.recoverCompletedTask(await h.store.getTask(h.task().id as string) as never);
    await h.executor.recoverCompletedTask(await h.store.getTask(h.task().id as string) as never);
    expect(h.executeWorkflowGraph).toHaveBeenCalledTimes(2);
    expect(h.task().completedRecoveryLoopCount).toBe(2);

    mutate(h.task());
    const recovered = await h.executor.recoverCompletedTask(await h.store.getTask(h.task().id as string) as never);

    expect(recovered).toBe(true);
    expect(h.executeWorkflowGraph).toHaveBeenCalledTimes(3);
    expect(h.task().completedRecoveryLoopCount).toBe(1);
    expect(h.task().paused).toBeUndefined();
  });

  it("does not re-enter when the atomic streak update is rejected by a newer task state", async () => {
    const h = harness();
    h.captureModifiedFiles.mockImplementationOnce(async () => {
      // Another writer changes the failure state after the recovery snapshot was taken.
      h.task().error = "Workflow graph terminated with failure at node 'script-gate'";
      return [];
    });

    const recovered = await h.executor.recoverCompletedTask(await h.store.getTask(h.task().id as string) as never);

    expect(recovered).toBe(false);
    expect(h.executeWorkflowGraph).not.toHaveBeenCalled();
  });

  it("resets loop state when completed recovery hands the card to review", async () => {
    const h = harness({
      status: null,
      error: null,
      completedRecoveryLoopCount: 2,
      completedRecoveryLoopSignature: "{\"prior\":true}",
      workflowStepResults: [
        { workflowStepId: "plan-review", workflowStepName: "Plan Review", phase: "pre-merge", status: "passed", verdict: "APPROVE", reviewKind: "plan" },
        { workflowStepId: "code-review", workflowStepName: "Code Review", phase: "pre-merge", status: "passed", verdict: "APPROVE", reviewKind: "code" },
      ],
    });

    const recovered = await h.executor.recoverCompletedTask(h.task() as never);

    expect(recovered).toBe(true);
    expect(h.executeWorkflowGraph).not.toHaveBeenCalled();
    expect(h.handoffTaskToReview).toHaveBeenCalled();
    expect(h.task().completedRecoveryLoopCount ?? 0).toBe(0);
    expect(h.task().completedRecoveryLoopSignature == null).toBe(true);
  });
});
