# pi-advisor-claude

A Claude Code plugin that will bring pi-advisor's independent Executor/Advisor consultation flow to Claude Code.

> **Phase 1 status:** the plugin skeleton is live, but `ask_advisor` currently returns a stub. Real consultations, conversation context, budgets, follow-ups, and outcome recording are not implemented yet.

## Development install

Requirements: Claude Code and Bun.

```sh
claude --plugin-dir .
```

In Claude Code, check `/mcp` for `plugin:pi-advisor-claude:advisor`, then ask the agent to call `ask_advisor`. The current response explicitly identifies itself as a Phase 1 stub.

## Marketplace install

After this repository is published to GitHub, add the repository as a marketplace and install the plugin:

```text
/plugin marketplace add philipbrembeck/pi-advisor-claude
/plugin install pi-advisor-claude@pi-advisor-claude
```

## Configuration

The plugin declares these options in `.claude-plugin/plugin.json`:

| Option | Default | Purpose |
| --- | --- | --- |
| `advisorModel` | `opus` | Advisor model alias or model ID |
| `advisorFallbackModel` | empty | Optional fallback model |
| `advisorBudget` | `5` | Maximum advisor calls per session |
| `advisorDisableSameModel` | `true` | Skip calls when executor and advisor models match |
| `outcomeLogging` | `false` | Enable advice outcome recording |

These settings are scaffolded for later phases and do not affect the current stub response.

## Node runtime bundle

The plugin's development `.mcp.json` launches TypeScript with Bun. To build a JavaScript bundle that runs on Node.js:

```sh
bun install
bun run build:node
node server/dist/index.js --selfcheck
```

For a local Node-based plugin launch, update the `advisor` server in `.mcp.json` to:

```json
{
  "command": "node",
  "args": ["${CLAUDE_PLUGIN_ROOT}/server/dist/index.js"]
}
```

The bundle is generated into the ignored `server/dist/` directory; build it before switching the local plugin to Node.

## Project layout

```text
.claude-plugin/  Plugin and marketplace manifests
.mcp.json        Bundled stdio MCP server configuration
server/          MCP server and tests
scripts/         MCP protocol smoke test
```

## Development checks

```sh
bun test
bun run typecheck
bun run lint
bun run selfcheck:bun
bun run smoke:bun
bun run selfcheck:node
bun run smoke:node
```

## License

MIT
