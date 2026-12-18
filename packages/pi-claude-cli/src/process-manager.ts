/**
 * Process manager for spawning and managing Claude CLI subprocesses.
 *
 * Handles subprocess lifecycle: spawn with correct CLI flags, write NDJSON
 * messages to stdin, force-kill after result (CLI hangs bug), and stderr capture.
 * Also provides startup validation for CLI presence and authentication.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

interface SystemPromptFileEntry {
  createdAt: number;
  managed: boolean;
}

const systemPromptFiles = new Map<string, SystemPromptFileEntry>();

function debugLog(message: string): void {
  if (process.env.PI_CLAUDE_CLI_DEBUG !== "1") return;
  console.error(`[pi-claude-cli] ${message}`);
}

/**
 * Spawn a Claude CLI subprocess with all required flags for stream-json communication.
 *
 * @param modelId - The model ID to pass via --model flag
 * @param systemPrompt - Optional system prompt appended via --append-system-prompt-file
 * @param options - Optional cwd, AbortSignal, and effort level
 * @returns The spawned ChildProcess with piped stdin/stdout/stderr
 */
export function buildClaudeSpawnArgs(
  modelId: string,
  systemPrompt?: string,
  options?: {
    effort?: string;
    mcpConfigPath?: string;
    resumeSessionId?: string;
    newSessionId?: string;
  },
): string[] {
  return buildClaudeSpawnArgsInternal(modelId, systemPrompt, options).args;
}

function buildClaudeSpawnArgsInternal(
  modelId: string,
  systemPrompt?: string,
  options?: {
    effort?: string;
    mcpConfigPath?: string;
    resumeSessionId?: string;
    newSessionId?: string;
  },
): { args: string[]; systemPromptFile?: string } {
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model",
    modelId,
  ];

  if (options?.resumeSessionId) {
    // Resume an existing session — CLI loads prior conversation from disk
    args.push("--resume", options.resumeSessionId);
  } else if (options?.newSessionId) {
    // First turn: create session with this ID so subsequent turns can --resume it
    args.push("--session-id", options.newSessionId);
  }

  let systemPromptFile: string | undefined;
  if (systemPrompt) {
    /*
    FNXC:CliRuntime 2026-12-18-05:36:
    Claude CLI's --append-system-prompt takes literal prompt text, not a file path;
    passing the temp path made Claude see only a filename instead of the prompt.
    Pass the file through --append-system-prompt-file and give every spawn its own
    file so concurrent sessions in one process cannot overwrite each other's prompt.
    */
    systemPromptFile = join(
      tmpdir(),
      `pi-claude-cli-sysprompt-${process.pid}-${randomUUID()}.txt`,
    );
    systemPromptFiles.set(systemPromptFile, { createdAt: Date.now(), managed: false });
    try {
      writeFileSync(systemPromptFile, systemPrompt, "utf-8");
    } catch (err) {
      // A partial write can leave a file behind; track/remove it before surfacing the error.
      removeSystemPromptFile(systemPromptFile);
      throw err;
    }
    args.push("--append-system-prompt-file", systemPromptFile);
  }

  if (options?.effort) {
    args.push("--effort", options.effort);
  }

  if (options?.mcpConfigPath) {
    args.push("--mcp-config", options.mcpConfigPath);
  }

  return { args, systemPromptFile };
}

export function spawnClaude(
  modelId: string,
  systemPrompt?: string,
  options?: {
    cwd?: string;
    signal?: AbortSignal;
    effort?: string;
    mcpConfigPath?: string;
    resumeSessionId?: string;
    newSessionId?: string;
  },
): ChildProcess {
  const { args, systemPromptFile } = buildClaudeSpawnArgsInternal(modelId, systemPrompt, {
    effort: options?.effort,
    mcpConfigPath: options?.mcpConfigPath,
    resumeSessionId: options?.resumeSessionId,
    newSessionId: options?.newSessionId,
  });

  let proc: ChildProcess;
  try {
    proc = spawn("claude", args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: options?.cwd ?? process.cwd(),
    }) as ChildProcess;
  } catch (err) {
    if (systemPromptFile) removeSystemPromptFile(systemPromptFile);
    throw err;
  }

  if (systemPromptFile) {
    const entry = systemPromptFiles.get(systemPromptFile);
    if (entry) entry.managed = true;
    const remove = () => removeSystemPromptFile(systemPromptFile);
    proc.once("exit", remove);
    proc.once("error", remove);
  }

  debugLog(`spawnClaude: pid=${proc.pid} model=${modelId}`);

  return proc;
}

function removeSystemPromptFile(file: string): void {
  try {
    unlinkSync(file);
    systemPromptFiles.delete(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      // Already gone — nothing left to retry.
      systemPromptFiles.delete(file);
      return;
    }
    // Keep the entry (unmanaged) so a later sweep can retry a transient failure.
    const entry = systemPromptFiles.get(file);
    if (entry) entry.managed = false;
  }
}

/**
 * Clean up temp system prompt files created by spawnClaude that are no longer
 * attached to a running child. Files owned by a spawned process are removed on
 * that child's exit; this sweep is the fallback for callers of
 * buildClaudeSpawnArgs that never spawn, and for files left behind on crash.
 * Safe to call multiple times or when no file exists.
 */
export function cleanupSystemPromptFile(): void {
  /*
  FNXC:CliRuntime 2026-12-18-05:36:
  A file owned by a live spawn must stay until its claude process exits, so a
  finishing turn never deletes another slow-starting turn's prompt. Only
  unmanaged files older than the 60s CLI startup read window are swept here.
  */
  const cutoff = Date.now() - 60_000;
  for (const [file, entry] of systemPromptFiles) {
    if (entry.managed || entry.createdAt > cutoff) continue;
    removeSystemPromptFile(file);
  }
}

