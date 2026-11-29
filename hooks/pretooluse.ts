import {
  createHandoffToken,
  EXPECTED_ADVISOR_TOOL_NAME,
  EXPECTED_OUTCOME_TOOL_NAME,
  hashAdvisorArguments,
  hashOutcomeArguments,
  writeHandoffRecord,
} from "../server/store.js";
import type { HandoffRecord, UserAdvisorArguments, UserOutcomeArguments } from "../server/store.js";
import { readTranscriptFile } from "../server/transcript.js";
import type { TranscriptProjection } from "../server/transcript.js";
import { readHookInput, isMainModule, isRecord, writeHookOutput } from "./io.js";

export interface PreToolUseOutput {
  hookSpecificOutput: {
    hookEventName: "PreToolUse";
    updatedInput: Record<string, unknown>;
  };
}

export interface PreToolUseDependencies {
  dataDir?: string;
  now?: () => number;
  createToken?: () => string;
  readTranscript?: (path: string, toolUseId: string) => TranscriptProjection | undefined;
  writeRecord?: (token: string, record: HandoffRecord, dataDir?: string) => void;
}

const USER_FIELDS = ["question", "draft", "followUpTo", "force"] as const;
const OUTCOME_FIELDS = ["adviceId", "adoption", "validationStatus"] as const;
const RESERVED_FIELDS = ["context", "sessionId", "activeModel", "handoffToken"] as const;

const asUserArguments = (input: Record<string, unknown>): UserAdvisorArguments => {
  const args: UserAdvisorArguments = {};
  if (typeof input.question === "string") args.question = input.question;
  if (typeof input.draft === "string") args.draft = input.draft;
  if (typeof input.followUpTo === "string") args.followUpTo = input.followUpTo;
  if (typeof input.force === "boolean") args.force = input.force;
  return args;
};

const asOutcomeArguments = (input: Record<string, unknown>): UserOutcomeArguments | undefined => {
  if (
    typeof input.adviceId !== "string" ||
    !["followed", "not-followed", "unknown"].includes(String(input.adoption)) ||
    !["passed", "failed", "not-run", "unknown"].includes(String(input.validationStatus))
  ) {
    return undefined;
  }
  return {
    adviceId: input.adviceId,
    adoption: input.adoption as UserOutcomeArguments["adoption"],
    validationStatus: input.validationStatus as UserOutcomeArguments["validationStatus"],
  };
};

const isNonEmptyBoundedString = (value: unknown, limit: number): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= limit;

/** Builds the PreToolUse response without trusting internal fields supplied by the model. */
export function enrichAdvisorToolInput(
  hookInput: unknown,
  dependencies: PreToolUseDependencies = {},
): PreToolUseOutput | undefined {
  if (!isRecord(hookInput) || hookInput.hook_event_name !== "PreToolUse") {
    return undefined;
  }
  const toolName = hookInput.tool_name;
  if (
    (toolName !== EXPECTED_ADVISOR_TOOL_NAME && toolName !== EXPECTED_OUTCOME_TOOL_NAME) ||
    !isRecord(hookInput.tool_input)
  ) {
    return undefined;
  }

  const sessionId = hookInput.session_id;
  const toolUseId = hookInput.tool_use_id;
  if (!isNonEmptyBoundedString(sessionId, 256) || !isNonEmptyBoundedString(toolUseId, 256)) {
    return undefined;
  }

  const toolInput = hookInput.tool_input;
  const isAdvisorConsultation = toolName === EXPECTED_ADVISOR_TOOL_NAME;
  const userArguments = isAdvisorConsultation ? asUserArguments(toolInput) : asOutcomeArguments(toolInput);
  const inputHash = isAdvisorConsultation
    ? hashAdvisorArguments(toolInput)
    : hashOutcomeArguments(toolInput);
  if (inputHash === undefined || !userArguments) {
    return undefined;
  }

  let projection: TranscriptProjection | undefined;
  if (
    isAdvisorConsultation &&
    typeof hookInput.transcript_path === "string" &&
    hookInput.transcript_path.length > 0 &&
    hookInput.transcript_path.length <= 4096
  ) {
    try {
      projection = (dependencies.readTranscript ?? readTranscriptFile)(
        hookInput.transcript_path,
        toolUseId,
      );
    } catch {
      projection = undefined;
    }
  }

  if (
    isAdvisorConsultation &&
    !("question" in userArguments && userArguments.question?.trim()) &&
    !("draft" in userArguments && userArguments.draft?.trim()) &&
    !projection?.context?.trim()
  ) {
    return undefined;
  }

  const token = (dependencies.createToken ?? createHandoffToken)();
  const record: HandoffRecord = {
    version: 1,
    sessionId,
    toolUseId,
    toolName,
    inputHash,
    createdAt: (dependencies.now ?? Date.now)(),
    ...(projection?.context ? { context: projection.context } : {}),
    ...(projection?.activeModel ? { activeModel: projection.activeModel } : {}),
  };

  try {
    (dependencies.writeRecord ?? writeHandoffRecord)(token, record, dependencies.dataDir);
  } catch {
    return undefined;
  }

  const updatedInput: Record<string, unknown> = {};
  for (const key of isAdvisorConsultation ? USER_FIELDS : OUTCOME_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(toolInput, key) && toolInput[key] !== undefined) {
      updatedInput[key] = toolInput[key];
    }
  }
  for (const key of RESERVED_FIELDS) {
    delete updatedInput[key];
  }
  updatedInput.sessionId = sessionId;
  updatedInput.handoffToken = token;

  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      updatedInput,
    },
  };
}

async function main(): Promise<void> {
  try {
    const input = await readHookInput();
    const output = enrichAdvisorToolInput(input);
    if (output) writeHookOutput(output);
  } catch {
    console.error("Advisor transcript enrichment failed; continuing without injected context.");
  }
}

if (isMainModule(import.meta.url)) {
  main().catch(() => {
    console.error("Advisor transcript enrichment failed; continuing without injected context.");
  });
}
