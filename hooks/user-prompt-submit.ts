import {
  markAdvisorSessionTrackingFailure,
  recordAdvisorUserPrompt,
} from "../server/store.js";
import { isMainModule, isRecord, readHookInput } from "./io.js";

export async function handleUserPromptSubmit(
  hookInput: unknown,
  options: { dataDir?: string; now?: number } = {},
): Promise<boolean> {
  if (!isRecord(hookInput) || hookInput.hook_event_name !== "UserPromptSubmit") return false;
  const sessionId = hookInput.session_id;
  if (typeof sessionId !== "string" || !sessionId.trim()) return false;

  try {
    const promptId = typeof hookInput.prompt_id === "string" ? hookInput.prompt_id : undefined;
    await recordAdvisorUserPrompt(sessionId, promptId, options.dataDir, options.now);
    return true;
  } catch {
    try {
      markAdvisorSessionTrackingFailure(sessionId, options.dataDir, options.now);
    } catch {
      // The store already fails closed if plugin data itself is unavailable.
    }
    return false;
  }
}

async function main(): Promise<void> {
  const input = await readHookInput();
  if (!await handleUserPromptSubmit(input)) {
    console.error("Advisor turn marker could not be updated; follow-ups will fail closed.");
  }
}

if (isMainModule(import.meta.url)) {
  main().catch(() => {
    console.error("Advisor turn marker could not be updated; follow-ups will fail closed.");
  });
}