/**
 * Write a user message to the subprocess stdin as NDJSON.
 * Calls stdin.end() after writing the user message to signal EOF, allowing
 * Claude CLI to process the input and start generating.
 *
 * Accepts both string (text-only prompt) and array (ContentBlock[] with images)
 * content. JSON.stringify handles both natively. The stream-json protocol
 * supports either format in the content field.
 *
 * @param proc - The Claude subprocess
 * @param prompt - The prompt text or ContentBlock[] to send
 */
export function writeUserMessage(
  proc: ChildProcess,
  prompt: string | unknown[],
): void {
  const message = {
    type: "user",
    message: {
      role: "user",
      content: prompt,
    },
  };
  proc.stdin!.write(JSON.stringify(message) + "\n");
  proc.stdin!.end();
}

/**
 * Force-kill a subprocess immediately via SIGKILL.
 * No-ops if the process is already dead (killed or exited).
 * Cross-platform safe: Node.js treats SIGKILL as forceful termination on Windows.
 *
 * @param proc - The subprocess to force-kill
 */
export function forceKillProcess(proc: ChildProcess): void {
  if (proc.killed || proc.exitCode !== null) return;
  proc.kill("SIGKILL");
}

/** Registry of active subprocesses for cleanup on teardown. */
const activeProcesses = new Set<ChildProcess>();

/**
 * Register a subprocess in the global process registry.
 * The process is automatically removed from the registry when it exits.
 *
 * @param proc - The subprocess to track
 */
export function registerProcess(proc: ChildProcess): void {
  activeProcesses.add(proc);
  proc.on("exit", () => activeProcesses.delete(proc));
}

/**
 * Force-kill all registered subprocesses and clear the registry.
 * Safe to call multiple times -- no-ops on already-dead processes.
 */
export function killAllProcesses(): void {
  for (const proc of activeProcesses) {
    forceKillProcess(proc);
  }
  activeProcesses.clear();
  // Parent exit cannot wait for child "exit" callbacks; remove prompt files synchronously.
  for (const file of [...systemPromptFiles.keys()]) {
    removeSystemPromptFile(file);
  }
}

/**
 * Force-kill the subprocess after a 500ms grace period.
 * The Claude CLI hangs after emitting the result message (known bug).
 * Brief grace period allows final stdout flushing before force-kill.
 *
 * @param proc - The Claude subprocess to clean up
 */
export function cleanupProcess(proc: ChildProcess): void {
  setTimeout(() => {
    forceKillProcess(proc);
  }, 500);
}

/**
 * Attach a data listener to stderr and accumulate output into a buffer.
 *
 * @param proc - The Claude subprocess
 * @returns A function that returns the accumulated stderr string
 */
export function captureStderr(proc: ChildProcess): () => string {
  let buffer = "";
  proc.stderr!.on("data", (data: Buffer) => {
    buffer += data.toString();
  });
  return () => buffer;
}

/**
 * Run a one-shot `claude <args>` and resolve to the exit code.
 *
 * FNXC:CliRuntime 2026-06-15-07:35:
 * Third-party CLI presence/auth probes must be non-blocking in Fusion request and session-startup paths. Use spawn-based probes here because synchronous shell probes freeze the dashboard event loop during CLI cold start.
 *
 * Why: a Claude CLI cold start can take 1–3s, occasionally longer. When pi-claude-cli's
 * factory is invoked from a per-request createFnAgent path (Fusion dashboard
 * does this on every chat send), sync probes freeze every other request.
 * This async variant uses spawn so the loop keeps turning while the subprocess
 * starts up.
 *
 * FNXC:CliRuntime 2026-06-20-17:25:
 * FN-6808/FN-6801 require this fire-and-forget auth/presence probe to never reject. Catch synchronous spawn throws from the Vitest child-process guard or platform launch errors and resolve 127, matching the async error sentinel so callers degrade to unauthenticated/not-present instead of surfacing unhandled promise rejections.
 */
function runClaudeProbe(args: string[], timeoutMs = 5000): Promise<number> {
  return new Promise((resolve) => {
    let proc: ChildProcess;
    try {
      proc = spawn("claude", args, { stdio: "ignore" });
    } catch {
      resolve(127);
      return;
    }

    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already dead
      }
      resolve(124);
    }, timeoutMs);
    proc.once("error", () => {
      clearTimeout(timer);
      resolve(127);
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code ?? 1);
    });
  });
}

/**
 * Async, non-blocking variant of validateCliPresence.
 * Resolves with `{ok: true}` on success, `{ok: false, error}` on failure —
 * never rejects, so callers can fire-and-forget without unhandled rejections.
 */
export async function validateCliPresenceAsync(): Promise<
  { ok: true } | { ok: false; error: Error }
> {
  const code = await runClaudeProbe(["--version"]);
  if (code === 0) return { ok: true };
  return {
    ok: false,
    error: new Error(
      "Claude Code CLI not found. Install it: npm install -g @anthropic-ai/claude-code\n" +
        "Then authenticate: claude auth login",
    ),
  };
}

/**
 * Async, non-blocking variant of validateCliAuth.
 * Returns true if authenticated. Logs a warning (does not throw) otherwise.
 */
export async function validateCliAuthAsync(): Promise<boolean> {
  const code = await runClaudeProbe(["auth", "status"]);
  if (code === 0) return true;
  console.warn(
    "[pi-claude-cli] Claude CLI is not authenticated. " +
      "Run 'claude auth login' to authenticate.",
  );
  return false;
}
