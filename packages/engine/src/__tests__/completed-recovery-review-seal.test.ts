import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_CODING_WORKFLOW_IR } from "@fusion/core";
import "./executor-test-helpers.js";
import { TaskExecutor } from "../executor.js";
import { createMockStore } from "./executor-test-helpers.js";

/*
A completed card carrying a current Code Review APPROVE was re-entered through the
workflow graph on recovery. When the node at the card's column (in-progress) is write-capable
and has no result row of its own, `beforeNodeExecution` refuses it with
`workspace-review-seal-required`, the graph fails, and self-healing retries the same re-entry
every maintenance interval. The approval already seals the tree, so recovery must hand the card
to review instead of re-entering the graph through sealed write-capable nodes.
*/

const NOW = "2026-07-30T00:00:00.000Z";
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function completedTaskInProgress(overrides: Record<string, unknown> = {}) {
  const worktree = mkdtempSync(join(tmpdir(), "fusion-seal-"));
  tempDirs.push(worktree);
  return {
    id: "FN-SEALED-RECOVERY",
    title: "Completed card with a sealed code review",
    description: "Completed work stranded in progress after a Code Review approval",
    column: "in-progress",
    worktree,
    branch: "fusion/fn-f15-seal",
    steps: [{ name: "Implement", status: "done" }],
    currentStep: 0,
    dependencies: [],
    log: [],
    executionMode: "normal",
    enabledWorkflowSteps: ["plan-review", "code-review"],
    workflowStepResults: [
      {
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        phase: "pre-merge",
        status: "passed",
        verdict: "APPROVE",
        reviewKind: "code",
      },
    ],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function harness(taskOverrides: Record<string, unknown> = {}) {
  const store = createMockStore();
  let task: Record<string, unknown> = completedTaskInProgress(taskOverrides);
  store.getTaskWorkflowSelectionAsync = vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: [] }));
  store.getWorkflowDefinition = vi.fn(async () => ({ ir: BUILTIN_CODING_WORKFLOW_IR }));
  store.getTask.mockImplementation(async () => ({ ...task }));
  store.updateTask.mockImplementation(async (_id: string, updates: Record<string, unknown>) => {
    task = { ...task, ...updates };
    return task;
  });
  store.moveTask.mockImplementation(async (_id: string, to: string) => {
    task = { ...task, column: to };
    return { ...task };
  });
  store.recordRunAuditEvent = vi.fn().mockResolvedValue(undefined);

  const executor = new TaskExecutor(store as never, "/repo");
  const executeWorkflowGraph = vi
    .spyOn(executor as unknown as { executeWorkflowGraph: (...a: unknown[]) => Promise<unknown> }, "executeWorkflowGraph")
    .mockResolvedValue(undefined);
  const handoffTaskToReview = vi
    .spyOn(executor as unknown as { handoffTaskToReview: (...a: unknown[]) => Promise<unknown> }, "handoffTaskToReview")
    .mockResolvedValue(undefined);
  const captureModifiedFiles = vi
    .spyOn(executor as unknown as { captureModifiedFiles: (...a: unknown[]) => Promise<string[]> }, "captureModifiedFiles")
    .mockResolvedValue([]);
  const shouldDeferCompletionForGlobalPause = vi
    .spyOn(executor as unknown as { shouldDeferCompletionForGlobalPause: (...a: unknown[]) => Promise<boolean> }, "shouldDeferCompletionForGlobalPause")
    .mockResolvedValue(false);
  vi.spyOn(executor as unknown as { persistTokenUsage: (...a: unknown[]) => Promise<void> }, "persistTokenUsage")
    .mockResolvedValue(undefined);
  vi.spyOn(executor as unknown as { clearCompletedTaskWatchdog: (...a: unknown[]) => void }, "clearCompletedTaskWatchdog")
    .mockImplementation(() => undefined);
  vi.spyOn(executor as unknown as { signalTaskComplete: (...a: unknown[]) => void }, "signalTaskComplete")
    .mockImplementation(() => undefined);

  return { store, executor, executeWorkflowGraph, handoffTaskToReview, captureModifiedFiles, shouldDeferCompletionForGlobalPause, task: () => task };
}

