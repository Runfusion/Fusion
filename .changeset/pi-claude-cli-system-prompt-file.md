---
"@runfusion/fusion": patch
---

summary: Claude CLI sessions now receive their full system prompt instead of a temp file path.
category: fix
dev: System prompts go through --append-system-prompt-file in a unique per-spawn file removed when the process exits.
