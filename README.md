# pi-advisor-claude

A Claude Code plugin for requesting an independent second opinion from a configured advisor model.

> **Verification:** The `v0.1.0` marketplace install exposed a missing-SDK issue. This checkout bundles the MCP server for Node; hooks still require Bun. A marketplace reinstall must be verified after publishing the fix. OAuth-only CLI fallback and recovery from an actual provider outage have not been verified live.

## Development install

Requirements: Claude Code, Node.js for the bundled MCP server, and Bun for plugin hooks.

Launch it from the directory above this checkout so Claude Code does not also load the plugin's `.mcp.json` as a project MCP file:

```sh
cd /path/to/repository-parent
claude --plugin-dir ./pi-advisor-claude
```

If you launch from the plugin repository root, `.mcp.json` can appear twice: as a project MCP (where `${CLAUDE_PLUGIN_ROOT}` is not substituted) and as the plugin MCP. In Claude Code, check `/mcp` for `plugin:pi-advisor-claude:advisor`, then ask the agent to call `ask_advisor` with a question/draft or an empty object for a general review when transcript context is available.

## Marketplace install

Add the GitHub repository as a marketplace and install the plugin:

```text
/plugin marketplace add philipbrembeck/pi-advisor-claude
/plugin install pi-advisor-claude@pi-advisor-claude
```

## Configuration

Plugin options are declared in `.claude-plugin/plugin.json` and delivered to the MCP process through `.mcp.json`:

| Option | Default | Current behavior |
| --- | --- | --- |
| `advisorModel` | `opus` | Used for consultations; aliases and full/custom model IDs are accepted |
| `advisorFallbackModel` | empty | Optional second model tried once after a fallback-eligible primary failure, using the same transport. The result labels the model that answered; same-model and cancellation checks still apply. |
| `advisorBudget` | `5` | Hard per-session limit enforced before provider requests. A dispatched call counts even if the provider fails; `force` cannot bypass the limit. |
| `advisorTimeoutMs` | `600000` | 10-minute timer for direct API and CLI requests; `0` disables the plugin timer but preserves caller cancellation. Claude Code or the provider can still stop a request. |
| `advisorMaxOutputTokens` | `64000` | Finite Messages API `max_tokens`; model/gateway may reject a higher value. Not applied to the CLI fallback |
| `advisorEffort` | empty | Optional `low`, `medium`, `high`, `xhigh`, or `max`; passed to the API or CLI when set |
| `advisorDisableSameModel` | `true` | Skips only when the hook can identify the model for the current tool call; otherwise it fails open |
| `outcomeLogging` | `false` | Enables `record_advisor_outcome`; disabled calls return a notice and store nothing. |

Optional `advisor.json` files override plugin options. Precedence is project `.claude/advisor.json` > global `~/.claude/advisor.json` > plugin options > built-in defaults. For example:

```json
{
  "advisorModel": "claude-opus-5-5",
  "advisorFallbackModel": "sonnet",
  "advisorBudget": 5,
  "advisorTimeoutMs": 600000,
  "advisorMaxOutputTokens": 64000,
  "advisorEffort": "high",
  "advisorDisableSameModel": true,
  "outcomeLogging": false
}
```

Project settings are read from the Claude workspace (`<project>/.claude/advisor.json`), not the plugin installation directory. Unknown keys are ignored and surfaced as warnings in the tool result; the files are not rewritten.

### Authentication and provider routing

Authentication values are resolved per variable in this order: inherited MCP-process environment > project `.claude/settings.json` `env` block > global Claude `settings.json` `env` block. Supported variables include:

- `ANTHROPIC_BASE_URL`
- Either `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` (configure one, not both)
- `ANTHROPIC_CUSTOM_HEADERS` (`Name: Value`, one header per line)
- `ANTHROPIC_DEFAULT_*_MODEL` and `ANTHROPIC_CUSTOM_MODEL_OPTION` for model aliases

When direct credentials are available, the plugin sends a stateless request to the Messages API. If no direct credentials are available, it invokes `claude -p` so Claude Code can use its OAuth/keychain login. A configured fallback model retries once after a fallback-eligible failure and stays on the selected transport: a failed direct API request never switches to CLI authentication. API auth, availability, provider, and truncated-response errors are eligible; cancellation and invalid-response errors are not. CLI provider, exit, timeout, output-limit, and empty-response errors are eligible; cancellation and spawn failures are not. A fallback matching the primary or active Executor model is skipped. Credentials are not included in plugin logs or tool error messages.

The Messages API requires a finite `max_tokens` value, so output cannot be truly unlimited. `advisorMaxOutputTokens` defaults to 64,000 and is configurable; lower it if your model or gateway has a smaller output ceiling. Larger outputs can increase provider cost. The CLI fallback does not expose an output-token flag, so it uses Claude Code's own model/output limit.

The returned `usage` object includes only provider-reported fields. Missing token counts or cost remain unavailable rather than being reported as zero.

### Conversation context and privacy

The PreToolUse hook reads the session transcript when available, keeps a capped recent text projection, and binds it to that specific MCP tool invocation with a short-lived one-time handoff token. The MCP server retrieves context and session identity from the matching record; caller-supplied `context`, `activeModel`, or `sessionId` values are ignored. If the transcript itself is unavailable, a valid handoff can still carry the question/draft without context. If the handoff or initialized session state is unavailable, calls fail closed before any provider request. Transcript context may lag by one turn. The same-model check fails open unless the current tool-use record contains a model ID.

