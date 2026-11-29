import { createHmac, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  MAX_SESSION_HISTORY_IDS,
  SessionStoreError,
  updateAdvisorSessionState,
} from "./store.js";

export type AdviceTrigger = "consultation" | "follow-up";
export type AdviceAdoption = "followed" | "not-followed" | "unknown";
export type AdviceValidationStatus = "passed" | "failed" | "not-run" | "unknown";

export type RecordAdvisorOutcomeResult =
  | { kind: "recorded" }
  | { kind: "noop"; reason: "disabled" | "unknown-advice" | "already-recorded" };

const OUTCOME_KEY_FILE = ".advisor-outcomes-key";
const ADOPTIONS = new Set<AdviceAdoption>(["followed", "not-followed", "unknown"]);
const VALIDATION_STATUSES = new Set<AdviceValidationStatus>(["passed", "failed", "not-run", "unknown"]);

const requireDataDir = (dataDir: string | undefined): string => {
  if (!dataDir?.trim()) throw new SessionStoreError("CLAUDE_PLUGIN_DATA is unavailable.");
  return dataDir;
};

const syncOutcomeKeyDirectory = (directory: string): void => {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(directory, "r");
    fsyncSync(descriptor);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (process.platform === "win32" && ["EINVAL", "EPERM", "EISDIR"].includes(String(code))) return;
    throw error;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
};

const readOrCreateHmacKey = (dataDir: string | undefined): Buffer => {
  const root = requireDataDir(dataDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const path = join(root, OUTCOME_KEY_FILE);
  const temporary = join(root, `.${OUTCOME_KEY_FILE}-${randomBytes(12).toString("hex")}.tmp`);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    fchmodSync(descriptor, 0o600);
    const generated = randomBytes(32);
    writeFileSync(descriptor, generated);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    try {
      // A hard link publishes only the fully written key and never replaces a concurrent winner.
      linkSync(temporary, path);
      syncOutcomeKeyDirectory(root);
      unlinkSync(temporary);
      return generated;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") {
        throw error;
      }
    }
  } catch (error) {
    throw new SessionStoreError("Could not create the Advisor outcome HMAC key.", { cause: error });
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    try {
      unlinkSync(temporary);
    } catch {
      // A concurrent winner or an earlier cleanup may have removed it.
    }
  }

  try {
    const stats = lstatSync(path);
    if (!stats.isFile() || (process.platform !== "win32" && (stats.mode & 0o077) !== 0)) {
      throw new SessionStoreError("Advisor outcome HMAC key has unsafe file permissions or type.");
    }
    const key = readFileSync(path);
    if (key.byteLength !== 32) {
      throw new SessionStoreError("Advisor outcome HMAC key is corrupt.");
    }
    return key;
  } catch (error) {
    if (error instanceof SessionStoreError) throw error;
    throw new SessionStoreError("Could not read the Advisor outcome HMAC key.", { cause: error });
  }
};

const hashAdvice = (adviceText: string, dataDir: string | undefined): string =>
  createHmac("sha256", readOrCreateHmacKey(dataDir)).update(adviceText, "utf8").digest("hex");

export async function issueAdvisorAdvice(
  sessionId: string,
  adviceId: string,
  adviceText: string,
  trigger: AdviceTrigger,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
  now = Date.now(),
): Promise<void> {
  if (!adviceId.trim() || adviceId.length > 256 || !["consultation", "follow-up"].includes(trigger)) {
    throw new SessionStoreError("Invalid Advisor advice metadata.");
  }
  const adviceHash = hashAdvice(adviceText, dataDir);
  await updateAdvisorSessionState(sessionId, (state) => {
    state.issuedAdvice[adviceId] = { adviceHash, trigger, issuedAt: now };
    const issued = Object.entries(state.issuedAdvice).sort((left, right) => left[1].issuedAt - right[1].issuedAt);
    for (const [oldAdviceId] of issued.slice(0, Math.max(0, issued.length - MAX_SESSION_HISTORY_IDS))) {
      delete state.issuedAdvice[oldAdviceId];
      delete state.outcomes[oldAdviceId];
    }
  }, dataDir, now);
}

export async function recordAdvisorOutcome(
  input: {
    sessionId: string;
    adviceId: string;
    adoption: AdviceAdoption;
    validationStatus: AdviceValidationStatus;
  },
  enabled: boolean,
  dataDir = process.env.CLAUDE_PLUGIN_DATA,
  now = Date.now(),
): Promise<RecordAdvisorOutcomeResult> {
  if (!enabled) return { kind: "noop", reason: "disabled" };
  if (
    !input.adviceId.trim() || input.adviceId.length > 256 ||
    !ADOPTIONS.has(input.adoption) || !VALIDATION_STATUSES.has(input.validationStatus)
  ) {
    throw new TypeError("Invalid Advisor outcome fields.");
  }

  return updateAdvisorSessionState(input.sessionId, (state) => {
    const issued = state.issuedAdvice[input.adviceId];
    if (!issued) return { kind: "noop", reason: "unknown-advice" } as const;
    if (state.outcomes[input.adviceId]) {
      return { kind: "noop", reason: "already-recorded" } as const;
    }
    state.outcomes[input.adviceId] = {
      adviceHash: issued.adviceHash,
      trigger: issued.trigger,
      adoption: input.adoption,
      validationStatus: input.validationStatus,
      recordedAt: now,
    };
    return { kind: "recorded" } as const;
  }, dataDir, now);
}
