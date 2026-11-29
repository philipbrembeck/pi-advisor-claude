import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AuthConfigurationError, hasDirectAuth, resolveAuth } from "./auth.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeWorkspace() {
  const root = mkdtempSync(join(tmpdir(), "pi-advisor-auth-test-"));
  roots.push(root);
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { home, project };
}

function writeSettings(path: string, value: unknown) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value), "utf8");
}

describe("resolveAuth", () => {
  test("merges global, project, then inherited process env by variable", () => {
    const { home, project } = makeWorkspace();
    writeSettings(join(home, ".claude", "settings.json"), {
      env: {
        ANTHROPIC_BASE_URL: "https://global.example/v1",
        ANTHROPIC_API_KEY: "global-secret",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "global-opus",
      },
    });
    writeSettings(join(project, ".claude", "settings.json"), {
      env: {
        ANTHROPIC_API_KEY: "project-secret",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "project-opus",
      },
    });

    const auth = resolveAuth({
      env: { ANTHROPIC_API_KEY: "process-secret" },
      homeDir: home,
      cwd: project,
    });

    expect(auth.baseUrl).toBe("https://global.example/v1");
    expect(auth.apiKey).toBe("process-secret");
    expect(auth.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("project-opus");
    expect(auth.hasDirectAuth).toBe(true);
  });

  test("parses newline-separated custom headers and recognizes their auth", () => {
    const { home, project } = makeWorkspace();
    const auth = resolveAuth({
      env: {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:8080/v1/",
        ANTHROPIC_CUSTOM_HEADERS: "Authorization: Bearer gateway-token\nX-Team: advisor",
      },
      homeDir: home,
      cwd: project,
    });

    expect(auth.baseUrl).toBe("http://127.0.0.1:8080/v1");
    expect(auth.customHeaders).toEqual({
      Authorization: "Bearer gateway-token",
      "X-Team": "advisor",
    });
    expect(hasDirectAuth(auth)).toBe(true);
  });

  test("uses CLI fallback when there is no direct authentication", () => {
    const { home, project } = makeWorkspace();
    const auth = resolveAuth({ env: {}, homeDir: home, cwd: project });

    expect(auth.hasDirectAuth).toBe(false);
    expect(hasDirectAuth(auth)).toBe(false);
  });

  test("rejects conflicting API key and bearer token rather than choosing silently", () => {
    const { home, project } = makeWorkspace();

    expect(() =>
      resolveAuth({
        env: {
          ANTHROPIC_API_KEY: "key-secret",
          ANTHROPIC_AUTH_TOKEN: "token-secret",
        },
        homeDir: home,
        cwd: project,
      }),
    ).toThrow(AuthConfigurationError);
  });

  test("rejects malformed custom headers and reserved protocol header overrides", () => {
    const { home, project } = makeWorkspace();

    for (const value of [
      "not-a-header",
      "Content-Type: text/plain",
      "anthropic-version: 1",
      "X-Token: invalid\u0001value",
      "X-Token: curly quote “",
    ]) {
      expect(() =>
        resolveAuth({
          env: { ANTHROPIC_CUSTOM_HEADERS: value },
          homeDir: home,
          cwd: project,
        }),
      ).toThrow(AuthConfigurationError);
    }
  });

  test("rejects malformed settings JSON instead of misclassifying auth as absent", () => {
    const { home, project } = makeWorkspace();
    const settingsPath = join(home, ".claude", "settings.json");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(settingsPath, "{broken", "utf8");

    expect(() => resolveAuth({ env: {}, homeDir: home, cwd: project })).toThrow(
      `Cannot read Claude settings at ${settingsPath}: the file is not valid JSON.`,
    );
  });

  test("rejects malformed base URLs before transport selection", () => {
    const { home, project } = makeWorkspace();

    expect(() =>
      resolveAuth({
        env: { ANTHROPIC_BASE_URL: "not a url" },
        homeDir: home,
        cwd: project,
      }),
    ).toThrow("Invalid ANTHROPIC_BASE_URL");
  });

  test("empty inherited values mask settings values", () => {
    const { home, project } = makeWorkspace();
    writeSettings(join(home, ".claude", "settings.json"), {
      env: { ANTHROPIC_API_KEY: "settings-secret" },
    });

    const auth = resolveAuth({
      env: { ANTHROPIC_API_KEY: "" },
      homeDir: home,
      cwd: project,
    });

    expect(auth.hasDirectAuth).toBe(false);
    expect(auth.apiKey).toBeUndefined();
  });
});
