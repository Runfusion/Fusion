---
"@runfusion/fusion": minor
---

summary: Add Nodecode as a named model provider with startup catalog sync.
category: feature
dev: Syncs the Nodecode `/v1/models` chat catalog at startup with a bounded abort timeout (gated by `nodecodeModelSync`, falling back to the public catalog if an authenticated fetch is rejected), registers an `openai-completions` provider at `https://api.nodecode.ai/v1` resolving its key from `NODECODE_API_KEY`, and surfaces Nodecode across the auth catalog, onboarding quick-start, provider icons, settings, and i18n catalogs.
