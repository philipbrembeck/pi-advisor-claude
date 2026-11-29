import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { releaseAdvisorCall, reserveAdvisorCall } from "./budget.js";
import {
  FOLLOW_UP_MAX_DEPTH,
  FOLLOW_UP_TTL_MS,
  claimAdvisorFollowUp,
  isFollowUpOwnerAlive,
  clearAdvisorFollowUps,
  publishAdvisorFollowUp,
  releaseAdvisorFollowUpClaim,
} from "./follow-up.js";
import {
  initializeAdvisorSession,
  readAdvisorSessionState,
  recordAdvisorToolUse,
  recordAdvisorUserPrompt,
  SESSION_RESERVATION_TTL_MS,
  updateAdvisorSessionState,
} from "./store.js";

const roots: string[] = [];

afterEach(() => {
  clearAdvisorFollowUps();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function makeSession(sessionId: string) {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-follow-up-test-"));
  roots.push(dataDir);
  await initializeAdvisorSession(sessionId, dataDir);
  const reserved = await reserveAdvisorCall(sessionId, `seed-${sessionId}`, 10, dataDir);
  if (!reserved.ok) throw new Error("could not read initialized budget snapshot");
  return { dataDir, sessionId, markers: reserved.reservation.snapshot, reservation: reserved.reservation };
}

async function snapshot(dataDir: string, sessionId: string, callId: string) {
  const reserved = await reserveAdvisorCall(sessionId, callId, 10, dataDir);
  if (!reserved.ok) throw new Error("could not read budget snapshot");
  return reserved;
}

describe("Advisor follow-up cache", () => {
  test("only ESRCH proves an owner dead; permission and probe errors fail closed", () => {
    const denied = Object.assign(new Error("permission denied"), { code: "EPERM" });
    const unknown = Object.assign(new Error("probe failed"), { code: "EIO" });
    const missing = Object.assign(new Error("no such process"), { code: "ESRCH" });
    expect(isFollowUpOwnerAlive(123, () => { throw denied; })).toBe(true);
    expect(isFollowUpOwnerAlive(123, () => { throw unknown; })).toBe(true);
    expect(isFollowUpOwnerAlive(123, () => { throw missing; })).toBe(false);
    expect(isFollowUpOwnerAlive(0, () => undefined)).toBe(true);
  });

  test("keeps payload only in memory and publishes a fenced successor", async () => {
    const { dataDir, sessionId, markers, reservation } = await makeSession("follow-up-session");
    expect(await publishAdvisorFollowUp({
      sessionId,
      adviceId: "advice-1",
      model: "claude-opus-5-5",
      systemPrompt: "system",
      userPrompt: "initial question",
      assistantText: "first answer",
      markers,
    }, dataDir)).toBe(true);
    await releaseAdvisorCall(sessionId, reservation, dataDir);

    const afterInitial = await snapshot(dataDir, sessionId, "call-2");
    const claim = await claimAdvisorFollowUp(sessionId, "advice-1", afterInitial.reservation.snapshot, dataDir);
    expect(claim.ok).toBe(true);
    if (!claim.ok) throw new Error("follow-up claim failed");
    expect(claim.claim.payload.messages).toEqual([
      { role: "user", content: "initial question" },
      { role: "assistant", content: "first answer" },
    ]);

    expect(await publishAdvisorFollowUp({
      sessionId,
      adviceId: "advice-2",
      model: claim.claim.payload.model,
      systemPrompt: claim.claim.payload.systemPrompt,
      userPrompt: "one more detail?",
      assistantText: "second answer",
      markers: afterInitial.reservation.snapshot,
      previousClaim: claim.claim,
    }, dataDir)).toBe(true);
    await releaseAdvisorCall(sessionId, afterInitial.reservation, dataDir);

    const afterSuccessor = await snapshot(dataDir, sessionId, "call-3");
    const next = await claimAdvisorFollowUp(sessionId, "advice-2", afterSuccessor.reservation.snapshot, dataDir);
    expect(next.ok).toBe(true);
    if (next.ok) {
      expect(next.claim.payload.messages).toHaveLength(4);
      await releaseAdvisorCall(sessionId, afterSuccessor.reservation, dataDir);
    }
  });

  test("does not reclaim an in-flight claim solely because its timestamp is old", async () => {
    const { dataDir, sessionId, markers, reservation } = await makeSession("long-follow-up");
    await publishAdvisorFollowUp({
      sessionId,
      adviceId: "long-advice",
      model: "claude-opus-5-5",
      systemPrompt: "system",
      userPrompt: "question",
      assistantText: "answer",
      markers,
    }, dataDir);
    await releaseAdvisorCall(sessionId, reservation, dataDir);

    const firstBudget = await snapshot(dataDir, sessionId, "long-call-1");
    const firstClaim = await claimAdvisorFollowUp(sessionId, "long-advice", firstBudget.reservation.snapshot, dataDir);
    expect(firstClaim.ok).toBe(true);
    if (!firstClaim.ok) throw new Error("first claim failed");
    await updateAdvisorSessionState(sessionId, (state) => {
      if (state.followUpClaim) state.followUpClaim.claimedAt -= SESSION_RESERVATION_TTL_MS * 2;
    }, dataDir);

    const secondBudget = await snapshot(dataDir, sessionId, "long-call-2");
    expect(await claimAdvisorFollowUp(sessionId, "long-advice", secondBudget.reservation.snapshot, dataDir)).toMatchObject({
      ok: false,
      reason: "follow-up-in-progress",
    });
    await releaseAdvisorCall(sessionId, firstBudget.reservation, dataDir);
    await releaseAdvisorCall(sessionId, secondBudget.reservation, dataDir);
    await releaseAdvisorFollowUpClaim(sessionId, firstClaim.claim, dataDir);
  });

  test("reclaims a persisted claim only after its owner process is confirmed dead", async () => {
    const { dataDir, sessionId, markers, reservation } = await makeSession("dead-owner-follow-up");
    await publishAdvisorFollowUp({
      sessionId,
      adviceId: "dead-owner-advice",
      model: "claude-opus-5-5",
      systemPrompt: "system",
      userPrompt: "question",
      assistantText: "answer",
      markers,
    }, dataDir);
    await releaseAdvisorCall(sessionId, reservation, dataDir);

    const firstBudget = await snapshot(dataDir, sessionId, "dead-owner-call-1");
    const first = await claimAdvisorFollowUp(sessionId, "dead-owner-advice", firstBudget.reservation.snapshot, dataDir);
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("first claim failed");
    await updateAdvisorSessionState(sessionId, (state) => {
      if (state.followUpClaim) state.followUpClaim.ownerPid = 99_999_999;
    }, dataDir);

    const secondBudget = await snapshot(dataDir, sessionId, "dead-owner-call-2");
    const replacement = await claimAdvisorFollowUp(
      sessionId,
      "dead-owner-advice",
      secondBudget.reservation.snapshot,
      dataDir,
    );
    expect(replacement.ok).toBe(true);
    if (!replacement.ok) throw new Error("dead-owner claim was not reclaimed");
    await releaseAdvisorFollowUpClaim(sessionId, first.claim, dataDir);
    const state = await readAdvisorSessionState(sessionId, dataDir);
    expect(state?.followUpClaim?.nonce).toBe(replacement.claim.nonce);

    await releaseAdvisorCall(sessionId, firstBudget.reservation, dataDir);
    await releaseAdvisorCall(sessionId, secondBudget.reservation, dataDir);
    await releaseAdvisorFollowUpClaim(sessionId, replacement.claim, dataDir);
  });

  test("serializes claims so one predecessor cannot be followed concurrently", async () => {
    const { dataDir, sessionId, markers, reservation } = await makeSession("parallel-follow-up");
    await publishAdvisorFollowUp({
      sessionId,
      adviceId: "parallel-advice",
      model: "claude-sonnet-5-5",
      systemPrompt: "system",
      userPrompt: "question",
      assistantText: "answer",
      markers,
    }, dataDir);
    await releaseAdvisorCall(sessionId, reservation, dataDir);

    const current = await snapshot(dataDir, sessionId, "parallel-call");
    const claims = await Promise.all([
      claimAdvisorFollowUp(sessionId, "parallel-advice", current.reservation.snapshot, dataDir),
      claimAdvisorFollowUp(sessionId, "parallel-advice", current.reservation.snapshot, dataDir),
    ]);
    expect(claims.filter((result) => result.ok)).toHaveLength(1);
    expect(claims.filter((result) => !result.ok && result.reason === "follow-up-in-progress")).toHaveLength(1);
    await releaseAdvisorCall(sessionId, current.reservation, dataDir);
  });

  test("allows two intervening non-Advisor tools and expires on the third", async () => {
    const { dataDir, sessionId, markers, reservation } = await makeSession("tool-count-follow-up");
    await publishAdvisorFollowUp({
      sessionId,
      adviceId: "tool-count-advice",
      model: "claude-opus-5-5",
      systemPrompt: "system",
      userPrompt: "question",
      assistantText: "answer",
      markers,
    }, dataDir);
    await releaseAdvisorCall(sessionId, reservation, dataDir);

    await recordAdvisorToolUse(sessionId, "other-tool-1", "Bash", dataDir);
    await recordAdvisorToolUse(sessionId, "other-tool-2", "Read", dataDir);
    const afterTwo = await snapshot(dataDir, sessionId, "tool-count-call-1");
    const stillAvailable = await claimAdvisorFollowUp(
      sessionId,
      "tool-count-advice",
      afterTwo.reservation.snapshot,
      dataDir,
    );
    expect(stillAvailable.ok).toBe(true);
    await recordAdvisorToolUse(sessionId, "other-tool-3", "Edit", dataDir);
    if (stillAvailable.ok) {
      expect(await publishAdvisorFollowUp({
        sessionId,
        adviceId: "late-tool-successor",
        model: stillAvailable.claim.payload.model,
        systemPrompt: stillAvailable.claim.payload.systemPrompt,
        userPrompt: "follow-up question",
        assistantText: "late answer",
        markers: afterTwo.reservation.snapshot,
        previousClaim: stillAvailable.claim,
      }, dataDir)).toBe(false);
    }
    await releaseAdvisorCall(sessionId, afterTwo.reservation, dataDir);

    const afterThree = await snapshot(dataDir, sessionId, "tool-count-call-2");
    expect(await claimAdvisorFollowUp(
      sessionId,
      "tool-count-advice",
      afterThree.reservation.snapshot,
      dataDir,
    )).toMatchObject({ ok: false, reason: "follow-up-stale" });
    await releaseAdvisorCall(sessionId, afterThree.reservation, dataDir);
  });

  test("new turns fence late completions and prevent follow-up reuse", async () => {
    const { dataDir, sessionId, markers, reservation } = await makeSession("stale-follow-up");
    await publishAdvisorFollowUp({
      sessionId,
      adviceId: "stale-advice",
      model: "claude-opus-5-5",
      systemPrompt: "system",
      userPrompt: "question",
      assistantText: "answer",
      markers,
    }, dataDir);
    await releaseAdvisorCall(sessionId, reservation, dataDir);

    const current = await snapshot(dataDir, sessionId, "stale-call");
    const claim = await claimAdvisorFollowUp(sessionId, "stale-advice", current.reservation.snapshot, dataDir);
    expect(claim.ok).toBe(true);
    if (!claim.ok) throw new Error("claim failed");

    await recordAdvisorUserPrompt(sessionId, "new-prompt", dataDir);
    expect(await publishAdvisorFollowUp({
      sessionId,
      adviceId: "late-successor",
      model: "claude-opus-5-5",
      systemPrompt: "system",
      userPrompt: "follow-up",
      assistantText: "late answer",
      markers: current.reservation.snapshot,
      previousClaim: claim.claim,
    }, dataDir)).toBe(false);
    await releaseAdvisorCall(sessionId, current.reservation, dataDir);

    const latest = await snapshot(dataDir, sessionId, "new-turn-call");
    expect(await claimAdvisorFollowUp(sessionId, "stale-advice", latest.reservation.snapshot, dataDir)).toMatchObject({
      ok: false,
      reason: "follow-up-stale",
    });
    await releaseAdvisorCall(sessionId, latest.reservation, dataDir);
  });

  test("allows at most three follow-ups and expires five minutes after the last answer", async () => {
    const { dataDir, sessionId, markers, reservation } = await makeSession("depth-follow-up");
    const startedAt = Date.now();
    await publishAdvisorFollowUp({
      sessionId,
      adviceId: "depth-0",
      model: "claude-opus-5-5",
      systemPrompt: "system",
      userPrompt: "question",
      assistantText: "answer",
      markers,
    }, dataDir, startedAt);
    await releaseAdvisorCall(sessionId, reservation, dataDir);

    let predecessor = "depth-0";
    for (let depth = 1; depth <= FOLLOW_UP_MAX_DEPTH; depth += 1) {
      const reserved = await snapshot(dataDir, sessionId, `depth-call-${depth}`);
      const claimed = await claimAdvisorFollowUp(sessionId, predecessor, reserved.reservation.snapshot, dataDir);
      expect(claimed.ok).toBe(true);
      if (!claimed.ok) throw new Error(`claim failed at depth ${depth}`);
      const nextId = `depth-${depth}`;
      expect(await publishAdvisorFollowUp({
        sessionId,
        adviceId: nextId,
        model: claimed.claim.payload.model,
        systemPrompt: claimed.claim.payload.systemPrompt,
        userPrompt: `question ${depth}`,
        assistantText: `answer ${depth}`,
        markers: reserved.reservation.snapshot,
        previousClaim: claimed.claim,
      }, dataDir, startedAt + depth)).toBe(true);
      await releaseAdvisorCall(sessionId, reserved.reservation, dataDir);
      predecessor = nextId;
    }
    expect(FOLLOW_UP_MAX_DEPTH).toBe(3);
    const depthLimit = await snapshot(dataDir, sessionId, "depth-limit-call");
    expect(await claimAdvisorFollowUp(sessionId, predecessor, depthLimit.reservation.snapshot, dataDir)).toMatchObject({
      ok: false,
      reason: "follow-up-limit",
    });
    await releaseAdvisorCall(sessionId, depthLimit.reservation, dataDir);

    const ttlSession = await makeSession("ttl-follow-up");
    const ttlNow = Date.now();
    expect(await publishAdvisorFollowUp({
      sessionId: ttlSession.sessionId,
      adviceId: "ttl-advice",
      model: "claude-opus-5-5",
      systemPrompt: "system",
      userPrompt: "question",
      assistantText: "answer",
      markers: ttlSession.markers,
    }, ttlSession.dataDir, ttlNow)).toBe(true);
    await releaseAdvisorCall(ttlSession.sessionId, ttlSession.reservation, ttlSession.dataDir);
    const expiredSnapshot = await snapshot(
      ttlSession.dataDir,
      ttlSession.sessionId,
      "ttl-expiry-call",
    );
    expect(await claimAdvisorFollowUp(
      ttlSession.sessionId,
      "ttl-advice",
      expiredSnapshot.reservation.snapshot,
      ttlSession.dataDir,
      ttlNow + FOLLOW_UP_TTL_MS + 1,
    )).toMatchObject({ ok: false, reason: "follow-up-unavailable" });
    await releaseAdvisorCall(ttlSession.sessionId, expiredSnapshot.reservation, ttlSession.dataDir);
  });
});
