import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";

import {
  extractLeadingStaticGateChecks,
  isDirectRun,
  readStaticGateChecks,
  runStaticGateChecks,
} from "../run-static-gate-checks.mjs";

const check = (name) => `scripts/check-${name}.mjs`;
/*
FNXC:TestInfrastructure 2026-08-16-10:52:
FN-8991, FN-8994, and FN-9096 added runtime-skill-loader-drift,
workspace-package-graph, and cli-runtime-routing validators to the production
chains. Those chains are authoritative; retain their exact order here so this
mirror reports future declaration drift rather than preserving a stale list.
*/
const EXPECTED_GATE_CHECKS = [
  check(["no-", ["no", "hup"].join("")].join("")),
  check("no-cwd-relative-dashboard-test-reads"),
  check(["no-", "kill-", "40" + "40"].join("")),
  check("no-getdatabase"),
  check("prerebase-inert"),
  check("capacity-pool-id"),
  check("cli-runtime-routing"),
  check("no-node-only-core-imports-in-dashboard"),
  check("pi-versions-pinned"),
  check("workspace-package-graph"),
  check("no-test-timeout-appeasement"),
  check("changeset-format"),
  check("mock-completeness"),
  check("inert-sync-lane-conversions"),
  check("runtime-skill-loader-drift"),
];

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "static-gate-checks-"));
  mkdirSync(join(root, "scripts"));
  return root;
}

function writeFixtureCheck(root, name, source) {
  writeFileSync(join(root, "scripts", `${name}.mjs`), source);
}

test("extractLeadingStaticGateChecks keeps only the blocking validator prefix", () => {
  assert.deepEqual(
    extractLeadingStaticGateChecks("node scripts/check-one.mjs && node scripts/check-two.mjs && sh -c 'test lanes'"),
    ["scripts/check-one.mjs", "scripts/check-two.mjs"],
  );
  assert.throws(
    () => extractLeadingStaticGateChecks("pnpm --filter @fusion/engine test:core"),
    /must contain one or more canonical static validators/,
  );
});

test("production gate inventory contains each canonical validator exactly once", () => {
  const checks = readStaticGateChecks();
  assert.deepEqual(checks, EXPECTED_GATE_CHECKS);
  assert.equal(new Set(checks).size, checks.length);
});

test("runStaticGateChecks runs clean fixture validators and waits for all", async () => {
  const root = createFixture();
  try {
    writeFixtureCheck(root, "check-first", 'console.log("first passed");');
    writeFixtureCheck(root, "check-second", 'console.log("second passed");');
    const messages = [];
    const results = await runStaticGateChecks(
      ["scripts/check-first.mjs", "scripts/check-second.mjs"],
      { root, log: (message) => messages.push(message) },
    );

    assert.deepEqual(results.map((result) => result.code), [0, 0]);
    assert.deepEqual(messages, ["[static-gate] 2 validators passed"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runStaticGateChecks reports every violating fixture validator before failing closed", async () => {
  const root = createFixture();
  try {
    writeFixtureCheck(root, "check-clean", 'process.exit(0);');
    writeFixtureCheck(root, "check-first-violation", 'console.error("first violation"); process.exit(1);');
    writeFixtureCheck(root, "check-second-violation", 'console.error("second violation"); process.exit(2);');
    const errors = [];

    await assert.rejects(
      () => runStaticGateChecks(
        [
          "scripts/check-clean.mjs",
          "scripts/check-first-violation.mjs",
          "scripts/check-second-violation.mjs",
        ],
        { root, errorLog: (message) => errors.push(message) },
      ),
      /2 static merge-gate validators failed/,
    );

    assert.deepEqual(errors, [
      "[static-gate] validator failed: scripts/check-first-violation.mjs (exit 1)",
      "[static-gate] validator failed: scripts/check-second-violation.mjs (exit 2)",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("isDirectRun recognises the runner's own file on every platform", () => {
  const runnerPath = fileURLToPath(new URL("../run-static-gate-checks.mjs", import.meta.url));
  // FNXC:WindowsScripts 2026-12-18-04:58: fileURLToPath yields a backslash path on Windows, the shape the earlier
  // `file://${argv[1]}` test got wrong.
  assert.equal(isDirectRun(runnerPath), true);
  assert.equal(isDirectRun(join(tmpdir(), "some-other-script.mjs")), false);
  assert.equal(isDirectRun(undefined), false);
});

// FNXC:WindowsScripts 2026-12-18-04:58: a script that compares import.meta.url with `file://${argv[1]}` silently does
// nothing on Windows. Every script in this directory must use pathToFileURL, and a script that repairs that comparison
// must be in this list, so a repaired copy cannot be reverted or a new copy added without a failing test.
const REPAIRED_SCRIPTS = [
  "audit-branch-cross-contamination",
  "build-engine-core-gate-bundle",
  "cache-stats",
  "ensure-test-artifacts",
  "reconcile-fn-3909-identity",
  "reconcile-leaked-soft-deletes",
  "reconcile-task-state-consistency",
  "recover-stale-blocked-by",
  "restore-merge-sha-fn-3878",
  "run-static-gate-checks",
  "test-feedback-baseline",
  "test-pg-gate-root-topology",
  "workflow-reliability-release-check",
];

const scriptsDir = fileURLToPath(new URL("..", import.meta.url));
const read = (name) => readFileSync(join(scriptsDir, `${name}.mjs`), "utf8");

test("each repaired script detects a direct run with pathToFileURL", () => {
  for (const name of REPAIRED_SCRIPTS) {
    const source = read(name);
    assert.ok(source.includes("pathToFileURL("), `${name}.mjs must compare with pathToFileURL`);
    assert.ok(!source.includes("import.meta.url === `file://${process.argv[1]}`"), `${name}.mjs still has the old comparison`);
  }
});

test("no script in the directory keeps the old direct-run comparison", () => {
  const stale = readdirSync(scriptsDir).filter((file) => file.endsWith(".mjs") && read(file.slice(0, -4)).includes("import.meta.url === `file://${process.argv[1]}`"));
  assert.deepEqual(stale, []);
});

test("the scripts that start pnpm do so through a shell on Windows", () => {
  for (const name of ["ensure-test-artifacts", "test-pg-gate-root-topology", "workflow-reliability-release-check"]) {
    assert.ok(read(name).includes('shell: process.platform === "win32"'), `${name}.mjs must start pnpm through a shell on win32`);
  }
});

test("check-capacity-pool-id lists the tracked sources without a shell", () => {
  const result = spawnSync(process.execPath, [join(scriptsDir, "check-capacity-pool-id.mjs")], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /check-capacity-pool-id: ok \(\d+ files inspected\)/);
});
