import { describe, expect, test } from "bun:test";
import { advisorInvocationGuidelines } from "./prompts.js";

describe("advisorInvocationGuidelines", () => {
  test("provides concise invocation rules with a budget note", () => {
    const text = advisorInvocationGuidelines(4);

    expect(text.length).toBeLessThan(9_000);
    expect(text).toContain("materially consequential plan");
    expect(text).toContain("empty object");
    expect(text).toContain("no trusted transcript context is available");
    expect(text).toContain("4 calls per session");
    expect(text).toContain("It is enforced before provider requests");
    expect(text).toContain("Follow-ups expire after five minutes");
    expect(text).toContain("Do not supply context, sessionId, activeModel, or handoffToken");
  });
});
