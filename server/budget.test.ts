import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  consumeAdvisorCall,
  getAdvisorBudgetStatus,
  releaseAdvisorCall,
  reserveAdvisorCall,
} from "./budget.js";
import { initializeAdvisorSession } from "./store.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

async function makeSession(sessionId = "session-budget") {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-budget-test-"));
  roots.push(dataDir);
  await initializeAdvisorSession(sessionId, dataDir);
  return { dataDir, sessionId };
}

describe("advisor call budget", () => {
  test("reserves, consumes, and reports remaining calls", async () => {
    const { dataDir, sessionId } = await makeSession();
    const reservation = await reserveAdvisorCall(sessionId, "tool-1", 2, dataDir);
    expect(reservation).toMatchObject({ ok: true, remaining: 1 });
    if (!reservation.ok) throw new Error("reservation failed");

    const consumed = await consumeAdvisorCall(sessionId, reservation.reservation, 2, dataDir);
    expect(consumed).toMatchObject({ ok: true, remaining: 1 });
    expect(await getAdvisorBudgetStatus(sessionId, 2, dataDir)).toEqual({
      consumed: 1,
      reserved: 0,
      remaining: 1,
    });
  });

  test("hard budget exhausts at the configured call limit", async () => {
    const { dataDir, sessionId } = await makeSession();
    for (const callId of ["tool-1", "tool-2"]) {
      const reserved = await reserveAdvisorCall(sessionId, callId, 2, dataDir);
      expect(reserved.ok).toBe(true);
      if (reserved.ok) {
        expect((await consumeAdvisorCall(sessionId, reserved.reservation, 2, dataDir)).ok).toBe(true);
      }
    }
    expect(await reserveAdvisorCall(sessionId, "tool-3", 2, dataDir)).toMatchObject({
      ok: false,
      reason: "budget-exhausted",
      remaining: 0,
    });
  });

  test("serializes concurrent reservations so they cannot exceed the limit", async () => {
    const { dataDir, sessionId } = await makeSession();
    const results = await Promise.all([
      reserveAdvisorCall(sessionId, "parallel-a", 1, dataDir),
      reserveAdvisorCall(sessionId, "parallel-b", 1, dataDir),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok && result.reason === "budget-exhausted")).toHaveLength(1);
  });

  test("expired reservations cannot be consumed and can be replaced", async () => {
    const { dataDir, sessionId } = await makeSession();
    const first = await reserveAdvisorCall(sessionId, "tool-expired", 1, dataDir, 1_000);
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("reservation failed");

    expect(await consumeAdvisorCall(sessionId, first.reservation, 1, dataDir, 62_000)).toMatchObject({
      ok: false,
      reason: "reservation-expired",
    });
    expect(await reserveAdvisorCall(sessionId, "tool-retry", 1, dataDir, 62_001)).toMatchObject({ ok: true });
  });

  test("release refunds only an unconsumed reservation", async () => {
    const { dataDir, sessionId } = await makeSession();
    const reservation = await reserveAdvisorCall(sessionId, "tool-release", 1, dataDir);
    expect(reservation.ok).toBe(true);
    if (!reservation.ok) throw new Error("reservation failed");

    await releaseAdvisorCall(sessionId, reservation.reservation, dataDir);
    expect(await getAdvisorBudgetStatus(sessionId, 1, dataDir)).toEqual({
      consumed: 0,
      reserved: 0,
      remaining: 1,
    });
  });

  test("isolates budgets by session and fails closed when SessionStart state is absent", async () => {
    const { dataDir, sessionId } = await makeSession("session-one");
    const otherSessionId = "session-two";
    expect(await reserveAdvisorCall(otherSessionId, "tool-1", 1, dataDir)).toMatchObject({
      ok: false,
      reason: "state-unavailable",
    });
    expect(await reserveAdvisorCall(undefined, "tool-2", 1, dataDir)).toMatchObject({
      ok: false,
      reason: "session-context-unavailable",
    });
    expect(await reserveAdvisorCall(sessionId, "tool-3", 1, dataDir)).toMatchObject({ ok: true });
  });

  test("zero budget denies every provider call", async () => {
    const { dataDir, sessionId } = await makeSession();
    expect(await reserveAdvisorCall(sessionId, "tool-zero", 0, dataDir)).toMatchObject({
      ok: false,
      reason: "budget-exhausted",
      remaining: 0,
    });
  });
});
