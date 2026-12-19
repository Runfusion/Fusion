/**
 * FNXC:CodeOrganization 2026-07-22-14:00:
 * Core task model, claims, branch groups, PR entities, and create/detail types peeled from types.ts.
 */

import type {
  Column,
  ColumnId,
  TaskPriority,
  ThinkingLevel,
} from "../board/board.js";
import type {
  ExecutionMode,
  PlannerOversightLevel,
} from "../ui/execution-and-ui.js";
import type {
  IssueInfo,
  PrConflictState,
  PrInfo,
  TaskGitLabTracking,
  TaskGithubTracking,
  TaskSourceIssue,
} from "./task-tracking.js";
import type {
  TaskReview,
  TaskReviewState,
} from "./task-review.js";
import type { WorkflowStepResult } from "../workflow/workflow-steps.js";
import type { InReviewStallSignal } from "../../tasks/in-review-stall.js";
import type { InReviewStalledSignal } from "../../tasks/in-review-stalled.js";
import type { StalePausedReviewSignal } from "../../tasks/stale-paused-review.js";
import type { StalePausedTodoSignal } from "../../tasks/stale-paused-todo.js";
import type { TaskExternalBlock } from "../../tasks/task-external-block.js";
import type { StalledReviewSignal } from "../../tasks/stalled-review-detector.js";
import type { TaskAgeStalenessSignal } from "../../tasks/task-age-staleness.js";
import type { PlannerOverseerRuntimeSnapshot } from "../../planner/planner-overseer-state.js";
import type {
  SteeringComment,
  TaskAttachment,
  TaskComment,
  TaskLogEntry,
  TaskStep,
  TaskStepReport,
  WorkflowTransitionNotificationMarker,
} from "./task-log.js";

/** Engine-owned planning retry evidence. */
export type TaskPlanningFailureState = {
  specLockUnavailable?: { sourceHash: string; reason: string; sections: string[]; at: string; attempt: number | null };
  lifecycleLockTransport?: { message: string; at: string; attempt: number | null };
};

export interface MergeDetails {
  /** Restart-safe delivery retry state; does not grant post-merge verification approval. */
  pushRecovery?: {
    target: string;
    commitSha: string;
    nextAttemptAt: string;
    pushedAt?: string;
    error?: string;
  };
  /**
   * FNXC:WorkflowMergeRecovery 2026-09-21-10:40:
   * Missing merge proof is repairable only while durable execution evidence changes.
   * This JSON-backed marker keys a bounded retry ladder to that evidence so restart and
   * independent graph routes cannot repeatedly reseed unchanged work or invent proof.
   */
  mergeBoundaryRecovery?: {
    signature: string;
    attempt: number;
    nextCheckAt: string | null;
    heldAt?: string;
  };
  commitSha?: string;
  /**
   * FNXC:AIMerge 2026-08-28-09:29:
   * The task-branch tip observed when a real landing was recorded. A later merge attempt may skip
   * rebuilding its clean room only when this pin still equals the live branch tip, proving that no
   * post-landing task work would be dropped. `mergeDetails` is stored in the task JSON column, so
   * this additive optional field requires no SQL migration or schema-applier registration.
   */
  landedBranchTipSha?: string;
  /**
   * When merger used rebase strategy (>=2 substantive commits), this is the
   * parent SHA on the target branch before the cherry-pick chain. The canonical
   * rebase display/audit range is `rebaseBaseSha..commitSha`.
   * Unset for squash merges.
   */
  rebaseBaseSha?: string;
  /**
   * Authoritative landed file set on the merge target:
   * - squash: files touched by the final recorded squash commit
   * - rebase/cherry-pick: files touched across `rebaseBaseSha..commitSha`
   *
   * This differs from `Task.modifiedFiles`, which is an executor pre-merge
   * worktree snapshot and can include in-flight files later reverted before
   * landing.
   */
  landedFiles?: string[];
  /**
   * Shortstat file count of the final recorded merge/squash commit only.
   * For multi-commit task lineage this can undercount landed scope.
   * Use `/api/tasks/:id/diff` for lineage-backed landed totals.
   * Decision (FN-4647): this remains commit-level metadata; no separate
   * persisted lineage-level summary is added at this time.
   */
  filesChanged?: number;
  /**
   * Shortstat insertion count of the final recorded merge/squash commit only.
   * Use `/api/tasks/:id/diff` for lineage-backed landed totals.
   */
  insertions?: number;
  /**
   * Shortstat deletion count of the final recorded merge/squash commit only.
   * Use `/api/tasks/:id/diff` for lineage-backed landed totals.
   */
  deletions?: number;
  /**
   * True when rebase-strategy capture found zero commits attributable to this
   * task — the branch's work was already on main (verified-short-circuit /
   * already-on-main path). When true, `landedFiles` will be `[]` and stats
   * will be 0. Squash-strategy merges never set this flag.
   */
  noOpVerifiedShortCircuit?: boolean;
  /**
   * True when `landedFiles` / `filesChanged` / `insertions` / `deletions` were
   * captured from task-attributable commits only (rebase-strategy success path
   * via `filterFilesToOwnTaskCommits`). Self-healing `recoverDoneTaskMergeMetadata`
   * must NOT overwrite these values with the full `rebaseBaseSha..sha` range,
   * which would re-inflate them.
   */
  landedFilesAttributionRestricted?: boolean;
  /**
   * Set ONLY when `filterFilesToOwnTaskCommits` threw and the merger fell back
   * to the legacy unrestricted `<rebaseBaseSha>..<sha>` walk. Stored
   * `landedFiles` / stats may include foreign commits; this flag opts
   * self-healing back into reconcile (the inflated values are NOT intentional).
   * Never set on success paths.
   */
  landedFilesCaptureFallback?: "attribution-failed";
  mergeCommitMessage?: string;
  mergedAt?: string;
  mergeConfirmed?: boolean;
  noOpMerge?: boolean;
  noOpReason?: string;
  prNumber?: number;
  mergeTargetBranch?: string;
  mergeTargetSource?: "task-base-branch" | "task-branch-context" | "branch-group-integration" | "project-default" | "legacy-main";
  resolutionStrategy?: "ai" | "auto-resolve" | "theirs" | "ours" | "abort" | "orphan-discard-no-op";
  resolutionMethod?: "ai" | "auto" | "mixed" | "theirs" | "ours" | "abort";
  attemptsMade?: 1 | 2 | 3;
  autoResolvedCount?: number;
  /**
   * FN-4811 follow-up: persisted record of a done-task finalize-integrity warning.
   * When set, the periodic integrity sweep skips re-emitting the same warning across
   * engine restarts — the in-memory `finalizeUnprovenWarned` Set is volatile and would
   * otherwise spam the log every time the sweep ran on a fresh process.
   *
   * `warnedAt` is the ISO timestamp of the first warning; `reason` is the classifier
   * reason (e.g. "missing-evidence", "foreign-start-point", "no-owned-commit-foreign-deltas").
   * Clear this field when the task evidence is later proven (e.g., via
   * `task:integrity-reconcile-modified-files` repair path).
   */
  integrityWarning?: {
    warnedAt: string;
    reason: string;
  };
  /**
   * FN-5627 follow-up: counts how many times self-healing
   * `recoverTransientMergeFailures` has reset this task's `mergeRetries` and
   * re-enqueued it after a transient merge failure (e.g., `target-not-queued`
   * lease handoff race, or a misclassified same-SHA spurious concurrent-advance
   * left over from pre-FN-5627 code paths). Bounded by `MAX_TRANSIENT_MERGE_RECOVERIES`
   * (2) to avoid infinite recovery loops on genuinely-stuck tasks. Distinct from
   * `task.mergeRetries`, which counts in-cycle aiMergeTask retries.
   */
  transientRecoveryCount?: number;
  /**
   * FNXC:Workspace 2026-06-22-00:30 (Phase C U2, KTD3):
   * Workspace-mode aggregate landed map: sub-repo relative path → the squash sha
   * that landed on that repo's local integration ref. Set ONLY by
   * `landWorkspaceTask`'s finalize-once after EVERY acquired repo's landed
   * predicate holds; the task-level `commitSha` points at one representative
   * landed sha (the first sorted landed repo) so the existing `task:merged`
   * consumer (which reads `mergeDetails.commitSha`) is satisfied. Empty/absent
   * for single-repo tasks.
   */
  workspaceLandedShas?: Record<string, string>;
  /*
  FNXC:OverlapWaitSynchronization 2026-09-17-00:25:
  Per-repository paths captured at workspace finalization time (sub-repo relative path -> the
  files that landed, or an empty array to prove a no-op repository). Overlap-wait observation
  reads this to snapshot a workspace blocker's delivery without re-deriving it from Git later,
  after the blocker task may already be archived or deleted.
  */
  workspaceLandedFiles?: Record<string, string[]>;
}

/** Represents an agent's checkout lease on a task. */
export interface CheckoutLease {
  /** The agent ID that holds the lease */
  agentId: string;
  /** ISO-8601 timestamp when the lease was acquired */
  checkedOutAt: string;
}

export interface CheckoutClaimContext {
  /** Node identity for the claimant. */
  nodeId: string;
  /** Owning run/session ID when known. */
  runId?: string;
  /** Expected current lease epoch for renewal operations. */
  leaseEpoch?: number;
  /** ISO-8601 timestamp for lease-renewed heartbeat updates. */
  renewedAt?: string;
}

export interface CheckoutClaimPrecondition {
  /** Null/undefined means expecting an unclaimed row. */
  expectedCheckedOutBy?: string | null;
  expectedNodeId?: string | null;
  expectedLeaseEpoch?: number | null;
}

