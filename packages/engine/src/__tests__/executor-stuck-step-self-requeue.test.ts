/*
FNXC:StuckStepResume 2026-12-18-06:05:
When the stuck-task detector kills a silent executor session inside a workflow step, the executor
re-queues the task in place: same column, same node, same step, progress preserved. The graph
walk still ends with a failed `steps#N:step-execute` node because the implementation pass returned
without completing the step. `handleGraphFailure` honoured the in-place requeue marker only for
the legacy `execute` node, so the step-execute ending fell through to the terminal sink and parked
the card `failed` while its replacement run was already being dispatched. The card then held its
concurrency slot with no work on it (F14).

These cases pin the step-execute family to the same in-place recovery contract: the marker keeps
the card resumable in its WIP column, a guarded retry re-dispatches it once the graph releases its
claim, and a genuine step failure without the marker still terminalizes.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskDetail, WorkflowIr } from "@fusion/core";
import "./executor-test-helpers.js";
import { TaskExecutor } from "../executor.js";
import { createMockStore, resetExecutorMocks } from "./executor-test-helpers.js";

const now = "2026-12-18T00:00:00.000Z";
const WF = "builtin:coding";

function defaultIr(): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    nodes: [],
    edges: [],
    columns: [
      { id: "triage", label: "Triage", traits: [{ trait: "intake" }] },
      { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", label: "In Progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "in-review", label: "In Review", traits: [{ trait: "merge" }] },
      { id: "done", label: "Done", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

function makeTask(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: "FN-STUCK-STEP",
    title: "Silent executor inside a workflow step",
    description: "stuck-session recovery for a workflow step",
    column: "in-progress",
    dependencies: [],
    steps: [
      { name: "Step 1", status: "in-progress" },
      { name: "Step 2", status: "pending" },
    ],
    currentStep: 0,
    log: [],
    branch: "fusion/fn-stuck-step",
    baseBranch: "main",
    worktree: "/tmp/fusion-fn-stuck-step",
    status: null,
    error: null,
    paused: false,
    userPaused: false,
    autoMerge: true,
    mergeRetries: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as TaskDetail;
}

function harness(options: { task?: Partial<TaskDetail> } = {}) {
  const store = createMockStore();
  const task = makeTask(options.task);
  const selection = { workflowId: WF, stepIds: [] };
  store.getTask.mockResolvedValue(task);
  store.getSettings.mockResolvedValue({
    maxConcurrent: 2,
    maxWorktrees: 4,
    pollIntervalMs: 15_000,
    autoMerge: true,
  });
  store.recordRunAuditEvent = vi.fn().mockResolvedValue(undefined);
  store.getTaskWorkflowSelection = vi.fn(() => selection);
  store.getTaskWorkflowSelectionAsync = vi.fn(async () => selection);
  store.getWorkflowDefinition = vi.fn(async () => ({ id: WF, ir: defaultIr() }));
  store.updateTask.mockImplementation(async (_id: string, patch: Partial<TaskDetail>) => Object.assign(task, patch));
  store.updateTaskAtomic = vi.fn(async (_id: string, updater: (current: TaskDetail) => Partial<TaskDetail> | null) => {
    const updates = updater(task);
    if (updates) Object.assign(task, updates);
    return task;
  });
  const executor = new TaskExecutor(store, "/tmp/test");
  const execute = vi.spyOn(executor as any, "execute").mockResolvedValue(undefined);
  return { executor, store, task, execute };
}

function stuckStepExecuteFailure() {
  return {
    disposition: "failed" as const,
    outcome: "failure" as const,
    visitedNodeIds: ["steps#0:step-execute"],
    context: { "node:steps:value": "step-failed" },
  };
}

/** Mark the task the way the stuck-session in-place requeue does while the graph owns its routing claim. */
function markInPlaceRequeue(executor: TaskExecutor, taskId: string) {
  (executor as any).graphRouting.add(taskId);
  (executor as any).stuckSessionInPlaceResume.add(taskId);
}

describe("F14: a stuck-killed workflow step resumes in place instead of parking the card failed", () => {
  beforeEach(() => {
    resetExecutorMocks();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the card resumable in its WIP column and re-dispatches it after the graph claim is released", async () => {
    const { executor, store, task, execute } = harness();
    markInPlaceRequeue(executor, task.id);

    await (executor as any).handleGraphFailure(task, stuckStepExecuteFailure());
    /* The graph run's finally releases its routing claim after handleGraphFailure returns. */
    (executor as any).graphRouting.delete(task.id);
    await vi.advanceTimersByTimeAsync(0);

    expect(task).toMatchObject({
      column: "in-progress",
      status: null,
      error: null,
      currentStep: 0,
      steps: [
        { name: "Step 1", status: "in-progress" },
        { name: "Step 2", status: "pending" },
      ],
    });
    expect(store.updateTask).not.toHaveBeenCalledWith(
      task.id,
      expect.objectContaining({ status: "failed" }),
      expect.anything(),
    );
    expect(store.logEntry).toHaveBeenCalledWith(
      task.id,
      expect.stringContaining("stuck-session recovery preserved"),
      undefined,
      undefined,
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ id: task.id, column: "in-progress" }));
  });

  it("waits for the graph routing claim before re-dispatching", async () => {
    const { executor, task, execute } = harness();
    markInPlaceRequeue(executor, task.id);

    await (executor as any).handleGraphFailure(task, stuckStepExecuteFailure());
    await vi.advanceTimersByTimeAsync(0);
    expect(execute).not.toHaveBeenCalled();

    (executor as any).graphRouting.delete(task.id);
    await vi.advanceTimersByTimeAsync(250);

    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("still terminalizes a genuine step-execute failure with no in-place requeue marker", async () => {
    const { executor, store, task, execute } = harness();

    await (executor as any).handleGraphFailure(task, stuckStepExecuteFailure());
    await vi.advanceTimersByTimeAsync(0);

    expect(task).toMatchObject({
      status: "failed",
      error: "Workflow graph terminated with failure at node 'steps#0:step-execute'",
    });
    expect(store.logEntry).not.toHaveBeenCalledWith(
      task.id,
      expect.stringContaining("stuck-session recovery preserved"),
      undefined,
      undefined,
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not re-dispatch a paused or deleted card even when the marker is present", async () => {
    for (const hold of [{ deletedAt: now }, { userPaused: true }] as Array<Partial<TaskDetail>>) {
      resetExecutorMocks();
      const { executor, task, execute } = harness({ task: hold });
      markInPlaceRequeue(executor, task.id);

      await (executor as any).handleGraphFailure(task, stuckStepExecuteFailure());
      (executor as any).graphRouting.delete(task.id);
      await vi.advanceTimersByTimeAsync(250);

      expect(execute).not.toHaveBeenCalled();
    }
  });

  it("does not preserve a genuine step-failure repair recorded on the generic self-requeue marker", async () => {
    const { executor, store, task, execute } = harness();
    (executor as any).graphRouting.add(task.id);
    (executor as any).markGraphExecuteSelfRequeued(task.id);

    await (executor as any).handleGraphFailure(task, stuckStepExecuteFailure());
    (executor as any).graphRouting.delete(task.id);
    await vi.advanceTimersByTimeAsync(250);

    expect(task).toMatchObject({
      status: "failed",
      error: "Workflow graph terminated with failure at node 'steps#0:step-execute'",
    });
    expect(store.logEntry).not.toHaveBeenCalledWith(
      task.id,
      expect.stringContaining("stuck-session recovery preserved"),
      undefined,
      undefined,
    );
    expect(execute).not.toHaveBeenCalled();
  });
});
