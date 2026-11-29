import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initializeAdvisorSession, readAdvisorSessionState } from "./store.js";
import { issueAdvisorAdvice, recordAdvisorOutcome } from "./outcomes.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function makeSession(sessionId: string) {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-outcomes-test-"));
  roots.push(dataDir);
  await initializeAdvisorSession(sessionId, dataDir);
  return { dataDir, sessionId };
}

describe("advisor outcomes", () => {
  test("stores one session-bound outcome with an HMAC hash and no advice text", async () => {
    const { dataDir, sessionId } = await makeSession("outcome-session");
    const adviceId = "advice-1";
    const adviceText = "A private recommendation that must never be stored verbatim.";
    await issueAdvisorAdvice(sessionId, adviceId, adviceText, "consultation", dataDir, 1_000);

    expect(await recordAdvisorOutcome({
      sessionId,
      adviceId,
      adoption: "followed",
      validationStatus: "passed",
    }, true, dataDir, 2_000)).toEqual({ kind: "recorded" });
    expect(await recordAdvisorOutcome({
      sessionId,
      adviceId,
      adoption: "not-followed",
      validationStatus: "failed",
    }, true, dataDir, 3_000)).toEqual({ kind: "noop", reason: "already-recorded" });

    const state = await readAdvisorSessionState(sessionId, dataDir);
    expect(state?.issuedAdvice[adviceId]).toMatchObject({ trigger: "consultation", issuedAt: 1_000 });
    expect(state?.issuedAdvice[adviceId]?.adviceHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(state?.outcomes[adviceId]).toMatchObject({
      adoption: "followed",
      validationStatus: "passed",
      trigger: "consultation",
      recordedAt: 2_000,
    });
    expect(JSON.stringify(state)).not.toContain(adviceText);
    expect(statSync(join(dataDir, ".advisor-outcomes-key")).mode & 0o077).toBe(0);
  });

  test("disabled logging is a no-op and unknown advice IDs cannot be recorded", async () => {
    const { dataDir, sessionId } = await makeSession("disabled-session");
    expect(await recordAdvisorOutcome({
      sessionId,
      adviceId: "disabled-advice",
      adoption: "unknown",
      validationStatus: "not-run",
    }, false, dataDir)).toEqual({ kind: "noop", reason: "disabled" });
    expect(() => statSync(join(dataDir, ".advisor-outcomes-key"))).toThrow();

    expect(await recordAdvisorOutcome({
      sessionId,
      adviceId: "not-issued",
      adoption: "unknown",
      validationStatus: "not-run",
    }, true, dataDir)).toEqual({ kind: "noop", reason: "unknown-advice" });
  });

  test("advice IDs cannot cross session boundaries", async () => {
    const { dataDir, sessionId } = await makeSession("outcome-owner");
    await initializeAdvisorSession("outcome-other", dataDir);
    await issueAdvisorAdvice(sessionId, "private-advice-id", "advice", "follow-up", dataDir);
    expect(await recordAdvisorOutcome({
      sessionId: "outcome-other",
      adviceId: "private-advice-id",
      adoption: "followed",
      validationStatus: "passed",
    }, true, dataDir)).toEqual({ kind: "noop", reason: "unknown-advice" });
  });
});
