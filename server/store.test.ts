import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  canonicalAdvisorArguments,
  cleanupExpiredHandoffs,
  initializeAdvisorSession,
  consumeHandoffRecord,
  createHandoffToken,
  EXPECTED_ADVISOR_TOOL_NAME,
  HANDOFF_TTL_MS,
  hashAdvisorArguments,
  HandoffStoreError,
  MAX_HANDOFF_BYTES,
  SessionStoreError,
  SESSION_LOCK_TTL_MS,
  updateAdvisorSessionState,
  writeHandoffRecord,
} from "./store.js";
import type { HandoffRecord, UserAdvisorArguments } from "./store.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeDataDir() {
  const root = mkdtempSync(join(tmpdir(), "pi-advisor-handoff-test-"));
  roots.push(root);
  return root;
}

function makeRecord(
  userArguments: UserAdvisorArguments,
  overrides: Partial<HandoffRecord> = {},
): HandoffRecord {
  return {
    version: 1,
    sessionId: "session-123",
    toolUseId: "toolu-456",
    toolName: EXPECTED_ADVISOR_TOOL_NAME,
    inputHash: hashAdvisorArguments(userArguments)!,
    createdAt: Date.now(),
    ...overrides,
  };
}

function consume(
  token: string,
  userArguments: UserAdvisorArguments,
  dataDir: string,
  overrides: Partial<Parameters<typeof consumeHandoffRecord>[1]> = {},
) {
  return consumeHandoffRecord(
    token,
    {
      sessionId: "session-123",
      toolName: EXPECTED_ADVISOR_TOOL_NAME,
      userArguments,
      ...overrides,
    },
    dataDir,
  );
}

describe("canonicalAdvisorArguments", () => {
  test("hashes only user-authored fields in stable order", () => {
    expect(
      canonicalAdvisorArguments({
        draft: "draft",
        question: "question",
        context: "forged context",
        activeModel: "forged model",
        sessionId: "forged session",
        handoffToken: "forged token",
        futureField: "ignored by the tool schema",
      }),
    ).toBe('{"question":"question","draft":"draft"}');
  });

  test("normalizes absent/undefined optional fields and default false", () => {
    expect(hashAdvisorArguments({ question: "review" })).toBe(
      hashAdvisorArguments({ question: "review", force: false, draft: undefined }),
    );
  });

  test("rejects invalid known field types and too-large argument values", () => {
    expect(canonicalAdvisorArguments({ question: "review", force: "true" })).toBeUndefined();
    expect(canonicalAdvisorArguments({ draft: 42 })).toBeUndefined();
    expect(canonicalAdvisorArguments({ question: "x".repeat(600_000) })).toBeUndefined();
  });
});

