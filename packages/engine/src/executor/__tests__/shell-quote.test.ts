import { execFileSync, execSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { quoteShellArg } from "../shell-quote.js";

const realPlatform = process.platform;
const onWindows = realPlatform === "win32";

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  Object.defineProperty(process, "platform", { value: platform });
  try {
    return run();
  } finally {
    Object.defineProperty(process, "platform", { value: realPlatform });
  }
}

afterEach(() => {
  Object.defineProperty(process, "platform", { value: realPlatform });
});

// A double quote plus a cmd.exe operator is the combination that can end the quoted part
// of a command line and start another command.
const HOSTILE = 'x"&echo PWNED&"y';

describe("quoteShellArg", () => {
  it("single-quotes for POSIX shells", () => {
    withPlatform("linux", () => {
      expect(quoteShellArg("HEAD")).toBe("'HEAD'");
    });
  });

  it("escapes embedded single quotes for POSIX shells", () => {
    withPlatform("linux", () => {
      expect(quoteShellArg("it's")).toBe("'it'\\''s'");
    });
  });

  it("double-quotes for cmd.exe on win32", () => {
    withPlatform("win32", () => {
      expect(quoteShellArg("HEAD")).toBe('"HEAD"');
    });
  });

  it("escapes embedded double quotes for the program on win32", () => {
    withPlatform("win32", () => {
      expect(quoteShellArg('a"b')).toBe('"a\\"b"');
    });
  });

  it("keeps the git ^{commit} suffix intact inside double quotes on win32", () => {
    withPlatform("win32", () => {
      expect(quoteShellArg("HEAD^{commit}")).toBe('"HEAD^{commit}"');
    });
  });

  it("refuses a value that mixes a double quote with a cmd.exe operator on win32", () => {
    withPlatform("win32", () => {
      expect(() => quoteShellArg(HOSTILE)).toThrow(/Cannot quote for cmd\.exe/);
    });
    // cmd.exe is not in the command path anywhere else, so the same value needs no refusal.
    withPlatform("linux", () => {
      expect(quoteShellArg(HOSTILE)).toBe(`'${HOSTILE.replace(/'/g, "'\\''")}'`);
    });
  });
});

