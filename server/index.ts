import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

const SERVER_NAME = "pi-advisor-claude-advisor";
const SERVER_VERSION = "0.0.0";
const TOOL_NAME = "ask_advisor";

export function createAdvisorServer(): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    TOOL_NAME,
    {
      title: "Ask the Advisor",
      description:
        "Request an independent second opinion from the configured advisor model. This Phase 1 server returns a stub response; live consultations are not implemented yet.",
      inputSchema: {
        question: z.string().optional().describe("A specific question for the advisor."),
        draft: z.string().optional().describe("A draft or proposal for the advisor to review."),
        followUpTo: z.string().optional().describe("Advice ID to continue (implemented in a later phase)."),
        force: z.boolean().optional().describe("Bypass screening skips (implemented in a later phase)."),
        context: z
          .string()
          .optional()
          .describe("Hook-injected conversation context; do not provide this field manually."),
        sessionId: z
          .string()
          .optional()
          .describe("Hook-injected session identifier; do not provide this field manually."),
      },
    },
    async ({ question, draft }) => {
      const focus = question?.trim() || draft?.trim();
      if (!focus) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Validation error: provide a non-empty question or draft.",
            },
          ],
        };
      }

      const text = `Phase 1 stub: advisor consultations are not wired yet. Received: ${focus}`;
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          adviceId: "stub-advice-id",
          advisor: "stub",
          text,
        },
      };
    },
  );

  return server;
}

async function runSelfcheck(): Promise<void> {
  const server = createAdvisorServer();
  const client = new Client({ name: "pi-advisor-claude-selfcheck", version: SERVER_VERSION });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    if (!tools.some((tool) => tool.name === TOOL_NAME)) {
      throw new Error(`MCP self-check failed: ${TOOL_NAME} was not registered.`);
    }

    const result = await client.callTool({
      name: TOOL_NAME,
      arguments: { question: "self-check" },
    });
    const structuredContent = result.structuredContent as { adviceId?: unknown } | undefined;
    if (result.isError || structuredContent?.adviceId !== "stub-advice-id") {
      throw new Error("MCP self-check failed: the stub tool call did not return an advice ID.");
    }

    console.log(`MCP self-check passed: ${TOOL_NAME} is discoverable and callable.`);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

async function main(): Promise<void> {
  if (process.argv.includes("--selfcheck")) {
    await runSelfcheck();
    return;
  }

  const server = createAdvisorServer();
  await server.connect(new StdioServerTransport());
}

const isMainModule =
  process.argv[1] !== undefined &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
  main().catch((error: unknown) => {
    console.error("pi-advisor-claude MCP server failed:", error);
    process.exitCode = 1;
  });
}

export { TOOL_NAME };
