import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { enrichAdvisorToolInput } from "./pretooluse.js";
import {
  consumeHandoffRecord,
  EXPECTED_ADVISOR_TOOL_NAME,
  EXPECTED_OUTCOME_TOOL_NAME,
} from "../server/store.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeInput(overrides: Record<string, unknown> = {}) {
  return {
    hook_event_name: "PreToolUse",
    session_id: "session-test",
    tool_use_id: "toolu-current",
    tool_name: EXPECTED_ADVISOR_TOOL_NAME,
    transcript_path: "/virtual/transcript.jsonl",
    tool_input: {
      question: "Review this change",
      draft: "A draft",
      context: "untrusted model-supplied context",
      activeModel: "untrusted-model",
      sessionId: "untrusted-session",
      handoffToken: "untrusted-token",
    },
    ...overrides,
  };
}

describe("enrichAdvisorToolInput", () => {
  test("writes a per-call handoff and injects only its token and session routing", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-pretool-"));
    roots.push(dataDir);
    const output = enrichAdvisorToolInput(makeInput(), {
      dataDir,
      now: () => 1_800_000_000_000,
      createToken: () => "t".repeat(43),
      readTranscript: (_path, toolUseId) => {
        expect(toolUseId).toBe("toolu-current");
        return {
          context: "Trusted transcript projection",
          activeModel: "claude-opus-5-5",
          observedModel: "claude-opus-5-5",
          entries: 3,
          omitted: false,
        };
      },
    });

    expect(output?.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    const updated = output?.hookSpecificOutput.updatedInput;
    expect(updated).toEqual({
      question: "Review this change",
      draft: "A draft",
      sessionId: "session-test",
      handoffToken: "t".repeat(43),
    });

    const record = consumeHandoffRecord(
      "t".repeat(43),
      {
        sessionId: "session-test",
        toolName: EXPECTED_ADVISOR_TOOL_NAME,
        userArguments: { question: "Review this change", draft: "A draft" },
      },
      dataDir,
      1_800_000_000_001,
    );
    expect(record).toMatchObject({
      context: "Trusted transcript projection",
      activeModel: "claude-opus-5-5",
      toolUseId: "toolu-current",
    });
  });

  test("keeps question/draft only when the transcript cannot be read", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-pretool-missing-"));
    roots.push(dataDir);
    const output = enrichAdvisorToolInput(makeInput(), {
      dataDir,
      createToken: () => "m".repeat(43),
      readTranscript: () => undefined,
    });

    expect(output?.hookSpecificOutput.updatedInput).toMatchObject({
      question: "Review this change",
      draft: "A draft",
      sessionId: "session-test",
      handoffToken: "m".repeat(43),
    });
    expect(output?.hookSpecificOutput.updatedInput).not.toHaveProperty("context");
    expect(output?.hookSpecificOutput.updatedInput).not.toHaveProperty("activeModel");
    const record = consumeHandoffRecord(
      "m".repeat(43),
      {
        sessionId: "session-test",
        toolName: EXPECTED_ADVISOR_TOOL_NAME,
        userArguments: { question: "Review this change", draft: "A draft" },
      },
      dataDir,
    );
    expect(record).toBeDefined();
    expect(record?.context).toBeUndefined();
  });

  test("returns no update if trusted hook identifiers or storage are missing", () => {
    let writes = 0;
    const baseOptions = {
      dataDir: "/virtual/data",
      readTranscript: () => undefined,
      writeRecord: () => { writes += 1; },
    };

    expect(enrichAdvisorToolInput(makeInput({ session_id: "" }), baseOptions)).toBeUndefined();
    expect(enrichAdvisorToolInput(makeInput({ tool_use_id: undefined }), baseOptions)).toBeUndefined();
    expect(enrichAdvisorToolInput(makeInput({ tool_name: "Bash" }), baseOptions)).toBeUndefined();
    expect(writes).toBe(0);

    expect(enrichAdvisorToolInput(makeInput(), {
      readTranscript: () => undefined,
      writeRecord: () => { throw new Error("simulated storage failure"); },
    })).toBeUndefined();
  });

  test("allows a general-review handoff with transcript context and no explicit focus", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-pretool-general-"));
    roots.push(dataDir);
    const token = "g".repeat(43);
    const output = enrichAdvisorToolInput(
      makeInput({ tool_input: {} }),
      {
        dataDir,
        createToken: () => token,
        readTranscript: () => ({
          context: "Earlier discussion to review",
          activeModel: "claude-sonnet-5-5",
          observedModel: "claude-sonnet-5-5",
          entries: 2,
          omitted: false,
        }),
      },
    );

    expect(output?.hookSpecificOutput.updatedInput).toEqual({
      sessionId: "session-test",
      handoffToken: token,
    });
    const record = consumeHandoffRecord(token, {
      sessionId: "session-test",
      toolName: EXPECTED_ADVISOR_TOOL_NAME,
      userArguments: {},
    }, dataDir);
    expect(record).toMatchObject({ context: "Earlier discussion to review" });
  });

  test("creates a session-bound outcome handoff without reading the transcript", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-outcome-handoff-"));
    roots.push(dataDir);
    const token = "o".repeat(43);
    const output = enrichAdvisorToolInput(makeInput({
      tool_name: EXPECTED_OUTCOME_TOOL_NAME,
      tool_input: {
        adviceId: "advice-1",
        adoption: "followed",
        validationStatus: "passed",
        sessionId: "spoofed-session",
        handoffToken: "spoofed-token",
      },
    }), {
      dataDir,
      createToken: () => token,
      readTranscript: () => { throw new Error("outcome handoffs do not read transcripts"); },
    });
    expect(output?.hookSpecificOutput.updatedInput).toEqual({
      adviceId: "advice-1",
      adoption: "followed",
      validationStatus: "passed",
      sessionId: "session-test",
      handoffToken: token,
    });
    expect(consumeHandoffRecord(token, {
      sessionId: "session-test",
      toolName: EXPECTED_OUTCOME_TOOL_NAME,
      userArguments: { adviceId: "advice-1", adoption: "followed", validationStatus: "passed" },
    }, dataDir)?.toolUseId).toBe("toolu-current");
  });

  test("does not create a handoff for calls that fail question/draft or MCP argument validation", () => {
    let writes = 0;
    const output = enrichAdvisorToolInput(
      makeInput({ tool_input: { question: " ", draft: "" } }),
      {
        dataDir: "/virtual/data",
        readTranscript: () => undefined,
        writeRecord: () => { writes += 1; },
      },
    );

    expect(output).toBeUndefined();

    const invalidTypeOutput = enrichAdvisorToolInput(
      makeInput({ tool_input: { question: "valid focus", force: "not-boolean" } }),
      {
        dataDir: "/virtual/data",
        readTranscript: () => undefined,
        writeRecord: () => { writes += 1; },
      },
    );
    expect(invalidTypeOutput).toBeUndefined();
    expect(writes).toBe(0);
  });
});
