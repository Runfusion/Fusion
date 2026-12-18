/**
 * FNXC:CodeOrganization 2026-08-03-13:35:
 * POSIX single-quote shell arg helper peeled from TaskExecutor (U4).
 */
export function quoteShellArg(value: string): string {
  // FNXC:WindowsCmdQuoting 2026-12-18-02:53: child_process.exec runs through cmd.exe on Windows, which does not strip single quotes, so quote for cmd.exe there and keep single quotes on POSIX.
  if (process.platform === "win32") {
    return `"${value.replace(/"/g, '\\"')}"`;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}
