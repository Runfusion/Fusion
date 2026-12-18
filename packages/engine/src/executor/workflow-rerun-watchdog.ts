/**
 * FNXC:CodeOrganization 2026-08-03-21:25:
 * scheduleWorkflowRerun peeled from TaskExecutor (U4).
 * Immediate bounce + delayed watchdog retry when workflow rerun handoff stalls.
 *
 * FNXC:WorkflowLifecycleColumns 2026-07-30-21:40 (fleet): the INVERSE of the guard above — this one
 * SKIPS a card that is still executing. Note the direction: with the literal on a renamed board it
 * never matched, so a rerun could fire on a card mid-execution. A mechanical sweep of every
 * `!== "in-progress"` would fix the refusals and leave this admission in place.
 */
import type { Task, TaskStore } from "@fusion/core";
import { executorLog } from "../logger.js";

export type WorkflowRerunWatchdogDeps = {
  store: TaskStore;
  workflowRerunWatchdogs: Map<string, ReturnType<typeof setTimeout>>;
  workflowRerunWatchdogMs: number;
  clearWorkflowRerunWatchdog: (taskId: string) => void;
  performWorkflowRerunBounce: (
    taskId: string,
    worktreePath: string,
    preserveResumeState: boolean,
    persistWorktreePath?: boolean,
  ) => Promise<"bounced" | "skipped-pending" | "deferred-paused" | "deferred-capacity" | "refused-no-remediation">;
  getExecutionPauseLabel: () => Promise<string | null>;
  resolveResumeLanes: (taskId: string) => Promise<{ wip: string }>;
};

/*
FNXC:WorkflowRerunCapacityRetry 2026-12-18-03:12:
A review-to-WIP hand-off refused because the WIP lane is full must be retried until a
slot frees, not dropped. It used to be attempted twice (the immediate bounce and one
watchdog retry) and then dropped: on `deferred-capacity` both attempts only logged and
returned, so nothing re-drove the card once capacity came back. Measured on a live
board: a card sat untouched for 20 minutes after the lane was cleared and needed a manual move.

Keep retrying with a bounded backoff while the lane is full. Every other outcome
still stops on the spot. The delay doubles from the watchdog interval and is
capped, and the number of attempts is bounded, so a card whose lane never clears is
logged and released instead of retried forever. Each pending retry lives in the
same watchdog map, so the existing cancel paths (pause, abort-in-flight, a fresh
schedule) cancel it too, and `recoverCompletedTask` leaves the card alone while a
retry owns the hand-off.
*/
export const WORKFLOW_RERUN_CAPACITY_RETRY = {
  maxAttempts: 24,
  maxDelayMs: 5 * 60_000,
} as const;

async function bounceWithCapacityRetry(
  deps: WorkflowRerunWatchdogDeps,
  params: {
    taskId: string;
    worktreePath: string;
    preserveResumeState: boolean;
    persistWorktreePath: boolean;
    initialDelayMs: number;
  },
): Promise<void> {
  const { taskId, worktreePath, preserveResumeState, persistWorktreePath, initialDelayMs } = params;
  const maxAttempts = WORKFLOW_RERUN_CAPACITY_RETRY.maxAttempts;

  const attempt = async (attemptNumber: number, delayMs: number): Promise<void> => {
    if (attemptNumber > 1) {
      // The card may have moved on, been paused, or been archived while we waited.
      const pauseLabel = await deps.getExecutionPauseLabel();
      if (pauseLabel) {
        executorLog.log(`${taskId}: workflow rerun capacity retry skipped — ${pauseLabel} active`);
        return;
      }
      let liveTask: Task | null = null;
      try {
        liveTask = await deps.store.getTask(taskId);
      } catch (err: unknown) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        executorLog.warn(`${taskId}: workflow rerun capacity retry could not read task state: ${errorMessage}`);
        return;
      }
      if (!liveTask || liveTask.paused || liveTask.column === (await deps.resolveResumeLanes(taskId)).wip) {
        deps.workflowRerunWatchdogs.delete(taskId);
        return;
      }
    }

    let outcome: Awaited<ReturnType<WorkflowRerunWatchdogDeps["performWorkflowRerunBounce"]>>;
    try {
      outcome = await deps.performWorkflowRerunBounce(taskId, worktreePath, preserveResumeState, persistWorktreePath);
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      executorLog.error(`${taskId}: workflow rerun watchdog retry failed: ${errorMessage}`);
      return;
    }

    if (outcome === "bounced") {
      executorLog.warn(`${taskId}: workflow rerun watchdog retry succeeded`);
      return;
    }
    if (outcome === "skipped-pending") {
      // The original bounce is still mid-flight, which means *it* is the
      // one that's hung — not us. Log honestly so operators don't see a
      // false "succeeded" message while the task is actually stranded.
      executorLog.error(
        `${taskId}: workflow rerun watchdog retry skipped — original bounce still in flight after ${deps.workflowRerunWatchdogMs / 1000}s; task may be stuck`,
      );
      await deps.store.logEntry(
        taskId,
        `Workflow rerun watchdog retry skipped — original bounce still in flight after ${deps.workflowRerunWatchdogMs / 1000}s; task may be stuck`,
      ).catch(() => undefined);
      return;
    }
    if (outcome === "refused-no-remediation") {
      executorLog.warn(`${taskId}: workflow rerun watchdog retry refused because no remediation work is pending`);
      await deps.store.logEntry(
        taskId,
        "Workflow rerun watchdog stopped — no pending remediation work",
        "The hand-off was refused rather than deferred; create remediation work before requesting another review-to-WIP move.",
      ).catch(() => undefined);
      return;
    }
    if (outcome !== "deferred-capacity") {
      executorLog.log(`${taskId}: workflow rerun watchdog retry deferred while pause is active`);
      return;
    }

    if (attemptNumber >= maxAttempts) {
      executorLog.warn(
        `${taskId}: workflow rerun watchdog gave up after ${attemptNumber} attempts — the WIP lane stayed at capacity`,
      );
      await deps.store.logEntry(
        taskId,
        `Workflow rerun watchdog gave up — the WIP lane stayed at capacity through ${attemptNumber} attempts`,
        "The card still needs its review-to-WIP move. Free a slot or move it by hand.",
      ).catch(() => undefined);
      deps.workflowRerunWatchdogs.delete(taskId);
      return;
    }

    const nextDelayMs = Math.min(delayMs * 2, WORKFLOW_RERUN_CAPACITY_RETRY.maxDelayMs);
    executorLog.log(
      `${taskId}: workflow rerun watchdog retry deferred while the WIP lane is at capacity — ` +
      `retry ${attemptNumber + 1}/${maxAttempts} in ${Math.round(nextDelayMs / 1000)}s`,
    );
    const retryTimer = setTimeout(() => {
      // Same contract as the watchdog itself: a fired handle leaves the map, so
      // `recoverCompletedTask` does not keep skipping a card nobody is retrying.
      if (deps.workflowRerunWatchdogs.get(taskId) === retryTimer) {
        deps.workflowRerunWatchdogs.delete(taskId);
      }
      void attempt(attemptNumber + 1, nextDelayMs);
    }, nextDelayMs);
    deps.workflowRerunWatchdogs.set(taskId, retryTimer);
  };

  await attempt(1, initialDelayMs);
}

