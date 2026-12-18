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
logged and released instead of retried forever.

FNXC:WorkflowRerunCapacityRetry 2026-12-18-04:10:
A retry chain owns the card only while the card is still in the column the chain was
scheduled in. A card that moved on (to the WIP lane, back to todo, anywhere else), was
paused or was archived is left alone.

The chain's identity is the timer it last fired from, and that timer stays in the
watchdog map for the whole life of the chain. An attempt awaits the bounce, and the
chain can be cancelled (`clearWorkflowRerunWatchdog`: pause, abort-in-flight) or
replaced (a fresh `scheduleWorkflowRerun`) while it does. The attempt therefore
re-checks the map after the await: if the handle on record is no longer its own, the
chain ends without installing another timer, so a cancelled chain can not restart and
an old chain can not overwrite a newer one's handle. `recoverCompletedTask` reads the
same map and leaves the card alone while a chain owns the hand-off.
*/
export const WORKFLOW_RERUN_CAPACITY_RETRY = {
  maxAttempts: 24,
  maxDelayMs: 5 * 60_000,
} as const;

type RerunTimer = ReturnType<typeof setTimeout>;

async function bounceWithCapacityRetry(
  deps: WorkflowRerunWatchdogDeps,
  params: {
    taskId: string;
    worktreePath: string;
    preserveResumeState: boolean;
    persistWorktreePath: boolean;
    initialDelayMs: number;
    /** The timer this chain last fired from. It stays in the watchdog map until the chain ends. */
    chainHandle: RerunTimer;
    /** The column the card was in when the chain was scheduled. */
    expectedColumn: string;
  },
): Promise<void> {
  const { taskId, worktreePath, preserveResumeState, persistWorktreePath, initialDelayMs, expectedColumn } = params;
  const maxAttempts = WORKFLOW_RERUN_CAPACITY_RETRY.maxAttempts;

  const releaseChain = (chainHandle: RerunTimer): void => {
    if (deps.workflowRerunWatchdogs.get(taskId) === chainHandle) {
      deps.workflowRerunWatchdogs.delete(taskId);
    }
  };

  const attempt = async (attemptNumber: number, delayMs: number, chainHandle: RerunTimer): Promise<void> => {
    if (attemptNumber > 1) {
      let pauseLabel: string | null;
      try {
        pauseLabel = await deps.getExecutionPauseLabel();
      } catch (err: unknown) {
        executorLog.error(`${taskId}: workflow rerun capacity retry could not read the pause state: ${err instanceof Error ? err.message : String(err)}`);
        releaseChain(chainHandle);
        return;
      }
      if (pauseLabel) {
        executorLog.log(`${taskId}: workflow rerun capacity retry skipped — ${pauseLabel} active`);
        releaseChain(chainHandle);
        return;
      }
      let liveTask: Task | null = null;
      try {
        liveTask = await deps.store.getTask(taskId);
      } catch (err: unknown) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        executorLog.warn(`${taskId}: workflow rerun capacity retry could not read task state: ${errorMessage}`);
        releaseChain(chainHandle);
        return;
      }
      if (!liveTask || liveTask.paused || liveTask.column !== expectedColumn) {
        releaseChain(chainHandle);
        return;
      }
    }

    let outcome: Awaited<ReturnType<WorkflowRerunWatchdogDeps["performWorkflowRerunBounce"]>>;
    try {
      outcome = await deps.performWorkflowRerunBounce(taskId, worktreePath, preserveResumeState, persistWorktreePath);
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      executorLog.error(`${taskId}: workflow rerun watchdog retry failed: ${errorMessage}`);
      releaseChain(chainHandle);
      return;
    }

    // The attempt awaited, so the chain may have been cancelled or replaced while it ran.
    if (deps.workflowRerunWatchdogs.get(taskId) !== chainHandle) {
      executorLog.log(`${taskId}: workflow rerun capacity retry stopped — the hand-off was cancelled or rescheduled while it ran`);
      return;
    }

    if (outcome === "bounced") {
      executorLog.warn(`${taskId}: workflow rerun watchdog retry succeeded`);
      releaseChain(chainHandle);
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
      releaseChain(chainHandle);
      return;
    }
    if (outcome === "refused-no-remediation") {
      executorLog.warn(`${taskId}: workflow rerun watchdog retry refused because no remediation work is pending`);
      await deps.store.logEntry(
        taskId,
        "Workflow rerun watchdog stopped — no pending remediation work",
        "The hand-off was refused rather than deferred; create remediation work before requesting another review-to-WIP move.",
      ).catch(() => undefined);
      releaseChain(chainHandle);
      return;
    }
    if (outcome !== "deferred-capacity") {
      executorLog.log(`${taskId}: workflow rerun watchdog retry deferred while pause is active`);
      releaseChain(chainHandle);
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
      releaseChain(chainHandle);
      return;
    }

    const nextDelayMs = Math.min(delayMs * 2, WORKFLOW_RERUN_CAPACITY_RETRY.maxDelayMs);
    executorLog.log(
      `${taskId}: workflow rerun watchdog retry deferred while the WIP lane is at capacity — ` +
      `retry ${attemptNumber + 1}/${maxAttempts} in ${Math.round(nextDelayMs / 1000)}s`,
    );
    const retryTimer = setTimeout(() => {
      void attempt(attemptNumber + 1, nextDelayMs, retryTimer);
    }, nextDelayMs);
    deps.workflowRerunWatchdogs.set(taskId, retryTimer);
  };

  await attempt(1, initialDelayMs, params.chainHandle);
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
    // This timer is the chain's identity: it stays in the watchdog map until the chain ends,
    // so a cancel or a fresh schedule during an attempt is seen after the await.
    const releaseChain = (): void => {
      if (deps.workflowRerunWatchdogs.get(taskId) === watchdog) {
        deps.workflowRerunWatchdogs.delete(taskId);
      }
    };

    try {
      const pauseLabel = await deps.getExecutionPauseLabel();
      if (pauseLabel) {
        executorLog.log(`${taskId}: workflow rerun watchdog skipped — ${pauseLabel} active`);
        releaseChain();
        return;
      }

      let currentTask: Task | null = null;
      try {
        currentTask = await deps.store.getTask(taskId);
      } catch (err: unknown) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        executorLog.warn(`${taskId}: workflow rerun watchdog could not read latest task state: ${errorMessage}`);
        releaseChain();
        return;
      }

      if (!currentTask || currentTask.paused
        || currentTask.column === (await deps.resolveResumeLanes(taskId)).wip) {
        releaseChain();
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

      await bounceWithCapacityRetry(deps, {
        taskId,
        worktreePath,
        preserveResumeState,
        persistWorktreePath,
        initialDelayMs: deps.workflowRerunWatchdogMs,
        chainHandle: watchdog,
        expectedColumn: currentTask.column,
      });
    } catch (err: unknown) {
      // The handle stays on record for the life of the chain, so a failure before the chain
      // releases it must release it here. Otherwise recoverCompletedTask skips the card for good.
      executorLog.error(`${taskId}: workflow rerun watchdog failed: ${err instanceof Error ? err.message : String(err)}`);
      releaseChain();
    }
  }, deps.workflowRerunWatchdogMs);

  deps.workflowRerunWatchdogs.set(taskId, watchdog);
}
