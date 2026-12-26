import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  amendsReviewedTip,
  classifyReviewInlineFixRecapture,
  isFastForwardAdvance,
  readHeadSha,
  type ReviewInlineFixRecaptureInput,
} from "../worktree/review-inline-fix-recapture.js";

const execFileAsync = promisify(execFile);
const directories: string[] = [];

async function git(cwd: string, args: string[]) {
  return await execFileAsync("git", args, { cwd, encoding: "utf8" });
}

async function createRepository(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "fusion-review-recapture-"));
  directories.push(directory);
  await git(directory, ["init"]);
  await git(directory, ["config", "user.email", "test@example.test"]);
  await git(directory, ["config", "user.name", "Test"]);
  await writeFile(join(directory, "file.txt"), "base\n");
  await git(directory, ["add", "file.txt"]);
  await git(directory, ["commit", "-m", "base"]);
  return directory;
}

const valid: ReviewInlineFixRecaptureInput = {
  verdict: "APPROVE",
  reviewKind: "code",
  reviewedCommitSha: "before",
  currentHeadSha: "after",
  baseRef: "base",
  fastForwardAdvance: true,
  baseIsAncestor: true,
  amendsReviewedTip: true,
  fingerprintProbeAvailable: true,
};

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("review inline-fix recapture classifier", () => {
  it.each([
    ["recaptures a proven approving fast-forward", {}, "recaptured", true],
    ["rejects an unchanged head", { currentHeadSha: "before" }, "head-unchanged", false],
    ["rejects revision verdicts", { verdict: "REVISE" }, "not-approval-verdict", false],
    ["rejects plan approvals", { reviewKind: "plan" }, "plan-domain", false],
    ["requires all anchors", { baseRef: undefined }, "missing-anchor", false],
    ["recaptures a review-window amend of the reviewed tip", { fastForwardAdvance: false, amendsReviewedTip: true }, "rewritten-in-review", true],
    ["rejects a broader history rewrite", { fastForwardAdvance: false, amendsReviewedTip: false }, "history-rewritten", false],
    ["fails closed on unavailable tip-amend evidence", { fastForwardAdvance: false, amendsReviewedTip: undefined }, "probe-unavailable", false],
    ["requires base ancestry", { baseIsAncestor: false }, "base-not-ancestor", false],
    ["refuses a review-window rewrite off the task base", { fastForwardAdvance: false, baseIsAncestor: false }, "base-not-ancestor", false],
    ["fails closed on unavailable ancestry", { fastForwardAdvance: undefined }, "probe-unavailable", false],
    ["fails closed on unavailable fingerprinting", { fingerprintProbeAvailable: false }, "probe-unavailable", false],
  ] as const)("%s", (_name, override, reason, recapture) => {
    expect(classifyReviewInlineFixRecapture({ ...valid, ...override })).toEqual({ reason, recapture });
  });

  it("proves fast-forward advancement and fails closed for divergence or unreadable evidence", async () => {
    const directory = await createRepository();
    const base = await readHeadSha(directory);
    await writeFile(join(directory, "file.txt"), "advance\n");
    await git(directory, ["add", "file.txt"]);
    await git(directory, ["commit", "-m", "advance"]);
    const head = await readHeadSha(directory);

    expect(await isFastForwardAdvance(directory, base, head)).toBe(true);
    expect(await isFastForwardAdvance(directory, head, base)).toBe(false);
    expect(await isFastForwardAdvance(directory, "not-a-commit", head)).toBeUndefined();
    expect(await readHeadSha(join(directory, "missing"))).toBeUndefined();
  });

  it("proves a tip amend shares the reviewed commit's parents and rejects a rewrite from an earlier point", async () => {
    const directory = await createRepository();
    const root = await readHeadSha(directory);
    await writeFile(join(directory, "file.txt"), "one\n");
    await git(directory, ["add", "file.txt"]);
    await git(directory, ["commit", "-m", "one"]);
    const first = (await git(directory, ["rev-parse", "HEAD"])).stdout.trim();
    await writeFile(join(directory, "file.txt"), "two\n");
    await git(directory, ["add", "file.txt"]);
    await git(directory, ["commit", "-m", "two"]);
    const reviewed = (await git(directory, ["rev-parse", "HEAD"])).stdout.trim();

    await writeFile(join(directory, "file.txt"), "two amended\n");
    await git(directory, ["add", "file.txt"]);
    await git(directory, ["commit", "--amend", "--no-edit"]);
    const amended = (await git(directory, ["rev-parse", "HEAD"])).stdout.trim();
    expect(await amendsReviewedTip(directory, reviewed, amended)).toBe(true);

    await git(directory, ["reset", "--hard", root!]);
    await writeFile(join(directory, "file.txt"), "replacement\n");
    await git(directory, ["add", "file.txt"]);
    await git(directory, ["commit", "-m", "replacement"]);
    const rewritten = (await git(directory, ["rev-parse", "HEAD"])).stdout.trim();
    expect(await amendsReviewedTip(directory, reviewed, rewritten)).toBe(false);
    expect(await amendsReviewedTip(directory, "not-a-commit", amended)).toBeUndefined();
    expect(await amendsReviewedTip(directory, root!, amended)).toBe(false);
    expect(first).not.toBe(root);
  });
});
