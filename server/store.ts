import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  opendirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  chmod as chmodAsync,
  mkdir as mkdirAsync,
  open as openAsync,
  readFile as readFileAsync,
  rename as renameAsync,
  stat as statAsync,
  unlink as unlinkAsync,
} from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

export const HANDOFF_TTL_MS = 5 * 60 * 1000;
export const MAX_HANDOFF_BYTES = 128 * 1024;
export const MAX_CONTEXT_CHARS = 15_000;
export const MAX_MODEL_ID_CHARS = 256;
export const EXPECTED_ADVISOR_TOOL_NAME =
  "mcp__plugin_pi-advisor-claude_advisor__ask_advisor";
export const EXPECTED_OUTCOME_TOOL_NAME =
  "mcp__plugin_pi-advisor-claude_advisor__record_advisor_outcome";

const MAX_CANONICAL_INPUT_BYTES = 512 * 1024;
const MAX_SESSION_ID_CHARS = 256;
const MAX_TOOL_USE_ID_CHARS = 256;
const CLOCK_SKEW_TOLERANCE_MS = 60_000;
const CLEANUP_SCAN_LIMIT = 128;
const USER_FIELDS = ["question", "draft", "followUpTo", "force"] as const;

export interface UserAdvisorArguments {
  question?: string;
  draft?: string;
  followUpTo?: string;
  force?: boolean;
}

export interface UserOutcomeArguments {
  adviceId: string;
  adoption: "followed" | "not-followed" | "unknown";
  validationStatus: "passed" | "failed" | "not-run" | "unknown";
}

export interface HandoffRecord {
  version: 1;
  sessionId: string;
  toolUseId: string;
  toolName: string;
  inputHash: string;
  createdAt: number;
  context?: string;
  activeModel?: string;
}

export interface ExpectedHandoff {
  sessionId: string;
  toolName: string;
  userArguments: UserAdvisorArguments | UserOutcomeArguments;
}

export class HandoffStoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HandoffStoreError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const isBoundedString = (value: unknown, maxLength: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= maxLength;

const tokenIsValid = (token: string): boolean =>
  /^[A-Za-z0-9_-]{40,64}$/u.test(token);

const hash = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

/**
 * Canonical user-controlled MCP fields shared by the hook and server.
 * Absent strings stay absent; absent `force` and `force: false` are equivalent.
 * Unknown and hook-reserved fields are deliberately excluded.
 */
export function canonicalAdvisorArguments(
  value: unknown,
): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const canonical: Record<string, string | boolean> = {};
  for (const key of USER_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      continue;
    }
    const field = value[key];
    if (field === undefined) {
      continue;
    }
    if (key === "force") {
      if (typeof field !== "boolean") {
        return undefined;
      }
      if (field) {
        canonical.force = true;
      }
      continue;
    }
    if (typeof field !== "string") {
      return undefined;
    }
    if (Buffer.byteLength(field, "utf8") > MAX_CANONICAL_INPUT_BYTES) {
      return undefined;
    }
    canonical[key] = field;
  }

  const serialized = JSON.stringify(canonical);
  return Buffer.byteLength(serialized, "utf8") <= MAX_CANONICAL_INPUT_BYTES
    ? serialized
    : undefined;
}

export function hashAdvisorArguments(value: unknown): string | undefined {
  const canonical = canonicalAdvisorArguments(value);
  return canonical === undefined ? undefined : hash(canonical);
}

export function canonicalOutcomeArguments(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const { adviceId, adoption, validationStatus } = value;
  if (
    !isBoundedString(adviceId, 256) ||
    !["followed", "not-followed", "unknown"].includes(String(adoption)) ||
    !["passed", "failed", "not-run", "unknown"].includes(String(validationStatus))
  ) {
    return undefined;
  }
  return JSON.stringify({ adviceId, adoption, validationStatus });
}

