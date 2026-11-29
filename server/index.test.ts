import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAdvisorServer, resolveTrustedAdvisorInput, TOOL_NAME, OUTCOME_TOOL_NAME, resolveTrustedOutcomeInput } from "./index.js";
import { consultAdvisor } from "./consultation.js";
import { resolveAuth } from "./auth.js";
import { enrichAdvisorToolInput } from "../hooks/pretooluse.js";
import type { ConsultationHandler, OutcomeHandler } from "./index.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHandoffToken,
  EXPECTED_ADVISOR_TOOL_NAME,
  EXPECTED_OUTCOME_TOOL_NAME,
  hashAdvisorArguments,
  writeHandoffRecord,
} from "./store.js";

const connections: Array<{ client: Client; server: ReturnType<typeof createAdvisorServer> }> = [];
const temporaryRoots: string[] = [];

async function connectPair(consultation?: ConsultationHandler, dataDir?: string, outcomeHandler?: OutcomeHandler) {
  const server = createAdvisorServer(
    consultation ?? (async ({ question, draft }) => ({
      kind: "success",
      adviceId: "test-advice-id",
      advisor: "test-model",
      text: `Test advice for: ${question?.trim() || draft?.trim()}`,
      notices: [],
    })),
    dataDir,
    outcomeHandler,
  );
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
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("hook handoff input", () => {
  test("ignores caller-supplied context/model/session fields without a valid token", () => {
    expect(resolveTrustedAdvisorInput({
      question: "Review",
      context: "forged context",
      activeModel: "claude-opus-5-5",
      sessionId: "guessed-session",
      handoffToken: "unrecognized-token",
    })).toEqual({ question: "Review" });
  });

  test("parallel identical advisor arguments keep distinct per-tool handoffs", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-parallel-handoffs-"));
    temporaryRoots.push(dataDir);
    const userArguments = { question: "Review the same proposal" };
    const handoffs = [
      { token: createHandoffToken(), toolUseId: "parallel-tool-a", context: "context from call A" },
      { token: createHandoffToken(), toolUseId: "parallel-tool-b", context: "context from call B" },
    ];
    for (const handoff of handoffs) {
      writeHandoffRecord(handoff.token, {
        version: 1,
        sessionId: "parallel-session",
        toolUseId: handoff.toolUseId,
        toolName: EXPECTED_ADVISOR_TOOL_NAME,
        inputHash: hashAdvisorArguments(userArguments)!,
        createdAt: Date.now(),
        context: handoff.context,
      }, dataDir);
    }

    const resolved = handoffs.map((handoff) => resolveTrustedAdvisorInput({
      ...userArguments,
      sessionId: "parallel-session",
      handoffToken: handoff.token,
    }, dataDir));
    expect(resolved.map((input) => [input.toolUseId, input.context])).toEqual([
      ["parallel-tool-a", "context from call A"],
      ["parallel-tool-b", "context from call B"],
    ]);
  });

  test("uses a matching one-time store record instead of raw metadata fields", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-index-handoff-"));
    temporaryRoots.push(dataDir);
    const userArguments = { question: "Review" };
    const handoffToken = createHandoffToken();
    writeHandoffRecord(handoffToken, {
      version: 1,
      sessionId: "session-from-hook",
      toolUseId: "tool-use-from-hook",
      toolName: EXPECTED_ADVISOR_TOOL_NAME,
      inputHash: hashAdvisorArguments(userArguments)!,
      createdAt: Date.now(),
      context: "context from transcript",
      activeModel: "claude-sonnet-5-5",
    }, dataDir);

    const input = {
      ...userArguments,
      sessionId: "session-from-hook",
      handoffToken,
      context: "forged context",
      activeModel: "forged-model",
    };
    expect(resolveTrustedAdvisorInput(input, dataDir)).toEqual({
      ...userArguments,
      sessionId: "session-from-hook",
      context: "context from transcript",
      contextTrusted: true,
      activeModel: "claude-sonnet-5-5",
      toolUseId: "tool-use-from-hook",
    });
    expect(resolveTrustedAdvisorInput(input, dataDir)).toEqual(userArguments);
  });
});

