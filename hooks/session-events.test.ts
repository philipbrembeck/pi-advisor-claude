import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handlePostToolEvent } from "./post-tool-event.js";
import { handleUserPromptSubmit } from "./user-prompt-submit.js";
import { reserveAdvisorCall } from "../server/budget.js";
import {
  EXPECTED_ADVISOR_TOOL_NAME,
  EXPECTED_OUTCOME_TOOL_NAME,
  initializeAdvisorSession,
  readAdvisorSessionState,
} from "../server/store.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function makeSession(sessionId: string) {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-session-events-"));
  roots.push(dataDir);
  await initializeAdvisorSession(sessionId, dataDir);
  return { dataDir, sessionId };
}

describe("session activity hooks", () => {
  test("deduplicates stable prompt IDs and counts at-least-once when absent", async () => {
    const { dataDir, sessionId } = await makeSession("prompt-session");
    const prompt = {
      hook_event_name: "UserPromptSubmit",
      session_id: sessionId,
      prompt_id: "prompt-uuid-1",
      prompt: "Never store or deduplicate by this text",
    };

    expect(await handleUserPromptSubmit(prompt, { dataDir, now: 1_000 })).toBe(true);
    expect(await handleUserPromptSubmit(prompt, { dataDir, now: 1_001 })).toBe(true);
    expect((await readAdvisorSessionState(sessionId, dataDir))?.turnMarker).toBe(1);

    const sameTextNextTurn = { ...prompt, prompt_id: "prompt-uuid-2" };
    expect(await handleUserPromptSubmit(sameTextNextTurn, { dataDir, now: 1_002 })).toBe(true);
    expect(await handleUserPromptSubmit({ ...prompt, prompt_id: "prompt-uuid-3" }, { dataDir, now: 1_003 })).toBe(true);

    const withoutId = { ...prompt, prompt_id: undefined };
    expect(await handleUserPromptSubmit(withoutId, { dataDir, now: 1_004 })).toBe(true);
    expect(await handleUserPromptSubmit(withoutId, { dataDir, now: 1_005 })).toBe(true);
    const state = await readAdvisorSessionState(sessionId, dataDir);
    expect(state?.turnMarker).toBe(5);
    expect(state?.promptIds).toEqual(["prompt-uuid-1", "prompt-uuid-2", "prompt-uuid-3"]);
  });

  test("deduplicates PostToolUse and PostToolUseFailure by tool-use ID", async () => {
    const { dataDir, sessionId } = await makeSession("tool-session");
    const event = {
      hook_event_name: "PostToolUse",
      session_id: sessionId,
      tool_use_id: "tool-use-1",
      tool_name: "Bash",
    };
    expect(await handlePostToolEvent(event, { dataDir, now: 2_000 })).toBeUndefined();
    expect(await handlePostToolEvent({ ...event, hook_event_name: "PostToolUseFailure" }, { dataDir, now: 2_001 })).toBeUndefined();
    expect((await readAdvisorSessionState(sessionId, dataDir))?.nonAdvisorToolCalls).toBe(1);

    const next = await handlePostToolEvent({ ...event, tool_use_id: "tool-use-2", tool_name: EXPECTED_ADVISOR_TOOL_NAME }, {
      dataDir,
      now: 2_002,
      cwd: dataDir,
      env: { CLAUDE_PLUGIN_OPTION_ADVISORBUDGET: "3" },
    });
    expect(next?.hookSpecificOutput.additionalContext).toContain("3 of 3 calls remain");
    expect((await readAdvisorSessionState(sessionId, dataDir))?.nonAdvisorToolCalls).toBe(1);

    await handlePostToolEvent({ ...event, tool_use_id: "tool-use-3", tool_name: EXPECTED_OUTCOME_TOOL_NAME }, {
      dataDir,
      now: 2_003,
      cwd: dataDir,
      env: {},
    });
    expect((await readAdvisorSessionState(sessionId, dataDir))?.nonAdvisorToolCalls).toBe(1);
  });

  test("marks the session fail-closed when an activity event cannot be recorded", async () => {
    const { dataDir, sessionId } = await makeSession("tracking-failure-session");
    const noId = await handlePostToolEvent({
      hook_event_name: "PostToolUse",
      session_id: sessionId,
      tool_name: "Bash",
    }, { dataDir, now: 3_000 });
    expect(noId).toBeUndefined();
    const state = await readAdvisorSessionState(sessionId, dataDir);
    expect(state?.turnMarker).toBe(0);
    expect(await reserveAdvisorCall(sessionId, "later-call", 3, dataDir)).toMatchObject({
      ok: false,
      reason: "session-context-unavailable",
    });
  });
});