export function hashOutcomeArguments(value: unknown): string | undefined {
  const canonical = canonicalOutcomeArguments(value);
  return canonical === undefined ? undefined : hash(canonical);
}

const canonicalHandoffArguments = (toolName: string, value: unknown): string | undefined => {
  if (toolName === EXPECTED_ADVISOR_TOOL_NAME) return canonicalAdvisorArguments(value);
  if (toolName === EXPECTED_OUTCOME_TOOL_NAME) return canonicalOutcomeArguments(value);
  return undefined;
};

const handoffDirectory = (dataDir: string): string =>
  join(dataDir, "advisor-handoffs");

const handoffPath = (token: string, dataDir: string): string =>
  join(handoffDirectory(dataDir), `${hash(token)}.json`);

const requireDataDirectory = (dataDir: string | undefined): string => {
  if (!dataDir?.trim()) {
    throw new HandoffStoreError("CLAUDE_PLUGIN_DATA is unavailable; no handoff record was written.");
  }
  return dataDir;
};

const removeQuietly = (path: string): void => {
  try {
    unlinkSync(path);
  } catch {
    // Missing or already-consumed records are expected during cleanup.
  }
};

export function cleanupExpiredHandoffs(
  dataDir: string,
  now = Date.now(),
  scanLimit = CLEANUP_SCAN_LIMIT,
): number {
  const directory = handoffDirectory(dataDir);
  if (!existsSync(directory)) {
    return 0;
  }

  let removed = 0;
  let scanned = 0;
  let handle: ReturnType<typeof opendirSync> | undefined;
  try {
    handle = opendirSync(directory);
    while (scanned < scanLimit) {
      const entry = handle.readSync();
      if (!entry) break;
      scanned += 1;
      if (
        !entry.isFile() ||
        (!entry.name.endsWith(".json") && !entry.name.includes(".claim-") && !entry.name.startsWith(".tmp-"))
      ) {
        continue;
      }

      const path = join(directory, entry.name);
      try {
        if (now - statSync(path).mtimeMs > HANDOFF_TTL_MS + CLOCK_SKEW_TOLERANCE_MS) {
          unlinkSync(path);
          removed += 1;
        }
      } catch {
        // Another process may have claimed or removed the record.
      }
    }
  } catch {
    return removed;
  } finally {
    try {
      handle?.closeSync();
    } catch {
      // Directory may already be closed after iterator completion.
    }
  }

  return removed;
}

export function createHandoffToken(): string {
  return randomBytes(32).toString("base64url");
}

export function writeHandoffRecord(
  token: string,
  record: HandoffRecord,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
): void {
  const root = requireDataDirectory(dataDir);
  if (!tokenIsValid(token)) {
    throw new HandoffStoreError("Invalid handoff token; no record was written.");
  }
  if (
    !isBoundedString(record.sessionId, MAX_SESSION_ID_CHARS) ||
    !isBoundedString(record.toolUseId, MAX_TOOL_USE_ID_CHARS) ||
    ![EXPECTED_ADVISOR_TOOL_NAME, EXPECTED_OUTCOME_TOOL_NAME].includes(record.toolName) ||
    !/^[a-f0-9]{64}$/u.test(record.inputHash) ||
    !Number.isSafeInteger(record.createdAt) ||
    (record.context !== undefined && record.context.length > MAX_CONTEXT_CHARS) ||
    (record.activeModel !== undefined && record.activeModel.length > MAX_MODEL_ID_CHARS)
  ) {
    throw new HandoffStoreError("Invalid handoff record; no record was written.");
  }

  const directory = handoffDirectory(root);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  cleanupExpiredHandoffs(root, record.createdAt);

  const payload = JSON.stringify(record);
  if (Buffer.byteLength(payload, "utf8") > MAX_HANDOFF_BYTES) {
    throw new HandoffStoreError("Handoff record exceeded the configured size limit.");
  }

  const destination = handoffPath(token, root);
  const temporary = join(directory, `.tmp-${randomUUID()}`);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    writeFileSync(descriptor, payload, "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, destination);
    chmodSync(destination, 0o600);
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Preserve the original write error.
      }
    }
    removeQuietly(temporary);
    throw new HandoffStoreError("Could not persist handoff metadata.", { cause: error });
  }
}