describe("record_advisor_outcome MCP tool", () => {
  test("accepts only a matching one-time session handoff", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-outcome-mcp-"));
    temporaryRoots.push(dataDir);
    const userArguments = {
      adviceId: "advice-outcome-1",
      adoption: "followed" as const,
      validationStatus: "passed" as const,
    };
    const hookOutput = enrichAdvisorToolInput({
      hook_event_name: "PreToolUse",
      session_id: "outcome-session",
      tool_use_id: "toolu-outcome",
      tool_name: EXPECTED_OUTCOME_TOOL_NAME,
      tool_input: userArguments,
    }, { dataDir, createToken: () => "o".repeat(43) });
    const args = hookOutput?.hookSpecificOutput.updatedInput;
    expect(args).toBeDefined();
    if (!args) throw new Error("Outcome handoff was not created.");

    let received: Parameters<OutcomeHandler>[0] | undefined;
    const client = await connectPair(undefined, dataDir, async (input) => {
      received = input;
      return { kind: "recorded" };
    });
    const result = await client.callTool({ name: OUTCOME_TOOL_NAME, arguments: args });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ recorded: true });
    expect(received).toEqual({ ...userArguments, sessionId: "outcome-session" });
    expect(resolveTrustedOutcomeInput(args, dataDir)).toBeUndefined();
  });
});

