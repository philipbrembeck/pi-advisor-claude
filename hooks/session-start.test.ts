import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildSessionStartOutput } from "./session-start.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("buildSessionStartOutput", () => {
  test("returns invocation rules as SessionStart additionalContext", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-advisor-session-start-"));
    roots.push(root);
    const configDir = join(root, "claude-config");
    const projectDir = join(root, "workspace");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const output = await buildSessionStartOutput(
      { hook_event_name: "SessionStart", session_id: "session-1", source: "startup" },
      {
        cwd: projectDir,
        env: {
          CLAUDE_CONFIG_DIR: configDir,
          CLAUDE_PROJECT_DIR: projectDir,
          CLAUDE_PLUGIN_DATA: join(root, "plugin-data"),
          CLAUDE_PLUGIN_OPTION_ADVISORBUDGET: "3",
        },
      },
    );

    expect(output?.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(output?.hookSpecificOutput.additionalContext).toContain("materially consequential plan");
    expect(output?.hookSpecificOutput.additionalContext).toContain("non-empty question or draft");
    expect(output?.hookSpecificOutput.additionalContext).toContain("3 calls per session");
    expect(output?.hookSpecificOutput.additionalContext).toContain("hard Advisor budget is 3 calls per session");
    expect(output?.hookSpecificOutput.additionalContext.length).toBeLessThan(9_000);
  });

  test("returns no output for unrelated or malformed event input", async () => {
    expect(await buildSessionStartOutput({ hook_event_name: "PreToolUse" })).toBeUndefined();
    expect(await buildSessionStartOutput(null)).toBeUndefined();
  });
});
