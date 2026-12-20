# pi-advisor-claude

A Claude Code plugin for getting an independent second opinion from a configured advisor model. Claude Code's [built-in advisor](https://code.claude.com/docs/en/advisor) is deprecated and requires Anthropic's server-side advisor support. This plugin makes its own model requests, so it works with third-party routers such as OpenRouter and company gateways, and gives you control over budgets, routing, and privacy.

## Install

Requirements: **Claude Code**, **Node.js** (MCP server), and **Bun** (hooks). The installed plugin bundles its MCP dependencies, so `node_modules` isn't needed.

```text
/plugin marketplace add philipbrembeck/pi-advisor-claude
/plugin install pi-advisor-claude@pi-advisor-claude
```

Restart Claude Code, confirm `plugin:pi-advisor-claude:advisor` in `/mcp`, and ask for a review, or run `/pi-advisor-claude:advisor-manual` with an optional question.

### Development install

Run from the parent directory so `.mcp.json` isn't loaded twice (project + plugin) without `${CLAUDE_PLUGIN_ROOT}` substitution:

```sh
cd /path/to/repository-parent
claude --plugin-dir ./pi-advisor-claude
```

## Configuration

Options are declared in `.claude-plugin/plugin.json` and passed to MCP via `.mcp.json`. Override them with `advisor.json`. Precedence: **project `.claude/advisor.json` > global `~/.claude/advisor.json` > plugin options > defaults**. Unknown keys are ignored and surfaced as warnings without rewriting files.

| Option | Default | Behavior |
| --- | --- | --- |
| `advisorModel` | `opus` | Model alias or full/custom ID used for reviews |
| `advisorFallbackModel` | empty | Optional one-time retry on eligible primary failures using the same transport; skips matching primary or Executor models and labels the answering model |
| `advisorBudget` | `5` | Hard per-session call cap; dispatched calls count even on failure (`force` cannot bypass) |
| `advisorTimeoutMs` | `600000` | 10-minute timer for API/CLI calls (`0` disables the plugin timer but keeps caller cancellation) |
| `advisorMaxOutputTokens` | `64000` | Finite Messages API `max_tokens` (not applied to CLI fallback) |
| `advisorEffort` | empty | Optional `low`, `medium`, `high`, `xhigh`, or `max` |
| `advisorDisableSameModel` | `true` | Skips when the hook can identify the active model; fails open if unknown |
| `outcomeLogging` | `false` | Enables `record_advisor_outcome`; disabled calls are no-ops |

Example `advisor.json`:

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

### Auth & routing

Resolved per variable: **MCP env > project `.claude/settings.json` `env` > global Claude `settings.json` `env`**. Supports `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` *or* `ANTHROPIC_AUTH_TOKEN` (pick one), `ANTHROPIC_CUSTOM_HEADERS` (one `Name: Value` per line), and `ANTHROPIC_DEFAULT_*_MODEL` / `ANTHROPIC_CUSTOM_MODEL_OPTION`.

- **Direct API (stateless Messages API):** Used when direct credentials are present. Retries once on eligible errors (auth, availability, provider, truncated response); never falls back to CLI.
- **CLI fallback (`claude -p`):** Used when no direct credentials exist (OAuth/keychain). Retries once on eligible CLI errors (provider, exit, timeout, output-limit, empty response); uses Claude Code's output limit.
- **Accounting:** Credentials are not included in plugin logs or tool errors. `usage` only includes provider-reported fields; missing values stay unavailable rather than being reported as zero.

## Context, follow-ups & privacy

- **One-time handoffs:** `PreToolUse` reads a capped, text-only recent transcript projection (no images or reasoning blocks; v1 lacks full secret redaction) and binds it to a single-use token under `${CLAUDE_PLUGIN_DATA}/advisor-handoffs/`. Records older than five minutes are rejected. Best-effort cleanup scans up to 128 entries for files older than six minutes; files can remain on disk indefinitely if cleanup doesn't run or fails. Missing handoffs or session state fail closed; caller-supplied `context`, `activeModel`, or `sessionId` are ignored.
- **Session state & locks:** Counters, IDs, fencing, and outcome metadata live under `${CLAUDE_PLUGIN_DATA}/sessions/`; initialization markers live separately under `${CLAUDE_PLUGIN_DATA}/session-initialization/` so deleting the ledger can't reset the budget. Stale locks fail closed until manually cleared after confirming no plugin process owns them.
- **Turn & tool tracking:** `UserPromptSubmit` deduplicates by `prompt_id` (otherwise conservative at-least-once). `PostToolUse` / `PostToolUseFailure` deduplicate by `tool_use_id` and exclude both Advisor tools from the gap counter.
- **Follow-ups:** Require `followUpTo` plus a new question (no `draft`). Kept in MCP memory for five minutes; cleared on restart, new user turn, three intervening non-Advisor tools, or depth beyond three. Concurrent calls return `follow-up-in-progress`; publication rechecks markers.
- **Outcome logging:** When enabled before the review, `record_advisor_outcome` stores one session-bound record per `adviceId` with allowlisted fields plus an HMAC of the advice text (keyed `0600` on POSIX, inherited ACL on Windows), never raw advice.

## Manual command & diagnostics

```text
/pi-advisor-claude:advisor-manual Check the migration rollback plan
```

Runs one `ask_advisor` call (respects same-model checks and budget) and returns its `adviceId`.

Inspect MCP logs with `claude --debug mcp` (`~/.claude/debug/`); events record transport (`messages_api` or `claude_cli`), attempt, answering model, usage, duration, and failure stage without credentials or raw error bodies. To verify direct API failures never fall back to CLI on a gateway that rejects bad tokens:

```sh
PI_ADVISOR_RUN_WRONG_TOKEN_CHECK=1 bun run manual:wrong-token
```

## Development & bundle

`.mcp.json` runs the committed Node bundle at `server/bundle/index.js` (`bun run build:node` writes `server/dist/index.js` for dev checks). Regenerate and verify after server edits (CI uses Bun `1.5.0` and checks for a clean diff):

```sh
bun install --frozen-lockfile
bun run build:plugin
node server/bundle/index.js --selfcheck
```

```text
.claude-plugin/  Plugin and marketplace manifests
.mcp.json        Bundled stdio MCP server config
server/          MCP server, budget/follow-up/outcome modules, transcript/store, tests
hooks/           SessionStart, PreToolUse, UserPromptSubmit, and post-tool hooks
scripts/         MCP smoke tests and opt-in wrong-token check
.github/         CI for unit, bundle, and installed-plugin integration checks
```

```sh
bun test && bun run typecheck && bun run lint
bun run selfcheck:bun && bun run smoke:bun && bun run smoke:consultation
bun run smoke:installed -- .
bun run selfcheck:node && bun run smoke:node
```

`smoke:installed` exercises the plugin hooks and bundled server against a local mock API. Pass an installed plugin directory instead of `.` to test a marketplace installation.

## License

MIT