const parseRecord = (value: unknown): HandoffRecord | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  if (
    value.version !== 1 ||
    !isBoundedString(value.sessionId, MAX_SESSION_ID_CHARS) ||
    !isBoundedString(value.toolUseId, MAX_TOOL_USE_ID_CHARS) ||
    ![EXPECTED_ADVISOR_TOOL_NAME, EXPECTED_OUTCOME_TOOL_NAME].includes(String(value.toolName)) ||
    typeof value.inputHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.inputHash) ||
    typeof value.createdAt !== "number" ||
    !Number.isSafeInteger(value.createdAt) ||
    (value.context !== undefined &&
      (typeof value.context !== "string" || value.context.length > MAX_CONTEXT_CHARS)) ||
    (value.activeModel !== undefined &&
      (typeof value.activeModel !== "string" || value.activeModel.length > MAX_MODEL_ID_CHARS))
  ) {
    return undefined;
  }

  return value as unknown as HandoffRecord;
};

/** Atomically claims a one-time handoff. A second concurrent/replayed claim gets no record. */
export function consumeHandoffRecord(
  token: string,
  expected: ExpectedHandoff,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
  now = Date.now(),
): HandoffRecord | undefined {
  if (!tokenIsValid(token) || !isBoundedString(expected.sessionId, MAX_SESSION_ID_CHARS)) {
    return undefined;
  }
  const canonical = canonicalHandoffArguments(expected.toolName, expected.userArguments);
  if (canonical === undefined || ![EXPECTED_ADVISOR_TOOL_NAME, EXPECTED_OUTCOME_TOOL_NAME].includes(expected.toolName)) {
    return undefined;
  }

  let root: string;
  try {
    root = requireDataDirectory(dataDir);
  } catch {
    return undefined;
  }

  const source = handoffPath(token, root);
  const claimed = `${source}.claim-${randomUUID()}`;
  try {
    renameSync(source, claimed);
  } catch {
    return undefined;
  }

  try {
    const stats = statSync(claimed);
    if (stats.size > MAX_HANDOFF_BYTES) {
      return undefined;
    }
    const parsed = parseRecord(JSON.parse(readFileSync(claimed, "utf8")));
    if (!parsed) {
      return undefined;
    }
    const age = now - parsed.createdAt;
    if (
      age > HANDOFF_TTL_MS ||
      age < -CLOCK_SKEW_TOLERANCE_MS ||
      parsed.sessionId !== expected.sessionId ||
      parsed.toolName !== expected.toolName ||
      parsed.inputHash !== hash(canonical)
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  } finally {
    removeQuietly(claimed);
  }
}

export const SESSION_STATE_MAX_BYTES = 4 * 1024 * 1024;
export const SESSION_LOCK_TTL_MS = 30_000;
export const SESSION_LOCK_WAIT_MS = 5_000;
export const SESSION_LOCK_RETRY_MS = 10;
export const SESSION_RESERVATION_TTL_MS = 60_000;
export const MAX_SESSION_HISTORY_IDS = 256;
export const MAX_FOLLOW_UPS_PER_SESSION = 32;
export const MAX_FOLLOW_UP_MESSAGES = 16;
export const MAX_FOLLOW_UP_PAYLOAD_BYTES = 1 * 1024 * 1024;

export interface StoredSessionReservation {
  nonce: string;
  reservedAt: number;
}

export interface StoredFollowUpClaim {
  adviceIdHash: string;
  nonce: string;
  ownerPid: number;
  revision: number;
  claimedAt: number;
}

export interface StoredIssuedAdvice {
  adviceHash: string;
  trigger: string;
  issuedAt: number;
}

export interface StoredOutcome {
  adoption: "followed" | "not-followed" | "unknown";
  adviceHash: string;
  recordedAt: number;
  trigger: string;
  validationStatus: "passed" | "failed" | "not-run" | "unknown";
}

export interface AdvisorSessionStateFile {
  version: 1;
  sessionId: string;
  initializedAt: number;
  updatedAt: number;
  consumedCalls: number;
  reservations: Record<string, StoredSessionReservation>;
  consumedCallIds: string[];
  turnMarker: number;
  promptIds: string[];
  nonAdvisorToolCalls: number;
  toolUseIds: string[];
  followUpRevision: number;
  followUpClaim?: StoredFollowUpClaim;
  issuedAdvice: Record<string, StoredIssuedAdvice>;
  outcomes: Record<string, StoredOutcome>;
}

export class SessionStoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SessionStoreError";
  }
}

