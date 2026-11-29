import { describe, expect, test } from "bun:test";
import { resolveAuth } from "./auth.js";
import {
  buildClaudeCliArgs,
  callClaudeCli,
  ClaudeCliError,
  ProcessExecutionError,
  runSpawnedProcess,
} from "./claude-cli.js";
import type { MessagesRequest } from "./client.js";

const makeRequest = (authEnv: Record<string, string> = {}): MessagesRequest => ({
  model: "claude-opus-5-5",
  systemPrompt: "Advisor system prompt",
  prompt: "Review this proposal.",
  auth: resolveAuth({ env: authEnv, homeDir: "/tmp/no-home", cwd: "/tmp/no-project" }),
});

const processDefaults = {
  cwd: "/tmp",
  env: {},
  input: "",
  timeoutMs: 1000,
  maxOutputBytes: 100_000,
};

describe("Claude CLI fallback", () => {
  test("marks provider failures eligible but cancellation and spawn failures ineligible", () => {
    expect(new ClaudeCliError("provider denied", "provider").fallbackEligible).toBe(true);
    expect(new ClaudeCliError("timed out", "timeout").fallbackEligible).toBe(true);
    expect(new ClaudeCliError("cancelled", "cancelled").fallbackEligible).toBe(false);
    expect(new ClaudeCliError("missing executable", "spawn").fallbackEligible).toBe(false);
  });

  test("uses isolated headless flags and leaves the prompt on stdin", async () => {
    const request = makeRequest({ ANTHROPIC_BASE_URL: "https://gateway.example/v1" });
    let seenArgs: string[] = [];
    let seenInput = "";
    let seenEnv: Record<string, string | undefined> = {};
    const result = await callClaudeCli(request, {
      command: "claude-test-double",
      cwd: "/workspace/project",
      env: {
        PATH: "/bin",
        CLAUDECODE: "1",
        CLAUDE_PLUGIN_ROOT: "/plugin",
        CLAUDE_PLUGIN_DATA: "/plugin-data",
        CLAUDE_PLUGIN_OPTION_ADVISORMODEL: "opus",
      },
      runProcess: async (options) => {
        seenArgs = options.args;
        seenInput = options.input;
        seenEnv = options.env;
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            result: "CLI advisor answer",
            model: "claude-opus-5-5",
            total_cost_usd: 0.02,
            usage: { input_tokens: 12, output_tokens: 7 },
          }),
        };
      },
    });

    expect(seenArgs).toContain("--restricted");
    expect(seenArgs).toContain("--strict-mcp-config");
    expect(seenArgs).toContain("--no-session-persistence");
    expect(seenArgs).toContain("--disable-slash-commands");
    expect(seenArgs).toContain("--output-format");
    expect(seenArgs).toContain("");
    expect(seenArgs).not.toContain(request.prompt);
    expect(seenInput).toBe(request.prompt);
    expect(seenEnv.ANTHROPIC_BASE_URL).toBe("https://gateway.example/v1");
    expect(seenEnv.CLAUDECODE).toBeUndefined();
    expect(seenEnv.CLAUDE_PLUGIN_ROOT).toBeUndefined();
    expect(seenEnv.CLAUDE_PLUGIN_DATA).toBeUndefined();
    expect(seenEnv.CLAUDE_PLUGIN_OPTION_ADVISORMODEL).toBeUndefined();
    expect(result).toEqual({
      model: "claude-opus-5-5",
      text: "CLI advisor answer",
      usage: { input_tokens: 12, output_tokens: 7 },
      billing: {
        result: "CLI advisor answer",
        model: "claude-opus-5-5",
        total_cost_usd: 0.02,
        usage: { input_tokens: 12, output_tokens: 7 },
      },
    });
  });

  test("marks only retryable CLI failures as fallback eligible", () => {
    expect(new ClaudeCliError("server failed", "provider").fallbackEligible).toBe(true);
    expect(new ClaudeCliError("request timed out", "timeout").fallbackEligible).toBe(true);
    expect(new ClaudeCliError("cancelled", "cancelled").fallbackEligible).toBe(false);
    expect(new ClaudeCliError("binary missing", "spawn").fallbackEligible).toBe(false);
    expect(new ClaudeCliError("malformed response", "invalid-json").fallbackEligible).toBe(false);
  });

  test("maps optional effort to the CLI and leaves token limits to Claude Code", () => {
    const args = buildClaudeCliArgs({ ...makeRequest(), effort: "max" });
    expect(args.slice(-2)).toEqual(["--effort", "max"]);
    expect(args).not.toContain("--max-tokens");
  });

  test("passes a zero plugin timeout through to the CLI runner", async () => {
    let observedTimeout: number | undefined;
    await callClaudeCli(makeRequest(), {
      timeoutMs: 0,
      runProcess: async (options) => {
        observedTimeout = options.timeoutMs;
        return { exitCode: 0, stdout: JSON.stringify({ result: "answer" }), stderr: "" };
      },
    });
    expect(observedTimeout).toBe(0);
  });

  test("includes strict empty MCP config in its arguments", () => {
    const args = buildClaudeCliArgs(makeRequest());
    const configIndex = args.indexOf("--mcp-config");
    expect(JSON.parse(args[configIndex + 1]!)).toEqual({ mcpServers: {} });
    expect(args.slice(args.indexOf("--tools") + 1, args.indexOf("--tools") + 2)).toEqual([""]);
  });

  test("reports missing executable clearly", async () => {
    await expect(
      callClaudeCli(makeRequest(), { command: "pi-advisor-no-such-claude-cli" }),
    ).rejects.toMatchObject({
      name: "ClaudeCliError",
      kind: "spawn",
      message: expect.stringContaining("not found on PATH"),
    });
  });

  test("reports nonzero exit and redacts configured custom header values", async () => {
    const request = makeRequest({ ANTHROPIC_CUSTOM_HEADERS: "X-Gateway-Token: private-value" });
    await expect(
      callClaudeCli(request, {
        runProcess: async () => ({
          exitCode: 1,
          stdout: "",
          stderr: "gateway rejected private-value",
        }),
      }),
    ).rejects.toMatchObject({
      name: "ClaudeCliError",
      kind: "exit",
      message: expect.stringContaining("[redacted]"),
    });
  });

  test("rejects malformed JSON, structured errors, and empty results", async () => {
    const outputs = [
      "not-json",
      JSON.stringify({ is_error: true, result: "provider denied" }),
      JSON.stringify({ result: "   " }),
    ];
    const expectedKinds = ["invalid-json", "provider", "empty-response"];
    for (const [index, stdout] of outputs.entries()) {
      await expect(
        callClaudeCli(makeRequest(), {
          runProcess: async () => ({ exitCode: 0, stdout, stderr: "" }),
        }),
      ).rejects.toMatchObject({ kind: expectedKinds[index] });
    }
  });

  test("maps timeout and cancellation from the process runner", async () => {
    for (const kind of ["timeout", "cancelled"] as const) {
      await expect(
        callClaudeCli(makeRequest(), {
          runProcess: async () => {
            throw new ProcessExecutionError("stopped", kind);
          },
        }),
      ).rejects.toMatchObject({ name: "ClaudeCliError", kind });
    }
  });

  test("writes the consultation prompt to child stdin", async () => {
    const result = await runSpawnedProcess({
      ...processDefaults,
      command: process.execPath,
      args: [
        "-e",
        "let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => input += chunk); process.stdin.on('end', () => process.stdout.write(input));",
      ],
      input: "prompt delivered on stdin",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("prompt delivered on stdin");
  });

  test("bounds real child-process time and output", async () => {
    const timed = runSpawnedProcess({
      ...processDefaults,
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 5000)"],
      timeoutMs: 25,
    });
    await expect(timed).rejects.toMatchObject({ kind: "timeout" });

    const oversized = runSpawnedProcess({
      ...processDefaults,
      command: process.execPath,
      args: ["-e", "process.stdout.write('x'.repeat(5000))"],
      maxOutputBytes: 128,
    });
    await expect(oversized).rejects.toMatchObject({ kind: "output-limit" });
  });

  test("cancels a running child process", async () => {
    const controller = new AbortController();
    const pending = runSpawnedProcess({
      ...processDefaults,
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 5000)"],
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ kind: "cancelled" });
  });
});
