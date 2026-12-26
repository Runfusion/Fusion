---
"@runfusion/fusion": patch
---

summary: Bind a pre-merge code review approval to the worktree content recorded when the review completes.
category: fix
dev: A reviewer that amends the reviewed tip commit inside its own session now recaptures reviewedCommitSha and reviewInputFingerprint at completion when the task base remains an ancestor; broader rewrites and changes landing after completion still fail the merge gate as stale content.
