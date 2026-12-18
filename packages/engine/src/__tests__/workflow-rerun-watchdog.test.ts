import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  WORKFLOW_RERUN_CAPACITY_RETRY,
  scheduleWorkflowRerun,
} from "../executor/workflow-rerun-watchdog.js";
import type { WorkflowRerunWatchdogDeps } from "../executor/workflow-rerun-watchdog.js";

const WATCHDOG_MS = 15_000;
const TASK_ID = "task-1";
const REVIEW_LANE = "in-review";
const WIP_LANE = "in-progress";

type Outcome = Awaited<ReturnType<WorkflowRerunWatchdogDeps["performWorkflowRerunBounce"]>>;
/** An outcome, or a promise that the test settles later to hold an attempt open. */
type BounceResult = Outcome | Promise<Outcome>;

function deferred(): { promise: Promise<Outcome>; resolve: (outcome: Outcome) => void } {
  let resolve!: (outcome: Outcome) => void;
  const promise = new Promise<Outcome>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function makeDeps(
  outcomes: BounceResult[],
  fallback: Outcome = "bounced",
  task: { paused: boolean; column: string } = { paused: false, column: REVIEW_LANE },
) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const callTimes: number[] = [];
  const bounce = vi.fn(async (): Promise<Outcome> => {
    callTimes.push(Date.now());
    return outcomes.length > 0 ? outcomes.shift()! : fallback;
  });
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
    resolveResumeLanes: vi.fn(async () => ({ wip: WIP_LANE })),
  };
  return { deps, timers, bounce, getTask, callTimes };
}

/** Fake time from scheduling until the last possible capacity retry has fired. */
function totalBackoffWindowMs(): number {
  let delay = WATCHDOG_MS;
  let total = WATCHDOG_MS;
  for (let attempt = 1; attempt < WORKFLOW_RERUN_CAPACITY_RETRY.maxAttempts; attempt += 1) {
    delay = Math.min(delay * 2, WORKFLOW_RERUN_CAPACITY_RETRY.maxDelayMs);
    total += delay;
  }
  return total;
}

const schedule = (deps: WorkflowRerunWatchdogDeps) => scheduleWorkflowRerun(deps, TASK_ID, "/wt", "bounced");

