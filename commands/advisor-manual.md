---
description: Request an immediate second opinion from the configured Advisor model
argument-hint: [focus]
---

Call `ask_advisor` once now.

- If focus text was provided, pass `$ARGUMENTS` exactly as `question`.
- If no focus was provided, call `ask_advisor` with `{}` for a general review using the trusted transcript handoff.
- Do not provide `context`, `sessionId`, `activeModel`, or `handoffToken`; the plugin injects those through its one-time handoff.
- Do not set `followUpTo` or `force` for this manual consultation.
- Return the Advisor's response and `adviceId` without making another Advisor call.
