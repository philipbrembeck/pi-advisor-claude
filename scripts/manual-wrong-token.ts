import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Buffer } from "node:buffer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolveAuth } from "../server/auth.js";
import {
  createHandoffToken,
  EXPECTED_ADVISOR_TOOL_NAME,
  hashAdvisorArguments,
  initializeAdvisorSession,
  writeHandoffRecord,
} from "../server/store.js";

const INVALID_TEST_CREDENTIAL = "pi-advisor-invalid-auth-check";
const INVALID_AUTH_HEADER_VALUE = `Bearer ${INVALID_TEST_CREDENTIAL}`;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

if (process.env.PI_ADVISOR_RUN_WRONG_TOKEN_CHECK !== "1") {
  console.error(
    "Refusing to call a provider. Re-run with PI_ADVISOR_RUN_WRONG_TOKEN_CHECK=1 only if this gateway rejects invalid credentials.",
  );
  process.exit(2);
}

const auth = resolveAuth();
if (!auth.hasDirectAuth) {
  console.error("No direct API credentials are configured; this check needs a direct-auth gateway setup.");
  process.exit(2);
}

const childEnv = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
) as Record<string, string>;
childEnv.ANTHROPIC_BASE_URL = auth.baseUrl;
childEnv.ANTHROPIC_API_KEY = "";
childEnv.ANTHROPIC_AUTH_TOKEN = "";

const customHeaders = { ...auth.customHeaders };
if (auth.apiKey) {
  childEnv.ANTHROPIC_API_KEY = INVALID_TEST_CREDENTIAL;
} else if (auth.authToken) {
  childEnv.ANTHROPIC_AUTH_TOKEN = INVALID_TEST_CREDENTIAL;
} else {
  const authHeader = Object.keys(customHeaders).find((name) => {
    const lower = name.toLowerCase();
    return lower === "authorization" || lower === "x-api-key";
  });
  if (!authHeader) {
    console.error("Could not identify the configured direct-auth header; refusing to make a request.");
    process.exit(2);
  }
  customHeaders[authHeader] = authHeader.toLowerCase() === "authorization"
    ? INVALID_AUTH_HEADER_VALUE
    : INVALID_TEST_CREDENTIAL;
}
childEnv.ANTHROPIC_CUSTOM_HEADERS = Object.entries(customHeaders)
  .map(([name, value]) => `${name}: ${value}`)
  .join("\n");

const dataDir = mkdtempSync(join(tmpdir(), "pi-advisor-wrong-token-check-"));
const sessionId = randomUUID();
const toolUseId = randomUUID();
const handoffToken = createHandoffToken();
const userArguments = { question: "Wrong-token path verification" };
childEnv.CLAUDE_PLUGIN_DATA = dataDir;
await initializeAdvisorSession(sessionId, dataDir);
writeHandoffRecord(handoffToken, {
  version: 1,
  sessionId,
  toolUseId,
  toolName: EXPECTED_ADVISOR_TOOL_NAME,
  inputHash: hashAdvisorArguments(userArguments)!,
  createdAt: Date.now(),
}, dataDir);

const serverPath = fileURLToPath(new URL("../server/launcher.ts", import.meta.url));
const client = new Client({ name: "pi-advisor-wrong-token-check", version: "0.0.0" });
const transport = new StdioClientTransport({
  command: "bun",
  args: ["run", serverPath],
  cwd: process.cwd(),
  env: childEnv,
  stderr: "pipe",
});
let serverStderr = "";
transport.stderr?.on("data", (chunk: Buffer | string) => {
  serverStderr += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
});

try {
  await client.connect(transport);
  const result = await client.callTool(
    { name: "ask_advisor", arguments: { ...userArguments, sessionId, handoffToken } },
    undefined,
    { timeout: 30_000 },
  );
  const resultContent = Array.isArray(result.content) ? result.content : [];
  const resultText = resultContent
    .flatMap((block: unknown) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n");
  if (result.isError !== true || !/Messages API returned HTTP (401|403)/iu.test(resultText)) {
    throw new Error("The gateway did not reject the invalid direct-auth credential with HTTP 401/403.");
  }
  if (
    !serverStderr.includes('"transport":"messages_api"') ||
    !serverStderr.includes('"stage":"messages_api"') ||
    serverStderr.includes('"transport":"claude_cli"') ||
    serverStderr.includes('"stage":"claude_cli"')
  ) {
    throw new Error("The server logs did not prove a direct API failure without CLI fallback.");
  }

  console.log("Wrong-token check passed: Messages API returned 401/403 and no CLI fallback was selected.");
} catch {
  console.error(
    "Wrong-token check did not pass. Inspect sanitized MCP diagnostics; this script never prints credentials or response bodies.",
  );
  process.exitCode = 1;
} finally {
  await client.close().catch(() => undefined);
  rmSync(dataDir, { recursive: true, force: true });
}