export interface TaskClaimRow {
  projectId: string;
  taskId: string;
  ownerNodeId: string;
  ownerAgentId: string;
  ownerRunId: string | null;
  leaseEpoch: number;
  leaseRenewedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface CentralClaimStore {
  tryClaimTask(input: {
    projectId: string;
    taskId: string;
    nodeId: string;
    agentId: string;
    runId: string | null;
    renewedAt: string;
    expectedEpoch?: number | null;
  }): { ok: true; claim: TaskClaimRow } | { ok: false; reason: "conflict"; current: TaskClaimRow } | Promise<{ ok: true; claim: TaskClaimRow } | { ok: false; reason: "conflict"; current: TaskClaimRow }>;
  renewTaskClaim(input: {
    projectId: string;
    taskId: string;
    nodeId: string;
    agentId: string;
    runId: string | null;
    renewedAt: string;
    expectedEpoch: number;
  }): { ok: true; claim: TaskClaimRow } | { ok: false; reason: "conflict" | "not_found"; current: TaskClaimRow | null } | Promise<{ ok: true; claim: TaskClaimRow } | { ok: false; reason: "conflict" | "not_found"; current: TaskClaimRow | null }>;
  releaseTaskClaim(input: {
    projectId: string;
    taskId: string;
    nodeId: string;
    agentId: string;
  }): { ok: true } | { ok: false; reason: "not_owner" | "not_found"; current: TaskClaimRow | null } | Promise<{ ok: true } | { ok: false; reason: "not_owner" | "not_found"; current: TaskClaimRow | null }>;
  getTaskClaim(projectId: string, taskId: string): TaskClaimRow | null | Promise<TaskClaimRow | null>;
}

/**
 * One model-specific bucket inside a task's durable token usage aggregate.
 *
 * FNXC:TokenAnalytics 2026-06-19-15:42:
 * Multi-model task lifecycles must persist unidentified, partially identified, and fully identified model buckets without tightening nullability; analytics expands these buckets while legacy task-level totals remain the grand-total source of truth.
 */
export interface TaskTokenUsagePerModel {
  /** Provider of the actually-used model for this bucket. */
  modelProvider?: string;
  /** Optional credential instance for `modelProvider`; persisted but inert until runtime resolution. */
  credentialInstanceId?: string;
  /** Id of the actually-used model for this bucket. */
  modelId?: string;
  /** Cumulative prompt/input tokens consumed by this model for the task. */
  inputTokens: number;
  /** Cumulative completion/output tokens consumed by this model for the task. */
  outputTokens: number;
  /** Cumulative cache-read (cache hit) tokens reported for this model. */
  cachedTokens: number;
  /** Cumulative cache-write tokens reported for this model. */
  cacheWriteTokens: number;
  /** Cumulative total tokens for this model bucket. */
  totalTokens: number;
  /** ISO-8601 timestamp of the first recorded usage event for this model bucket. */
  firstUsedAt: string;
  /** ISO-8601 timestamp of the most recent recorded usage event for this model bucket. */
  lastUsedAt: string;
}

/**
 * Durable task-level aggregate token usage totals persisted on the task row.
 *
 * This model captures cumulative usage across all agent/run activity linked to
 * a task so usage survives process restarts and can be queried without joining
 * transient run state.
 */
export interface TaskTokenUsage {
  /** Cumulative prompt/input tokens consumed by the task. */
  inputTokens: number;
  /** Cumulative completion/output tokens consumed by the task. */
  outputTokens: number;
  /** Cumulative cache-read (cache hit) tokens reported by providers. */
  cachedTokens: number;
  /** Cumulative cache-write tokens reported by providers. */
  cacheWriteTokens: number;
  /** Cumulative total tokens for the task (input + output + cache-read + cache-write). */
  totalTokens: number;
  /** ISO-8601 timestamp of the first recorded usage event for this task. */
  firstUsedAt: string;
  /** ISO-8601 timestamp of the most recent recorded usage event for this task. */
  lastUsedAt: string;
  /**
   * FNXC:TokenAnalytics 2026-06-18-16:23:
   * Snapshot the provider of the actually-used model for analytics only. This is intentionally distinct from task.modelProvider, which is an own-model override used by model resolution and must not be written by token bookkeeping.
   */
  modelProvider?: string;
  /** Optional credential instance for `modelProvider`; persisted but inert until runtime resolution. */
  credentialInstanceId?: string;
  /**
   * FNXC:TokenAnalytics 2026-06-18-16:23:
   * Snapshot the id of the actually-used model for analytics only. This is intentionally distinct from task.modelId, which is an own-model override used by model resolution and must not be written by token bookkeeping.
   */
  modelId?: string;
  /**
   * FNXC:TokenAnalytics 2026-06-19-15:38:
   * Command Center model/provider analytics must show every model that consumed tokens during a task lifecycle. Store durable per-model buckets so executor, validator, reviewer, and planning usage is attributed to the producing model while the top-level task aggregate remains backward-compatible.
   */
  perModel?: TaskTokenUsagePerModel[];
}

export interface TaskTokenBudget {
  /** Input, output, and cache-write token soft cap (cache reads excluded). When reached, emits one notification and continues. */
  soft?: number;
  /** Input, output, and cache-write token hard cap (cache reads excluded). When reached, pauses the task with pausedReason="token_budget_exceeded". */
  hard?: number;
  /** Optional per-size overrides keyed by Task.size (S/M/L). Falls back to soft/hard when absent. */
  perSize?: { S?: { soft?: number; hard?: number }; M?: { soft?: number; hard?: number }; L?: { soft?: number; hard?: number } };
}

export interface TaskTokenBudgetOverride {
  soft?: number;
  hard?: number;
  /** Optional ISO timestamp recording when an operator widened the cap on unpause. */
  raisedAt?: string;
  /** Optional free-text justification recorded with the override. */
  reason?: string;
}

/** Thrown when a checkout is attempted on a task already checked out by another agent. */
export class CheckoutConflictError extends Error {
  constructor(
    public readonly taskId: string,
    public readonly currentHolderId: string,
    public readonly requestedById: string,
  ) {
    super(`Task ${taskId} is already checked out by agent ${currentHolderId}`);
    this.name = "CheckoutConflictError";
  }
}

/** Origin types for task creation provenance tracking. */
export type SourceType =
  | "dashboard_ui"
  | "quick_chat"
  | "chat_session"
  | "agent_heartbeat"
  | "automation"
  | "cron"
  | "workflow_step"
  | "github_import"
  | "gitlab_import"
  | "task_refine"
  | "task_duplicate"
  | "cli"
  | "api"
  | "recovery"
  | "research"
  | "unknown";

export const DUPLICATE_OF_METADATA_KEY = "duplicateOfTaskIds" as const;

/** Provenance metadata for how a task was created. */
export interface TaskSource {
  sourceType: SourceType;
  sourceAgentId?: string;
  sourceRunId?: string;
  sourceSessionId?: string;
  sourceMessageId?: string;
  sourceParentTaskId?: string;
  /**
   * Reserved metadata keys:
   * - `duplicateOfTaskIds: string[]` stores structured duplicate lineage captured
   *   from triage parsing and backfills.
   * - near-duplicate markers: `nearDuplicateOf` (canonical task id),
   *   `nearDuplicateScore` (number), `nearDuplicateSharedTokens` (string[]),
   *   and optional `nearDuplicateDismissed` (boolean).
   */
  sourceMetadata?: Record<string, unknown>;
}

export type TaskBranchGroupSource = "planning" | "mission" | "new-task";

export type TaskBranchAssignmentMode = "shared" | "per-task-derived";

export interface TaskBranchContext {
  /**
   * FNXC:BranchNaming 2026-08-20-03:40:
   * A branch override records operator ownership at the same write boundary as
   * `Task.branch`. It intentionally survives without branch-group fields: an
   * operator-owned `fusion/...` name must never be mistaken for Fusion-owned.
   */
  branchOverride?: {
    by: "operator";
    at: string;
    branch: string;
    previousBranch?: string;
  };
  /**
   * The owning BranchGroup id (`BG-…`). Only set for shared-mode members that
   * were actually assigned to an ensured branch group. Non-shared members
   * (per-task-derived) carry branch context (source/assignmentMode) without a
   * groupId so they are never swept into a shared group by the legacy
   * synthetic-groupId membership fallback (see filterTasksByBranchGroup).
   */
  groupId?: string;
  /** Omitted for a provenance-only operator override payload. */
  source?: TaskBranchGroupSource;
  /** Omitted for a provenance-only operator override payload. */
  assignmentMode?: TaskBranchAssignmentMode;
  /** Shared-group integration target retained across per-task worktree cleanup and Reset. */
  mergeTargetBranch?: string;
  inheritedBaseBranch?: string;
}

export type BranchGroupPrState = "none" | "open" | "merged" | "closed";

export type BranchGroupStatus = "open" | "finalized" | "abandoned";

export interface BranchGroup {
  id: string;
  sourceType: TaskBranchGroupSource;
  sourceId: string;
  branchName: string;
  worktreePath?: string;
  autoMerge: boolean;
  prState: BranchGroupPrState;
  prUrl?: string;
  prNumber?: number;
  status: BranchGroupStatus;
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
}

export interface BranchGroupCreateInput {
  sourceType: TaskBranchGroupSource;
  sourceId: string;
  branchName: string;
  worktreePath?: string;
  autoMerge?: boolean;
  prState?: BranchGroupPrState;
  prUrl?: string;
  prNumber?: number;
  status?: BranchGroupStatus;
  closedAt?: number;
}

export interface BranchGroupUpdate {
  sourceId?: string;
  branchName?: string;
  worktreePath?: string | null;
  autoMerge?: boolean;
  prState?: BranchGroupPrState;
  prUrl?: string | null;
  prNumber?: number | null;
  status?: BranchGroupStatus;
  closedAt?: number | null;
}

// --- Unified PR entity (feat: PR lifecycle as workflow nodes, U1) ---
//
// The single first-class record of a pull request fusion manages, regardless
// of how the work landed (a lone task or a shared branch group). Its lifecycle
// is driven by the pr-create / pr-respond / pr-merge workflow nodes; the only
// writers of the GitHub-mirror fields are the pr-create node (on a confirmed
// create) and the reconcile (R4: never persist state GitHub has not
// corroborated).

/** What a PR entity is attached to. */
export type PrEntitySourceType = "task" | "branch-group";

/**
 * Lifecycle state. Non-terminal: creating, open, responding. Terminal: merged,
 * closed. failed is a recorded, retryable creation failure (R4).
 */
export type PrEntityState =
  | "creating"
  | "open"
  | "responding"
  | "merged"
  | "closed"
  | "failed";

/** GitHub review decision mirror (matches PrInfo.lastReviewDecision shape). */
export type PrReviewDecision =
  | "APPROVED"
  | "CHANGES_REQUESTED"
  | "REVIEW_REQUIRED"
  | null;

/** Aggregate CI rollup mirror (matches PrInfo.checkRollup shape). */
export type PrChecksRollup = "success" | "failure" | "pending" | "none";

/** A provider capability outcome; unavailable data is never silently pending. */
export type PrReadinessCapabilityState = "supported" | "unsupported" | "permission-denied" | "transient-unavailable";

export interface PrReadinessCapability {
  state: PrReadinessCapabilityState;
  /** Bounded, credential-free provider diagnosis suitable for operators. */
  reason?: string;
}

export type PrRequiredCheckState = "success" | "pending" | "failure" | "missing";

export interface PrRequiredCheck {
  name: string;
  state: PrRequiredCheckState;
}

/**
 * Provider-neutral observation for one exact pull-request head.
 *
 * FNXC:PullRequestReadiness 2026-10-04-23:13:
 * Readiness is evidence, not a mutable PR property. A consumer may admit an
 * action only when this snapshot names the entity's current head and every
 * required capability is supported; missing, denied, and stale evidence fails
 * closed instead of looking permanently pending.
 */
export interface PrReadinessSnapshot {
  observedHeadOid: string;
  baseOid?: string;
  headBehindBase: boolean;
  requiredChecks: PrRequiredCheck[];
  approval: "approved" | "changes-requested" | "review-required" | "none";
  mergeable: PrConflictState;
  protectionBlockers: string[];
  state: "open" | "closed" | "merged";
  mergeCommitSha?: string;
  /** A fresh provider comparison proved this merge commit contains observedHeadOid. */
  mergeCommitIncludesHead?: boolean;
  deployments: PrReadinessCapability;
  branchUpdate: PrReadinessCapability;
  checks: PrReadinessCapability;
  reviews: PrReadinessCapability;
  merge: PrReadinessCapability;
  observedAt: string;
}

export interface PrEntity {
  id: string;
  sourceType: PrEntitySourceType;
  /** Task id or branch-group id, depending on sourceType. */
  sourceId: string;
  repo: string;
  headBranch: string;
  baseBranch?: string;
  state: PrEntityState;
  /** GitHub-mirror fields — only the create node and reconcile write these. */
  prNumber?: number;
  prUrl?: string;
  headOid?: string;
  /** Provider-neutral current-head observation, replaced atomically by the readiness fence. */
  readiness?: PrReadinessSnapshot;
  readinessProvider?: string;
  mergeable?: PrConflictState;
  checksRollup?: PrChecksRollup;
  reviewDecision?: PrReviewDecision;
  /** Whether auto-merge is opted in for this entity (R10). */
  autoMerge: boolean;
  /**
   * Imported-from-legacy state that GitHub has not yet corroborated. While true
   * the entity is a hard gate: excluded from auto-merge + response dispatch and
   * never advanced on stale state (R19). Cleared on first successful reconcile.
   */
  unverified: boolean;
  /** Classified failure reason when state === "failed" (R4, AE3). */
  failureReason?: string;
  /** Rework-cycle counter backing the R8 iteration cap (survives restart). */
  responseRounds: number;
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
}

export interface PrEntityCreateInput {
  sourceType: PrEntitySourceType;
  sourceId: string;
  repo: string;
  headBranch: string;
  baseBranch?: string;
  state?: PrEntityState;
  autoMerge?: boolean;
  unverified?: boolean;
  prNumber?: number;
  prUrl?: string;
}

export interface PrEntityUpdate {
  state?: PrEntityState;
  prNumber?: number | null;
  prUrl?: string | null;
  headOid?: string | null;
  readiness?: PrReadinessSnapshot | null;
  readinessProvider?: string | null;
  mergeable?: PrConflictState | null;
  checksRollup?: PrChecksRollup | null;
  reviewDecision?: PrReviewDecision;
  autoMerge?: boolean;
  unverified?: boolean;
  failureReason?: string | null;
  responseRounds?: number;
  closedAt?: number | null;
}

/** Per-thread response outcome, keyed by thread id + head OID (R15). */
export type PrThreadOutcome = "fixed" | "disagreed" | "pending";

export interface PrThreadState {
  prEntityId: string;
  /** GitHub review-thread node id. */
  threadId: string;
  /** Head OID the outcome was produced against (idempotency key with threadId). */
  headOid: string;
  outcome: PrThreadOutcome;
  /** Commit SHA embedded in the agent's reply marker, when a fix was pushed. */
  fixCommitSha?: string;
  updatedAt: number;
}

/**
 * FNXC:Lifecycle 2026-07-16-09:40:
 * FN-8141 cross-stage overseer memory. FN-8141 was laundered into `done`
 * because the planner overseer is stage-scoped and memoryless: it emitted
 * `stage=executor signal=failed` (parked failed with work incomplete) twice,
 * then an hour later saw `stage=merger signal=progressing` and let an empty
 * no-op merge finalize the task `done` — nothing connected the failed executor
 * verdict to the merger's finalize decision.
 *
 * This is the derived (NOT persisted-as-a-column) most-recent executor-stage
 * overseer signal, reconstructed on demand from the durable
 * `overseer:intervention` timeline the overseer already writes (see
 * `deriveExecutorSignalMemory` in the engine). It is the evidence the
 * merger-layer no-op-finalize veto (`evaluateNoOpFinalizeExecutorVeto`) reads
 * to refuse completing a zero-diff task whose executor never finished green.
 * Since the executor stage only exists while a task is `in-progress`, a later
 * green re-execution appends a non-`failed` executor observation that becomes
 * the newest entry (clearing `incompleteWork`) — this is how "no subsequent
 * execution completed green" is derived: the memory always reflects the LATEST
 * executor observation.
 */
export interface ExecutorOverseerSignalMemory {
  /** The most recent executor-stage `OverseerObservationSignal` (bare string to avoid pulling the engine stage taxonomy into core). */
  signal: string;
  /**
   * True iff `signal` is the failed-with-incomplete-work executor shape
   * (the overseer's `signal: "failed"` executor observation — "Executor stage
   * parked failed with work incomplete"). A later `progressing`/`complete`/etc.
   * executor observation supersedes it, deriving `false`.
   */
  incompleteWork: boolean;
  /** epoch-ms (or intervention-entry timestamp) of the observation that produced this memory. */
  observedAt: number;
}

/*
FNXC:TaskWedgeNotifications 2026-08-01-15:35:
A task that resolves and re-wedges with the same actionable reason must notify once
per six-hour window. A durable shared constant keeps the PostgreSQL claim and the
engine's no-store fallback aligned across restarts.
*/
export const WEDGE_RENOTIFY_COOLDOWN_MS = 6 * 60 * 60 * 1_000;

/*
FNXC:TaskWedgeNotifications 2026-08-10-18:54:
`recoveryRetryCount` is a display mirror that executor, triage, and scheduler clear while
creating terminal parks, so it cannot bound generic terminal-failure recovery. The durable
budget instead lives in the existing wedge JSON and is revisioned because stale full-row writes
can otherwise erase it. `applyToken` is a rotating fence consumed by the single clear/requeue
transition; `lastApplyStartedAt` only detects abandonment and is never a lock.
*/
export interface TaskWedgeNotificationState {
  reasonKey: string;
  episodeId: string;
  status: "active" | "resolved";
  transitionedAt: string;
  /*
  FNXC:TaskWedgeNotifications 2026-08-01-15:35:
  A resolve/re-wedge flap used to mint an episode id that defeated mailbox dedupe.
  Keep notification times independently per reason: one global last-reason pair
  would let X -> Y -> X re-notify X while its own cooldown is still active.
  */
  lastNotifiedAtByReason?: Record<string, string>;
  /** Monotonic durable-state version used to reject stale whole-object writes. */
  budgetRevision?: number;
  /*
  FNXC:TaskWedgeNotifications 2026-08-11-18:28:
  A parked row may emit no later task update, so a settle hold must survive an engine restart
  rather than relying solely on an in-memory timer. Supplied self-healing descriptors include
  stage-derived prose unavailable on the task row, so preserve that operator-facing content here.
  `since` moves only when the reason changes or stale evidence is deliberately re-stamped.
  */
  pending?: {
    since: string;
    reasonKey: string;
    source: "auto" | "supplied";
    reason: string;
    action: string;
    gate?: string;
  };
  /** Sweep-owned generic terminal-failure recovery state. */
  autoRecovery?: {
    attempts: number;
    lastAttemptAt: string;
    budgetStartedAt?: string;
    retryAppliedAt?: string;
    resumeCount?: number;
    lastApplyStartedAt?: string;
    applyToken?: string;
    lastBudgetWriteAt?: string;
    exhaustedAt?: string;
    escalationNotifiedAt?: string;
    escalationReason?: "budget-exhausted" | "auto-recovery-disabled";
  };
}

export type TaskRecommendationCategory = "improvement" | "feature" | "bug" | "other";

/**
 * FNXC:TaskRecommendations 2026-08-08-05:02:
 * Completion suggestions are deliberately short, task-ready records rather than
 * execution reasoning. Their stable id is also the idempotency identity used when
 * an operator turns a recommendation into a normal guarded-intake task.
 */
export interface TaskRecommendation {
  id: string;
  title: string;
  description: string;
  category: TaskRecommendationCategory;
  createdTaskId?: string;
}

/** A recommendation paired with the completed task that produced it. */
export interface TaskRecommendationListItem {
  taskId: string;
  taskTitle?: string;
  taskColumn: string;
  updatedAt: string;
  recommendation: TaskRecommendation;
}

/** Row-paginated aggregate recommendation response for advisory project triage. */
export interface TaskRecommendationListPage {
  items: TaskRecommendationListItem[];
  rowOffset: number;
  rowLimit: number;
  returnedRowCount: number;
  totalRowCount: number;
  hasMore: boolean;
}

export interface TaskReleaseGateVerdict {
  promoteBlocked: boolean;
  unplannedForExecution: boolean;
  blockedOnApproval: boolean;
  reason: "plan-review-pending" | "planning-status" | "needs-replan" | "duplicate-prompt" | "seed-prompt" | "awaiting-approval" | null;
  readyAtCapacityBoundary: boolean;
  planReview?: { nodeId: string; column: string; defaultOn: boolean; enabled: boolean; appliesToColumn: boolean; satisfied: boolean };
  releaseTargetColumn?: string;
  targetCountsTowardWip?: boolean;
  evaluatedAt: string;
  evaluatedForUpdatedAt?: string;
}

/*
FNXC:Workspace 2026-08-15-07:51:
The atomic per-repository store mutation and its engine callers share this entry contract so
per-key merges preserve every durable workspace worktree field rather than drifting into
independent inline shapes.
*/
/*
FNXC:Workspace 2026-08-20-00:56:
Each sub-repository records the base ref selected at acquisition because later land, self-heal,
and revert operations must target the ref the worktree was actually derived from. A requested
base missing in one repo falls back to that repo's integration branch and records the requested
name in baseBranchFallbackFrom. Legacy entries without these fields remain pinned to their own
integration branch and ignore task.baseBranch. Ref names live here and in task logs, never audit metadata.
*/
/*
FNXC:RepositoryScope 2026-08-29-08:50:
FN-258 makes configured workspace membership the complete, confirmed scope for every workspace task.
Review and landing still use this durable snapshot, but neither task creation nor later task mutations
may select a subset of configured repositories.
*/
export interface TaskRepositoryScope {
  repositories: string[];
  /** Workspace membership is confirmed from the configured workspace, never selected per task. */
  state?: "confirmed";
  /** Monotonic configuration generation used to fence stale review callbacks. */
  revision?: number;
  confirmedAt?: string;
  confirmedBy?: "workspace";
  /** FNXC:RepositoryScope 2026-08-21-01:18: Fresh landing accepts only the exact repository diff approved by Code Review. */
  reviewEvidence?: Record<string, { fingerprint: string; approvedAt: string }>;
  /*
  FNXC:WorkspaceFinalization 2026-08-21-09:09:
  A repeated workspace Code Review REVISE must survive result cleanup and engine restart. Store the
  reviewed repository and normalized input signature with its scope generation, never a root path
  or checkout path, so a changed scope or diff opens a new remediation episode safely.
  */
  reviewRemediation?: { scopeRevision: number; repository: string; inputSignature: string };
  /** Historical manual-scope events remain readable in Task Detail but no new task may write them. */
  extensions?: Array<{
    repository: string;
    requestedAt: string;
    requestedBy: string;
    reason: string;
    status: "accepted" | "refused";
    refusedAt?: string;
    refusedBy?: string;
    refusalReason?: string;
  }>;
}

export interface WorkspaceLandFailure {
  /** Safe operator-facing failure family; technical detail is deliberately separate. */
  category: "environment" | "review" | "content-conflict" | "internal-technical";
  message: string;
  at: string;
  branch?: string;
  repository?: string;
  resource?: string;
  action?: string;
  /** Bounded diagnostics for agent logs only; never primary dashboard or CLI copy. */
  technicalDetail?: string;
}

export interface WorkspaceWorktreeEntry {
  worktreePath: string;
  branch: string;
  /** The ref this sub-repository worktree was derived from and must later target. */
  baseBranch?: string;
  /** The operator-requested ref when this repository instead used its integration branch. */
  baseBranchFallbackFrom?: string;
  baseCommitSha?: string;
  landedSha?: string;
  revertBoundarySha?: string;
  /** Legacy rows containing only message/at/branch remain readable. */
  landFailure?: WorkspaceLandFailure;
}

export type AiMergeFindingDisposition = "pending" | "corrected" | "absent-from-squash" | "still-present" | "dismissed";

export interface AiMergeReviewFinding {
  id: string;
  text: string;
  disposition: AiMergeFindingDisposition;
  audit?: Array<{ at: string; actor: string; disposition: AiMergeFindingDisposition; reason?: string }>;
}

/** Durable authority for AI merge review reconciliation; it is never reconstructed from task logs. */
export interface AiMergeReviewReconciliation {
  sourceSha: string;
  integrationTipSha: string;
  candidateSha?: string;
  candidateTreeSha?: string;
  findings: AiMergeReviewFinding[];
  consecutiveCleanApprovals: number;
  correctivePasses: number;
  /*
  FNXC:AIMergeReviewReconciliation 2026-08-22-22:04:
  FN-159 permits one same-candidate re-ask for malformed acknowledgements so reviewer protocol
  defects cannot reset clean approvals forever; omit the field until that first re-ask.
  */
  invalidAcknowledgementCandidateSha?: string;
  terminal?: boolean;
}

export interface FileScopeLeaseReleaseReceipt {
  holderId: string;
  holderLineageId?: string;
  scopeFingerprint: string;
  releasedFollowerIds: string[];
  /** `no-checkout` is planning-only; `clean-checkout` has bounded git evidence. */
  checkoutIdentity: "no-checkout" | "clean-checkout";
  checkoutEpoch?: number;
  inspectedAt: string;
  revision: number;
}

export interface Task {
  id: string;
  /** Immutable lineage identity used for durable commit/task attribution. */
  lineageId?: string;
  /** Stable task-proposal idempotency key; unique per project when present. */
  proposalClaimId?: string;
  title?: string;
  description: string;
  /**
   * Task importance level. Missing legacy values normalize to `normal` when
   * tasks are hydrated from persistence.
   */
  priority?: TaskPriority;
  /** The task's current column id. Widened to {@link ColumnId} so workflow-defined
   *  custom columns are representable; flag-OFF paths only ever store legacy ids. */
  column: ColumnId;
  /** Source column captured when this task is archived; used to restore sensibly. */
  preArchiveColumn?: Column;
  dependencies: string[];
  /** When true, this decision-only task is expected to complete without creating git commits. */
  noCommitsExpected?: boolean;
  worktree?: string;
  /**
   * Workspace mode only. Keyed by repo path relative to workspace rootDir.
   * Each entry records the on-disk worktree path and git branch for one sub-repo.
   *
   * FNXC:Workspace 2026-06-21-20:10:
   * `baseCommitSha` is the per-repo fork-point captured at acquisition (U2/KTD3)
   * against that sub-repo's RESOLVED integration branch, local-first. It is the
   * per-repo analogue of the single-repo base-commit capture and prevents
   * cross-repo files-changed inflation when local integration is ahead of origin.
   *
   * FNXC:Workspace 2026-06-22-00:30 (Phase C U2, KTD3):
   * `landedSha` is the per-repo "this repo's branch has landed on its local
   * integration ref" marker, set by `landWorkspaceTask` after a sub-repo's squash
   * advances that repo's ref. It is the ONLY partial-land state added (no new
   * status type): a re-run's landed predicate skips a repo whose `landedSha` is
   * present AND whose recorded value is an ancestor of (or equals) the repo's
   * integration tip, so an interrupted multi-repo land retries only the un-landed
   * repos and never re-advances an already-landed ref (idempotent retry).
   *
   * FNXC:Workspace 2026-08-15-06:45:
   * `revertBoundarySha` is the integration-branch commit after a completed git-mode revert
   * (the revert commit, or pre-revert HEAD when already reverted). A proven landing at or behind
   * it is stale and must re-land; `landedSha` remains for attribution and diff consumers.
   *
   * FNXC:Workspace 2026-08-15-07:05:
   * `landFailure` is a display-only durable breadcrumb for dashboard per-repo status. It never
   * participates in landed predicates, land control flow, retries, or park decisions, and a
   * later `landedSha` supersedes it. Exactly the two `landWorkspaceTask` failed-result seams and
   * self-healing's unrecoverable FORK-A park write it; busy, abort, persist-after-advance, and
   * empty-merge paths deliberately do not. Legacy rows without it render pending because task
   * error prose is never parsed for attribution. FN-9047/FN-9048 stale-state clearing must drop
   * it alongside `landedSha`.
   */
  workspaceWorktrees?: Record<string, WorkspaceWorktreeEntry>;
  /** Explicit repository intent. Missing legacy scope is intentionally not inferred from checkouts. */
  repositoryScope?: TaskRepositoryScope;
  steps: TaskStep[];
  currentStep: number;
  /**
   * Workflow-defined custom task field values (KTD-13), keyed by field id.
   * Persisted as the `tasks.customFields` JSON column. Treated as opaque by
   * the core row⇄Task mapping and `updateTask`; the validation/write authority
   * (type/enum/render checks against the workflow's field schema) lands in a
   * later unit. Absent on legacy tasks.
   */
  customFields?: Record<string, unknown>;
  status?: string;
  /**
   * FNXC:ExternalBlock 2026-08-28-03:48:
   * Only obstacles originating outside the task worktree create this durable freeze. Internal
   * code, test, planning, and review failures remain AI-repairable, while dependency and file
   * overlap waits retain their separate queue state.
   */
  externalBlock?: TaskExternalBlock;
  /**
   * FNXC:TriagePlanningState 2026-09-07-19:49:
   * FN-9273 keeps engine planning retry evidence outside workflow-validated customFields.
   * Workflows reject planning.* fields, which previously discarded the retry-hold update.
   */
  planningFailure?: TaskPlanningFailureState;
  /**
   * FNXC:TaskActivity 2026-07-28-12:00:
   * Dashboard-only signal from a fresh planner agent-log SSE entry. It is never
   * persisted or sent to the server; authoritative task updates clear it.
   */
  recentAgentActivityAt?: string;
  /** ID of the in-progress task whose file scope overlaps with this task,
   *  causing the scheduler to defer it. Set when the scheduler queues
   *  the task due to file-scope overlap; cleared (set to `undefined`)
   *  when the task is eventually started or moved to done. */
  blockedBy?: string;
  /** ID of the in-progress/in-review task whose file scope overlaps with this task's
   *  file scope, causing the scheduler to defer dispatch. Set independently of
   *  `blockedBy` so overlap state survives dependency-based blockedBy transitions.
   *  Cleared when the overlap resolves (the blocker task moves to done or its
   *  scope no longer overlaps). */
  overlapBlockedBy?: string;
  /** Durable, identity-fenced waiver for a paused planning-only scope claim. */
  fileScopeLeaseRelease?: FileScopeLeaseReleaseReceipt;
  /**
   * Durable identity of the currently reported dependency/file-scope queue episode.
   * Internal producers use it to make persisted queue activity edge-triggered.
   */
  queuedLogEpisodeSignature?: string;
  /** When true, all automated agent and scheduler interaction is suspended. */
  paused?: boolean;
  /** When true, this task was explicitly moved back to todo by a user and should not auto-dispatch. */
  userPaused?: boolean;
  /** Optional machine-readable reason for automated pauses (for example dispatch-storm). */
  pausedReason?: string;
  /*
  FNXC:TaskWedgeNotifications 2026-07-22-14:00:
  A terminal wedge is an episode, not a permanently suppressed error. Persist its
  normalized reason and opaque episode id so delivery remains quiet across restart
  until an authoritative lifecycle update resolves the episode.
  */
  wedgeNotification?: TaskWedgeNotificationState;
  /** ISO timestamp set when the task first crossed the soft token budget cap. */
  tokenBudgetSoftAlertedAt?: string;
  /** ISO timestamp marking first one-shot alert when worktrunk failed and fell back to native backend. */
  worktrunkFallbackAlertedAt?: string;
  /** Structured details for a fail-hard worktrunk operation failure. */
  worktrunkFailure?: {
    op: "create" | "sync" | "prune" | "remove" | "install" | "resolve-binary";
    stderr?: string;
    exitCode?: number | null;
    attemptedAt: string;
  };
  /** ISO timestamp set when the task first crossed the hard token budget cap. */
  tokenBudgetHardAlertedAt?: string;
  /** Optional per-task budget override set by an operator on resume. */
  tokenBudgetOverride?: TaskTokenBudgetOverride;
  /** Dispatch-storm cycle counter tracked by scheduler for todo↔in-progress loop detection. */
  dispatchStormCount?: number;
  /** ISO timestamp of the most recent dispatch-storm cycle increment. */
  lastDispatchAt?: string;
  /** When set, this task was paused because the agent with this ID was paused. Cleared when the agent resumes. Distinct from user-initiated pause. */
  pausedByAgentId?: string;
  /** Configured merge target/base branch for this task (task intent).
   *  Defaults to the project default branch when omitted. */
  baseBranch?: string;
  /** Per-task auto-merge override.
   *  `undefined` means no explicit per-task value: follow live `settings.autoMerge`.
   *  `true`/`false` are explicit overrides when paired with `autoMergeProvenance: "user"`.
   *  Distinct from GitHub PR metadata (`PrInfo.autoMergeOnGreen` /
   *  `PrInfo.autoMergeStrategy`), which must not be conflated with this field. */
  autoMerge?: boolean;
  /** Provenance for `autoMerge`.
   *  `"user"` means a sticky explicit operator-authored task override.
   *  `"mission"` means mission policy authored the value; it must not be
   *  treated as an operator request to hold a shared-member integration.
   *  `"legacy-stamp"` means an ambiguous value written by the pre-FN-6245
   *  review-entry stamp and is operator-clearable. Absent means unknown/none. */
  autoMergeProvenance?: "user" | "mission" | "legacy-stamp";
  /** Actual git working branch name used for this task's worktree. May differ from
   *  the conventional `fn/{task-id}` when conflict recovery generated a
   *  unique suffixed name (e.g., `fn/fn-042-2`). */
  branch?: string;
  /** Optional planning/mission branch-group metadata carried across related tasks. */
  branchContext?: TaskBranchContext;
  /** Internal execution-only provenance for dependency-start handoff.
   *  When set, the scheduler asked executor to start from an upstream dependency
   *  branch. This is transient execution state and should be cleared after use. */
  executionStartBranch?: string;
  /** Base commit SHA for creating this task's worktree. Used with the start ref
   *  chosen for the worktree to establish the exact starting point. */
  baseCommitSha?: string;
  /**
   * Executor-time snapshot of `git diff <baseCommitSha>..HEAD` captured in the
   * task worktree (`TaskExecutor.captureModifiedFiles`).
   *
   * This may be a stale/transient superset of files that actually landed after
   * merge resolution or follow-up commits. Done-task cards must not use this
   * field for their files-changed chip; the authoritative landed diff comes
   * from `/api/tasks/:id/diff`, with `mergeDetails.landedFiles` as committed
   * metadata fallback when live stats are unavailable.
   */
  modifiedFiles?: string[];
  /** Durable normalized symbol declarations used by scheduler admission. */
  declaredSymbols?: string[];
  /** Opt out of the squash file-scope invariant for this task. */
  scopeOverride?: boolean;
  /** Optional justification for bypassing the squash file-scope invariant. */
  scopeOverrideReason?: string;
  /** Append-only list of file paths auto-widened into `## File Scope` by merger safety checks. */
  scopeAutoWiden?: string[];
  /** Mission ID this task is linked to (for mission hierarchy) */
  missionId?: string;
  /** Slice ID this task is linked to (for mission hierarchy) */
  sliceId?: string;
  attachments?: TaskAttachment[];
  steeringComments?: SteeringComment[];
  comments?: TaskComment[];
  /** Structured review metadata shown in the Review tab (legacy contract). */
  review?: TaskReview;
  /** Structured review metadata shown in the Review tab (canonical contract). */
  reviewState?: TaskReviewState;
  /** PR information for tasks linked to GitHub pull requests */
  prInfo?: PrInfo;
  /** Canonical list of linked PRs; prInfo mirrors the primary PR for back-compat. */
  prInfos?: PrInfo[];
  mergeDetails?: MergeDetails;
  /** Issue information for tasks imported from GitHub issues */
  issueInfo?: IssueInfo;
  /**
   * Per-task tracking metadata for Fusion-emitted GitHub issues.
   * Distinct from issueInfo/sourceIssue, which describe imported source issues.
   */
  githubTracking?: TaskGithubTracking;
  /** Durable source provenance for task creation/import metadata. */
  source?: TaskSource;
  /** Durable source provenance for the originating external issue. */
  sourceIssue?: TaskSourceIssue;
  /** Linked GitLab tracking metadata for GitLab.com and self-managed GitLab items. */
  gitlabTracking?: TaskGitLabTracking;
  log: TaskLogEntry[];
  /** Pre-aggregated sum of `[timing] … in <N>ms` log durations, in milliseconds.
   *  Computed server-side so slim board listings can render the card timer
   *  without shipping the full agent log. The TaskDetailModal still derives
   *  this on the fly from `log`, so this field is only populated by the slim
   *  list path and may be omitted on the full-detail object. */
  timedExecutionMs?: number;
  /** Server-computed in-review stall signal. Undefined when no stall rule matches.
   *  Diagnostic-only: must not be used as an auto-completion signal. */
  inReviewStall?: InReviewStallSignal;
  /** Server-computed task age staleness signal. Undefined when no staleness rule matches.
   *  Diagnostic-only: must not be used as an auto-completion signal. */
  ageStaleness?: TaskAgeStalenessSignal;
  /** Server-computed stale paused review diagnostic signal. Undefined when no rule matches.
   *  Diagnostic-only: must not trigger automatic state mutation. */
  stalePausedReview?: StalePausedReviewSignal;
  /** Server-computed in-review quiet-window diagnostic signal. Undefined when no rule matches.
   *  Diagnostic-only: must not trigger automatic state mutation. */
  inReviewStalled?: InReviewStalledSignal;
  /** Server-computed stale paused todo diagnostic signal. Undefined when no rule matches.
   *  Diagnostic-only: must not trigger automatic state mutation. */
  stalePausedTodo?: StalePausedTodoSignal;
  /*
   * FNXC:WorkflowNotifications 2026-06-29-12:44:
   * Workflow transition notifications should use typed task state instead of
   * parsing human-readable task log text. Producers set this marker when a
   * workflow transition needs operator notification; NotificationService only
   * consumes it while the task remains in the recorded target column. The marker
   * column prevents stale task movement from triggering a later notification,
   * and transitionId provides stable dedupe across repeated task:updated events.
   */
  workflowTransitionNotification?: WorkflowTransitionNotificationMarker;
  /** Heuristic stalled-review diagnostic signal (legacy compatibility contract). */
  stalledReview?: StalledReviewSignal;
  /** Durable aggregate token usage totals for the task. Undefined when no usage has been recorded yet. */
  tokenUsage?: TaskTokenUsage;
  size?: "S" | "M" | "L";
  reviewLevel?: number;
  /** Model preset selected during task creation. Presets resolve to concrete model overrides at creation time. */
  modelPresetId?: string;
  /*
   * FNXC:CredentialInstanceSelection 2026-08-01-05:43:
   * Task model overrides persist optional credential-instance ids alongside their provider/model
   * pairs. This slice stores and resolves the value only; runtime credential use is unchanged.
   */
  /** AI model provider override for the executor agent (e.g., "anthropic").
   *  Must be set together with `modelId`. When both model fields are undefined,
   *  the executor uses global settings defaults. */
  modelProvider?: string;
  /** Optional credential instance for `modelProvider`; persisted but inert until runtime resolution. */
  credentialInstanceId?: string;
  /** AI model ID override for the executor agent (e.g., "claude-sonnet-4-5").
   *  Must be set together with `modelProvider`. When both model fields are undefined,
   *  the executor uses global settings defaults. */
  modelId?: string;
  /** AI model provider override for the validator/reviewer agent.
   *  Must be set together with `validatorModelId`. When both validator model fields
   *  are undefined, the reviewer uses global settings defaults. */
  validatorModelProvider?: string;
  /** Optional credential instance for `validatorModelProvider`; persisted but inert until runtime resolution. */
  validatorCredentialInstanceId?: string;
  /** AI model ID override for the validator/reviewer agent.
   *  Must be set together with `validatorModelProvider`. When both validator model
   *  fields are undefined, the reviewer uses global settings defaults. */
  validatorModelId?: string;
  /** AI model provider override for the planning/triage agent.
   *  Must be set together with `planningModelId`. When both planning model fields
   *  are undefined, the triage agent uses global settings defaults. */
  planningModelProvider?: string;
  /** Optional credential instance for `planningModelProvider`; persisted but inert until runtime resolution. */
  planningCredentialInstanceId?: string;
  /** AI model ID override for the planning/triage agent.
   *  Must be set together with `planningModelProvider`. When both planning model
   *  fields are undefined, the triage agent uses global settings defaults. */
  planningModelId?: string;
  /**
   * FNXC:Settings-MergerModel 2026-07-16-12:00:
   * Per-task merger overrides take precedence over the project/global merger lane only when both fields are set; merger sessions otherwise retain their existing settings-based resolution.
   */
  mergerModelProvider?: string;
  /** Optional credential instance for `mergerModelProvider`; persisted but inert until runtime resolution. */
  mergerCredentialInstanceId?: string;
  /** Must be set together with `mergerModelProvider`. */
  mergerModelId?: string;
  /** IDs of workflow steps enabled for this task, run after implementation completes */
  enabledWorkflowSteps?: string[];
  /** Results from workflow step executions (populated after task implementation) */
  workflowStepResults?: WorkflowStepResult[];
  /** Append-only implementation summaries retained independently of replannable steps. */
  stepReports?: TaskStepReport[];
  /** Number of merge retry attempts made for this task (auto-merge conflict recovery) */
  mergeRetries?: number;
  /*
  FNXC:AIMergeReviewReconciliation 2026-08-20-21:56:
  FN-090 keeps finding authority, candidate identity, confirmation count, and corrective budget
  together so interruption cannot grant a fresh budget to an old reviewer finding.
  */
  aiMergeReviewReconciliation?: AiMergeReviewReconciliation;
  /** Number of workflow step failure retry attempts made for this task.
   *  When pre-merge workflow steps fail, the executor retries up to MAX_WORKFLOW_STEP_RETRIES
   *  times before marking the task as failed. Cleared on successful workflow step completion. */
  workflowStepRetries?: number;
  /** Number of times the stuck-task detector has killed this task's agent session.
   *  Incremented by the self-healing manager on each stuck kill. When this reaches
   *  `maxStuckKills`, the task is marked as permanently failed instead of re-queued. */
  stuckKillCount?: number;
  /** Number of consecutive reclaim/unpause attempts where no execution progress
   *  materialized (tip unchanged, step signature unchanged, and no active session).
   *  Incremented by self-healing for resume-limbo detection and reset when
   *  progress is observed or recovery escalates to a fresh todo dispatch. */
  resumeLimboCount?: number;
  /**
   * FNXC:WorkflowLifecycle 2026-07-12-00:00:
   * FN-7863 bounds execute-node self-requeue loops by counting consecutive requeues
   * that preserve the same execution-progress signature. Reset this counter on real
   * progress, forward moves, and manual retry; the executor caps it before writing
   * terminal status:"failed" so committed work and step progress remain visible.
   */
  executeRequeueLoopCount?: number;
  /** Bounded auto-retry attempts for transient workflow-graph failures observed
   *  immediately after engine-restart or unpause resume. Reset by manual retry
   *  and by successful forward progress; capped by the executor before terminal
   *  `status:"failed"` is recorded to preserve the FN-5704 anti-loop exemption. */
  graphResumeRetryCount?: number | null;
  /**
   * FNXC:ExecutorToolFailureRetry 2026-07-16-12:00:
   * FN-7996 persists the bounded same-model retry budget for consecutive terminal tool errors. The executor atomically claims it per run cursor so concurrent failures cannot exceed the configured cap.
   */
  consecutiveToolFailureRetryCount?: number | null;
  /**
   * FNXC:ExecutorEscalation 2026-07-16-21:00:
   * Records consumption of the one opt-in alternate model/node attempt after FN-7996 exhausts same-model retries. Reset with the retry window so unrelated failure surfaces receive their own bounded escalation.
   */
  executorEscalationAttempted?: boolean | null;
  /** Agent-log boundary captured at executor-run start; only later terminal outcomes qualify. */
  toolFailureDetectorLogCursor?: number | null;
  /** Durable compare-and-set marker which permits one exhaustion audit per retry window. */
  toolFailureRetryExhaustedAuditEmitted?: boolean | null;
  /** Branch tip SHA snapshot captured at the last reclaim/unpause attempt used
   *  by resume-limbo detection to determine whether commits advanced. */
  resumeLimboTipSha?: string;
  /** Compact execution-progress snapshot captured at the last reclaim/unpause
   *  attempt (current step + step statuses) for resume-limbo detection. */
  resumeLimboStepSignature?: string;
  /** Compact execution-progress snapshot captured at the last execute-node
   *  self-requeue (current step + step statuses) for FN-7863 loop detection. */
  executeRequeueLoopSignature?: string;
  /**
   * FNXC:CompletedRecoveryLoop 2026-12-19-02:20:
   * Consecutive completed-task recovery graph re-entries observed with the same
   * failure/progress signature. Capped before re-entry so a completed card whose
   * graph keeps failing on the same stale-base or conflict reason stops running
   * agents and parks with a clear operator-visible reason instead of looping.
   */
  completedRecoveryLoopCount?: number;
  /** Failure/progress snapshot that identifies one repeated completed-recovery loop. */
  completedRecoveryLoopSignature?: string;
  /** Number of times workflow remediation has auto-revived this task after
   *  failed pre-merge review feedback. Incremented each time the engine sends the
   *  task back with failure feedback injected. Capped only when the workflow step
   *  resolves to a numeric maxRevisions/maxPostReviewFixes budget; built-in Code
   *  Review defaults to unbounded recovery so ordinary REVISE feedback does not
   *  terminal-fail the task. */
  postReviewFixCount?: number;
  /** LEGACY — persisted but NEVER WRITTEN. Do not read it as a live signal.
   *
   *  FNXC:PlanReviewReplan 2026-08-10-18:32:
   *  This counted consecutive Plan Review REVISE replans for the out-of-graph triage gate
   *  (`runPlanReviewBeforeExecution`), which U10/R4 deleted along with its `PLAN_REVIEW_GATE_REPLAN_CAP`
   *  ceiling. The column survived the deletion; its writer did not. It is still serialized and still
   *  cleared by the operator Retry reset (harmless, and dropping it would need a schema migration for
   *  no behavioral gain), but it is permanently 0 and must not be used to decide anything.
   *
   *  The live owner is the graph: `requestPreMergeOptionalStepFix` budgets Plan Review replans off the
   *  PERSISTED workflow-step results (`countPlanReviewRevisionAttempts`) rather than a task column, and
   *  parks via `parkPlanReviewReplanCapExhausted` at either an explicit `planReviewMaxRevisions` /
   *  node `maxRevisions` budget or, for the unbounded default, `PLAN_REVIEW_FEEDBACK_HISTORY_LIMIT`.
   *  Distinct from `postReviewFixCount`, which is the aggregate observability counter for the same
   *  graph remediation loop. */
  planReviewReplanCount?: number;
  /** Number of bounded recovery retry attempts for transient executor/triage failures.
   *  Distinct from `mergeRetries` (merge-conflict-specific). Incremented by the
   *  recovery-policy module on each recoverable failure; cleared when work restarts
   *  cleanly or reaches a terminal column (in-review, done, archived). */
  recoveryRetryCount?: number;
  /** Structured, privacy-safe recovery state retained after a bounded owner reseeds work. */
  recoveryDisposition?: "pending" | "verification-pending" | "escalated-reseed";
  /** FNXC:WorkspaceContention 2026-08-23-06:40: Durable owner-local retry budget for holdForSessionContention; manual retry, clean completion, and exhausted waits reset it. */
  sessionContentionHoldCount?: number;
  /** Operator-visible bounded reason owned only while holdForSessionContention schedules a retry. */
  sessionContentionWaitReason?: string;
  /** Number of times this task has been requeued after the agent exited without
   *  calling `task_done`. Incremented by the executor for immediate `todo`
   *  requeues and by self-healing for deferred recovery of partial-progress
   *  failures. Capped by `MAX_TASK_DONE_RETRIES`; when exhausted the task stays
   *  in `in-review` for human inspection. Cleared on successful completion. */
  taskDoneRetryCount?: number;
  /**
   * FNXC:Lifecycle 2026-07-16-21:40:
   * ISO-8601 timestamp stamped when the executor's `bulk-step-completion-without-review`
   * refusal fires for this task's current execution lifecycle (FN-8141). While set, any
   * step in `skipped` state is "tainted": it must not count toward AUTOMATIC promotion
   * (executor completion-finalize, self-healing stuck-in-progress / stranded-todo recovery,
   * graph merge boundary) — see `evaluateSkipBypassTaint`. Cleared on an honest exit: an
   * ACCEPTED fn_task_done (explicit or non-tainted implicit) or an operator manual retry.
   * Null/undefined means no active taint.
   */
  bulkCompletionRefusalAt?: string;
  /*
  FNXC:WorkflowIrPin 2026-07-19-03:10 (U9b / KTD-3):
  The workflow IR version/content hash this task resolved when ENTERING its current node,
  held until that node settles. `resolveWorkflowIrForTask` is live-per-call, so without a
  durable pin a workflow edited mid-flight silently changes the graph under a running task.
  On restart, recovery compares this pin against the current IR and parks with
  `task:reconcile-workflow-drift` on mismatch rather than traversing a mutated graph.
  */
  workflowIrPin?: string;
  /** The node entry {@link workflowIrPin} was taken for. Without it a restart cannot
   *  distinguish a stale pin from the current node's pin and every resumed task reads as
   *  drifted. */
  workflowIrPinNodeId?: string;
  /** The pinned node's column AT ENTRY, so drift detection flags a column deleted out
   *  from under the task even when the node id itself survives. */
  workflowIrPinColumnId?: string;
  /*
  FNXC:LegacyAdoption 2026-07-19-03:10 (U9b / R10 / KTD-8):
  ISO timestamp stamped once when store-open reconcile or the self-healing startup sweep
  adopts this pre-cutover row through the KTD-8 adoption table. Makes adoption idempotent
  across restarts (never re-clear a status a human has since re-set, never re-park a row an
  operator un-parked) and makes "zero frozen rows" provable: an un-stamped legacy row is by
  definition one adoption never reached.
  */
  legacyAdoptedAt?: string;
  /** Number of times self-healing auto-requeued an `in-review` task that failed
   *  at session start with an unusable-worktree error. Bounded by
   *  `MAX_WORKTREE_SESSION_RETRIES`; when exhausted the task remains parked in
   *  `in-review` for human inspection. Cleared on successful completion / move
   *  out of failed state by the executor. */
  worktreeSessionRetryCount?: number;
  /** Number of completion-handoff limbo recoveries attempted for this task.
   *  Incremented by self-healing when an `in-review` task has a stale
   *  "Task marked done by agent" marker but no merge fan-out state.
   *  Capped by `MAX_COMPLETION_HANDOFF_LIMBO_RECOVERIES`; exhaustion leaves
   *  the task failed in-review for human inspection. */
  completionHandoffLimboRecoveryCount?: number;
  /** Number of times this task has bounced from `in-review` back to `in-progress`
   *  due to a deterministic verification failure during auto-merge. Incremented
   *  by the auto-merge error handler (project-engine.ts). When this reaches
   *  `MAX_VERIFICATION_FAILURE_BOUNCES`, the task is marked failed and a
   *  follow-up triage task is created so a human / fresh agent can investigate
   *  rather than endlessly re-attempting the same fix. */
  verificationFailureCount?: number;
  /** Number of times this task has bounced from `in-review` back to `in-progress`
   *  due to auto-merge conflict-retry exhaustion. Incremented by the auto-merge
   *  error handler (project-engine.ts) when conflicts can't be auto-resolved
   *  within `MAX_AUTO_MERGE_RETRIES`. When this reaches
   *  `MAX_MERGE_CONFLICT_BOUNCES`, the task is parked in `in-review` with
   *  `status="failed"` and a follow-up triage task is created — preventing the
   *  cooldown sweep from re-attempting the same impossible merge forever. */
  mergeConflictBounceCount?: number;
  /** Number of times this task has bounced from `in-review` back to `in-progress`
   *  due to post-merge audit recovery escalation. Incremented by the auto-merge
   *  error handler (project-engine.ts) when a `SquashAuditError` remains unresolved
   *  after deterministic/programmatic/AI recovery passes. When this reaches
   *  `MAX_MERGE_AUDIT_BOUNCES`, the task is parked with `status="failed"` and a
   *  recovery follow-up task is created. */
  mergeAuditBounceCount?: number;
  /** Number of transient auto-merge retries consumed after provider/network abort
   *  errors (for example AbortError, socket hang up, server_error payloads).
   *  Distinct from `mergeRetries` (in-cycle conflict retries) and
   *  `mergeConflictBounceCount` (in-review→in-progress conflict bounces).
   *  Bounded by `MAX_AUTO_MERGE_TRANSIENT_RETRIES`; once exhausted, the task is
   *  parked with `status="failed"` instead of re-enqueued. */
  mergeTransientRetryCount?: number;
  /** Number of branch-conflict recovery attempts consumed by executor branch
   *  conflict auto-recovery loops. Incremented once per recovery retry attempt. */
  branchConflictRecoveryCount?: number;
  /** Number of reviewer context-limit retries consumed by FN-4082 compact
   *  reviewer-request fallback handling. */
  reviewerContextRetryCount?: number;
  /** Number of reviewer fallback retries consumed by FN-4092 fallback-model
   *  and same-model strict-prompt retry paths. */
  reviewerFallbackRetryCount?: number;
  /* FNXC:ReviewConvergence 2026-08-22-05:42: FN-149 tracks the spent recovery rung separately from its monotonic episode ceiling. */
  reviewConvergenceStage?: number;
  reviewConvergenceEscalationCount?: number;
  /** Derived retry aggregation computed at read time from retry counters.
   *  This field is not persisted to SQLite. */
  retrySummary?: RetrySummary;
  /** ISO-8601 timestamp indicating when the task becomes eligible for the next
   *  recovery retry. Scheduler and triage processor skip tasks whose
   *  `nextRecoveryAt` is still in the future. Cleared alongside `recoveryRetryCount`. */
  nextRecoveryAt?: string;
  /*
   * FNXC:ReleaseAuthorizationGate 2026-07-09-00:00:
   * DEPRECATED — the triage release-authorization gate that set this field was removed
   * (it over-fired on AI-authored specs that merely mention release tooling and stranded
   * ordinary tasks in "awaiting-approval" with no in-band exit). No code writes
   * "release-authorization" anymore; releases are kept out of Fusion by agent instruction
   * (AGENTS.md → "Releasing"), not an engine gate. The field is retained only so existing
   * task rows persisted with the legacy value still deserialize; the dashboard treats
   * that legacy value as an ordinary manual plan-approval hold (Approve/Reject Plan render
   * normally).

   * FNXC:PlanReviewReplan 2026-08-10-18:32:
   * Live writer: `parkPlanReviewReplanCapExhausted` (packages/engine/src/executor/), called from
   * `requestPreMergeOptionalStepFix` when the graph's Plan Review replan budget is exhausted —
   * either an explicit `planReviewMaxRevisions` / node `maxRevisions` value, or
   * `PLAN_REVIEW_FEEDBACK_HISTORY_LIMIT` backstopping the unbounded default. (Supersedes the
   * pre-U10 triage gate and its deleted `PLAN_REVIEW_GATE_REPLAN_CAP`; the reason string is
   * unchanged so no dashboard/notification surface moved.) Dashboard badge/detail banner/
   * notifications must surface that reason so operators know approval is required because Plan
   * Review did not converge — not a generic require-all gate.
   *
   * FNXC:PullRequestMerge 2026-08-09-05:07:
   * The PR merge queue stamps `merge-blocked-by-policy` for branch-protection holds.
   * Its notification must ask for policy remediation and a manual merge retry, never
   * mislabel a completed implementation as a plan awaiting approval.
   * Undefined means either no hold or a routine manual plan-approval hold.
   */
  /** FNXC:RepositoryScope 2026-08-21-01:53: repeated unchanged Code Review revisions park for an operator before a third remediation loop. */
  awaitingApprovalReason?: "release-authorization" | "plan-review-replan-cap" | "merge-blocked-by-policy" | "code-review-non-convergence";
  /*
   * FNXC:PlanApproval 2026-07-04-22:41:
   * FN-7569 — records the computePlanApprovalFingerprint (packages/core/src/plan-approval.ts)
   * hash of the exact PROMPT.md content an operator last approved via POST /tasks/:id/approve-plan.
   * The manual plan-approval gate (packages/engine/src/triage.ts finalizeApprovedTask) compares this
   * against the freshly written PROMPT.md on every re-specification (replan, plan-review retry,
   * self-healing rebound to triage) and skips re-parking at "awaiting-approval" when they match, so an
   * unchanged, already-approved plan is never re-asked. A genuine spec change produces a different
   * fingerprint and still re-asks. POST /tasks/:id/reject-plan clears this field (null) alongside
   * deleting PROMPT.md so the regenerated plan is treated as new. Stores only a hash, never plan text.
   * Additive-only, nullable: legacy/never-approved rows stay NULL and behave exactly as before.
   */
  approvedPlanFingerprint?: string;
  /** Thinking level for AI agent sessions — controls reasoning effort (off/minimal/low/medium/high) */
  thinkingLevel?: ThinkingLevel;
  /**
   * FNXC:Settings-ThinkingLevel 2026-07-13-00:27:
   * Validator and planning task fields are optional per-lane reasoning-effort overrides. When unset, those lanes inherit the shared task `thinkingLevel`, then existing settings and lane fallbacks.
   */
  validatorThinkingLevel?: ThinkingLevel;
  planningThinkingLevel?: ThinkingLevel;
  /** Independent per-task merger reasoning-effort override; unset inherits merger settings. */
  mergerThinkingLevel?: ThinkingLevel;
  /** Execution mode for task implementation.
   *  - "standard": Full execution with complete review workflow (default)
   *  - "fast": Expedited execution with minimal overhead for simple tasks
   *  Defaults to "standard" when not specified. */
  executionMode?: ExecutionMode;
  /** Per-task override of the workflow-native planner oversight level (FNXC:PlannerOversight).
   *  When set, wins over the workflow's effective `plannerOversightLevel`. Unset means
   *  "inherit workflow default" — see `resolveEffectivePlannerOversightLevel` in
   *  workflow-settings-resolver.ts for precedence. */
  plannerOversightLevel?: PlannerOversightLevel;
  /**
   * FNXC:PlannerOversight 2026-07-14-18:11:
   * Per-task override for the session advisor (LLM overseer agent). `true`/`false` force
   * on/off for this task; unset inherits `sessionAdvisorEnabledByDefault` from project
   * settings (then workflow `plannerOverseerAdvisorEnabled` for backward compat).
   * See `resolveTaskSessionAdvisorEnabled` in session-advisor.ts.
   */
  sessionAdvisorEnabled?: boolean;
  /**
   * FNXC:PlannerOversight 2026-07-04-00:00:
   * FN-7531 transient, engine-populated snapshot of the planner overseer's
   * current runtime state (idle/watching/steering/recovering/awaiting-
   * confirmation), assembled from the FN-7511 `PlannerOverseerMonitor` +
   * FN-7512/FN-7513 `PlannerRecoveryController` registries. Attached
   * best-effort to the `GET /api/tasks` payload (mirroring the additive
   * `branchProgress` board-payload convention) — NEVER written to the
   * store or task.json. Consumed by FN-7516's `TaskCard` badge.
   */
  plannerOverseerState?: PlannerOverseerRuntimeSnapshot;
  /**
   * FNXC:CodingIdeasWorkflow 2026-07-26-15:30:
   * Transient, API-populated answer to "is this plan-in-place card waiting for a PLANNING slot
   * (rather than a WIP slot)?", derived from PROMPT.md seed-ness via `isTaskAwaitingPlanning` — the
   * same predicate triage's todo-discovery uses. Attached best-effort to the `GET /api/tasks`
   * payload for pre-WIP cards only (mirroring the additive `branchProgress` / `plannerOverseerState`
   * board-payload convention) — NEVER written to the store or task.json, and absent on SSE payloads.
   * Consumed by TaskCard's "Queued to plan" / "Ready" badge pair, which falls back to its old
   * step-count heuristic when the field is absent.
   */
  awaitingPlanning?: boolean;
  /**
   * FNXC:PromoteVisibility 2026-08-11-20:38:
   * GET /api/tasks attaches this best-effort hold-lane verdict only. It is transient: never store it
   * in task.json or emit it over SSE; consumers must fall back when absent and must expire carried
   * values under useTasks' evidence fingerprint, row-clock, and TTL contract.
   */
  releaseGate?: TaskReleaseGateVerdict;
  /** Explicitly assigned agent ID for task-agent linking. Distinct from Agent.taskId active execution state. */
  assignedAgentId?: string;
  /** Per-task node override. When set, this task routes to the specified node instead of the project's default node. Undefined means use the project default. Use empty string to explicitly clear. */
  nodeId?: string;
  /** The node this task is actually routed to (resolved from nodeId override or project default). Set by the scheduler at dispatch time. */
  effectiveNodeId?: string;
  /** How the effectiveNodeId was determined. Set by the scheduler at dispatch time. */
  effectiveNodeSource?: "task-override" | "project-default" | "local";
  /** Provenance: how this task was created. */
  sourceType?: SourceType;
  sourceAgentId?: string;
  sourceRunId?: string;
  sourceSessionId?: string;
  sourceMessageId?: string;
  sourceParentTaskId?: string;
  sourceMetadata?: Record<string, unknown>;
  /** Reconstructed task prompt content when available on in-memory execution tasks. */
  prompt?: string;
  /** Explicitly assigned user ID for task-user linking. Used during review handoff to indicate
   *  which user should review the task. The sentinel value "requesting-user" indicates the
   *  user who created or steered the task. */
  assigneeUserId?: string;
  /** Agent ID currently holding the checkout lease for this task. Undefined when no active lease. */
  checkedOutBy?: string;
  /** ISO-8601 timestamp when the checkout lease was acquired. */
  checkedOutAt?: string;
  /** Node ID currently owning the checkout lease. */
  checkoutNodeId?: string;
  /** Owning run/session ID for the checkout lease when known. */
  checkoutRunId?: string;
  /** ISO-8601 timestamp of the last successful lease renewal heartbeat. */
  checkoutLeaseRenewedAt?: string;
  /** Monotonically increasing lease generation used to prevent stale reclaim attempts. */
  checkoutLeaseEpoch?: number;
  /** Path to the persisted agent session file, enabling pause/resume without
   *  losing conversation context. Set when execution starts; cleared on
   *  completion or terminal failure. */
  sessionFile?: string;
  /** Error message from the last failure, if the task failed during execution */
  error?: string;
  /** Optional summary of what was changed/fixed when task is completed */
  summary?: string;
  /** Bounded out-of-scope suggestions accepted with successful completion only. */
  recommendations?: TaskRecommendation[];
  /** ISO-8601 timestamp of when the task last entered its current column.
   *  Used to sort cards within a column so that recently-moved cards appear at the top. */
  columnMovedAt?: string;
  /** ISO-8601 wall-clock timestamp for the first-ever transition into `in-progress`.
   *  Immutable once set: never cleared or overwritten across retries, reopens,
   *  recovery bounces, or user-initiated moves. */
  firstExecutionAt?: string;
  /** Accumulated milliseconds spent in `in-progress` across all attempts.
   *  Incremented whenever the task leaves `in-progress`; never decremented and
   *  never cleared by reopen flows. */
  cumulativeActiveMs?: number;
  /**
   * FNXC:TaskTiming 2026-07-23-10:00:
   * Monotonic active AI planning duration. Unlike column dwell this is only
   * accrued by a live planning session and is never cleared by reopen.
   */
  cumulativePlanningMs?: number;
  /** Open planning AI segment; finalized exactly once into cumulativePlanningMs. */
  planningStartedAt?: string;
  /*
  FNXC:TaskTiming 2026-06-26-10:14:
  Per-stage dwell-time instrumentation. `cumulativeActiveMs` only measures `in-progress`,
  so "how long did a task sit in todo / in-review" was unrecoverable without reconstructing
  it from agent logs. This map records cumulative wall-clock milliseconds spent in EACH
  column (column name -> total ms), accumulated at the column-transition seam in store.ts
  exactly like `cumulativeActiveMs`: on every transition we add the dwell of the column being
  LEFT (newColumnMovedAt - previousColumnMovedAt, clamped >= 0). Multi-visit columns add to
  the existing bucket; never decremented and never cleared by reopen flows. Directly queryable
  per stage by consumers like productivity-analytics.ts.
  */
  columnDwellMs?: Record<string, number>;
  /** ISO-8601 wall-clock timestamp for the current execution attempt.
   *  Set when entering `in-progress`; may be cleared on reopen to
   *  todo/triage when resume state is not preserved. */
  executionStartedAt?: string;
  /** ISO-8601 wall-clock timestamp when the task first reached `done`.
   *  Set once on first transition to `done`; may be cleared on reopen to
   *  todo/triage when resume state is not preserved. */
  executionCompletedAt?: string;
  /**
   * Canonical archive transition timestamp. Present only on task payloads
   * hydrated from archived entries; active and legacy tasks may omit it.
   */
  archivedAt?: string;
  deletedAt?: string;
  allowResurrection?: boolean;
  createdAt: string;
  updatedAt: string;
}

/*
FNXC:Workspace 2026-08-15-04:54:
`landWorkspaceTask` ships the per-repository land loop for workspace-mode tasks,
whose `task.workspaceWorktrees` entries each identify a sub-repository worktree.
This shared guard remains defense-in-depth at single-repository merge doors: a
workspace task that reaches one would otherwise run git against the non-git workspace
root. It fails loudly and directs callers to the workspace land path instead. It lives
in @fusion/core so all merge doors — including store.mergeTask, which cannot import
from @fusion/engine — share one implementation. The named `WorkspaceTaskMergeError`
lets callers distinguish this permanent routing error from a transient merge failure
and avoid burning mergeRetries.
*/

/**
 * Error thrown by {@link assertNotWorkspaceTaskMerge} when a workspace-mode task
 * reaches a merge path. Named so callers can branch on it (e.g. park without
 * burning mergeRetries) rather than treating it as a transient merge failure.
 */
export class WorkspaceTaskMergeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceTaskMergeError";
  }
}

