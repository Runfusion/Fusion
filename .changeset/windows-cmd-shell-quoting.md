---
"@runfusion/fusion": patch
---

summary: Fix git commands that failed on Windows because arguments were quoted for a POSIX shell.
category: fix
dev: Every shell-argument quoting helper now quotes for cmd.exe on win32 and keeps single quotes on POSIX.
