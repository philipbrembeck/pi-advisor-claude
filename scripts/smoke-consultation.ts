import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveAuth } from "../server/auth.js";
import { createAdvisorServer, TOOL_NAME } from "../server/index.js";
import type { ConsultationHandler } from "../server/index.js";
import { consultAdvisor } from "../server/consultation.js";
import type { ConsultationDependencies } from "../server/consultation.js";
import { MessagesApiError } from "../server/client.js";
import { initializeAdvisorSession } from "../server/store.js";
import { enrichAdvisorToolInput } from "../hooks/pretooluse.js";

const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-consultation-smoke-"));
const sessionId = "phase5-mcp-smoke-session";
const requests: Array<{ model: string; prompt: string }> = [];
const loadedConfig = {
  config: {
    advisorModel: "opus",
    advisorFallbackModel: "sonnet",
    advisorBudget: 5,
    advisorDisableSameModel: true,
    advisorTimeoutMs: 600_000,
    advisorMaxOutputTokens: 64_000,
    outcomeLogging: false,
  },
  warnings: [],
  unknownFieldsByFile: {},
};
const dependencies: ConsultationDependencies = {
  dataDir,
  loadConfig: () => loadedConfig,
  resolveAuth: () => resolveAuth({
    env: { ANTHROPIC_API_KEY: "smoke-test-key" },
    homeDir: "/tmp/no-home",
    cwd: "/tmp/no-project",
  }),
  log: () => undefined,
  messagesClient: async (request) => {
    requests.push({ model: request.model, prompt: request.prompt });
    if (request.model === "claude-opus-5-5") {
      throw new MessagesApiError("simulated primary outage", "availability");
    }
    return {
      model: request.model,
      text: requests.length === 2 ? "Fallback advice from Sonnet." : "Follow-up advice from Sonnet.",
      usage: { input_tokens: 8, output_tokens: 4 },
    };
  },
};
const consultation: ConsultationHandler = (input, signal) =>
  consultAdvisor(input, dependencies, signal);
const server = createAdvisorServer(consultation, dataDir);
const client = new Client({ name: "pi-advisor-phase5-smoke", version: "0.1.0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

function makeHookArguments(
  toolUseId: string,
  toolInput: Record<string, unknown>,
): Record<string, unknown> {
  const output = enrichAdvisorToolInput({
    hook_event_name: "PreToolUse",
    session_id: sessionId,
    tool_use_id: toolUseId,
    tool_name: "mcp__plugin_pi-advisor-claude_advisor__ask_advisor",
    transcript_path: "/unused/smoke-transcript.jsonl",
    tool_input: toolInput,
  }, {
    dataDir,
    readTranscript: () => ({
      context: "Smoke test conversation context.",
      activeModel: "claude-haiku-4-5",
      observedModel: "claude-haiku-4-5",
      entries: 1,
      omitted: false,
    }),
  });
  assert(output, "PreToolUse did not create a trusted MCP handoff");
  return output.hookSpecificOutput.updatedInput;
}

try {
  await initializeAdvisorSession(sessionId, dataDir);
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const initial = await client.callTool({
    name: TOOL_NAME,
    arguments: makeHookArguments("smoke-tool-1", { question: "Review this plan." }),
  });
  assert.equal(initial.isError, undefined, "primary-to-fallback consultation returned an MCP error");
  const initialContent = initial.structuredContent as {
    adviceId?: string;
    advisor?: string;
    text?: string;
  };
  assert.equal(initialContent.advisor, "claude-sonnet-5-5");
  assert.equal(initialContent.text, "Fallback advice from Sonnet.");
  assert(initialContent.adviceId, "successful fallback response did not return adviceId");

  const followUp = await client.callTool({
    name: TOOL_NAME,
    arguments: makeHookArguments("smoke-tool-2", {
      followUpTo: initialContent.adviceId,
      question: "Explain the most important risk.",
    }),
  });
  assert.equal(followUp.isError, undefined, "follow-up consultation returned an MCP error");
  const followUpContent = followUp.structuredContent as { advisor?: string; text?: string };
  assert.equal(followUpContent.advisor, "claude-sonnet-5-5");
  assert.equal(followUpContent.text, "Follow-up advice from Sonnet.");
  assert.equal(requests.length, 3, "expected primary failure, fallback success, and one follow-up request");
  assert(requests[2]?.prompt.includes("Fallback advice from Sonnet."));
  assert(requests[2]?.prompt.includes("Explain the most important risk."));

  console.log("Consultation smoke passed: trusted handoff → primary fallback → follow-up → structured adviceId.");
} finally {
  await Promise.allSettled([client.close(), server.close()]);
  rmSync(dataDir, { recursive: true, force: true });
}