/**
 * Throws {@link WorkspaceTaskMergeError} when `task.workspaceWorktrees` has at least
 * one entry (a workspace-mode task). No-op for single-repo tasks. See the
 * FNXC:Workspace note above.
 * @param task the task about to enter a merge path
 */
export function assertNotWorkspaceTaskMerge(task: Pick<Task, "id" | "workspaceWorktrees">): void {
  if (isWorkspaceTask(task)) {
    throw new WorkspaceTaskMergeError(
      `Workspace task ${task.id} reached a single-repo merge path; workspace tasks must land per-repo via landWorkspaceTask`,
    );
  }
}

/*
FNXC:Workspace 2026-06-22-05:10 (Phase C review B5/B7-dep — canonical workspace predicate):
A workspace-mode task is identified by having at least one `workspaceWorktrees` entry
(one git worktree per sub-repo). This single predicate replaces the inlined
`!!task.workspaceWorktrees && Object.keys(task.workspaceWorktrees).length > 0` that was
copy-pasted across the engine merge dispatch and the merge-confirmed reachability fast-path
(B2). It lives in @fusion/core so the engine, store, and CLI doors share ONE definition.
The dashboard keeps its own local `isWorkspaceTask` (WorkspaceWorktreesSummary, UI-only) —
this core export is for engine/CLI use.
*/
export function isWorkspaceTask(task: Pick<Task, "workspaceWorktrees">): boolean {
  const worktrees = task.workspaceWorktrees;
  return !!worktrees && Object.keys(worktrees).length > 0;
}

