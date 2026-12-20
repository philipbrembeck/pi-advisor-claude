## [0.1.3](https://github.com/philipbrembeck/pi-advisor-claude/compare/v0.1.2...v0.1.3) (2026-12-20)

### Bug Fixes

* publish revised plugin documentation ([2344741](https://github.com/philipbrembeck/pi-advisor-claude/commit/23447415918c3eb58169fb2ec909adb1f6e765fb))

## [0.1.2](https://github.com/philipbrembeck/pi-advisor-claude/compare/v0.1.1...v0.1.2) (2026-12-20)

### Bug Fixes

* verify installed plugin and clarify setup ([ae315b4](https://github.com/philipbrembeck/pi-advisor-claude/commit/ae315b4647da4caaf5cd7137ced16d3dadf4f2c2))

## [0.1.1](https://github.com/philipbrembeck/pi-advisor-claude/compare/v0.1.0...v0.1.1) (2026-12-20)

### Bug Fixes

* complete marketplace packaging and release automation ([167452d](https://github.com/philipbrembeck/pi-advisor-claude/commit/167452da991607a0c6f80aaf8d08e1c4a3d08292))

# Changelog

All notable changes to this project will be documented here.

## 0.1.0

### Phase 5

- Retry fallback-eligible Advisor failures once with the configured fallback model, label the answering model, and report both errors when both attempts fail.
- Add `/pi-advisor-claude:advisor-manual [focus]` for an immediate contextual or focused consultation.
- Add mocked consultation smoke coverage and GitHub Actions CI; set package, plugin, and MCP server versions to `0.1.0`.

### Phase 4

- Enforce hard per-session Advisor call budgets with pre-dispatch reservations, persisted charges, and post-tool budget feedback.
- Add in-memory, session-bound follow-ups with a five-minute TTL, three-follow-up depth limit, prompt/tool activity invalidation, single-claim protection, and late-response fencing.
- Add `record_advisor_outcome` with session-bound one-time handoffs, allowlisted metadata, one record per advice ID, and HMAC-only advice hashes.
- Add durable session initialization markers and fail-closed handling for missing/corrupt state and stale locks.
- Add UserPromptSubmit, PostToolUse, and PostToolUseFailure hooks for turn markers, tool-use deduplication, and budget feedback.
