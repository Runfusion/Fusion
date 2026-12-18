import { exec } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { isFusionDeletableBranch, type Task, type TaskStore } from "@fusion/core";
import { activeSessionRegistry } from "../agents/active-session-registry.js";
import { moveTaskToContainedBackwardTarget } from "../execution/lifecycle-move.js";
import {
  classifyForeignOnlyContamination,
  reanchorBranchToBase,
} from "../execution/branch-conflicts.js";
import type { RunAuditor } from "../util/run-audit.js";
import { isUsableTaskWorktree } from "../worktree/worktree-pool.js";

const execAsync = promisify(exec);
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 10 * 1024 * 1024;

function quote(value: string): string {
  // FNXC:WindowsCmdQuoting 2026-12-18-04:55: child_process.exec runs through cmd.exe on Windows, which does not strip single
  // quotes, so quote for cmd.exe there and keep single quotes on POSIX. cmd.exe does not treat a backslash as an
  // escape either: a double quote inside the value would end the quoted part and let a cmd.exe operator start
  // another command. Refuse that combination.
  if (process.platform === "win32") {
    if (value.includes('"') && /[&|<>^()]/.test(value)) {
      throw new Error(`Cannot quote for cmd.exe: the value mixes a double quote with an operator: ${value}`);
    }
    return `"${value.replace(/"/g, '\\"')}"`;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface RecoverForeignOnlyContaminationDeps {
  repoDir: string;
  taskStore: TaskStore;
  runAudit: RunAuditor;
  integrationBranch: string;
}

export interface RecoverForeignOnlyContaminationResult {
  recovered: boolean;
  subtype?: "reanchor" | "branch-discard";
  reason?: string;
}

export async function recoverForeignOnlyContamination(
  task: Task,
  deps: RecoverForeignOnlyContaminationDeps,
): Promise<RecoverForeignOnlyContaminationResult> {
  if (!task.branch || !task.worktree) return { recovered: false, reason: "missing-branch-or-worktree" };

  const baseSha = task.baseCommitSha ?? task.baseBranch ?? task.executionStartBranch ?? deps.integrationBranch;
  if (!baseSha) {
    await deps.runAudit.database({
      type: "task:auto-recover-foreign-only-contamination-skipped",
      target: task.id,
      metadata: { reason: "baseSha-unresolved" },
    });
    return { recovered: false, reason: "baseSha-unresolved" };
  }

  const classification = await classifyForeignOnlyContamination({
    repoDir: deps.repoDir,
    branchName: task.branch,
    baseSha,
    taskId: task.id,
  });

  if (classification.kind !== "foreign-only-no-own-work" && classification.kind !== "foreign-only-already-upstream") {
    await deps.runAudit.database({
      type: "task:auto-recover-foreign-only-contamination-skipped",
      target: task.id,
      metadata: { reason: "ambiguous", kind: classification.kind },
    });
    return { recovered: false, reason: "ambiguous" };
  }

  if (await isUsableTaskWorktree(deps.repoDir, task.worktree)) {
    await reanchorBranchToBase({
      repoDir: deps.repoDir,
      worktreePath: task.worktree,
      branchName: task.branch,
      baseSha,
      taskId: task.id,
    });

    /*
    FNXC:LifecycleContainment 2026-08-28-03:03:
    Foreign-only contamination recovery moves only to the adjacent backward lifecycle role. Missing
    targets and capacity refusal stay in place, preserving the repaired branch/worktree metadata.
    */
    await moveTaskToContainedBackwardTarget(deps.taskStore, task.id, "contamination-recovery", {
      moveSource: "engine",
      preserveResumeState: true,
      preserveProgress: true,
      preserveWorktree: true,
    }, task.column);
    await deps.taskStore.updateTask(task.id, {
      recoveryRetryCount: 0,
      nextRecoveryAt: null,
      error: null,
      paused: false,
      pausedReason: null,
    });
    await deps.runAudit.database({
      type: "task:auto-recover-foreign-only-contamination",
      target: task.id,
      metadata: { subtype: "reanchor", kind: classification.kind, baseSha },
    });
    return { recovered: true, subtype: "reanchor" };
  }

  if (activeSessionRegistry.isPathActive(task.worktree)) {
    await deps.runAudit.database({
      type: "task:auto-recover-foreign-only-contamination-skipped",
      target: task.id,
      metadata: { reason: "active-session", kind: classification.kind },
    });
    return { recovered: false, reason: "active-session" };
  }

  await execAsync("git worktree prune", { cwd: deps.repoDir, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER }).catch(() => undefined);
  if (isFusionDeletableBranch(task, task.branch)) {
    await execAsync(`git branch -D ${quote(task.branch)}`, { cwd: deps.repoDir, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER }).catch(() => undefined);
  }

  /*
    FNXC:LifecycleContainment 2026-08-28-03:03:
    Foreign-only contamination recovery moves only to the adjacent backward lifecycle role. Missing
    targets and capacity refusal stay in place, preserving the repaired branch/worktree metadata.
    */
  await moveTaskToContainedBackwardTarget(deps.taskStore, task.id, "contamination-recovery", {
    moveSource: "engine",
    preserveResumeState: true,
    preserveProgress: true,
    preserveWorktree: false,
  }, task.column);
  await deps.taskStore.updateTask(task.id, {
    recoveryRetryCount: 0,
    nextRecoveryAt: null,
    error: null,
    paused: false,
    pausedReason: null,
    worktree: null,
    branch: null, branchWriteOrigin: "engine" as const,
    baseCommitSha: null,
    modifiedFiles: [],
  });
  await deps.runAudit.database({
    type: "task:auto-recover-foreign-only-contamination",
    target: task.id,
    metadata: {
      subtype: "branch-discard",
      kind: classification.kind,
      baseSha,
      worktreePresent: existsSync(task.worktree),
    },
  });
  return { recovered: true, subtype: "branch-discard" };
}