interface SessionLock {
  lockPath: string;
  statePath: string;
  initializedPath: string;
  initializedDirectory: string;
  directory: string;
  identity: { dev: number | bigint; ino: number | bigint };
  file: Awaited<ReturnType<typeof openAsync>>;
}

const sessionPaths = (sessionId: string, dataDir: string) => {
  const directory = join(dataDir, "sessions");
  const initializedDirectory = join(dataDir, "session-initialization");
  const stem = hash(sessionId);
  return {
    directory,
    statePath: join(directory, `${stem}.json`),
    lockPath: join(directory, `${stem}.lock`),
    initializedDirectory,
    initializedPath: join(initializedDirectory, `${stem}.json`),
  };
};

const isErrno = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && "code" in error;

const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const processIsAlive = (pid: unknown): boolean => {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

const sameFileIdentity = (
  left: { dev: number | bigint; ino: number | bigint },
  right: { dev: number | bigint; ino: number | bigint },
): boolean => left.dev === right.dev && left.ino === right.ino;

const syncDirectoryAsync = async (directory: string): Promise<void> => {
  let handle: Awaited<ReturnType<typeof openAsync>> | undefined;
  try {
    handle = await openAsync(directory, "r");
    await handle.sync();
  } catch (error) {
    const code = isErrno(error) ? error.code : undefined;
    if (process.platform === "win32" && ["EINVAL", "EPERM", "EISDIR"].includes(code ?? "")) return;
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
};

const isUnrecoverableStaleSessionLock = async (path: string): Promise<boolean> => {
  const observed = await statAsync(path).catch(() => undefined);
  if (!observed || Date.now() - observed.mtimeMs <= SESSION_LOCK_TTL_MS) return false;

  let pid: unknown;
  try {
    const lockData: unknown = JSON.parse(await readFileAsync(path, "utf8"));
    pid = isRecord(lockData) ? lockData.pid : undefined;
  } catch {
    // A stale partial lock has no verifiable live owner.
  }
  if (processIsAlive(pid)) return false;

  const current = await statAsync(path).catch(() => undefined);
  return Boolean(current && sameFileIdentity(observed, current));
};

const acquireSessionLock = async (
  sessionId: string,
  dataDir: string,
): Promise<SessionLock> => {
  const paths = sessionPaths(sessionId, dataDir);
  await mkdirAsync(paths.directory, { recursive: true, mode: 0o700 });
  await chmodAsync(paths.directory, 0o700);
  const deadline = Date.now() + SESSION_LOCK_WAIT_MS;

  for (;;) {
    try {
      const file = await openAsync(paths.lockPath, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify({ pid: process.pid, nonce: randomUUID(), createdAt: Date.now() }));
        await file.sync();
        return { ...paths, identity: await file.stat(), file };
      } catch (error) {
        await file.close().catch(() => undefined);
        await unlinkAsync(paths.lockPath).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      if (!isErrno(error) || error.code !== "EEXIST") {
        throw new SessionStoreError("Could not acquire session state lock.", { cause: error });
      }
      if (await isUnrecoverableStaleSessionLock(paths.lockPath)) {
        throw new SessionStoreError(
          "A stale session state lock exists; refusing to displace an unverified owner.",
        );
      }
      if (Date.now() >= deadline) {
        throw new SessionStoreError("Timed out waiting for session state lock.");
      }
      await sleep(SESSION_LOCK_RETRY_MS);
    }
  }
};

const assertOwnsSessionLock = async (lock: SessionLock): Promise<void> => {
  const current = await statAsync(lock.lockPath).catch(() => undefined);
  if (!current || !sameFileIdentity(lock.identity, current)) {
    throw new SessionStoreError("Session state lock ownership changed; refusing to write.");
  }
};

const releaseSessionLock = async (lock: SessionLock): Promise<void> => {
  await lock.file.close().catch(() => undefined);
  const current = await statAsync(lock.lockPath).catch(() => undefined);
  if (current && sameFileIdentity(lock.identity, current)) {
    await unlinkAsync(lock.lockPath).catch(() => undefined);
  }
};

const freshSessionState = (sessionId: string, now: number): AdvisorSessionStateFile => ({
  version: 1,
  sessionId,
  initializedAt: now,
  updatedAt: now,
  consumedCalls: 0,
  reservations: {},
  consumedCallIds: [],
  turnMarker: 0,
  promptIds: [],
  nonAdvisorToolCalls: 0,
  toolUseIds: [],
  followUpRevision: 0,
  issuedAdvice: {},
  outcomes: {},
});

const validateSessionState = (
  value: unknown,
  sessionId: string,
): AdvisorSessionStateFile => {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    value.sessionId !== sessionId ||
    !isNonNegativeSafeInteger(value.initializedAt) ||
    !isNonNegativeSafeInteger(value.updatedAt) ||
    !isNonNegativeSafeInteger(value.consumedCalls) ||
    !isNonNegativeSafeInteger(value.turnMarker) ||
    !isNonNegativeSafeInteger(value.nonAdvisorToolCalls) ||
    !isNonNegativeSafeInteger(value.followUpRevision) ||
    !Array.isArray(value.consumedCallIds) ||
    !value.consumedCallIds.every((id) => typeof id === "string") ||
    !Array.isArray(value.promptIds) ||
    !value.promptIds.every((id) => typeof id === "string") ||
    !Array.isArray(value.toolUseIds) ||
    !value.toolUseIds.every((id) => typeof id === "string") ||
    !isRecord(value.reservations) ||
    !isRecord(value.issuedAdvice) ||
    !isRecord(value.outcomes)
  ) {
    throw new SessionStoreError("Session state is corrupt or does not match the active session.");
  }

  if (value.followUpClaim !== undefined) {
    const claim = value.followUpClaim;
    if (
      !isRecord(claim) ||
      typeof claim.adviceIdHash !== "string" ||
      !/^[a-f0-9]{64}$/u.test(claim.adviceIdHash) ||
      !isBoundedString(claim.nonce, 128) ||
      !isNonNegativeSafeInteger(claim.ownerPid) ||
      claim.ownerPid === 0 ||
      !isNonNegativeSafeInteger(claim.revision) ||
      !isNonNegativeSafeInteger(claim.claimedAt)
    ) {
      throw new SessionStoreError("Session state contains an invalid follow-up claim.");
    }
  }

  for (const reservation of Object.values(value.reservations)) {
    if (
      !isRecord(reservation) ||
      !isBoundedString(reservation.nonce, 128) ||
      !isNonNegativeSafeInteger(reservation.reservedAt)
    ) {
      throw new SessionStoreError("Session state contains an invalid reservation.");
    }
  }
  for (const issued of Object.values(value.issuedAdvice)) {
    if (
      !isRecord(issued) ||
      typeof issued.adviceHash !== "string" ||
      !/^[a-f0-9]{64}$/u.test(issued.adviceHash) ||
      !isBoundedString(issued.trigger, 64) ||
      !isNonNegativeSafeInteger(issued.issuedAt)
    ) {
      throw new SessionStoreError("Session state contains invalid issued-advice metadata.");
    }
  }
  for (const outcome of Object.values(value.outcomes)) {
    if (
      !isRecord(outcome) ||
      !["followed", "not-followed", "unknown"].includes(String(outcome.adoption)) ||
      !["passed", "failed", "not-run", "unknown"].includes(String(outcome.validationStatus)) ||
      typeof outcome.adviceHash !== "string" ||
      !/^[a-f0-9]{64}$/u.test(outcome.adviceHash) ||
      !isBoundedString(outcome.trigger, 64) ||
      !isNonNegativeSafeInteger(outcome.recordedAt)
    ) {
      throw new SessionStoreError("Session state contains invalid outcome metadata.");
    }
  }
  if (
    value.consumedCallIds.length > MAX_SESSION_HISTORY_IDS ||
    value.promptIds.length > MAX_SESSION_HISTORY_IDS ||
    value.toolUseIds.length > MAX_SESSION_HISTORY_IDS ||
    Object.keys(value.issuedAdvice).length > MAX_SESSION_HISTORY_IDS ||
    Object.keys(value.outcomes).length > MAX_SESSION_HISTORY_IDS
  ) {
    throw new SessionStoreError("Session state exceeded its history bounds.");
  }

  return value as unknown as AdvisorSessionStateFile;
};

const readSessionFile = async (
  statePath: string,
  sessionId: string,
): Promise<AdvisorSessionStateFile | undefined> => {
  let content: string;
  try {
    content = await readFileAsync(statePath, "utf8");
  } catch (error) {
    if (isErrno(error) && error.code === "ENOENT") return undefined;
    throw new SessionStoreError("Could not read session state.", { cause: error });
  }
  if (Buffer.byteLength(content, "utf8") > SESSION_STATE_MAX_BYTES) {
    throw new SessionStoreError("Session state exceeded the configured size limit.");
  }
  try {
    return validateSessionState(JSON.parse(content), sessionId);
  } catch (error) {
    if (error instanceof SessionStoreError) throw error;
    throw new SessionStoreError("Session state contains invalid JSON.", { cause: error });
  }
};

const readInitializationMarker = async (
  markerPath: string,
  sessionId: string,
): Promise<boolean> => {
  let content: string;
  try {
    content = await readFileAsync(markerPath, "utf8");
  } catch (error) {
    if (isErrno(error) && error.code === "ENOENT") return false;
    throw new SessionStoreError("Could not read session initialization marker.", { cause: error });
  }

  try {
    const marker: unknown = JSON.parse(content);
    if (
      !isRecord(marker) ||
      marker.version !== 1 ||
      marker.sessionId !== sessionId ||
      !isNonNegativeSafeInteger(marker.initializedAt)
    ) {
      throw new SessionStoreError("Session initialization marker is corrupt.");
    }
    return true;
  } catch (error) {
    if (error instanceof SessionStoreError) throw error;
    throw new SessionStoreError("Session initialization marker contains invalid JSON.", { cause: error });
  }
};

const writeInitializationMarker = async (
  lock: SessionLock,
  sessionId: string,
  now: number,
): Promise<void> => {
  await mkdirAsync(lock.initializedDirectory, { recursive: true, mode: 0o700 });
  await chmodAsync(lock.initializedDirectory, 0o700);
  const temporary = join(lock.initializedDirectory, `.initialized-${randomUUID()}.tmp`);
  try {
    const file = await openAsync(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify({ version: 1, sessionId, initializedAt: now }), "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await assertOwnsSessionLock(lock);
    await renameAsync(temporary, lock.initializedPath);
    await chmodAsync(lock.initializedPath, 0o600);
    await syncDirectoryAsync(lock.initializedDirectory);
  } catch (error) {
    await unlinkAsync(temporary).catch(() => undefined);
    if (error instanceof SessionStoreError) throw error;
    throw new SessionStoreError("Could not persist session initialization marker.", { cause: error });
  }
};

const writeSessionFile = async (
  lock: SessionLock,
  state: AdvisorSessionStateFile,
): Promise<void> => {
  const payload = JSON.stringify(state);
  if (Buffer.byteLength(payload, "utf8") > SESSION_STATE_MAX_BYTES) {
    throw new SessionStoreError("Session state exceeded the configured size limit.");
  }
  const temporary = join(lock.directory, `.session-${randomUUID()}.tmp`);
  try {
    const file = await openAsync(temporary, "wx", 0o600);
    try {
      await file.writeFile(payload, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await assertOwnsSessionLock(lock);
    await renameAsync(temporary, lock.statePath);
    await chmodAsync(lock.statePath, 0o600);
    await syncDirectoryAsync(lock.directory);
  } catch (error) {
    await unlinkAsync(temporary).catch(() => undefined);
    if (error instanceof SessionStoreError) throw error;
    throw new SessionStoreError("Could not persist session state.", { cause: error });
  }
};

const withSessionLock = async <Result>(
  sessionId: string,
  dataDir: string | undefined,
  operation: (lock: SessionLock) => Promise<Result>,
): Promise<Result> => {
  if (!isBoundedString(sessionId, MAX_SESSION_ID_CHARS)) {
    throw new SessionStoreError("A trusted session ID is required.");
  }
  let root: string;
  try {
    root = requireDataDirectory(dataDir);
  } catch (error) {
    throw new SessionStoreError("CLAUDE_PLUGIN_DATA is unavailable.", { cause: error });
  }
  const lock = await acquireSessionLock(sessionId, root);
  try {
    return await operation(lock);
  } finally {
    await releaseSessionLock(lock);
  }
};

/** Called only by SessionStart. Existing valid state is preserved; corrupt state is never reset. */
export async function initializeAdvisorSession(
  sessionId: string,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
  now = Date.now(),
): Promise<AdvisorSessionStateFile> {
  return withSessionLock(sessionId, dataDir, async (lock) => {
    const initialized = await readInitializationMarker(lock.initializedPath, sessionId);
    const existing = await readSessionFile(lock.statePath, sessionId);
    if (initialized && !existing) {
      throw new SessionStoreError("Initialized session state is missing; refusing to reset its budget.");
    }
    if (existing && !initialized) {
      throw new SessionStoreError("Session state exists without an initialization marker; refusing to reset it.");
    }
    if (existing) return existing;

    // Write the durable marker first: a crash after it is published but before
    // state creation fails closed on the next SessionStart instead of resetting.
    await writeInitializationMarker(lock, sessionId, now);
    const fresh = freshSessionState(sessionId, now);
    await writeSessionFile(lock, fresh);
    return fresh;
  });
}

/** Missing initialized state is distinguishable from an empty session. */
export async function readAdvisorSessionState(
  sessionId: string,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
): Promise<AdvisorSessionStateFile | undefined> {
  if (!isBoundedString(sessionId, MAX_SESSION_ID_CHARS)) return undefined;
  let root: string;
  try {
    root = requireDataDirectory(dataDir);
  } catch (error) {
    throw new SessionStoreError("CLAUDE_PLUGIN_DATA is unavailable.", { cause: error });
  }
  const paths = sessionPaths(sessionId, root);
  const initialized = await readInitializationMarker(paths.initializedPath, sessionId);
  const state = await readSessionFile(paths.statePath, sessionId);
  if (initialized && !state) {
    throw new SessionStoreError("Initialized session state is missing; refusing to treat it as fresh.");
  }
  if (state && !initialized) {
    throw new SessionStoreError("Session state exists without an initialization marker.");
  }
  return state;
}

/** Mutations run under a bounded cross-process lock and atomically replace the session JSON. */
export function markAdvisorSessionTrackingFailure(
  sessionId: string,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
  now = Date.now(),
): void {
  if (!isBoundedString(sessionId, MAX_SESSION_ID_CHARS)) {
    throw new SessionStoreError("A trusted session ID is required.");
  }
  const root = requireDataDirectory(dataDir);
  const directory = join(root, "sessions");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const path = join(directory, `${hash(sessionId)}.tracking-failed`);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, "wx", 0o600);
    writeFileSync(descriptor, JSON.stringify({ failedAt: now }), "utf8");
    fsyncSync(descriptor);
  } catch (error) {
    if (isErrno(error) && error.code === "EEXIST") return;
    throw new SessionStoreError("Could not persist session tracking failure marker.", { cause: error });
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function isAdvisorSessionTrackingFailed(
  sessionId: string,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
): boolean {
  if (!isBoundedString(sessionId, MAX_SESSION_ID_CHARS)) return true;
  const root = requireDataDirectory(dataDir);
  return existsSync(join(root, "sessions", `${hash(sessionId)}.tracking-failed`));
}

export async function updateAdvisorSessionState<Result>(
  sessionId: string,
  mutate: (state: AdvisorSessionStateFile) => Result,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
  now = Date.now(),
): Promise<Result> {
  return withSessionLock(sessionId, dataDir, async (lock) => {
    const initialized = await readInitializationMarker(lock.initializedPath, sessionId);
    const state = await readSessionFile(lock.statePath, sessionId);
    if (!initialized || !state) {
      throw new SessionStoreError("Session state was not initialized at SessionStart or is missing.");
    }
    const result = mutate(state);
    state.updatedAt = now;
    await writeSessionFile(lock, state);
    return result;
  });
}

/** Uses the stable prompt ID when present; otherwise counts at-least-once without inspecting prompt text. */
export async function recordAdvisorUserPrompt(
  sessionId: string,
  promptId: string | undefined,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
  now = Date.now(),
): Promise<boolean> {
  return updateAdvisorSessionState(sessionId, (state) => {
    const stablePromptId = isBoundedString(promptId, MAX_TOOL_USE_ID_CHARS) ? promptId : undefined;
    if (stablePromptId && state.promptIds.includes(stablePromptId)) return false;
    if (state.turnMarker >= Number.MAX_SAFE_INTEGER) {
      throw new SessionStoreError("Session turn marker reached its safe integer limit.");
    }
    state.turnMarker += 1;
    if (stablePromptId) {
      state.promptIds.push(stablePromptId);
      state.promptIds.splice(0, Math.max(0, state.promptIds.length - MAX_SESSION_HISTORY_IDS));
    }
    return true;
  }, dataDir, now);
}

/** PostToolUse and PostToolUseFailure share tool-use-ID dedupe and marker semantics. */
export async function recordAdvisorToolUse(
  sessionId: string,
  toolUseId: string,
  toolName: string,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
  now = Date.now(),
): Promise<boolean> {
  if (!isBoundedString(toolUseId, MAX_TOOL_USE_ID_CHARS) || !isBoundedString(toolName, 512)) {
    throw new SessionStoreError("Tool-use event is missing a valid tool-use ID or tool name.");
  }
  return updateAdvisorSessionState(sessionId, (state) => {
    if (state.toolUseIds.includes(toolUseId)) return false;
    state.toolUseIds.push(toolUseId);
    state.toolUseIds.splice(0, Math.max(0, state.toolUseIds.length - MAX_SESSION_HISTORY_IDS));
    if (toolName !== EXPECTED_ADVISOR_TOOL_NAME && toolName !== EXPECTED_OUTCOME_TOOL_NAME) {
      if (state.nonAdvisorToolCalls >= Number.MAX_SAFE_INTEGER) {
        throw new SessionStoreError("Session tool counter reached its safe integer limit.");
      }
      state.nonAdvisorToolCalls += 1;
    }
    return true;
  }, dataDir, now);
}