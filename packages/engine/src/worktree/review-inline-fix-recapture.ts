/*
FNXC:PreMergeApproval 2026-09-01-06:53:
FN-9234 permits a review to re-bind only its own row at the end of its session. An approval binds
to the content the reviewer approved when its session completed: a fast-forward inline fix and a
review-window amend of the reviewed tip commit (same parent list) are both part of that review
and re-capture the worktree HEAD plus the diff fingerprint at completion. A broader history
rewrite is not provably the reviewer's own edit and stays refused. The task base must remain an
ancestor of the new HEAD so the reviewed diff stays base..HEAD; unreadable ancestry or tip-amend
evidence fails closed. A change landing after completion still fails the merge gate because the
recorded fingerprint is the completion snapshot. Workspace per-repository reviews keep their own
fast-forward-only gate in workspace-review-per-repo.ts. A resolved-in-review finding is not a
precondition because reviewers can commit without declaring it; its count is carried only in
telemetry. This module never reads or writes another lane's approval.
*/
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type ReviewInlineFixRecaptureReason =
  | "recaptured"
  | "head-unchanged"
  | "not-approval-verdict"
  | "plan-domain"
  | "missing-anchor"
  | "history-rewritten"
  | "rewritten-in-review"
  | "base-not-ancestor"
  | "probe-unavailable";

export interface ReviewInlineFixRecaptureInput {
  verdict: string | undefined;
  reviewKind: string | undefined;
  reviewedCommitSha: string | undefined;
  currentHeadSha: string | undefined;
  baseRef: string | undefined;
  fastForwardAdvance: boolean | undefined;
  baseIsAncestor: boolean | undefined;
  amendsReviewedTip: boolean | undefined;
  fingerprintProbeAvailable: boolean;
}

export function classifyReviewInlineFixRecapture(
  input: ReviewInlineFixRecaptureInput,
): { recapture: boolean; reason: ReviewInlineFixRecaptureReason } {
  if (input.reviewKind === "plan") return { recapture: false, reason: "plan-domain" };
  if (input.verdict !== "APPROVE" && input.verdict !== "APPROVE_WITH_NOTES") {
    return { recapture: false, reason: "not-approval-verdict" };
  }
  if (!input.reviewedCommitSha || !input.currentHeadSha || !input.baseRef) {
    return { recapture: false, reason: "missing-anchor" };
  }
  if (input.reviewedCommitSha === input.currentHeadSha) return { recapture: false, reason: "head-unchanged" };
  if (input.fastForwardAdvance === undefined || input.baseIsAncestor === undefined) {
    return { recapture: false, reason: "probe-unavailable" };
  }
  if (!input.baseIsAncestor) return { recapture: false, reason: "base-not-ancestor" };
  if (!input.fingerprintProbeAvailable) return { recapture: false, reason: "probe-unavailable" };
  if (input.fastForwardAdvance) return { recapture: true, reason: "recaptured" };
  if (input.amendsReviewedTip === undefined) return { recapture: false, reason: "probe-unavailable" };
  if (!input.amendsReviewedTip) return { recapture: false, reason: "history-rewritten" };
  return { recapture: true, reason: "rewritten-in-review" };
}

/** Read HEAD fail-closed: an unreadable checkout is not proof a review verified new content. */
export async function readHeadSha(worktreePath: string | undefined): Promise<string | undefined> {
  if (!worktreePath) return undefined;
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: worktreePath, encoding: "utf8" });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Prove a rewrite replaced only the reviewed tip commit: the reviewed commit and the current HEAD
 * share the same parent list. Broader rewrites (dropped or reshaped history above the tip) fail.
 */
export async function amendsReviewedTip(
  worktreePath: string | undefined,
  reviewedCommitSha: string | undefined,
  currentHeadSha: string | undefined,
): Promise<boolean | undefined> {
  if (!worktreePath || !reviewedCommitSha || !currentHeadSha) return undefined;
  try {
    const parentsOf = async (sha: string): Promise<string> => {
      const { stdout } = await execFileAsync("git", ["rev-list", "--parents", "-n", "1", sha], { cwd: worktreePath, encoding: "utf8" });
      return stdout.trim().split(/\s+/).slice(1).join(" ");
    };
    const [reviewedParents, headParents] = await Promise.all([parentsOf(reviewedCommitSha), parentsOf(currentHeadSha)]);
    return reviewedParents.length > 0 && reviewedParents === headParents;
  } catch {
    return undefined;
  }
}

/** Prove a review's original commit remains an ancestor of its final checkout. */
export async function isFastForwardAdvance(
  worktreePath: string | undefined,
  fromSha: string | undefined,
  toSha: string | undefined,
): Promise<boolean | undefined> {
  if (!worktreePath || !fromSha || !toSha) return undefined;
  try {
    await execFileAsync("git", ["merge-base", "--is-ancestor", fromSha, toSha], { cwd: worktreePath, encoding: "utf8" });
    return true;
  } catch (error: unknown) {
    const code = (error as { code?: unknown } | undefined)?.code;
    return code === 1 ? false : undefined;
  }
}
