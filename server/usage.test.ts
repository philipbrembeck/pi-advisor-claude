import { describe, expect, test } from "bun:test";
import { normalizeUsage } from "./usage.js";

describe("normalizeUsage", () => {
  test("normalizes Messages API token counts and gateway cost", () => {
    expect(
      normalizeUsage(
        {
          input_tokens: 17,
          output_tokens: 3,
          cache_read_input_tokens: 2,
          cache_creation_input_tokens: 4,
        },
        { total_cost_usd: 0.0125 },
      ),
    ).toEqual({
      input: 17,
      output: 3,
      cacheRead: 2,
      cacheWrite: 4,
      totalTokens: 26,
      costUsd: 0.0125,
    });
  });

  test("keeps unavailable fields unknown instead of reporting zero", () => {
    expect(normalizeUsage({ provider_metadata: "present" })).toBeUndefined();
    expect(normalizeUsage({ input_tokens: 8 })).toEqual({ input: 8 });
  });

  test("accepts normalized usage fields and validates numeric values", () => {
    expect(
      normalizeUsage({ input: 4, output: 2, totalTokens: 6, cost: { total: 0.1 } }),
    ).toEqual({ input: 4, output: 2, totalTokens: 6, costUsd: 0.1 });
    expect(normalizeUsage({ input_tokens: -1, output_tokens: Number.NaN })).toBeUndefined();
  });

  test("reads CLI-level billing totals when token usage is absent", () => {
    expect(normalizeUsage(undefined, { total_cost_usd: 0.04 })).toEqual({ costUsd: 0.04 });
  });
});
