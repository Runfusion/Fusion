---
"@runfusion/fusion": patch
---

summary: A card sent back for a fix while every lane is full is now retried instead of left stranded.
category: fix
dev: The rerun watchdog retries with a bounded backoff, doubling from its interval and capped at five minutes, and re-checks pause and task state before each retry.