describe("completed-task recovery under a current Code Review approval", () => {
  it("hands a completed card with a current Code Review APPROVE to review instead of re-entering the graph", async () => {
    // plan-review has no passed row, so the enabled pre-merge gates are not all satisfied and
    // the old path re-entered the graph at the in-progress entry node.
    const h = harness();

    const recovered = await h.executor.recoverCompletedTask(h.task() as never);

    expect(recovered).toBe(true);
    expect(h.executeWorkflowGraph).not.toHaveBeenCalled();
    expect(h.handoffTaskToReview).toHaveBeenCalled();
  });

  it("still re-enters the graph when the only approval is stale for the current repository scope", async () => {
    const h = harness({
      repositoryScope: { repositories: ["repo1"], state: "confirmed", revision: 2, confirmedAt: NOW, confirmedBy: "workspace" },
      workflowStepResults: [
        {
          workflowStepId: "code-review",
          workflowStepName: "Code Review",
          phase: "pre-merge",
          status: "passed",
          verdict: "APPROVE",
          reviewKind: "code",
          repositoryScopeRevision: 1,
        },
      ],
    });

    const recovered = await h.executor.recoverCompletedTask(h.task() as never);

    expect(recovered).toBe(true);
    expect(h.executeWorkflowGraph).toHaveBeenCalled();
    expect(h.handoffTaskToReview).not.toHaveBeenCalled();
  });

  it("evaluates approval freshness from a fresh read rather than the completeness snapshot", async () => {
    const h = harness();
    const snapshot = h.task();
    const stale = completedTaskInProgress({
      repositoryScope: { repositories: ["repo1"], state: "confirmed", revision: 2, confirmedAt: NOW, confirmedBy: "workspace" },
      workflowStepResults: [
        {
          workflowStepId: "code-review",
          workflowStepName: "Code Review",
          phase: "pre-merge",
          status: "passed",
          verdict: "APPROVE",
          reviewKind: "code",
          repositoryScopeRevision: 1,
        },
      ],
    });
    let reads = 0;
    h.store.getTask.mockImplementation(async () => {
      reads += 1;
      // First read feeds the completeness check, second the execution-route lookup, third the approval check.
      return reads <= 2 ? { ...snapshot } : { ...stale };
    });

    const recovered = await h.executor.recoverCompletedTask(snapshot as never);

    expect(recovered).toBe(true);
    expect(h.executeWorkflowGraph).toHaveBeenCalled();
    expect(h.handoffTaskToReview).not.toHaveBeenCalled();
  });

  it("still re-enters the graph when the code review requested changes rather than approving", async () => {
    const h = harness({
      workflowStepResults: [
        {
          workflowStepId: "code-review",
          workflowStepName: "Code Review",
          phase: "pre-merge",
          status: "failed",
          verdict: "REVISE",
          reviewKind: "code",
        },
      ],
    });

    const recovered = await h.executor.recoverCompletedTask(h.task() as never);

    expect(recovered).toBe(true);
    expect(h.executeWorkflowGraph).toHaveBeenCalled();
    expect(h.handoffTaskToReview).not.toHaveBeenCalled();
  });

  it("still hands off to review when every enabled pre-merge gate is already satisfied", async () => {
    const h = harness({
      workflowStepResults: [
        {
          workflowStepId: "plan-review",
          workflowStepName: "Plan Review",
          phase: "pre-merge",
          status: "passed",
          verdict: "APPROVE",
          reviewKind: "plan",
        },
        {
          workflowStepId: "code-review",
          workflowStepName: "Code Review",
          phase: "pre-merge",
          status: "passed",
          verdict: "APPROVE",
          reviewKind: "code",
        },
      ],
    });

    const recovered = await h.executor.recoverCompletedTask(h.task() as never);

    expect(recovered).toBe(true);
    expect(h.executeWorkflowGraph).not.toHaveBeenCalled();
    expect(h.handoffTaskToReview).toHaveBeenCalled();
  });
});
