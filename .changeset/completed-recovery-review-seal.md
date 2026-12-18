---
"@runfusion/fusion": patch
---

summary: Stop completed cards from looping when recovery re-enters through a sealed Code Review approval.
category: fix
dev: Completed-task recovery hands a card with a current Code Review approval to review instead of re-entering the workflow graph, where the review seal refused write-capable pre-review nodes.
