import { randomUUID } from "node:crypto";
import {
  SESSION_RESERVATION_TTL_MS,
  SessionStoreError,
  isAdvisorSessionTrackingFailed,
  updateAdvisorSessionState,
} from "./store.js";
import type { AdvisorSessionStateFile } from "./store.js";

export type BudgetSkipReason =
  | "session-context-unavailable"
  | "session-context-changed"
  | "state-unavailable"
  | "budget-exhausted"
  | "duplicate-call"
  | "reservation-expired";

export interface BudgetSnapshot {
  turnMarker: number;
  promptId?: string;
  nonAdvisorToolCalls: number;
  followUpRevision: number;
}

export interface AdvisorCallReservation {
  callId: string;
  nonce: string;
  snapshot: BudgetSnapshot;
}

export type ReserveBudgetResult =
  | { ok: true; reservation: AdvisorCallReservation; remaining: number }
  | { ok: false; reason: BudgetSkipReason; remaining?: number };

export type ConsumeBudgetResult =
  | { ok: true; snapshot: BudgetSnapshot; remaining: number }
  | { ok: false; reason: BudgetSkipReason; remaining?: number };

const snapshot = (state: AdvisorSessionStateFile): BudgetSnapshot => {
  const promptId = state.promptIds.at(-1);
  return {
    turnMarker: state.turnMarker,
    nonAdvisorToolCalls: state.nonAdvisorToolCalls,
    followUpRevision: state.followUpRevision,
    ...(promptId ? { promptId } : {}),
  };
};

const remaining = (state: AdvisorSessionStateFile, limit: number) =>
  Math.max(0, limit - state.consumedCalls - Object.keys(state.reservations).length);

const pruneReservations = (state: AdvisorSessionStateFile, now: number) => {
  for (const [callId, reservation] of Object.entries(state.reservations)) {
    if (now - reservation.reservedAt > SESSION_RESERVATION_TTL_MS) {
      delete state.reservations[callId];
    }
  }
};

const invalidLimit = (limit: number): boolean =>
  !Number.isSafeInteger(limit) || limit < 0;

const stateUnavailable = (): ReserveBudgetResult => ({
  ok: false,
  reason: "state-unavailable",
});

export async function reserveAdvisorCall(
  sessionId: string | undefined,
  callId: string | undefined,
  limit: number,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
  now = Date.now(),
): Promise<ReserveBudgetResult> {
  if (!sessionId || !callId) {
    return { ok: false, reason: "session-context-unavailable" };
  }
  if (invalidLimit(limit)) return stateUnavailable();

  try {
    if (isAdvisorSessionTrackingFailed(sessionId, dataDir)) {
      return { ok: false, reason: "session-context-unavailable" };
    }
    return await updateAdvisorSessionState(sessionId, (state) => {
      pruneReservations(state, now);
      if (isAdvisorSessionTrackingFailed(sessionId, dataDir)) {
        return { ok: false, reason: "session-context-unavailable" };
      }
      if (state.consumedCallIds.includes(callId) || state.reservations[callId]) {
        return { ok: false, reason: "duplicate-call", remaining: remaining(state, limit) };
      }
      if (state.consumedCalls + Object.keys(state.reservations).length >= limit) {
        return { ok: false, reason: "budget-exhausted", remaining: remaining(state, limit) };
      }

      const nonce = randomUUID();
      state.reservations[callId] = { nonce, reservedAt: now };
      return {
        ok: true,
        reservation: { callId, nonce, snapshot: snapshot(state) },
        remaining: remaining(state, limit),
      };
    }, dataDir, now);
  } catch {
    return stateUnavailable();
  }
}

/** Persist the charge before sending a provider request; failures afterward are not refunded. */
export async function consumeAdvisorCall(
  sessionId: string,
  reservation: AdvisorCallReservation,
  limit: number,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
  now = Date.now(),
): Promise<ConsumeBudgetResult> {
  if (invalidLimit(limit)) {
    return { ok: false, reason: "state-unavailable" };
  }

  try {
    return await updateAdvisorSessionState(sessionId, (state) => {
      pruneReservations(state, now);
      if (isAdvisorSessionTrackingFailed(sessionId, dataDir)) {
        const trackedReservation = state.reservations[reservation.callId];
        if (trackedReservation?.nonce === reservation.nonce) delete state.reservations[reservation.callId];
        return { ok: false, reason: "session-context-unavailable", remaining: remaining(state, limit) };
      }
      if (state.consumedCallIds.includes(reservation.callId)) {
        return { ok: false, reason: "duplicate-call", remaining: remaining(state, limit) };
      }
      const pending = state.reservations[reservation.callId];
      if (!pending || pending.nonce !== reservation.nonce) {
        return { ok: false, reason: "reservation-expired", remaining: remaining(state, limit) };
      }
      if (
        state.turnMarker !== reservation.snapshot.turnMarker ||
        state.promptIds.at(-1) !== reservation.snapshot.promptId ||
        state.nonAdvisorToolCalls !== reservation.snapshot.nonAdvisorToolCalls ||
        state.followUpRevision !== reservation.snapshot.followUpRevision
      ) {
        delete state.reservations[reservation.callId];
        return { ok: false, reason: "session-context-changed", remaining: remaining(state, limit) };
      }
      if (state.consumedCalls + Object.keys(state.reservations).length > limit) {
        delete state.reservations[reservation.callId];
        return { ok: false, reason: "budget-exhausted", remaining: remaining(state, limit) };
      }

      delete state.reservations[reservation.callId];
      state.consumedCalls += 1;
      state.consumedCallIds.push(reservation.callId);
      state.consumedCallIds.splice(0, Math.max(0, state.consumedCallIds.length - 256));
      return { ok: true, snapshot: snapshot(state), remaining: remaining(state, limit) };
    }, dataDir, now);
  } catch {
    return { ok: false, reason: "state-unavailable" };
  }
}

export async function releaseAdvisorCall(
  sessionId: string,
  reservation: AdvisorCallReservation,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
  now = Date.now(),
): Promise<void> {
  try {
    await updateAdvisorSessionState(sessionId, (state) => {
      if (state.reservations[reservation.callId]?.nonce === reservation.nonce) {
        delete state.reservations[reservation.callId];
      }
    }, dataDir, now);
  } catch {
    // An unconsumed reservation expires automatically if it cannot be released.
  }
}

export async function getAdvisorBudgetStatus(
  sessionId: string,
  limit: number,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
  now = Date.now(),
): Promise<{ consumed: number; reserved: number; remaining: number }> {
  if (invalidLimit(limit)) throw new SessionStoreError("Invalid Advisor budget limit.");
  const result = await updateAdvisorSessionState(sessionId, (state) => {
    pruneReservations(state, now);
    return {
      consumed: state.consumedCalls,
      reserved: Object.keys(state.reservations).length,
      remaining: Math.max(0, limit - state.consumedCalls - Object.keys(state.reservations).length),
    };
  }, dataDir, now);
  return result;
}
