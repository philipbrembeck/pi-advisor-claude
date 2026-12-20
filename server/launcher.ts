import { runServerProcess } from "./index.js";

runServerProcess().catch((error: unknown) => {
  console.error("pi-advisor-claude MCP server failed:", error);
  process.exitCode = 1;
});