export type RetrySummary = {
  stuckKill: number;
  recovery: number;
  taskDone: number;
  worktreeSession: number;
  workflowStep: number;
  verification: number;
  postReviewFix: number;
  mergeConflict: number;
  branchConflict: number;
  reviewerContext: number;
  reviewerFallback: number;
  total: number;
};

/*
FNXC:TaskVerificationRequest 2026-07-30-00:00:
Chat may request only a server-resolved verification profile. The persisted record
keeps executor-owned subprocess results observable without exposing raw commands.
*/
export type TaskVerificationStatus = "requested" | "running" | "passed" | "failed" | "rejected";
export type TaskVerificationProfile = "verify:fast" | "test-command";
export interface TaskVerificationResultSummary {
  success: boolean;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  stdoutTail: string;
  stderrTail: string;
}
export interface TaskVerificationRequest {
  taskId: string;
  requestId: string;
  status: TaskVerificationStatus;
  profile: TaskVerificationProfile;
  command: string;
  scope: "package" | "workspace";
  requestedBy: string;
  requestedAt: string;
  startedAt?: string;
  completedAt?: string;
  result?: TaskVerificationResultSummary;
  rejectionReason?: string;
}

export interface TaskDetail extends Task {
  prompt: string;
  /** Derived aggregate of retry counters (computed on read; never persisted). */
  retrySummary?: RetrySummary;
}

