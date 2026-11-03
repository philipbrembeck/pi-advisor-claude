import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAdvisorServer, TOOL_NAME } from "./index.js";

const connections: Array<{ client: Client; server: ReturnType<typeof createAdvisorServer> }> = [];

async function connectPair() {
  const server = createAdvisorServer();
  const client = new Client({ name: "pi-advisor-claude-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  connections.push({ client, server });
  return client;
}

afterEach(async () => {
  await Promise.allSettled(
    connections.splice(0).flatMap(({ client, server }) => [client.close(), server.close()]),
  );
});

describe("ask_advisor MCP tool", () => {
  test("is discoverable and returns the Phase 1 stub response", async () => {
    const client = await connectPair();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain(TOOL_NAME);

    const result = await client.callTool({
      name: TOOL_NAME,
      arguments: { question: "Review this decision" },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      adviceId: "stub-advice-id",
      advisor: "stub",
      text: "Phase 1 stub: advisor consultations are not wired yet. Received: Review this decision",
    });
  });

  test("rejects calls that contain neither a question nor a draft", async () => {
    const client = await connectPair();
    const result = await client.callTool({ name: TOOL_NAME, arguments: {} });

    expect(result.isError).toBe(true);
    expect(result.content).toContainEqual({
      type: "text",
      text: "Validation error: provide a non-empty question or draft.",
    });
  });
});
