---
"@runfusion/fusion": patch
---

summary: Stop reading later plan text as a step when a step heading has no colon.
category: fix
dev: The step-heading match stays on one line. Such a heading now yields no step, and the parse node reports missing steps.