The conversation projection is sent to the configured Advisor endpoint along with the question/draft. It treats transcript text as untrusted, omits image pixels and internal reasoning blocks, and applies size limits; v1 does not provide full secret redaction. Handoff records live under `${CLAUDE_PLUGIN_DATA}/advisor-handoffs/` and can be consumed only once; records older than five minutes are rejected. A claimed record is deleted on a best-effort basis after the claim. Cleanup also runs opportunistically at session start and when writing a handoff, scanning up to 128 directory entries and attempting to remove eligible files whose modification times are more than six minutes old. There is no guaranteed timed deletion: unused or undeleted files can remain on disk longer, including indefinitely if cleanup does not run or cannot remove them. The session ledger under `${CLAUDE_PLUGIN_DATA}/sessions/` contains budget counters, prompt/tool-use IDs, follow-up fencing metadata, and outcome metadata. Separate initialization markers live under `${CLAUDE_PLUGIN_DATA}/session-initialization/`, so deleting the ledger directory cannot silently reset an established session's budget. The ledger does not contain follow-up conversation payloads or raw advice text.

`UserPromptSubmit` uses Claude Code's `prompt_id` when present to deduplicate turn markers; if it is absent, the hook uses conservative at-least-once counting and never deduplicates by prompt text. `PostToolUse` and `PostToolUseFailure` deduplicate by `tool_use_id`; both Advisor tools are excluded from the intervening-tool counter. Budget feedback is added to context after `ask_advisor` completes.

Follow-ups require `followUpTo` plus a new non-empty question and no draft. Their payloads stay in MCP-process memory for five minutes and disappear if the MCP server restarts. A new user turn, three intervening non-Advisor tools, or depth beyond three requires a fresh consultation. A concurrent attempt on the same advice ID returns `follow-up-in-progress`; its claim stays reserved while the owning MCP process is alive, even if the provider call exceeds one minute. Successor publication rechecks session markers so a late provider response cannot restore stale context.

Enable `outcomeLogging` before the consultation whose result you want to record. Then `record_advisor_outcome` accepts one session-bound record per issued `adviceId`. The store keeps only allowlisted adoption/validation fields and an HMAC of the advice text; the raw advice is never persisted. If logging is disabled, outcome submissions are no-ops and advice hashes are not created. The HMAC key is a mode-`0600` file on POSIX systems under `${CLAUDE_PLUGIN_DATA}` and is created only when logging is enabled; Windows uses the plugin-data directory's inherited ACL.

SessionStart guidance tells Claude when to ask the Advisor and reports the configured hard budget. A stale session lock is never automatically displaced; if a process dies while holding one, the session fails closed until the lock is manually cleared after confirming no plugin process still owns it.

### Manual command

Run `/pi-advisor-claude:advisor-manual` for a general review of the current conversation, or pass a focus:

```text
/pi-advisor-claude:advisor-manual Check the migration rollback plan
```

The command makes one `ask_advisor` call and returns its `adviceId`; it does not bypass same-model checks or the session budget.

### Diagnostics

Launch with `claude --debug mcp` to inspect MCP diagnostics (Claude Code writes debug logs under `~/.claude/debug/`). Consultation events include the selected transport (`messages_api` or `claude_cli`), primary/fallback attempt, answering model, reported usage, duration, and failure stage; credentials and raw error bodies are not logged. A configured direct API failure remains on the `messages_api` path and is not retried through the CLI.

To verify that boundary with a deliberately invalid direct credential, run this only when your gateway rejects invalid credentials:

```sh
PI_ADVISOR_RUN_WRONG_TOKEN_CHECK=1 bun run manual:wrong-token
```

The check sends one request to the configured endpoint with a test credential, then verifies an HTTP 401/403 and no CLI fallback. It never prints credentials or the response body.

## Node runtime bundle

The plugin `.mcp.json` launches the committed bundle at `server/bundle/index.js` with Node, so marketplace clones do not need `node_modules`. Regenerate it after editing server TypeScript:

```sh
bun install --frozen-lockfile
bun run build:plugin
node server/bundle/index.js --selfcheck
```

The CI workflow uses Bun `1.5.0` and verifies the generated bundle is tracked and has no diff. Hook commands still run TypeScript through Bun; the Node bundle covers the MCP server only. `bun run build:node` remains a separate development check that writes `server/dist/index.js`.

## Project layout

```text
.claude-plugin/  Plugin and marketplace manifests
.mcp.json        Bundled stdio MCP server configuration
server/          MCP server, budget/follow-up/outcome modules, transcript/store, and tests
hooks/           SessionStart, PreToolUse, UserPromptSubmit, and post-tool activity hooks
scripts/         MCP protocol smoke tests and opt-in wrong-token check
.github/         CI for unit, runtime-bundle, and mocked end-to-end checks
```

## Development checks

```sh
bun test
bun run typecheck
bun run lint
bun run selfcheck:bun
bun run smoke:bun
bun run smoke:consultation
bun run selfcheck:node
bun run smoke:node
```

## License

MIT
