---
"@runfusion/fusion": patch
---

summary: A card whose branch has commits is retried, not failed as "no net changes", when the merge agent makes no commit.
category: fix
dev: The empty-merge outcome now requires git to prove merging the branch would not change the integration tip; an unchanged clean-room HEAD from a no-op merge agent pass no longer enters the no-landed-proof failure lane.
