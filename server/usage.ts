export interface NormalizedUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  costUsd?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const finiteNonNegative = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;

const firstNumber = (
  records: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): number | undefined => {
  for (const record of records) {
    if (!record) {
      continue;
    }
    for (const key of keys) {
      const value = finiteNonNegative(record[key]);
      if (value !== undefined) {
        return value;
      }
    }
  }
  return undefined;
};

const costFrom = (
  records: readonly (Record<string, unknown> | undefined)[],
): number | undefined => {
  for (const record of records) {
    if (!record) {
      continue;
    }
    const costObject = isRecord(record.cost) ? record.cost : undefined;
    const value =
      finiteNonNegative(record.cost_usd) ??
      finiteNonNegative(record.costUsd) ??
      finiteNonNegative(record.total_cost_usd) ??
      finiteNonNegative(record.totalCostUsd) ??
      finiteNonNegative(record.cost) ??
      finiteNonNegative(costObject?.total) ??
      finiteNonNegative(costObject?.total_cost_usd) ??
      finiteNonNegative(costObject?.totalCostUsd);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
};

/** Missing provider fields remain absent; unavailable usage is never fabricated as zero. */
export function normalizeUsage(
  rawUsage: unknown,
  envelope?: unknown,
): NormalizedUsage | undefined {
  const usage = isRecord(rawUsage) ? rawUsage : undefined;
  const outer = isRecord(envelope) ? envelope : undefined;
  const nestedUsage = outer && isRecord(outer.usage) ? outer.usage : undefined;
  const records = [usage, nestedUsage, outer] as const;

  const input = firstNumber(records, ["input_tokens", "inputTokens", "input", "prompt_tokens"]);
  const output = firstNumber(records, ["output_tokens", "outputTokens", "output", "completion_tokens"]);
  const cacheRead = firstNumber(records, [
    "cache_read_input_tokens",
    "cacheReadInputTokens",
    "cache_read_tokens",
    "cacheRead",
  ]);
  const cacheWrite = firstNumber(records, [
    "cache_creation_input_tokens",
    "cacheCreationInputTokens",
    "cache_write_tokens",
    "cacheWrite",
  ]);
  const totalTokens =
    firstNumber(records, ["total_tokens", "totalTokens"]) ??
    (input !== undefined && output !== undefined
      ? input + output + (cacheRead ?? 0) + (cacheWrite ?? 0)
      : undefined);
  const costUsd = costFrom(records);

  const result: NormalizedUsage = {};
  if (input !== undefined) result.input = input;
  if (output !== undefined) result.output = output;
  if (cacheRead !== undefined) result.cacheRead = cacheRead;
  if (cacheWrite !== undefined) result.cacheWrite = cacheWrite;
  if (totalTokens !== undefined) result.totalTokens = totalTokens;
  if (costUsd !== undefined) result.costUsd = costUsd;

  return Object.keys(result).length > 0 ? result : undefined;
}