export function scheduleWorkflowRerun(
  deps: WorkflowRerunWatchdogDeps,
  taskId: string,
  worktreePath: string,
  successMessage: string,
  preserveResumeState: boolean = true,
  /*
  FNXC:ExternalExecutionCheckout 2026-08-09-22:43:
  When false, bounce must not write the operator external path into task.worktree.
  */
  persistWorktreePath: boolean = true,
): void {
  deps.clearWorkflowRerunWatchdog(taskId);

  setTimeout(async () => {
    try {
      const outcome = await deps.performWorkflowRerunBounce(taskId, worktreePath, preserveResumeState, persistWorktreePath);
      if (outcome === "bounced") {
        executorLog.log(successMessage);
      } else if (outcome === "skipped-pending") {
        executorLog.warn(`${taskId}: rerun bounce skipped — another bounce already in flight`);
      } else if (outcome === "deferred-capacity") {
        executorLog.log(`${taskId}: rerun bounce deferred while the WIP lane is at capacity`);
      } else {
        executorLog.log(`${taskId}: rerun bounce deferred while pause is active`);
      }
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      executorLog.error(`${taskId}: failed to schedule rerun bounce: ${errorMessage}`);
    }
  }, 0);

  const watchdog = setTimeout(async () => {
    deps.workflowRerunWatchdogs.delete(taskId);

    const pauseLabel = await deps.getExecutionPauseLabel();
    if (pauseLabel) {
      executorLog.log(`${taskId}: workflow rerun watchdog skipped — ${pauseLabel} active`);
      return;
    }

    let currentTask: Task | null = null;
    try {
      currentTask = await deps.store.getTask(taskId);
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      executorLog.warn(`${taskId}: workflow rerun watchdog could not read latest task state: ${errorMessage}`);
      return;
    }

    if (!currentTask || currentTask.paused
      || currentTask.column === (await deps.resolveResumeLanes(taskId)).wip) {
      return;
    }

    executorLog.warn(
      `${taskId}: workflow rerun watchdog fired after ${deps.workflowRerunWatchdogMs / 1000}s ` +
      `— task is still ${currentTask.column}; retrying handoff`,
    );
    await deps.store.logEntry(
      taskId,
      `Watchdog: workflow rerun handoff stalled for ${deps.workflowRerunWatchdogMs / 1000}s ` +
      `(still ${currentTask.column}) — retrying`,
    ).catch(() => undefined);

    try {
      await bounceWithCapacityRetry(deps, {
        taskId,
        worktreePath,
        preserveResumeState,
        persistWorktreePath,
        initialDelayMs: deps.workflowRerunWatchdogMs,
      });
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      executorLog.error(`${taskId}: workflow rerun watchdog retry failed: ${errorMessage}`);
    }
  }, deps.workflowRerunWatchdogMs);

  deps.workflowRerunWatchdogs.set(taskId, watchdog);
}
