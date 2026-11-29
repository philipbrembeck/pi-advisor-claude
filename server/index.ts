import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { consultAdvisor } from "./consultation.js";
import type {
  AdvisorConsultationResult,
  AdvisorToolInput,
} from "./consultation.js";
import { validateAdvisorInput } from "./consultation.js";
import { recordAdvisorOutcome as saveAdvisorOutcome } from "./outcomes.js";
import type { RecordAdvisorOutcomeResult } from "./outcomes.js";
import { loadAdvisorConfig } from "./config.js";
import {
  consumeHandoffRecord,
  EXPECTED_ADVISOR_TOOL_NAME,
  EXPECTED_OUTCOME_TOOL_NAME,
} from "./store.js";
import type { UserAdvisorArguments, UserOutcomeArguments } from "./store.js";

const SERVER_NAME = "pi-advisor-claude-advisor";
const SERVER_VERSION = "0.1.0";
const TOOL_NAME = "ask_advisor";
const OUTCOME_TOOL_NAME = "record_advisor_outcome";

export type ConsultationHandler = (
  input: AdvisorToolInput,
  signal?: AbortSignal,
) => Promise<AdvisorConsultationResult>;

export type OutcomeHandler = (
  input: UserOutcomeArguments & { sessionId: string },
  enabled: boolean,
) => Promise<RecordAdvisorOutcomeResult>;

const formatToolResult = (result: AdvisorConsultationResult) => {
  const visibleText = [...result.notices.map((notice) => `Notice: ${notice}`), result.text]
    .filter(Boolean)
    .join("\n\n");
  const common = {
    text: result.text,
    ...(result.notices.length > 0 ? { notices: result.notices } : {}),
  };

  if (result.kind === "skip") {
    return {
      content: [{ type: "text" as const, text: visibleText }],
      structuredContent: {
        ...common,
        skipReason: result.skipReason,
      },
    };
  }

  return {
    content: [{ type: "text" as const, text: visibleText }],
    structuredContent: {
      ...common,
      adviceId: result.adviceId,
      advisor: result.advisor,
      ...(result.usage ? { usage: result.usage } : {}),
    },
  };
};

const errorToolResult = (message: string) => ({
  isError: true,
  content: [{ type: "text" as const, text: message }],
});

const userAdvisorArguments = (input: Record<string, unknown>): UserAdvisorArguments => {
  const result: UserAdvisorArguments = {};
  if (typeof input.question === "string") result.question = input.question;
  if (typeof input.draft === "string") result.draft = input.draft;
  if (typeof input.followUpTo === "string") result.followUpTo = input.followUpTo;
  if (typeof input.force === "boolean") result.force = input.force;
  return result;
};

export function resolveTrustedAdvisorInput(
  input: Record<string, unknown>,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
): AdvisorToolInput {
  const userInput = userAdvisorArguments(input);
  const token = typeof input.handoffToken === "string" ? input.handoffToken : "";
  const sessionId = typeof input.sessionId === "string" ? input.sessionId : "";
  const handoff = token && sessionId
    ? consumeHandoffRecord(
        token,
        {
          sessionId,
          toolName: EXPECTED_ADVISOR_TOOL_NAME,
          userArguments: userInput,
        },
        dataDir,
      )
    : undefined;

  return {
    ...userInput,
    ...(handoff?.context?.trim()
      ? { context: handoff.context, contextTrusted: true }
      : {}),
    ...(handoff?.activeModel ? { activeModel: handoff.activeModel } : {}),
    ...(handoff ? { sessionId: handoff.sessionId, toolUseId: handoff.toolUseId } : {}),
  };
}

export function resolveTrustedOutcomeInput(
  input: Record<string, unknown>,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
): (UserOutcomeArguments & { sessionId: string }) | undefined {
  const adviceId = input.adviceId;
  const adoption = input.adoption;
  const validationStatus = input.validationStatus;
  if (
    typeof adviceId !== "string" ||
    !["followed", "not-followed", "unknown"].includes(String(adoption)) ||
    !["passed", "failed", "not-run", "unknown"].includes(String(validationStatus))
  ) {
    return undefined;
  }
  const userArguments: UserOutcomeArguments = {
    adviceId,
    adoption: adoption as UserOutcomeArguments["adoption"],
    validationStatus: validationStatus as UserOutcomeArguments["validationStatus"],
  };
  const token = typeof input.handoffToken === "string" ? input.handoffToken : "";
  const sessionId = typeof input.sessionId === "string" ? input.sessionId : "";
  const handoff = token && sessionId
    ? consumeHandoffRecord(token, {
        sessionId,
        toolName: EXPECTED_OUTCOME_TOOL_NAME,
        userArguments,
      }, dataDir)
    : undefined;
  return handoff ? { ...userArguments, sessionId: handoff.sessionId } : undefined;
}

const selfcheckConsultation: ConsultationHandler = async ({ question, draft }) => ({
  kind: "success",
  adviceId: "selfcheck-advice-id",
  advisor: "selfcheck",
  text: `MCP self-check received: ${question?.trim() || draft?.trim()}`,
  notices: [],
});