/** A task candidate from the inbox-lite work selection, with metadata about why it was selected. */
export interface InboxTask {
  task: Task;
  priority: "in_progress" | "todo" | "blocked";
  reason: string;
}

export interface TaskCreateInput {
  title?: string;
  /** Optional lineage override for trusted replication/import paths only. */
  lineageId?: string;
  /** Stable task-proposal idempotency key; repeated creates return the same task. */
  proposalClaimId?: string;
  /**
   * Opt-in createTask override for soft-deleted ID reuse.
   * Not persisted to storage.
   */
  forceResurrect?: boolean;
  description: string;
  /** Configured merge target/base branch for this task (task intent).
   *  Defaults to the project default branch when omitted. */
  baseBranch?: string;
  /** Actual git working branch name used for this task's worktree. */
  branch?: string;
  /** Required with `branch` so durable ownership never has to guess the writer. */
  branchWriteOrigin?: "operator" | "engine";
  /** Optional planning/mission branch-group metadata carried across related tasks. */
  branchContext?: TaskBranchContext;
  /**
   * FNXC:MissionTaskPrefix 2026-07-26-12:00:
   * Transient minting hint: overrides the project taskPrefix for this task's id
   * reservation (used by mission triage to honor a per-mission prefix). Not persisted.
   */
  taskPrefix?: string;
  /** Optional per-task auto-merge override. Undefined means no task-level override. */
  autoMerge?: boolean;
  /**
   * FNXC:SharedBranchMemberHold 2026-08-05-22:50: trusted system writer marker
   * for a mission policy value. Dashboard/API request parsing deliberately does
   * not expose this field to callers, preserving user provenance as consent.
   */
  autoMergeProvenance?: "mission";
  /** Durable source provenance for the originating external issue. */
  sourceIssue?: TaskSourceIssue;
  /** Linked GitLab tracking metadata for GitLab.com and self-managed GitLab items. */
  gitlabTracking?: TaskGitLabTracking;
  /** Optional persisted aggregate token usage snapshot for task creation/import paths. */
  tokenUsage?: TaskTokenUsage;
  /** Provenance metadata for task creation. */
  source?: TaskSource;
  /**
   * Optional task importance level. Omitted values default to `normal`.
   */
  priority?: TaskPriority;
  /** Initial column id. Widened to {@link ColumnId} (#1403) so a custom-column
   *  task can be replicated/created; flag-OFF creation only ever uses legacy ids. */
  column?: ColumnId;
  dependencies?: string[];
  /** When true, this task is expected to complete without creating git commits. */
  noCommitsExpected?: boolean;
  /** IDs of workflow steps to enable for this task */
  enabledWorkflowSteps?: string[];
  /**
   * Workflow selection applied atomically at task creation (U6/R3/KTD-4).
   *
   * Semantics:
   *  - `undefined` → inherit the project default workflow (today's behavior:
   *    `materializeDefaultWorkflowSteps` runs, falling back to default-on steps).
   *  - `null` → explicitly NO workflow: skip default materialization entirely;
   *    the task is created with no custom workflow steps.
   *  - `string` → that workflow's compiled steps are materialized and selected
   *    inside the creation flow, overriding any project default. Fragment IDs
   *    and unknown IDs are rejected with a clear error BEFORE the task row is
   *    created.
   *
   * Mutually exclusive with `enabledWorkflowSteps`: when `enabledWorkflowSteps`
   * is provided, it takes precedence and `workflowId` materialization is skipped.
   */
  workflowId?: string | null;
  /** Model preset selected during task creation. Presets resolve to concrete model overrides at creation time. */
  modelPresetId?: string;
  /*
   * FNXC:CredentialInstanceSelection 2026-08-01-05:43:
   * Task model overrides persist optional credential-instance ids alongside their provider/model
   * pairs. This slice stores and resolves the value only; runtime credential use is unchanged.
   */
  /** AI model provider override for the executor agent (e.g., "anthropic").
   *  Must be set together with `modelId`. When both model fields are undefined,
   *  the executor uses global settings defaults. */
  modelProvider?: string;
  /** Optional credential instance for `modelProvider`; persisted but inert until runtime resolution. */
  credentialInstanceId?: string;
  /** AI model ID override for the executor agent (e.g., "claude-sonnet-4-5").
   *  Must be set together with `modelProvider`. When both model fields are undefined,
   *  the executor uses global settings defaults. */
  modelId?: string;
  /** AI model provider override for the validator/reviewer agent.
   *  Must be set together with `validatorModelId`. When both validator model fields
   *  are undefined, the reviewer uses global settings defaults. */
  validatorModelProvider?: string;
  /** Optional credential instance for `validatorModelProvider`; persisted but inert until runtime resolution. */
  validatorCredentialInstanceId?: string;
  /** AI model ID override for the validator/reviewer agent.
   *  Must be set together with `validatorModelProvider`. When both validator model
   *  fields are undefined, the reviewer uses global settings defaults. */
  validatorModelId?: string;
  /** AI model provider override for the planning/triage agent.
   *  Must be set together with `planningModelId`. When both planning model fields
   *  are undefined, the triage agent uses global settings defaults. */
  planningModelProvider?: string;
  /** Optional credential instance for `planningModelProvider`; persisted but inert until runtime resolution. */
  planningCredentialInstanceId?: string;
  /** AI model ID override for the planning/triage agent.
   *  Must be set together with `planningModelProvider`. When both planning model
   *  fields are undefined, the triage agent uses global settings defaults. */
  planningModelId?: string;
  /** Per-task merger override; provider and model id must be supplied together. */
  mergerModelProvider?: string;
  /** Optional credential instance for `mergerModelProvider`; persisted but inert until runtime resolution. */
  mergerCredentialInstanceId?: string;
  mergerModelId?: string;
  /** Thinking level for AI agent sessions — controls reasoning effort (off/minimal/low/medium/high) */
  thinkingLevel?: ThinkingLevel;
  /**
   * FNXC:Settings-ThinkingLevel 2026-07-13-00:27:
   * Validator and planning task fields are optional per-lane reasoning-effort overrides. When unset, those lanes inherit the shared task `thinkingLevel`, then existing settings and lane fallbacks.
   */
  validatorThinkingLevel?: ThinkingLevel;
  planningThinkingLevel?: ThinkingLevel;
  /** Independent per-task merger reasoning-effort override; unset inherits merger settings. */
  mergerThinkingLevel?: ThinkingLevel;
  /** Explicitly force an AI title attempt for this create when no title is provided; project automatic policy is separate. */
  summarize?: boolean;
  /** Mission ID to link this task to (for mission hierarchy) */
  missionId?: string;
  /** Slice ID to link this task to (for mission hierarchy) */
  sliceId?: string;
  /** Optional explicit agent assignment for this task */
  assignedAgentId?: string;
  /** Per-task node override. When set, this task routes to the specified node instead of the project's default node. Undefined means use the project default. Use empty string to explicitly clear. */
  nodeId?: string;
  /** Optional explicit user assignment for this task (used during review handoff) */
  assigneeUserId?: string;
  /** Opt out of the squash file-scope invariant for this task. */
  scopeOverride?: boolean;
  /** Optional justification for bypassing the squash file-scope invariant. */
  scopeOverrideReason?: string;
  /** Append-only list of file paths auto-widened into `## File Scope` by merger safety checks. */
  scopeAutoWiden?: string[];
  /** Optional declared symbols; own-property undefined is an explicit runtime clear. */
  declaredSymbols?: string[];
  /** Per-task GitHub issue tracking overrides for Fusion-created linked issues. */
  githubTracking?: Pick<TaskGithubTracking, "enabled" | "repoOverride">;
  /** Review level for task execution — controls review rigor: 0=None, 1=Plan Only, 2=Plan and Code, 3=Full */
  reviewLevel?: number;
  /** Execution mode for task implementation.
   *  - "standard": Full execution with complete review workflow (default)
   *  - "fast": Expedited execution with minimal overhead for simple tasks
   *  Defaults to "standard" when not specified. */
  executionMode?: ExecutionMode;
  /** Per-task override of the workflow-native planner oversight level (FNXC:PlannerOversight).
   *  When set, wins over the workflow's effective `plannerOversightLevel`. Unset means
   *  "inherit workflow default". */
  plannerOversightLevel?: PlannerOversightLevel;
  /**
   * FNXC:PlannerOversight 2026-07-14-18:11:
   * Per-task session advisor override at create time. Unset inherits project default.
   */
  sessionAdvisorEnabled?: boolean;
}
