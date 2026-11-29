import { spawn } from "node:child_process";
import { Buffer } from "node:buffer";
import type { AuthConfig } from "./auth.js";
import type { MessagesRequest, MessagesResponse } from "./client.js";

export type ProcessFailureKind = "spawn" | "timeout" | "cancelled" | "output-limit";

export class ProcessExecutionError extends Error {
  constructor(message: string, readonly kind: ProcessFailureKind, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProcessExecutionError";
  }
}

export type ClaudeCliErrorKind =
  | ProcessFailureKind
  | "exit"
  | "invalid-json"
  | "provider"
  | "empty-response";

export class ClaudeCliError extends Error {
  readonly fallbackEligible: boolean;

  constructor(message: string, readonly kind: ClaudeCliErrorKind, options?: ErrorOptions) {
    super(message, options);
    this.name = "ClaudeCliError";
    this.fallbackEligible = ["timeout", "output-limit", "exit", "provider", "empty-response"].includes(kind);
  }
}

export interface ProcessRunOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  input: string;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
}

export interface ProcessRunResult {
  exitCode: number | null;
  stderr: string;
  stdout: string;
}

export type ProcessRunner = (options: ProcessRunOptions) => Promise<ProcessRunResult>;

export interface ClaudeCliOptions {
  command?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  runProcess?: ProcessRunner;
}

const DEFAULT_TIMEOUT_MS = 600_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_MAX_OUTPUT_BYTES = 2_000_000;
const STDERR_MAX_BYTES = 64_000;
const EMPTY_MCP_CONFIG = JSON.stringify({ mcpServers: {} });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const byteLength = (value: string): number => Buffer.byteLength(value, "utf8");

const redact = (message: string, auth: AuthConfig): string => {
  const secrets = [
    auth.apiKey,
    auth.authToken,
    ...Object.values(auth.customHeaders),
  ].filter((secret): secret is string => Boolean(secret));
  let safe = message;
  for (const secret of secrets) {
    safe = safe.replaceAll(secret, "[redacted]");
  }
  return safe.slice(0, 2000);
};

export function buildClaudeCliArgs(request: MessagesRequest): string[] {
  const args = [
    "-p",
    "--model",
    request.model,
    "--system-prompt",
    request.systemPrompt,
    "--output-format",
    "json",
    "--no-session-persistence",
    "--restricted",
    "--strict-mcp-config",
    "--mcp-config",
    EMPTY_MCP_CONFIG,
    "--tools",
    "",
    "--disable-slash-commands",
  ];
  if (request.effort) {
    args.push("--effort", request.effort);
  }
  return args;
}

const childEnvironment = (
  parent: Record<string, string | undefined>,
  configured: Record<string, string>,
): Record<string, string | undefined> => {
  const env = { ...parent, ...configured };
  delete env.CLAUDECODE;
  delete env.CLAUDE_PLUGIN_ROOT;
  delete env.CLAUDE_PLUGIN_DATA;
  delete env.CLAUDE_PROJECT_DIR;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  for (const key of Object.keys(env)) {
    if (key.startsWith("CLAUDE_PLUGIN_OPTION_")) {
      delete env[key];
    }
  }
  return env;
};

export const runSpawnedProcess: ProcessRunner = (options) =>
  new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(options.command, options.args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      reject(new ProcessExecutionError("Could not start the child process.", "spawn", { cause: error }));
      return;
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stderrStoredBytes = 0;
    let settled = false;
    let failureKind: ProcessFailureKind | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let forceKill: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timeout) clearTimeout(timeout);
      if (forceKill) clearTimeout(forceKill);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const kill = (kind: ProcessFailureKind) => {
      if (failureKind) return;
      failureKind = kind;
      child.kill("SIGTERM");
      forceKill = setTimeout(() => child.kill("SIGKILL"), 500);
      forceKill.unref?.();
    };
    const onAbort = () => kill("cancelled");

    if (options.timeoutMs > 0) {
      timeout = setTimeout(() => kill("timeout"), options.timeoutMs);
      timeout.unref?.();
    }
    if (options.signal?.aborted) {
      kill("cancelled");
    } else {
      options.signal?.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buffer.byteLength;
      if (stdoutBytes + stderrBytes > options.maxOutputBytes) {
        kill("output-limit");
        return;
      }
      stdout.push(buffer);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderrBytes += buffer.byteLength;
      if (stdoutBytes + stderrBytes > options.maxOutputBytes) {
        kill("output-limit");
        return;
      }
      const available = Math.max(0, STDERR_MAX_BYTES - stderrStoredBytes);
      if (available > 0) {
        const stored = buffer.subarray(0, available);
        stderr.push(stored);
        stderrStoredBytes += stored.byteLength;
      }
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new ProcessExecutionError(
          error.message,
          "spawn",
          { cause: error },
        ),
      );
    });
    child.once("close", (exitCode) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (failureKind) {
        reject(new ProcessExecutionError(
          failureKind === "timeout"
            ? `Child process exceeded ${options.timeoutMs} ms.`
            : failureKind === "cancelled"
              ? "Child process was cancelled."
              : "Child process output exceeded the configured size limit.",
          failureKind,
        ));
        return;
      }
      resolve({
        exitCode,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });

    child.stdin.on("error", () => {
      // The child can close stdin before consuming a large prompt; its exit status is authoritative.
    });
    child.stdin.end(options.input);
  });

