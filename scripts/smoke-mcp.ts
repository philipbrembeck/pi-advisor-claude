import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const commandArgs = process.argv.slice(2);
const [command, ...args] = commandArgs;

if (!command) {
  console.error("Usage: bun run scripts/smoke-mcp.ts -- <server command> [args...]");
  process.exit(2);
}

const client = new Client({ name: "pi-advisor-claude-smoke-test", version: "0.0.0" });
const transport = new StdioClientTransport({ command, args, stderr: "inherit" });

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert(tools.some((tool) => tool.name === "ask_advisor"), "ask_advisor missing from tools/list");
  assert(tools.some((tool) => tool.name === "record_advisor_outcome"), "record_advisor_outcome missing from tools/list");

  const success = await client.callTool({
    name: "ask_advisor",
    arguments: { question: "stdio protocol smoke test" },
  });
  assert.equal(success.isError, undefined, "valid call returned an MCP error");
  const structuredContent = success.structuredContent as { adviceId?: unknown } | undefined;
  assert.equal(structuredContent?.adviceId, "selfcheck-advice-id");

  const invalid = await client.callTool({ name: "ask_advisor", arguments: {} });
  assert.equal(invalid.isError, true, "call with no question or draft was not rejected");

  console.log(`MCP stdio smoke test passed: ${command} ${args.join(" ")}`);
} finally {
  await client.close();
}
