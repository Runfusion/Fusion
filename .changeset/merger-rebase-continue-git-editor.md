---
"@runfusion/fusion": patch
---

summary: Resolve rebase conflicts in the merger on Windows after a conflict.
category: fix
dev: `git rebase --continue` gets GIT_EDITOR=true through the child process env instead of a POSIX `VAR=value` shell prefix that cmd.exe rejects.