export function createAdvisorServer(
  consultation: ConsultationHandler = (input, signal) =>
    consultAdvisor(input, {}, signal),
  handoffDataDir = process.env.CLAUDE_PLUGIN_DATA,
  outcomeHandler: OutcomeHandler = (input, enabled) =>
    saveAdvisorOutcome(input, enabled, handoffDataDir),
): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    TOOL_NAME,
    {
      title: "Ask the Advisor",
      description:
        "Request an independent second opinion from the configured advisor model. Provide a question or draft for focus, or leave both empty for a general review when trusted transcript context is attached by the plugin.",
      inputSchema: {
        question: z.string().optional().describe("A specific focus; optional when trusted transcript context is attached."),
        draft: z.string().optional().describe("A draft or proposal for the advisor to review."),
        followUpTo: z.string().optional().describe("Advice ID to continue with a new question and no draft."),
        force: z.boolean().optional().describe("Reserved for future screening; does not bypass same-model or hard budget checks."),
        context: z
          .string()
          .optional()
          .describe("Reserved hook metadata; raw tool input is ignored unless backed by a valid handoff record."),
        sessionId: z
          .string()
          .optional()
          .describe("Hook-injected session routing field; raw values are ignored without a valid handoff token."),
        activeModel: z
          .string()
          .optional()
          .describe("Reserved hook metadata; raw tool input is ignored unless backed by a valid handoff record."),
        handoffToken: z
          .string()
          .optional()
          .describe("One-time PreToolUse handoff token; do not provide manually."),
      },
    },
    async (input, extra) => {
      const normalizedInput = Object.fromEntries(
        Object.entries(input).filter(([, value]) => value !== undefined),
      ) as Record<string, unknown>;
      try {
        const trustedInput = resolveTrustedAdvisorInput(normalizedInput, handoffDataDir);
        const validationError = validateAdvisorInput(trustedInput);
        if (validationError) {
          return errorToolResult(`Validation error: ${validationError}.`);
        }
        return formatToolResult(await consultation(trustedInput, extra.signal));
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown Advisor failure.";
        return errorToolResult(`Advisor consultation failed: ${message}`);
      }
    },
  );

  server.registerTool(
    OUTCOME_TOOL_NAME,
    {
      title: "Record Advisor Outcome",
      description: "Record whether advice was followed and how the result was validated. Requires a valid session handoff; stores only allowlisted metadata and a keyed advice hash.",
      inputSchema: {
        adviceId: z.string().min(1).max(256).describe("The adviceId returned by ask_advisor."),
        adoption: z.enum(["followed", "not-followed", "unknown"]).describe("Whether the advice was followed."),
        validationStatus: z.enum(["passed", "failed", "not-run", "unknown"]).describe("How validation of the resulting work ended."),
        sessionId: z.string().optional().describe("Hook-injected session routing field; do not provide manually."),
        handoffToken: z.string().optional().describe("One-time PreToolUse handoff token; do not provide manually."),
      },
    },
    async (input) => {
      const normalizedInput = Object.fromEntries(
        Object.entries(input).filter(([, value]) => value !== undefined),
      ) as Record<string, unknown>;
      const trustedInput = resolveTrustedOutcomeInput(normalizedInput, handoffDataDir);
      if (!trustedInput) {
        return errorToolResult("A valid one-time session handoff is required to record an outcome.");
      }
      try {
        const result = await outcomeHandler(trustedInput, loadAdvisorConfig().config.outcomeLogging);
        const text = result.kind === "recorded"
          ? "Advisor outcome recorded."
          : result.reason === "disabled"
            ? "Outcome logging is disabled; no record was stored."
            : result.reason === "already-recorded"
              ? "This adviceId already has an outcome; the existing record was left unchanged."
              : "No outcome was recorded because this adviceId was not issued in the current session.";
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            recorded: result.kind === "recorded",
            ...(result.kind === "noop" ? { reason: result.reason } : {}),
          },
        };
      } catch {
        return errorToolResult("Advisor outcome could not be recorded; session state was not changed.");
      }
    },
  );

  return server;
}

async function runSelfcheck(): Promise<void> {
  const server = createAdvisorServer(selfcheckConsultation);
  const client = new Client({ name: "pi-advisor-claude-selfcheck", version: SERVER_VERSION });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    if (!tools.some((tool) => tool.name === TOOL_NAME)) {
      throw new Error(`MCP self-check failed: ${TOOL_NAME} was not registered.`);
    }
    if (!tools.some((tool) => tool.name === OUTCOME_TOOL_NAME)) {
      throw new Error(`MCP self-check failed: ${OUTCOME_TOOL_NAME} was not registered.`);
    }

    const result = await client.callTool({
      name: TOOL_NAME,
      arguments: { question: "self-check" },
    });
    const structuredContent = result.structuredContent as { adviceId?: unknown } | undefined;
    if (result.isError || structuredContent?.adviceId !== "selfcheck-advice-id") {
      throw new Error("MCP self-check failed: the stub tool call did not return an advice ID.");
    }

    console.log(`MCP self-check passed: ${TOOL_NAME} and ${OUTCOME_TOOL_NAME} are discoverable; ${TOOL_NAME} is callable.`);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

async function main(): Promise<void> {
  if (process.argv.includes("--selfcheck")) {
    await runSelfcheck();
    return;
  }

  const server = createAdvisorServer(
    process.argv.includes("--selfcheck-stdio") ? selfcheckConsultation : undefined,
  );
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

export { OUTCOME_TOOL_NAME, TOOL_NAME };