describe("session state initialization", () => {
  test("initializes once, preserves budget state on resume, and refuses a missing established state directory", async () => {
    const dataDir = makeDataDir();
    const sessionId = "persistent-session";
    const initial = await initializeAdvisorSession(sessionId, dataDir);
    expect(initial.consumedCalls).toBe(0);

    await updateAdvisorSessionState(sessionId, (state) => {
      state.consumedCalls = 2;
    }, dataDir);
    const resumed = await Promise.all([
      initializeAdvisorSession(sessionId, dataDir),
      initializeAdvisorSession(sessionId, dataDir),
    ]);
    expect(resumed.map((state) => state.consumedCalls)).toEqual([2, 2]);

    rmSync(join(dataDir, "sessions"), { recursive: true });
    await expect(initializeAdvisorSession(sessionId, dataDir)).rejects.toThrow(
      "Initialized session state is missing",
    );
  });

  test("fails closed without displacing an unrecoverable stale lock", async () => {
    const dataDir = makeDataDir();
    const sessionId = "stale-lock-session";
    const sessionsDir = join(dataDir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const key = createHash("sha256").update(sessionId).digest("hex");
    const lockPath = join(sessionsDir, `${key}.lock`);
    writeFileSync(lockPath, JSON.stringify({ pid: 99_999_999, nonce: "abandoned" }), "utf8");
    const staleTime = new Date(Date.now() - SESSION_LOCK_TTL_MS - 1_000);
    utimesSync(lockPath, staleTime, staleTime);

    await expect(initializeAdvisorSession(sessionId, dataDir)).rejects.toThrow(
      "refusing to displace an unverified owner",
    );
    expect(statSync(lockPath).isFile()).toBe(true);
  });

  test("fails closed on state without a marker and on corrupt existing state", async () => {
    const orphanedStateDir = makeDataDir();
    const sessionId = "orphaned-state";
    await initializeAdvisorSession(sessionId, orphanedStateDir);
    const key = createHash("sha256").update(sessionId).digest("hex");
    rmSync(join(orphanedStateDir, "session-initialization", `${key}.json`));
    await expect(initializeAdvisorSession(sessionId, orphanedStateDir)).rejects.toThrow(
      "state exists without an initialization marker",
    );

    const corruptStateDir = makeDataDir();
    await initializeAdvisorSession(sessionId, corruptStateDir);
    writeFileSync(join(corruptStateDir, "sessions", `${key}.json`), "{broken", "utf8");
    await expect(initializeAdvisorSession(sessionId, corruptStateDir)).rejects.toThrow(SessionStoreError);
  });
});

describe("handoff records", () => {
  test("writes and consumes matching metadata once", () => {
    const dataDir = makeDataDir();
    const userArguments = { question: "review this" };
    const token = createHandoffToken();
    const record = makeRecord(userArguments, {
      context: "Recent executor context",
      activeModel: "claude-sonnet-5-5",
    });

    writeHandoffRecord(token, record, dataDir);
    const handoffDirectory = join(dataDir, "advisor-handoffs");
    const handoffPath = join(handoffDirectory, `${createHash("sha256").update(token).digest("hex")}.json`);
    if (process.platform !== "win32") {
      expect(statSync(handoffDirectory).mode & 0o777).toBe(0o700);
      expect(statSync(handoffPath).mode & 0o777).toBe(0o600);
    }
    expect(consume(token, userArguments, dataDir)).toMatchObject({
      context: "Recent executor context",
      activeModel: "claude-sonnet-5-5",
      sessionId: "session-123",
    });
    expect(consume(token, userArguments, dataDir)).toBeUndefined();
  });

  test("binds metadata to session, exact MCP tool name, and canonical arguments", () => {
    const userArguments = { question: "original" };
    const cases: Array<{
      expected: Partial<Parameters<typeof consumeHandoffRecord>[1]>;
      userArguments: UserAdvisorArguments;
    }> = [
      { expected: { sessionId: "other-session" }, userArguments },
      { expected: { toolName: "mcp__plugin_other__ask_advisor" }, userArguments },
      { expected: {}, userArguments: { question: "mutated" } },
    ];

    for (const testCase of cases) {
      const dataDir = makeDataDir();
      const token = createHandoffToken();
      writeHandoffRecord(token, makeRecord(userArguments), dataDir);
      expect(consume(token, testCase.userArguments, dataDir, testCase.expected)).toBeUndefined();
    }
  });

  test("expires old records and rejects timestamps too far in the future", () => {
    const oldDir = makeDataDir();
    const userArguments = { draft: "proposal" };
    const oldToken = createHandoffToken();
    const oldCreatedAt = Date.now() - HANDOFF_TTL_MS - 1;
    writeHandoffRecord(oldToken, makeRecord(userArguments, { createdAt: oldCreatedAt }), oldDir);
    expect(consumeHandoffRecord(oldToken, {
      sessionId: "session-123",
      toolName: EXPECTED_ADVISOR_TOOL_NAME,
      userArguments,
    }, oldDir, Date.now())).toBeUndefined();

    const futureDir = makeDataDir();
    const futureToken = createHandoffToken();
    writeHandoffRecord(futureToken, makeRecord(userArguments, { createdAt: Date.now() + 120_000 }), futureDir);
    expect(consume(futureToken, userArguments, futureDir)).toBeUndefined();
  });

  test("allows at most one concurrent claim of the same handoff token", async () => {
    const dataDir = makeDataDir();
    const userArguments = { question: "one consultation" };
    const token = createHandoffToken();
    writeHandoffRecord(token, makeRecord(userArguments, { context: "private context" }), dataDir);

    const results = await Promise.all([
      Promise.resolve().then(() => consume(token, userArguments, dataDir)),
      Promise.resolve().then(() => consume(token, userArguments, dataDir)),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test("returns no record for corrupt or oversized files", () => {
    const dataDir = makeDataDir();
    const token = createHandoffToken();
    const directory = join(dataDir, "advisor-handoffs");
    mkdirSync(directory, { recursive: true });
    const path = join(directory, `${createHash("sha256").update(token).digest("hex")}.json`);
    writeFileSync(path, "not-json", "utf8");
    expect(consume(token, { question: "review" }, dataDir)).toBeUndefined();

    const largeToken = createHandoffToken();
    const largePath = join(directory, `${createHash("sha256").update(largeToken).digest("hex")}.json`);
    writeFileSync(largePath, "x".repeat(MAX_HANDOFF_BYTES + 1), "utf8");
    expect(consume(largeToken, { question: "review" }, dataDir)).toBeUndefined();
  });

  test("cleans abandoned expired records", () => {
    const dataDir = makeDataDir();
    const userArguments = { question: "expired handoff" };
    const token = createHandoffToken();
    writeHandoffRecord(token, makeRecord(userArguments), dataDir);
    const path = join(
      dataDir,
      "advisor-handoffs",
      `${createHash("sha256").update(token).digest("hex")}.json`,
    );
    const expired = new Date(Date.now() - HANDOFF_TTL_MS - 120_000);
    utimesSync(path, expired, expired);

    expect(cleanupExpiredHandoffs(dataDir)).toBe(1);
    expect(consume(token, userArguments, dataDir)).toBeUndefined();
  });

  test("fails writes closed when the plugin data directory is unavailable", () => {
    expect(() => writeHandoffRecord(createHandoffToken(), makeRecord({ question: "x" }), undefined))
      .toThrow(HandoffStoreError);
  });
});
