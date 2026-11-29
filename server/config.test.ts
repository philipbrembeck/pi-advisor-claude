import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadAdvisorConfig } from "./config.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeWorkspace() {
  const root = mkdtempSync(join(tmpdir(), "pi-advisor-config-test-"));
  roots.push(root);
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { home, project };
}

function writeConfig(path: string, value: unknown) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value), "utf8");
}

describe("loadAdvisorConfig", () => {
  test("applies defaults, plugin options, then global and project overrides", () => {
    const { home, project } = makeWorkspace();
    writeConfig(join(home, ".claude", "advisor.json"), {
      advisorModel: "global-model",
      advisorBudget: 3,
      advisorDisableSameModel: false,
    });
    writeConfig(join(project, ".claude", "advisor.json"), {
      advisorModel: "project-model",
      outcomeLogging: true,
    });

    const loaded = loadAdvisorConfig({
      env: {
        ADVISOR_MODEL: "plugin-model",
        ADVISOR_BUDGET: "8",
        ADVISOR_DISABLE_SAME_MODEL: "true",
        ADVISOR_OUTCOME_LOGGING: "false",
      },
      homeDir: home,
      cwd: project,
    });

    expect(loaded.config).toEqual({
      advisorModel: "project-model",
      advisorBudget: 3,
      advisorDisableSameModel: false,
      advisorTimeoutMs: 600_000,
      advisorMaxOutputTokens: 64_000,
      outcomeLogging: true,
    });
    expect(loaded.warnings).toEqual([]);
  });

  test("uses built-in defaults when files and options are absent", () => {
    const { home, project } = makeWorkspace();
    const loaded = loadAdvisorConfig({ env: {}, homeDir: home, cwd: project });

    expect(loaded.config).toEqual({
      advisorModel: "opus",
      advisorBudget: 5,
      advisorDisableSameModel: true,
      advisorTimeoutMs: 600_000,
      advisorMaxOutputTokens: 64_000,
      outcomeLogging: false,
    });
    expect(loaded.warnings).toEqual([]);
  });

  test("loads request timeout, output cap, and effort settings from plugin and project configuration", () => {
    const { home, project } = makeWorkspace();
    writeConfig(join(project, ".claude", "advisor.json"), {
      advisorTimeoutMs: 0,
      advisorMaxOutputTokens: 32_000,
      advisorEffort: "xhigh",
    });

    const loaded = loadAdvisorConfig({
      env: {
        ADVISOR_TIMEOUT_MS: "600000",
        ADVISOR_MAX_OUTPUT_TOKENS: "64000",
        ADVISOR_EFFORT: "high",
      },
      homeDir: home,
      cwd: project,
    });

    expect(loaded.config.advisorTimeoutMs).toBe(0);
    expect(loaded.config.advisorMaxOutputTokens).toBe(32_000);
    expect(loaded.config.advisorEffort).toBe("xhigh");
    expect(loaded.warnings).toEqual([]);
  });

  test("warns on invalid timeout, output cap, and effort values", () => {
    const { home, project } = makeWorkspace();
    writeConfig(join(project, ".claude", "advisor.json"), {
      advisorTimeoutMs: -1,
      advisorMaxOutputTokens: 0,
      advisorEffort: "ultra",
    });

    const loaded = loadAdvisorConfig({ env: {}, homeDir: home, cwd: project });

    expect(loaded.config.advisorTimeoutMs).toBe(600_000);
    expect(loaded.config.advisorMaxOutputTokens).toBe(64_000);
    expect(loaded.config.advisorEffort).toBeUndefined();
    expect(loaded.warnings.some((warning) => warning.includes("Invalid advisorTimeoutMs"))).toBe(true);
    expect(loaded.warnings.some((warning) => warning.includes("Invalid advisorMaxOutputTokens"))).toBe(true);
    expect(loaded.warnings.some((warning) => warning.includes("Invalid advisorEffort"))).toBe(true);
  });

  test("preserves unknown file values and warns while ignoring invalid known values", () => {
    const { home, project } = makeWorkspace();
    const globalPath = join(home, ".claude", "advisor.json");
    writeConfig(globalPath, {
      advisor: "sonnet",
      advisorMaxCallsPerSession: 4,
      futureOption: { keep: true },
    });
    writeConfig(join(project, ".claude", "advisor.json"), {
      advisorBudget: -1,
      nextOption: "kept",
    });

    const loaded = loadAdvisorConfig({ env: {}, homeDir: home, cwd: project });

    expect(loaded.config.advisorModel).toBe("sonnet");
    expect(loaded.config.advisorBudget).toBe(4);
    expect(loaded.unknownFieldsByFile[globalPath]).toEqual({
      futureOption: { keep: true },
    });
    expect(Object.values(loaded.unknownFieldsByFile)).toContainEqual({
      nextOption: "kept",
    });
    expect(loaded.warnings.some((warning) => warning.includes("futureOption"))).toBe(true);
    expect(loaded.warnings.some((warning) => warning.includes("Invalid advisorBudget"))).toBe(true);
  });

  test("warns and continues when a config file is malformed", () => {
    const { home, project } = makeWorkspace();
    const path = join(home, ".claude", "advisor.json");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(path, "{invalid", "utf8");

    const loaded = loadAdvisorConfig({ env: {}, homeDir: home, cwd: project });

    expect(loaded.config.advisorModel).toBe("opus");
    expect(loaded.warnings).toContain(`Advisor configuration at ${path} is malformed JSON; it was ignored.`);
  });

  test("honors CLAUDE_CONFIG_DIR for global Advisor configuration", () => {
    const { home, project } = makeWorkspace();
    const configDir = join(home, "custom-config");
    writeConfig(join(configDir, "advisor.json"), { advisorModel: "custom-model" });

    const loaded = loadAdvisorConfig({
      env: { CLAUDE_CONFIG_DIR: configDir },
      homeDir: home,
      cwd: project,
    });

    expect(loaded.config.advisorModel).toBe("custom-model");
  });
});
