import { cleanupExpiredHandoffs, initializeAdvisorSession } from "../server/store.js";
import { loadAdvisorConfig } from "../server/config.js";
import { advisorInvocationGuidelines } from "../server/prompts.js";
import { readHookInput, isMainModule, isRecord, writeHookOutput } from "./io.js";

export interface SessionStartOutput {
  hookSpecificOutput: {
    hookEventName: "SessionStart";
    additionalContext: string;
  };
}

export const hookConfigEnv = (env: Record<string, string | undefined>) => ({
  ...env,
  ADVISOR_MODEL: env.CLAUDE_PLUGIN_OPTION_ADVISORMODEL ?? env.ADVISOR_MODEL,
  ADVISOR_FALLBACK_MODEL: env.CLAUDE_PLUGIN_OPTION_ADVISORFALLBACKMODEL ?? env.ADVISOR_FALLBACK_MODEL,
  ADVISOR_BUDGET: env.CLAUDE_PLUGIN_OPTION_ADVISORBUDGET ?? env.ADVISOR_BUDGET,
  ADVISOR_TIMEOUT_MS: env.CLAUDE_PLUGIN_OPTION_ADVISORTIMEOUTMS ?? env.ADVISOR_TIMEOUT_MS,
  ADVISOR_MAX_OUTPUT_TOKENS: env.CLAUDE_PLUGIN_OPTION_ADVISORMAXOUTPUTTOKENS ?? env.ADVISOR_MAX_OUTPUT_TOKENS,
  ADVISOR_EFFORT: env.CLAUDE_PLUGIN_OPTION_ADVISOREFFORT ?? env.ADVISOR_EFFORT,
  ADVISOR_DISABLE_SAME_MODEL: env.CLAUDE_PLUGIN_OPTION_ADVISORDISABLESAMEMODEL ?? env.ADVISOR_DISABLE_SAME_MODEL,
  ADVISOR_OUTCOME_LOGGING: env.CLAUDE_PLUGIN_OPTION_OUTCOMELOGGING ?? env.ADVISOR_OUTCOME_LOGGING,
});

export async function buildSessionStartOutput(
  hookInput: unknown,
  options: {
    env?: Record<string, string | undefined>;
    cwd?: string;
  } = {},
): Promise<SessionStartOutput | undefined> {
  if (!isRecord(hookInput) || hookInput.hook_event_name !== "SessionStart") {
    return undefined;
  }
  const env = options.env ?? process.env;
  const sessionId = typeof hookInput.session_id === "string" ? hookInput.session_id : undefined;
  const cwd = options.cwd ?? (
    typeof env.CLAUDE_PROJECT_DIR === "string"
      ? env.CLAUDE_PROJECT_DIR
      : typeof hookInput.cwd === "string"
        ? hookInput.cwd
        : process.cwd()
  );
  let stateAvailable = Boolean(sessionId && env.CLAUDE_PLUGIN_DATA);
  if (sessionId && env.CLAUDE_PLUGIN_DATA) {
    try {
      await initializeAdvisorSession(sessionId, env.CLAUDE_PLUGIN_DATA);
      cleanupExpiredHandoffs(env.CLAUDE_PLUGIN_DATA);
    } catch {
      stateAvailable = false;
    }
  }
  const loaded = loadAdvisorConfig({ env: hookConfigEnv(env), cwd });
  const guidance = advisorInvocationGuidelines(loaded.config.advisorBudget);
  return {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: stateAvailable
        ? guidance
        : `${guidance}\n\nAdvisor session storage is unavailable; calls may fail closed until it recovers.`,
    },
  };
}

async function main(): Promise<void> {
  try {
    const input = await readHookInput();
    const output = await buildSessionStartOutput(input);
    if (output) writeHookOutput(output);
  } catch {
    console.error("Advisor invocation guidance could not be loaded.");
  }
}

if (isMainModule(import.meta.url)) {
  main().catch(() => {
    console.error("Advisor invocation guidance could not be loaded.");
  });
}
