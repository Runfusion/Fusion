---
"@runfusion/fusion": patch
---

summary: Run the Claude CLI ACP bridge through a shell on Windows so .cmd and .bat bridges start instead of failing with EINVAL.
category: fix
dev: Windows script bridges are spawned through cmd.exe with the path quoted; native binaries and non-Windows hosts keep the direct spawn.
