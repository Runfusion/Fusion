---
"@runfusion/fusion": patch
---

summary: Stop completed-task recovery from re-running the same failed card in a loop forever.
category: fix
dev: Consecutive completed-recovery graph re-entries with an unchanged failure signature are capped; the card parks with a COMPLETED_RECOVERY_LOOP_EXHAUSTED reason instead of repeatedly re-running remediation agents on a stale base or unresolved close-out conflict.
