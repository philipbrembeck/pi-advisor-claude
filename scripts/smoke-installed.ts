import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const pluginArg = process.argv[2];
if (!pluginArg || process.argv.length !== 3) throw new Error("Usage: bun run scripts/smoke-installed.ts <plugin-directory>");
const plugin = resolve(pluginArg);
const manifest = JSON.parse(readFileSync(join(plugin, "hooks/hooks.json"), "utf8"));
const mcp = JSON.parse(readFileSync(join(plugin, ".mcp.json"), "utf8")).mcpServers.advisor;
const expand = (value: string) => value.replaceAll("${CLAUDE_PLUGIN_ROOT}", plugin);
const hookCommand = (event: string) => manifest.hooks[event][0].hooks[0] as { command: string; args: string[] };
assert.equal(mcp.command, "node", "installed MCP server must use Node");
assert.deepEqual(mcp.args, ["${CLAUDE_PLUGIN_ROOT}/server/bundle/index.js"], "unexpected installed MCP entrypoint");
const temp = mkdtempSync(join(tmpdir(), "advisor-installed-smoke-"));
const home = join(temp, "home");
const project = join(temp, "project");
const data = join(temp, "data");
for (const dir of [home, project, data]) mkdirSync(dir);
const transcript = join(temp, "transcript.jsonl");
writeFileSync(transcript, `${JSON.stringify({ type: "user", message: { role: "user", content: "Smoke transcript context marker." } })}\n`);
const requests: Array<{ method: string | undefined; url: string | undefined; model: string; body: string; key: string | undefined }> = [];
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString();
    let model = "";
    try { model = JSON.parse(body).model; } catch { /* asserted below */ }
    requests.push({ method: req.method, url: req.url, model, body, key: req.headers["x-api-key"] as string | undefined });
    res.setHeader("content-type", "application/json");
    if (requests.length === 1) {
      res.writeHead(503).end(JSON.stringify({ error: { message: "simulated primary outage" } }));
    } else {
      res.end(JSON.stringify({ model, content: [{ type: "text", text: "Fallback advice from local smoke server." }], stop_reason: "end_turn", usage: { input_tokens: 8, output_tokens: 4 } }));
    }
  });
});
let client: Client | undefined;
try {
  await new Promise<void>((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  const address = server.address();
  assert(address && typeof address !== "string");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CLAUDE_PROJECT_DIR: project, CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_PLUGIN_DATA: data,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_API_KEY: "local-smoke-dummy-key",
    ADVISOR_MODEL: "smoke-primary", ADVISOR_FALLBACK_MODEL: "smoke-fallback", ADVISOR_TIMEOUT_MS: "5000",
  };
  const runHook = async (event: string, input: unknown): Promise<any> => {
    const command = hookCommand(event);
    const child = spawn(command.command, command.args.map(expand), { cwd: project, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.stdin.end(JSON.stringify(input));
    const status = await new Promise<number | null>((ok, fail) => {
      const timer = setTimeout(() => { child.kill(); fail(new Error(`${event} timed out`)); }, 10000);
      child.once("error", (error) => { clearTimeout(timer); fail(error); });
      child.once("close", (code) => { clearTimeout(timer); ok(code); });
    });
    assert.equal(status, 0, `${event} failed: ${stderr}`);
    return JSON.parse(stdout);
  };
  const sessionId = "installed-smoke-session";
  const start = await runHook("SessionStart", { hook_event_name: "SessionStart", session_id: sessionId, cwd: project });
  assert.equal(start.hookSpecificOutput.hookEventName, "SessionStart");
  assert(!start.hookSpecificOutput.additionalContext.includes("storage is unavailable"));
  const hook = await runHook("PreToolUse", {
    hook_event_name: "PreToolUse", session_id: sessionId, tool_use_id: "smoke-tool-1", transcript_path: transcript,
    tool_name: "mcp__plugin_pi-advisor-claude_advisor__ask_advisor",
    tool_input: { question: "Review the smoke plan.", context: "untrusted context" },
  });
  assert.equal(hook.hookSpecificOutput.hookEventName, "PreToolUse");
  const input = hook.hookSpecificOutput.updatedInput;
  assert.equal(input.sessionId, sessionId);
  assert.equal(typeof input.handoffToken, "string");
  assert.equal(input.context, undefined);
  client = new Client({ name: "installed-smoke", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: mcp.command, args: mcp.args.map(expand), cwd: project, env, stderr: "inherit" });
  await client.connect(transport, { timeout: 10000 });
  const result = await client.callTool({ name: "ask_advisor", arguments: input }, undefined, { timeout: 15000 });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  const output = result.structuredContent as { advisor?: string; text?: string; adviceId?: string };
  assert.equal(output.advisor, "smoke-fallback");
  assert.equal(output.text, "Fallback advice from local smoke server.");
  assert(output.adviceId);
  assert.deepEqual(requests.map(({ method, url, model, key }) => ({ method, url, model, key })), [
    { method: "POST", url: "/v1/messages", model: "smoke-primary", key: "local-smoke-dummy-key" },
    { method: "POST", url: "/v1/messages", model: "smoke-fallback", key: "local-smoke-dummy-key" },
  ]);
  for (const request of requests) {
    assert(request.body.includes("Review the smoke plan."));
    assert(request.body.includes("Smoke transcript context marker."));
    assert(!request.body.includes("untrusted context"));
  }
  console.log(`Installed smoke passed: ${plugin} (HTTP 503 smoke-primary → smoke-fallback; MCP advice returned)`);
} finally {
  if (client) await client.close();
  await new Promise<void>((ok) => server.close(() => ok()));
  rmSync(temp, { recursive: true, force: true });
}