describe("workflow rerun watchdog: hand-off refused for capacity", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps retrying with backoff and succeeds once a slot frees", async () => {
    // The immediate bounce, the first watchdog attempt and the next retry are all refused for capacity.
    const { deps, timers, bounce } = makeDeps(["deferred-capacity", "deferred-capacity", "deferred-capacity", "bounced"]);

    schedule(deps);

    await vi.advanceTimersByTimeAsync(0);
    expect(bounce).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);
    expect(bounce).toHaveBeenCalledTimes(2);
    // A retry is pending and its handle is on record, so nothing else fights this chain for the card.
    expect(timers.has(TASK_ID)).toBe(true);

    // Still full: the delay doubles again, first 30s, then 60s.
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS * 2);
    expect(bounce).toHaveBeenCalledTimes(3);
    expect(timers.has(TASK_ID)).toBe(true);

    await vi.advanceTimersByTimeAsync(WATCHDOG_MS * 4);
    expect(bounce).toHaveBeenCalledTimes(4);
    expect(timers.has(TASK_ID)).toBe(false);
  });

  it("doubles the delay up to the cap and then gives up, saying so on the card", async () => {
    const { deps, timers, bounce, callTimes } = makeDeps([], "deferred-capacity");

    schedule(deps);
    await vi.advanceTimersByTimeAsync(totalBackoffWindowMs() + 1);

    // One immediate bounce, then one attempt per budgeted retry.
    expect(bounce).toHaveBeenCalledTimes(1 + WORKFLOW_RERUN_CAPACITY_RETRY.maxAttempts);
    expect(timers.has(TASK_ID)).toBe(false);

    const gaps = callTimes.slice(1).map((time, index) => time - callTimes[index]);
    const cap = WORKFLOW_RERUN_CAPACITY_RETRY.maxDelayMs;
    const doubling = [WATCHDOG_MS, WATCHDOG_MS * 2, WATCHDOG_MS * 4, WATCHDOG_MS * 8, WATCHDOG_MS * 16];
    expect(gaps.slice(0, doubling.length)).toEqual(doubling);
    expect(gaps.slice(doubling.length).every((gap) => gap === cap)).toBe(true);

    const messages = vi.mocked(deps.store.logEntry).mock.calls.map((call) => String(call[1]));
    expect(messages.some((message) => message.includes("the WIP lane stayed at capacity through"))).toBe(true);
  });

  it("stops at once on an outcome that is not a capacity refusal", async () => {
    const { deps, timers, bounce } = makeDeps(["deferred-capacity", "refused-no-remediation", "bounced"]);

    schedule(deps);
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);

    expect(bounce).toHaveBeenCalledTimes(2);
    expect(timers.has(TASK_ID)).toBe(false);

    // Nothing is scheduled: later time changes nothing.
    await vi.advanceTimersByTimeAsync(totalBackoffWindowMs());
    expect(bounce).toHaveBeenCalledTimes(2);
  });

  it("ends the retries when the chain is cancelled while a retry is pending", async () => {
    const { deps, bounce } = makeDeps([], "deferred-capacity");

    schedule(deps);
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);
    expect(bounce).toHaveBeenCalledTimes(2);

    deps.clearWorkflowRerunWatchdog(TASK_ID);

    await vi.advanceTimersByTimeAsync(totalBackoffWindowMs());
    expect(bounce).toHaveBeenCalledTimes(2);
  });

  it("does not install another retry when the chain is cancelled while an attempt is running", async () => {
    const held = deferred();
    const { deps, timers, bounce } = makeDeps(["deferred-capacity", held.promise], "deferred-capacity");

    schedule(deps);
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);
    expect(bounce).toHaveBeenCalledTimes(2);

    // The watchdog attempt is waiting on the bounce when the chain is cancelled.
    deps.clearWorkflowRerunWatchdog(TASK_ID);
    held.resolve("deferred-capacity");
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(totalBackoffWindowMs());
    expect(bounce).toHaveBeenCalledTimes(2);
    expect(timers.has(TASK_ID)).toBe(false);
  });

  it("lets a fresh schedule take over when it starts while an attempt is running", async () => {
    const held = deferred();
    const { deps, timers, bounce } = makeDeps(["deferred-capacity", held.promise], "bounced");

    schedule(deps);
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);
    expect(bounce).toHaveBeenCalledTimes(2);

    // A new chain starts while the old watchdog attempt is still waiting on its bounce.
    schedule(deps);
    held.resolve("deferred-capacity");
    await vi.advanceTimersByTimeAsync(0);
    expect(bounce).toHaveBeenCalledTimes(3);
    expect(timers.has(TASK_ID)).toBe(true);

    // The new chain owns the card: its watchdog bounces once, and the old chain adds no retry.
    await vi.advanceTimersByTimeAsync(totalBackoffWindowMs());
    expect(bounce).toHaveBeenCalledTimes(4);
    expect(timers.has(TASK_ID)).toBe(false);
  });

  it.each([1, 2])("releases the card when the pause state cannot be read on attempt %i", async (failingAttempt) => {
    const held = deferred();
    const { deps, timers, bounce } = makeDeps(["deferred-capacity", held.promise], "deferred-capacity");
    let reads = 0;
    deps.getExecutionPauseLabel = vi.fn(async () => {
      reads += 1;
      if (reads === failingAttempt) throw new Error("settings store unavailable");
      return null;
    });

    schedule(deps);
    if (failingAttempt === 2) {
      // Let the first watchdog attempt succeed up to its bounce, then fail the retry's read.
      held.resolve("deferred-capacity");
    }
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS * (failingAttempt === 2 ? 3 : 1));

    // The chain released its handle, so the card is not skipped for good.
    expect(timers.has(TASK_ID)).toBe(false);
    const calls = bounce.mock.calls.length;
    await vi.advanceTimersByTimeAsync(totalBackoffWindowMs());
    expect(bounce).toHaveBeenCalledTimes(calls);
  });

  it.each([WIP_LANE, "todo"])("leaves a card alone once it has moved on to %s", async (column) => {
    const { deps, timers, bounce, getTask } = makeDeps([], "deferred-capacity");

    schedule(deps);
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);
    expect(bounce).toHaveBeenCalledTimes(2);
    // A retry is pending, so the guard below is what stops it.
    expect(timers.has(TASK_ID)).toBe(true);

    getTask.mockResolvedValue({ id: TASK_ID, paused: false, column });

    await vi.advanceTimersByTimeAsync(totalBackoffWindowMs());
    expect(bounce).toHaveBeenCalledTimes(2);
    expect(timers.has(TASK_ID)).toBe(false);
  });
});