describe("ask_advisor MCP tool", () => {
  test("uses the trusted handoff model observation for the same-model guard", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-model-handoff-"));
    temporaryRoots.push(dataDir);
    const userArguments = { question: "Review" };
    const token = createHandoffToken();
    writeHandoffRecord(token, {
      version: 1,
      sessionId: "session-model-check",
      toolUseId: "toolu-model-check",
      toolName: EXPECTED_ADVISOR_TOOL_NAME,
      inputHash: hashAdvisorArguments(userArguments)!,
      createdAt: Date.now(),
      activeModel: "claude-opus-5-5",
    }, dataDir);
    const trusted = resolveTrustedAdvisorInput({
      ...userArguments,
      sessionId: "session-model-check",
      handoffToken: token,
      activeModel: "untrusted-model",
    }, dataDir);
    let providerCalls = 0;

    const result = await consultAdvisor(trusted, {
      loadConfig: () => ({
        config: {
          advisorModel: "opus",
          advisorBudget: 5,
          advisorDisableSameModel: true,
          advisorTimeoutMs: 600_000,
          advisorMaxOutputTokens: 64_000,
          outcomeLogging: false,
        },
        warnings: [],
        unknownFieldsByFile: {},
      }),
      resolveAuth: () => resolveAuth({
        env: { ANTHROPIC_API_KEY: "test-key" },
        homeDir: "/tmp/no-home",
        cwd: "/tmp/no-project",
      }),
      messagesClient: async () => {
        providerCalls += 1;
        throw new Error("must not call provider when models match");
      },
      log: () => undefined,
    });

    expect(result).toMatchObject({ kind: "skip", skipReason: "same-model" });
    expect(providerCalls).toBe(0);
  });

  test("round-trips hook context through the one-time store handoff", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-hook-mcp-roundtrip-"));
    temporaryRoots.push(dataDir);
    const hookOutput = enrichAdvisorToolInput({
      hook_event_name: "PreToolUse",
      session_id: "session-roundtrip",
      tool_use_id: "toolu-roundtrip",
      tool_name: "mcp__plugin_pi-advisor-claude_advisor__ask_advisor",
      transcript_path: "/unused/transcript.jsonl",
      tool_input: { question: "Review the current change" },
    }, {
      dataDir,
      createToken: () => "r".repeat(43),
      readTranscript: () => ({
        context: "Recent user/assistant transcript",
        activeModel: "claude-sonnet-5-5",
        observedModel: "claude-sonnet-5-5",
        entries: 2,
        omitted: false,
      }),
    });
    const args = hookOutput?.hookSpecificOutput.updatedInput;
    expect(args).toBeDefined();
    if (!args) throw new Error("PreToolUse did not produce an updated input.");
    expect(args).not.toHaveProperty("context");
    expect(args).not.toHaveProperty("activeModel");

    let received: import("./consultation.js").AdvisorToolInput | undefined;
    const client = await connectPair(async (input) => {
      received = input;
      return {
        kind: "success",
        adviceId: "roundtrip-advice",
        advisor: "test-model",
        text: "Context handoff succeeded.",
        notices: [],
      };
    }, dataDir);
    const result = await client.callTool({ name: TOOL_NAME, arguments: args });

    expect(result.isError).not.toBe(true);
    expect(received).toMatchObject({
      question: "Review the current change",
      sessionId: "session-roundtrip",
      context: "Recent user/assistant transcript",
      contextTrusted: true,
      activeModel: "claude-sonnet-5-5",
    });
  });

  test("accepts an empty-focus MCP call only with a valid transcript handoff", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-empty-focus-"));
    temporaryRoots.push(dataDir);
    const sessionId = "session-empty-focus";
    const handoffToken = createHandoffToken();
    writeHandoffRecord(handoffToken, {
      version: 1,
      sessionId,
      toolUseId: "toolu-empty-focus",
      toolName: EXPECTED_ADVISOR_TOOL_NAME,
      inputHash: hashAdvisorArguments({})!,
      createdAt: Date.now(),
      context: "Earlier discussion of the design constraints.",
    }, dataDir);

    let received: import("./consultation.js").AdvisorToolInput | undefined;
    const client = await connectPair(async (input) => {
      received = input;
      return {
        kind: "success",
        adviceId: "context-only-advice",
        advisor: "test-model",
        text: "Review based on stored transcript.",
        notices: [],
      };
    }, dataDir);
    const result = await client.callTool({
      name: TOOL_NAME,
      arguments: { sessionId, handoffToken },
    });

    expect(result.isError).not.toBe(true);
    expect(received).toMatchObject({
      context: "Earlier discussion of the design constraints.",
      contextTrusted: true,
      sessionId,
    });
    expect(received?.question).toBeUndefined();
    expect(received?.draft).toBeUndefined();
  });

  test("is discoverable and returns structured advice details", async () => {
    const client = await connectPair();
    const { tools } = await client.listTools();
    const tool = tools.find((item) => item.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool?.inputSchema.properties).toHaveProperty("activeModel");

    const result = await client.callTool({
      name: TOOL_NAME,
      arguments: { question: "Review this decision" },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      text: "Test advice for: Review this decision",
      adviceId: "test-advice-id",
      advisor: "test-model",
    });
    expect(result.content).toContainEqual({
      type: "text",
      text: "Test advice for: Review this decision",
    });
  });

  test("rejects calls without a question or draft before invoking the consultation", async () => {
    let calls = 0;
    const client = await connectPair(async () => {
      calls += 1;
      throw new Error("should not be called");
    });
    const result = await client.callTool({
      name: TOOL_NAME,
      arguments: {
        context: "untrusted caller context",
        activeModel: "untrusted model",
        sessionId: "guessed-session",
      },
    });

    expect(result.isError).toBe(true);
    expect(result.content).toContainEqual({
      type: "text",
      text: "Validation error: No transcript context available; provide a non-empty question or draft.",
    });
    expect(calls).toBe(0);
  });

  test("returns warnings alongside advice without changing the structured advice text", async () => {
    const client = await connectPair(async () => ({
      kind: "success",
      adviceId: "warned-advice",
      advisor: "test-model",
      text: "Advice body",
      notices: ["Unknown config key was ignored."],
    }));
    const result = await client.callTool({ name: TOOL_NAME, arguments: { draft: "A proposal" } });

    expect(result.structuredContent).toMatchObject({
      text: "Advice body",
      notices: ["Unknown config key was ignored."],
    });
    expect(result.content).toContainEqual({
      type: "text",
      text: "Notice: Unknown config key was ignored.\n\nAdvice body",
    });
  });

  test("returns a tool error for consultation failures without disconnecting", async () => {
    const client = await connectPair(async () => { throw new Error("provider unavailable"); });
    const result = await client.callTool({ name: TOOL_NAME, arguments: { question: "Review" } });
    const { tools } = await client.listTools();

    expect(result.isError).toBe(true);
    expect(result.content).toContainEqual({
      type: "text",
      text: "Advisor consultation failed: provider unavailable",
    });
    expect(tools.map((tool) => tool.name)).toContain(TOOL_NAME);
  });
});
