---
"@runfusion/fusion": patch
---

summary: Load the Claude CLI extension in agent sessions so pi-claude-cli models resolve when the provider is enabled.
category: fix
dev: serve, daemon, and dashboard now include the enabled Claude CLI extension in host extension paths passed to createFnAgent sessions.