const cliErrorText = (payload: Record<string, unknown>): string | undefined => {
  if (typeof payload.error === "string") return payload.error;
  if (isRecord(payload.error) && typeof payload.error.message === "string") {
    return payload.error.message;
  }
  if (typeof payload.result === "string" && payload.is_error === true) {
    return payload.result;
  }
  return undefined;
};

export async function callClaudeCli(
  request: MessagesRequest,
  options: ClaudeCliOptions = {},
): Promise<MessagesResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError("Claude CLI timeout must be a safe integer from 0 through the platform maximum.");
  }
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new RangeError("Claude CLI output limit must be a positive safe integer.");
  }
  const processOptions: ProcessRunOptions = {
    command: options.command ?? "claude",
    args: buildClaudeCliArgs(request),
    cwd: options.cwd ?? process.cwd(),
    env: childEnvironment(options.env ?? process.env, request.auth.env),
    input: request.prompt,
    timeoutMs,
    maxOutputBytes,
    ...(request.signal ? { signal: request.signal } : {}),
  };

  let result: ProcessRunResult;
  try {
    result = await (options.runProcess ?? runSpawnedProcess)(processOptions);
  } catch (error) {
    if (error instanceof ProcessExecutionError) {
      const missingExecutable =
        error.kind === "spawn" &&
        /not found in \$PATH|\bENOENT\b/iu.test(error.message);
      const detail = missingExecutable
        ? "executable was not found on PATH"
        : redact(error.message, request.auth);
      throw new ClaudeCliError(
        `Claude CLI ${error.kind}: ${detail}`,
        error.kind,
        { cause: error },
      );
    }
    const execError = error as NodeJS.ErrnoException;
    const message = execError.code === "ENOENT"
      ? "Claude CLI executable was not found on PATH."
      : redact(execError.message ?? String(error), request.auth);
    throw new ClaudeCliError(`Could not start Claude CLI: ${message}`, "spawn", { cause: error });
  }

  if (byteLength(result.stdout) + byteLength(result.stderr) > maxOutputBytes) {
    throw new ClaudeCliError("Claude CLI output exceeded the configured size limit.", "output-limit");
  }
  if (result.exitCode !== 0) {
    const detail = redact(
      result.stderr.trim() || result.stdout.trim() || `exit code ${String(result.exitCode)}`,
      request.auth,
    );
    throw new ClaudeCliError(`Claude CLI exited unsuccessfully: ${detail}`, "exit");
  }

  let payload: unknown;
  try {
    payload = JSON.parse(result.stdout);
  } catch (error) {
    throw new ClaudeCliError(
      `Claude CLI returned malformed JSON: ${redact(result.stdout.trim() || "empty output", request.auth)}`,
      "invalid-json",
      { cause: error },
    );
  }

  if (!isRecord(payload)) {
    throw new ClaudeCliError("Claude CLI returned JSON that was not an object.", "invalid-json");
  }
  const errorText = cliErrorText(payload);
  const errorSubtype =
    typeof payload.subtype === "string" && payload.subtype.startsWith("error");
  if (payload.is_error === true || payload.type === "error" || errorSubtype || errorText) {
    throw new ClaudeCliError(
      `Claude CLI returned an error: ${redact(errorText ?? String(payload.subtype ?? "unknown structured error"), request.auth)}`,
      "provider",
    );
  }
  if (typeof payload.result !== "string" || !payload.result.trim()) {
    throw new ClaudeCliError("Claude CLI returned no usable advisor text.", "empty-response");
  }

  return {
    model: typeof payload.model === "string" ? payload.model : request.model,
    text: payload.result.trim(),
    ...(payload.usage !== undefined ? { usage: payload.usage } : {}),
    billing: payload,
  };
}
