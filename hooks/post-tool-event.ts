import { loadAdvisorConfig } from "../server/config.js";
import { getAdvisorBudgetStatus } from "../server/budget.js";
import {
  EXPECTED_ADVISOR_TOOL_NAME,
  markAdvisorSessionTrackingFailure,
  recordAdvisorToolUse,
} from "../server/store.js";
import { hookConfigEnv } from "./session-start.js";
import { isMainModule, isRecord, readHookInput, writeHookOutput } from "./io.js";

export interface PostToolEventOutput {
  hookSpecificOutput: {
    hookEventName: "PostToolUse" | "PostToolUseFailure";
    additionalContext: string;
  };
}

export async function handlePostToolEvent(
  hookInput: unknown,
  options: {
    dataDir?: string;
    env?: Record<string, string | undefined>;
    cwd?: string;
    now?: number;
  } = {},
): Promise<PostToolEventOutput | undefined> {
  if (!isRecord(hookInput)) return undefined;
  const eventName = hookInput.hook_event_name;
  if (eventName !== "PostToolUse" && eventName !== "PostToolUseFailure") return undefined;
  const sessionId = hookInput.session_id;
  const toolUseId = hookInput.tool_use_id;
  const toolName = hookInput.tool_name;
  if (typeof sessionId !== "string" || !sessionId.trim()) return undefined;
  if (
    typeof toolUseId !== "string" || !toolUseId.trim() ||
    typeof toolName !== "string" || !toolName.trim()
  ) {
    try {
      markAdvisorSessionTrackingFailure(sessionId, options.dataDir, options.now);
    } catch {
      // Missing event identity fails closed where possible.
    }
    return undefined;
  }

  try {
    await recordAdvisorToolUse(sessionId, toolUseId, toolName, options.dataDir, options.now);
    if (toolName !== EXPECTED_ADVISOR_TOOL_NAME) return undefined;

    const env = options.env ?? process.env;
    const cwd = options.cwd ?? env.CLAUDE_PROJECT_DIR ?? process.cwd();
    const loaded = loadAdvisorConfig({ env: hookConfigEnv(env), cwd });
    const status = await getAdvisorBudgetStatus(
      sessionId,
      loaded.config.advisorBudget,
      options.dataDir,
      options.now,
    );
    const reservedText = status.reserved > 0 ? `, ${status.reserved} reserved` : "";
    return {
      hookSpecificOutput: {
        hookEventName: eventName,
        additionalContext: `Advisor budget: ${status.remaining} of ${loaded.config.advisorBudget} calls remain this session (${status.consumed} used${reservedText}). The limit is enforced before provider calls.`,
      },
    };
  } catch {
    try {
      markAdvisorSessionTrackingFailure(sessionId, options.dataDir, options.now);
    } catch {
      // The tracking failure is fail-closed even if the marker cannot be written.
    }
    return undefined;
  }
}

async function main(): Promise<void> {
  const input = await readHookInput();
  const output = await handlePostToolEvent(input);
  if (output) writeHookOutput(output);
}

if (isMainModule(import.meta.url)) {
  main().catch(() => {
    console.error("Advisor post-tool session markers could not be updated.");
  });
}
