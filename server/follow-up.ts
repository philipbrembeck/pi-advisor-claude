import { createHash, randomUUID } from "node:crypto";
import {
  MAX_FOLLOW_UPS_PER_SESSION,
  MAX_FOLLOW_UP_MESSAGES,
  MAX_FOLLOW_UP_PAYLOAD_BYTES,
  updateAdvisorSessionState,
} from "./store.js";
import type { StoredFollowUpClaim } from "./store.js";
import type { BudgetSnapshot } from "./budget.js";

export const FOLLOW_UP_TTL_MS = 5 * 60 * 1000;
export const FOLLOW_UP_MAX_DEPTH = 3;

export type FollowUpSkipReason =
  | "follow-up-unavailable"
  | "follow-up-stale"
  | "follow-up-limit"
  | "follow-up-in-progress";

export interface FollowUpMessage {
  role: "user" | "assistant";
  content: string;
}

interface CachedFollowUpPayload {
  sessionId: string;
  adviceId: string;
  depth: number;
  expiresAt: number;
  model: string;
  systemPrompt: string;
  messages: FollowUpMessage[];
  turnMarker: number;
  promptId?: string;
  nonAdvisorToolCalls: number;
  revision: number;
}

export interface FollowUpClaim {
  adviceId: string;
  nonce: string;
  payload: Omit<CachedFollowUpPayload, "adviceId">;
}

const entries = new Map<string, CachedFollowUpPayload>();
const hashAdviceId = (adviceId: string): string =>
  createHash("sha256").update(adviceId, "utf8").digest("hex");

export function isFollowUpOwnerAlive(
  pid: number,
  probe: (pid: number) => void = (targetPid) => { process.kill(targetPid, 0); },
): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    probe(pid);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const pruneExpired = (now: number): void => {
  for (const [adviceId, payload] of entries) {
    if (now >= payload.expiresAt) entries.delete(adviceId);
  }
};

const markerMatches = (payload: CachedFollowUpPayload, markers: BudgetSnapshot): boolean =>
  payload.turnMarker === markers.turnMarker &&
  payload.promptId === markers.promptId &&
  markers.nonAdvisorToolCalls >= payload.nonAdvisorToolCalls &&
  markers.nonAdvisorToolCalls - payload.nonAdvisorToolCalls < 3 &&
  payload.revision === markers.followUpRevision;

export async function claimAdvisorFollowUp(
  sessionId: string,
  adviceId: string,
  currentMarkers: BudgetSnapshot,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
  now = Date.now(),
): Promise<{ ok: true; claim: FollowUpClaim } | { ok: false; reason: FollowUpSkipReason }> {
  pruneExpired(now);
  const payload = entries.get(adviceId);
  if (!payload || payload.sessionId !== sessionId) {
    let activeClaim = false;
    try {
      await updateAdvisorSessionState(sessionId, (state) => {
        const existing = state.followUpClaim;
        if (!existing) return;
        if (isFollowUpOwnerAlive(existing.ownerPid)) {
          activeClaim = existing.adviceIdHash === hashAdviceId(adviceId);
        } else {
          delete state.followUpClaim;
        }
      }, dataDir, now);
    } catch {
      return { ok: false, reason: "follow-up-stale" };
    }
    return {
      ok: false,
      reason: activeClaim ? "follow-up-in-progress" : "follow-up-unavailable",
    };
  }
  if (payload.depth >= FOLLOW_UP_MAX_DEPTH) {
    return { ok: false, reason: "follow-up-limit" };
  }
  if (!markerMatches(payload, currentMarkers)) {
    entries.delete(adviceId);
    return { ok: false, reason: "follow-up-stale" };
  }

  const { adviceId: _adviceId, ...snapshot } = structuredClone(payload);
  const nonce = randomUUID();
  let failureReason: FollowUpSkipReason = "follow-up-stale";
  try {
    const claimed = await updateAdvisorSessionState(sessionId, (state) => {
      const existing = state.followUpClaim;
      if (existing && !isFollowUpOwnerAlive(existing.ownerPid)) {
        delete state.followUpClaim;
      }
      if (
        state.turnMarker !== currentMarkers.turnMarker ||
        state.promptIds.at(-1) !== currentMarkers.promptId ||
        state.nonAdvisorToolCalls !== currentMarkers.nonAdvisorToolCalls ||
        state.followUpRevision !== currentMarkers.followUpRevision ||
        state.turnMarker !== payload.turnMarker ||
        state.promptIds.at(-1) !== payload.promptId ||
        state.nonAdvisorToolCalls < payload.nonAdvisorToolCalls ||
        state.nonAdvisorToolCalls - payload.nonAdvisorToolCalls >= 3 ||
        state.followUpRevision !== payload.revision
      ) {
        return false;
      }
      if (state.followUpClaim) {
        failureReason = "follow-up-in-progress";
        return false;
      }
      state.followUpClaim = {
        adviceIdHash: hashAdviceId(adviceId),
        nonce,
        ownerPid: process.pid,
        revision: payload.revision,
        claimedAt: now,
      } satisfies StoredFollowUpClaim;
      return true;
    }, dataDir, now);
    if (!claimed) {
      return { ok: false, reason: failureReason };
    }
  } catch {
    try {
      await updateAdvisorSessionState(sessionId, (state) => {
        if (
          state.followUpClaim?.nonce === nonce &&
          state.followUpClaim.ownerPid === process.pid &&
          state.followUpClaim.adviceIdHash === hashAdviceId(adviceId)
        ) {
          delete state.followUpClaim;
        }
      }, dataDir, now);
    } catch {
      // If the store remains unavailable, later calls fail closed on the claim.
    }
    return { ok: false, reason: "follow-up-stale" };
  }

  return { ok: true, claim: { adviceId, nonce, payload: snapshot } };
}

