import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  WORKFLOW_RERUN_CAPACITY_RETRY,
  scheduleWorkflowRerun,
} from "../executor/workflow-rerun-watchdog.js";
import type { WorkflowRerunWatchdogDeps } from "../executor/workflow-rerun-watchdog.js";

const WATCHDOG_MS = 15_000;
const TASK_ID = "task-1";

type Outcome = Awaited<ReturnType<WorkflowRerunWatchdogDeps["performWorkflowRerunBounce"]>>;

function makeDeps(
  outcomes: Outcome[],
  task: { paused: boolean; column: string } = { paused: false, column: "in-review" },
  fallback: Outcome = "bounced",
) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const bounce = vi.fn(async (): Promise<Outcome> => (outcomes.length > 0 ? outcomes.shift()! : fallback));
  const getTask = vi.fn(async () => ({ id: TASK_ID, paused: task.paused, column: task.column }));
  const deps: WorkflowRerunWatchdogDeps = {
    store: { getTask, logEntry: vi.fn(async () => undefined) } as unknown as WorkflowRerunWatchdogDeps["store"],
    workflowRerunWatchdogs: timers,
    workflowRerunWatchdogMs: WATCHDOG_MS,
    clearWorkflowRerunWatchdog: vi.fn((taskId: string) => {
      const handle = timers.get(taskId);
      if (!handle) return;
      clearTimeout(handle);
      timers.delete(taskId);
    }),
    performWorkflowRerunBounce: bounce,
    getExecutionPauseLabel: vi.fn(async () => null),
    resolveResumeLanes: vi.fn(async () => ({ wip: "in-progress" })),
  };
  return { deps, timers, bounce, getTask };
}

/** Total fake time from scheduling until the last possible capacity retry fires. */
function totalBackoffWindowMs(): number {
  let delay = WATCHDOG_MS;
  let total = WATCHDOG_MS;
  for (let attempt = 1; attempt < WORKFLOW_RERUN_CAPACITY_RETRY.maxAttempts; attempt += 1) {
    delay = Math.min(delay * 2, WORKFLOW_RERUN_CAPACITY_RETRY.maxDelayMs);
    total += delay;
  }
  return total;
}

describe("workflow rerun watchdog: hand-off refused for capacity", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps retrying with backoff and succeeds once a slot frees", async () => {
    // Immediate bounce, first watchdog attempt and the next retry are all refused for capacity.
    const { deps, timers, bounce } = makeDeps(["deferred-capacity", "deferred-capacity", "deferred-capacity", "bounced"]);

    scheduleWorkflowRerun(deps, TASK_ID, "/wt", "bounced");

    await vi.advanceTimersByTimeAsync(0);
    expect(bounce).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);
    expect(bounce).toHaveBeenCalledTimes(2);
    // The retry is pending: its handle sits in the watchdog map, so nothing else fights it for the card.
    expect(timers.has(TASK_ID)).toBe(true);

    // Second attempt: still full, so the delay doubles again (30s then 60s).
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS * 2);
    expect(bounce).toHaveBeenCalledTimes(3);
    expect(timers.has(TASK_ID)).toBe(true);

    await vi.advanceTimersByTimeAsync(WATCHDOG_MS * 4);
    expect(bounce).toHaveBeenCalledTimes(4);
    expect(timers.has(TASK_ID)).toBe(false);
  });

  it("gives up after the attempt budget when the lane never clears", async () => {
    const { deps, timers, bounce } = makeDeps([], { paused: false, column: "in-review" }, "deferred-capacity");

    scheduleWorkflowRerun(deps, TASK_ID, "/wt", "bounced");

    await vi.advanceTimersByTimeAsync(totalBackoffWindowMs() + 1);

    // One immediate bounce, then one attempt per budgeted retry.
    expect(bounce).toHaveBeenCalledTimes(1 + WORKFLOW_RERUN_CAPACITY_RETRY.maxAttempts);
    expect(timers.has(TASK_ID)).toBe(false);
    const messages = vi.mocked(deps.store.logEntry).mock.calls.map((call) => String(call[1]));
    expect(messages.some((message) => message.includes("the WIP lane stayed at capacity through"))).toBe(true);
  });

  it("stops at once on an outcome that is not a capacity refusal", async () => {
    const { deps, timers, bounce } = makeDeps(["deferred-capacity", "refused-no-remediation", "bounced"]);

    scheduleWorkflowRerun(deps, TASK_ID, "/wt", "bounced");

    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);

    expect(bounce).toHaveBeenCalledTimes(2);
    expect(timers.has(TASK_ID)).toBe(false);

    // Nothing is scheduled: later time changes nothing.
    await vi.advanceTimersByTimeAsync(totalBackoffWindowMs());
    expect(bounce).toHaveBeenCalledTimes(2);
  });

  it("a cancel while a retry is pending ends the retries", async () => {
    const { deps, bounce } = makeDeps([], { paused: false, column: "in-review" }, "deferred-capacity");

    scheduleWorkflowRerun(deps, TASK_ID, "/wt", "bounced");
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);
    expect(bounce).toHaveBeenCalledTimes(2);

    deps.clearWorkflowRerunWatchdog(TASK_ID);

    await vi.advanceTimersByTimeAsync(totalBackoffWindowMs());
    expect(bounce).toHaveBeenCalledTimes(2);
  });

  it("does not retry a card that moved on while it waited", async () => {
    const { deps, timers, bounce, getTask } = makeDeps([], { paused: false, column: "in-review" });

    scheduleWorkflowRerun(deps, TASK_ID, "/wt", "bounced");
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);
    expect(bounce).toHaveBeenCalledTimes(2);

    getTask.mockResolvedValue({ id: TASK_ID, paused: false, column: "in-progress" });

    await vi.advanceTimersByTimeAsync(WATCHDOG_MS * 2);
    expect(bounce).toHaveBeenCalledTimes(2);
    expect(timers.has(TASK_ID)).toBe(false);
  });

  it("caps the backoff delay", () => {
    let delay = WATCHDOG_MS;
    for (let attempt = 1; attempt < WORKFLOW_RERUN_CAPACITY_RETRY.maxAttempts; attempt += 1) {
      delay = Math.min(delay * 2, WORKFLOW_RERUN_CAPACITY_RETRY.maxDelayMs);
    }
    expect(delay).toBe(WORKFLOW_RERUN_CAPACITY_RETRY.maxDelayMs);
  });
});
