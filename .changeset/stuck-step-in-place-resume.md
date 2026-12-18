---
"@runfusion/fusion": patch
---

summary: Resume a task in place when a stuck-session kill ends a workflow step instead of failing the card.
category: fix
dev: Keeps a card in its WIP column when the stuck-session detector re-queues it and re-dispatches it after the graph releases its claim.