export async function releaseAdvisorFollowUpClaim(
  sessionId: string,
  claim: FollowUpClaim,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
  now = Date.now(),
): Promise<void> {
  try {
    await updateAdvisorSessionState(sessionId, (state) => {
      if (
        state.followUpClaim?.nonce === claim.nonce &&
        state.followUpClaim.ownerPid === process.pid &&
        state.followUpClaim.adviceIdHash === hashAdviceId(claim.adviceId)
      ) {
        delete state.followUpClaim;
      }
    }, dataDir, now);
  } catch {
    // A dead owner can be reclaimed after the liveness probe confirms it has exited.
  }
}

export interface PublishAdvisorFollowUpInput {
  sessionId: string;
  adviceId: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  assistantText: string;
  markers: BudgetSnapshot;
  previousClaim?: FollowUpClaim;
}

/**
 * Publishes only while the durable turn/tool/revision markers still match.
 * Payload text stays in this MCP process and is lost when it restarts.
 */
export async function publishAdvisorFollowUp(
  input: PublishAdvisorFollowUpInput,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
  now = Date.now(),
): Promise<boolean> {
  const previous = input.previousClaim?.payload;
  const depth = previous ? previous.depth + 1 : 0;
  const messages: FollowUpMessage[] = [
    ...(previous?.messages ?? []),
    { role: "user", content: input.userPrompt },
    { role: "assistant", content: input.assistantText },
  ];
  if (
    depth > FOLLOW_UP_MAX_DEPTH ||
    messages.length > MAX_FOLLOW_UP_MESSAGES ||
    Buffer.byteLength(JSON.stringify(messages), "utf8") > MAX_FOLLOW_UP_PAYLOAD_BYTES
  ) {
    if (input.previousClaim) {
      await releaseAdvisorFollowUpClaim(input.sessionId, input.previousClaim, dataDir, now);
    }
    return false;
  }

  let nextRevision: number | undefined;
  try {
    nextRevision = await updateAdvisorSessionState(input.sessionId, (state) => {
      const claim = state.followUpClaim;
      const ownsClaim = input.previousClaim !== undefined &&
        claim?.nonce === input.previousClaim.nonce &&
        claim.ownerPid === process.pid &&
        claim.adviceIdHash === hashAdviceId(input.previousClaim.adviceId);
      if (input.previousClaim && !ownsClaim) return undefined;
      if (!input.previousClaim && claim && isFollowUpOwnerAlive(claim.ownerPid)) return undefined;
      if (claim && !ownsClaim && !isFollowUpOwnerAlive(claim.ownerPid)) {
        delete state.followUpClaim;
      }
      if (
        state.turnMarker !== input.markers.turnMarker ||
        state.promptIds.at(-1) !== input.markers.promptId ||
        state.nonAdvisorToolCalls !== input.markers.nonAdvisorToolCalls ||
        state.followUpRevision !== input.markers.followUpRevision
      ) {
        if (ownsClaim) delete state.followUpClaim;
        return undefined;
      }
      if (ownsClaim) delete state.followUpClaim;
      if (state.followUpRevision >= Number.MAX_SAFE_INTEGER) return undefined;
      state.followUpRevision += 1;
      return state.followUpRevision;
    }, dataDir, now);
  } catch {
    if (input.previousClaim) {
      await releaseAdvisorFollowUpClaim(input.sessionId, input.previousClaim, dataDir, now);
    }
    return false;
  }
  if (nextRevision === undefined) return false;

  for (const [adviceId, payload] of entries) {
    if (payload.sessionId === input.sessionId) entries.delete(adviceId);
  }
  entries.set(input.adviceId, {
    sessionId: input.sessionId,
    adviceId: input.adviceId,
    depth,
    expiresAt: now + FOLLOW_UP_TTL_MS,
    model: input.model,
    systemPrompt: input.systemPrompt,
    messages,
    turnMarker: input.markers.turnMarker,
    ...(input.markers.promptId ? { promptId: input.markers.promptId } : {}),
    nonAdvisorToolCalls: input.markers.nonAdvisorToolCalls,
    revision: nextRevision,
  });
  pruneExpired(now);
  while (entries.size > MAX_FOLLOW_UPS_PER_SESSION) {
    const oldest = [...entries.entries()].sort((left, right) => left[1].expiresAt - right[1].expiresAt)[0];
    if (!oldest) break;
    entries.delete(oldest[0]);
  }
  return true;
}

export function clearAdvisorFollowUps(): void {
  entries.clear();
}

export function advisorFollowUpCacheSize(): number {
  return entries.size;
}
