import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { parseTranscriptContent, readTranscriptFile } from "./transcript.js";

const mainFixture = readFileSync(
  fileURLToPath(new URL("./fixtures/transcript-main.jsonl", import.meta.url)),
  "utf8",
);
const compactedFixture = readFileSync(
  fileURLToPath(new URL("./fixtures/transcript-compacted.jsonl", import.meta.url)),
  "utf8",
);

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("parseTranscriptContent", () => {
  test("projects recent user, assistant, and tool-result entries and matches the current tool-use ID", () => {
    const projection = parseTranscriptContent(mainFixture, "toolu_current");

    expect(projection.context).toContain("User: Check the existing behavior.");
    expect(projection.context).toContain("Executor: I will inspect the implementation.");
    expect(projection.context).toContain("Tool Result]: The implementation returns the cached value.");
    expect(projection.context).toContain("Executor: The cached value may be stale.");
    expect(projection.context).not.toContain("How should I handle this?");
    expect(projection.activeModel).toBe("claude-opus-5-5");
    expect(projection.observedModel).toBe("claude-opus-5-5");
  });

  test("follows the active parentUuid branch instead of including sibling turns", () => {
    const records = [
      { uuid: "u0", type: "user", message: { role: "user", content: "Root prompt" } },
      { uuid: "a0", parentUuid: "u0", type: "assistant", message: { role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: "Root response" }] } },
      { uuid: "branch-u", parentUuid: "a0", type: "user", message: { role: "user", content: "Abandoned branch prompt" } },
      { uuid: "branch-a", parentUuid: "branch-u", type: "assistant", message: { role: "assistant", model: "claude-haiku-4-5", content: [{ type: "text", text: "Abandoned branch response" }] } },
      { uuid: "active-u", parentUuid: "a0", type: "user", message: { role: "user", content: "Active branch prompt" } },
      { uuid: "active-a", parentUuid: "active-u", type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "toolu-active", name: "ask_advisor" }] } },
    ];
    const projection = parseTranscriptContent(records.map((entry) => JSON.stringify(entry)).join("\n"), "toolu-active");

    expect(projection.context).toContain("Root prompt");
    expect(projection.context).toContain("Active branch prompt");
    expect(projection.context).not.toContain("Abandoned branch");
    expect(projection.activeModel).toBe("claude-opus-5-5");
  });

  test("does not treat an older assistant model as the current tool model", () => {
    const projection = parseTranscriptContent(mainFixture, "toolu_not_in_transcript");
    expect(projection.activeModel).toBeUndefined();
    expect(projection.observedModel).toBe("claude-opus-5-5");
  });

  test("ignores compaction markers from sidechain entries", () => {
    const input = [
      JSON.stringify({ type: "user", message: { role: "user", content: "Main branch context" } }),
      JSON.stringify({ type: "system", subtype: "compact_boundary", isSidechain: true }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "toolu-current", name: "ask_advisor" }] } }),
    ].join("\n");
    const projection = parseTranscriptContent(input, "toolu-current");

    expect(projection.context).toContain("Main branch context");
    expect(projection.activeModel).toBe("claude-opus-5-5");
  });

  test("clears pre-compaction history and keeps the compaction summary", () => {
    const projection = parseTranscriptContent(compactedFixture, "toolu_current");

    expect(projection.context).toContain("Earlier work compared the config and auth flow.");
    expect(projection.context).toContain("User: Now check the error path.");
    expect(projection.context).not.toContain("Old user prompt");
    expect(projection.context).not.toContain("Old response");
    expect(projection.activeModel).toBe("claude-opus-5-5");
  });

  test("skips malformed, unknown, and oversized lines without failing the projection", () => {
    const input = [
      "{malformed line",
      JSON.stringify({ type: "future-entry", secret: "skip this shape" }),
      JSON.stringify({ type: "user", message: { role: "user", content: "keep this prompt" } }),
      JSON.stringify({ type: "user", message: { role: "user", content: "x".repeat(1_000) } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "toolu-current", name: "ask_advisor" }] } }),
    ].join("\n");

    const projection = parseTranscriptContent(input, "toolu-current", { maxLineBytes: 400 });
    expect(projection.context).toContain("User: keep this prompt");
    expect(projection.context).not.toContain("skip this shape");
    expect(projection.context).not.toContain("x".repeat(1_000));
    expect(projection.activeModel).toBe("claude-opus-5-5");
    expect(projection.omitted).toBe(true);
  });

  test("caps entry count and assembled context length", () => {
    const input = ["first entry", "second entry", "third entry"].map((content, index) =>
      JSON.stringify({ type: "user", message: { role: "user", content }, uuid: `u${index}` }),
    ).join("\n");

    const byCount = parseTranscriptContent(input, undefined, { maxEntries: 2, maxChars: 500 });
    expect(byCount.context).toContain("second entry");
    expect(byCount.context).toContain("third entry");
    expect(byCount.context).not.toContain("first entry");
    expect(byCount.omitted).toBe(true);

    const byChars = parseTranscriptContent(input, undefined, { maxEntries: 10, maxChars: 35 });
    expect(byChars.context?.length).toBeLessThanOrEqual(35);
    expect(byChars.omitted).toBe(true);
  });
});

test("readTranscriptFile reads a bounded tail and skips its partial first line", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-advisor-transcript-test-"));
  roots.push(root);
  const path = join(root, "transcript.jsonl");
  const content = [
    JSON.stringify({ type: "user", message: { role: "user", content: "old prefix" } }),
    JSON.stringify({ type: "user", message: { role: "user", content: "current prompt" } }),
  ].join("\n");
  writeFileSync(path, content, "utf8");

  const projection = readTranscriptFile(path, undefined, { maxBytes: 80, maxChars: 500 });
  expect(projection?.context).toContain("current prompt");
  expect(projection?.omitted).toBe(true);
});
