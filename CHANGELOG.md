# Changelog

All notable changes to this project will be documented here.

## Unreleased — Phase 5

- Retry fallback-eligible Advisor failures once with the configured fallback model, label the answering model, and report both errors when both attempts fail.
- Add `/pi-advisor-claude:advisor-manual [focus]` for an immediate contextual or focused consultation.
- Add mocked consultation smoke coverage and GitHub Actions CI; set package, plugin, and MCP server versions to `0.1.0`.

## Unreleased — Phase 4

- Enforce hard per-session Advisor call budgets with pre-dispatch reservations, persisted charges, and post-tool budget feedback.
- Add in-memory, session-bound follow-ups with a five-minute TTL, three-follow-up depth limit, prompt/tool activity invalidation, single-claim protection, and late-response fencing.
- Add `record_advisor_outcome` with session-bound one-time handoffs, allowlisted metadata, one record per advice ID, and HMAC-only advice hashes.
- Add durable session initialization markers and fail-closed handling for missing/corrupt state and stale locks.
- Add UserPromptSubmit, PostToolUse, and PostToolUseFailure hooks for turn markers, tool-use deduplication, and budget feedback.