describe("quoteShellArg through a real command line", () => {
  const git = (repo: string, args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

  const echoArg = (value: string): string =>
    execSync(`"${process.execPath}" -p JSON.stringify(process.argv[1]) -- ${quoteShellArg(value)}`, { encoding: "utf8" }).trim();

  it("hands a quoted ref to git intact", () => {
    const repo = mkdtempSync(join(tmpdir(), "shell-quote-"));
    try {
      git(repo, ["init", "-q"]);
      git(repo, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"]);
      const head = git(repo, ["rev-parse", "HEAD"]);
      expect(execSync(`git rev-parse ${quoteShellArg("HEAD^{commit}")}`, { cwd: repo, encoding: "utf8" }).trim()).toBe(head);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it.skipIf(!onWindows)("on win32, a value with a double quote and no operator reaches the program intact", () => {
    expect(echoArg('say "hi"')).toBe(JSON.stringify('say "hi"'));
  });

  it.skipIf(!onWindows)("on win32, cmd.exe operators inside the quotes stay data", () => {
    expect(echoArg("feat/fix & merge | (draft) > note")).toBe(JSON.stringify("feat/fix & merge | (draft) > note"));
  });

  it.skipIf(!onWindows)("on win32, a hostile value is refused before cmd.exe sees it", () => {
    expect(() => echoArg(HOSTILE)).toThrow(/Cannot quote for cmd\.exe/);
  });
});

/*
 * The helper is deliberately one copy per file. Load each copy from its own source and
 * exercise it, so a copy that loses the win32 branch fails here instead of on a Windows install.
 * The copies that stay POSIX-only on every platform build text for an `sh` script, a macOS
 * sandbox or a different embedding, and are not in this list: cli-agent/hook-scripts.ts,
 * worktree/worktree-hooks.ts, sandbox/sandbox-exec-backend.ts, dashboard pr-metadata-generator.
 * worktree-backend.ts and worktree-stale-registration.ts are not in it either: their helpers already
 * quote with JSON.stringify on every platform.
 */
const COPIES: ReadonlyArray<readonly [file: string, helper: string]> = [
  ["packages/cli/src/commands/dashboard.ts", "quoteShellArg"],
  ["packages/dashboard/src/routes/register-git-github.ts", "shellQuote"],
  ["packages/engine/src/auto-recovery-handlers/branch-worktree.ts", "quote"],
  ["packages/engine/src/execution/base-commit-capture.ts", "shellSingleQuote"],
  ["packages/engine/src/execution/branch-attribution.ts", "quoteShellArg"],
  ["packages/engine/src/execution/branch-autocorrect.ts", "quoteShellArg"],
  ["packages/engine/src/execution/branch-conflicts.ts", "quoteShellArg"],
  ["packages/engine/src/execution/run-verification-tool.ts", "shellQuote"],
  ["packages/engine/src/execution/task-revert.ts", "quoteShellArg"],
  ["packages/engine/src/executor/shell-quote.ts", "quoteShellArg"],
  ["packages/engine/src/merge/already-merged-detector.ts", "shellQuote"],
  ["packages/engine/src/merge/merger-audit-recovery.ts", "quoteArg"],
  ["packages/engine/src/merge/merger-bare-subject.ts", "quoteArg"],
  ["packages/engine/src/merge/merger-scope-auto-widen.ts", "quoteArg"],
  ["packages/engine/src/merge/merger-workspace-test-commands.ts", "quoteArg"],
  ["packages/engine/src/missions/mission-execution-loop.ts", "quoteShellArg"],
  ["packages/engine/src/recovery/foreign-only-contamination.ts", "quote"],
  ["packages/engine/src/self-healing-git-evidence.ts", "shellQuote"],
  ["packages/engine/src/worktree-base-refresh.ts", "quote"],
  ["packages/engine/src/worktree/workspace-base-branch.ts", "quoteShellArg"],
];

type Quoter = (value: string) => string;

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");

/** Evaluate one copy's helper from its source file, with `process.platform` fixed by the caller. */
function loadCopy(file: string, helper: string, platform: string): Quoter {
  const lines = readFileSync(resolve(repoRoot, file), "utf8").replace(/\r\n/g, "\n").split("\n");
  const declaration = new RegExp(`^\\s*(?:export )?(?:private )?(?:function ${helper}\\(value: string\\)|const ${helper} = \\(value: string\\)|${helper}\\(value: string\\))`);
  const start = lines.findIndex((line) => declaration.test(line));
  if (start < 0) throw new Error(`${file}: no declaration of ${helper}(value: string)`);

  const body: string[] = [];
  let depth = 0;
  let opened = false;
  for (const line of lines.slice(start)) {
    body.push(line);
    for (const character of line) {
      if (character === "{") {
        depth += 1;
        opened = true;
      } else if (character === "}") {
        depth -= 1;
      }
    }
    if (opened && depth === 0) break;
  }

  const source = body
    .join("\n")
    .replace(/^(\s*)private (\w+)\(/m, "$1function $2(")
    .replace(/\bexport (?=function|const)/g, "")
    .replace(/: string/g, "");
  return new Function("process", `${source}\nreturn ${helper};`)({ platform }) as Quoter;
}

describe.each(COPIES)("%s: %s", (file, helper) => {
  it("quotes for cmd.exe on win32 and stays POSIX elsewhere", () => {
    const posix = loadCopy(file, helper, "linux");
    const win32 = loadCopy(file, helper, "win32");

    expect(posix("HEAD^{commit}")).toBe("'HEAD^{commit}'");
    expect(posix("it's")).toBe("'it'\\''s'");

    expect(win32("HEAD^{commit}")).toBe('"HEAD^{commit}"');
    expect(win32('a"b')).toBe('"a\\"b"');
    expect(win32("feat/fix & merge")).toBe('"feat/fix & merge"');
    expect(() => win32(HOSTILE)).toThrow(/Cannot quote for cmd\.exe/);
  });
});

it("the generated hook-script literal stays POSIX single-quoted on every platform", () => {
  // Git runs hooks with sh on Windows too. Double quotes there would let $VAR and $(...) expand.
  const win32 = loadCopy("packages/engine/src/worktree/worktree-hooks.ts", "shellSingleQuote", "win32");
  expect(win32("O'Brien $USER `id`")).toBe("'O'\\''Brien $USER `id`'");
});

it("the supervisor restart command keeps a bare token bare on both platforms", () => {
  const posix = loadCopy("packages/cli/src/commands/dashboard.ts", "quoteShellArg", "linux");
  const win32 = loadCopy("packages/cli/src/commands/dashboard.ts", "quoteShellArg", "win32");
  expect(posix("--watch")).toBe("--watch");
  expect(win32("--watch")).toBe("--watch");
});
