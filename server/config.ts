import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type AdvisorEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface AdvisorConfig {
  advisorModel: string;
  advisorFallbackModel?: string;
  advisorBudget: number;
  advisorDisableSameModel: boolean;
  advisorTimeoutMs: number;
  advisorMaxOutputTokens: number;
  advisorEffort?: AdvisorEffort;
  outcomeLogging: boolean;
}

export interface LoadedAdvisorConfig {
  config: AdvisorConfig;
  warnings: string[];
  /** Unknown values stay available to callers and are never written back or discarded. */
  unknownFieldsByFile: Record<string, Record<string, unknown>>;
}

export interface LoadAdvisorConfigOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
  homeDir?: string;
  configDir?: string;
}

type ConfigKey = keyof AdvisorConfig;
type ConfigLayer = Record<string, unknown>;

export const DEFAULT_ADVISOR_TIMEOUT_MS = 600_000;
export const DEFAULT_ADVISOR_MAX_OUTPUT_TOKENS = 64_000;
export const MAX_ADVISOR_TIMEOUT_MS = 2_147_483_647;

const DEFAULTS: AdvisorConfig = {
  advisorModel: "opus",
  advisorBudget: 5,
  advisorDisableSameModel: true,
  advisorTimeoutMs: DEFAULT_ADVISOR_TIMEOUT_MS,
  advisorMaxOutputTokens: DEFAULT_ADVISOR_MAX_OUTPUT_TOKENS,
  outcomeLogging: false,
};

const FIELD_NAMES: Record<ConfigKey, readonly string[]> = {
  advisorModel: ["advisorModel", "advisor"],
  advisorFallbackModel: ["advisorFallbackModel"],
  advisorBudget: ["advisorBudget", "advisorMaxCallsPerSession"],
  advisorDisableSameModel: ["advisorDisableSameModel"],
  advisorTimeoutMs: ["advisorTimeoutMs"],
  advisorMaxOutputTokens: ["advisorMaxOutputTokens"],
  advisorEffort: ["advisorEffort"],
  outcomeLogging: ["outcomeLogging", "advisorOutcomeLogging"],
};

const RECOGNIZED_KEYS = new Set(Object.values(FIELD_NAMES).flat());

const isRecord = (value: unknown): value is ConfigLayer =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const own = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

const readLayer = (path: string, warnings: string[]): ConfigLayer | undefined => {
  if (!existsSync(path)) {
    return undefined;
  }

  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    warnings.push(`Could not read Advisor configuration at ${path}; it was ignored.`);
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    warnings.push(`Advisor configuration at ${path} is malformed JSON; it was ignored.`);
    return undefined;
  }

  if (!isRecord(parsed)) {
    warnings.push(`Advisor configuration at ${path} must be a JSON object; it was ignored.`);
    return undefined;
  }

  return parsed;
};

const valueFor = (layer: ConfigLayer, key: ConfigKey): unknown => {
  const names = FIELD_NAMES[key];
  for (const name of names) {
    if (own(layer, name)) {
      return layer[name];
    }
  }
  return undefined;
};

const parseValue = (
  key: ConfigKey,
  value: unknown,
): { ok: true; value: AdvisorConfig[ConfigKey] } | { ok: false } => {
  switch (key) {
    case "advisorModel":
      return typeof value === "string" && value.trim()
        ? { ok: true, value: value.trim() }
        : { ok: false };
    case "advisorFallbackModel":
      return typeof value === "string"
        ? { ok: true, value: value.trim() }
        : { ok: false };
    case "advisorBudget":
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
        ? { ok: true, value }
        : { ok: false };
    case "advisorTimeoutMs":
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_ADVISOR_TIMEOUT_MS
        ? { ok: true, value }
        : { ok: false };
    case "advisorMaxOutputTokens":
      return typeof value === "number" && Number.isSafeInteger(value) && value > 0
        ? { ok: true, value }
        : { ok: false };
    case "advisorEffort": {
      const effort = typeof value === "string" ? value.trim() : undefined;
      const allowed = new Set(["low", "medium", "high", "xhigh", "max"]);
      return effort === "" || (effort !== undefined && allowed.has(effort))
        ? { ok: true, value: effort ? effort as AdvisorEffort : undefined }
        : { ok: false };
    }
    case "advisorDisableSameModel":
    case "outcomeLogging":
      return typeof value === "boolean" ? { ok: true, value } : { ok: false };
  }
};

const applyLayer = (
  layer: ConfigLayer,
  label: string,
  config: AdvisorConfig,
  warnings: string[],
): void => {
  for (const key of Object.keys(FIELD_NAMES) as ConfigKey[]) {
    const value = valueFor(layer, key);
    if (value === undefined) {
      continue;
    }

    const parsed = parseValue(key, value);
    if (!parsed.ok) {
      const expected =
        key === "advisorBudget"
          ? "a non-negative safe integer"
          : key === "advisorTimeoutMs"
            ? `a safe integer from 0 through ${MAX_ADVISOR_TIMEOUT_MS}`
            : key === "advisorMaxOutputTokens"
              ? "a positive safe integer"
              : key === "advisorEffort"
                ? "low, medium, high, xhigh, max, or an empty string"
                : key === "advisorDisableSameModel" || key === "outcomeLogging"
                  ? "true or false"
                  : "a string";
      warnings.push(`Invalid ${key} in ${label}: expected ${expected}; the previous value was kept.`);
      continue;
    }

    if (key === "advisorFallbackModel") {
      const fallbackModel = parsed.value as string;
      if (fallbackModel.trim()) {
        config.advisorFallbackModel = fallbackModel.trim();
      } else {
        delete config.advisorFallbackModel;
      }
      continue;
    }
    if (key === "advisorEffort") {
      const effort = parsed.value as AdvisorEffort | undefined;
      if (effort) config.advisorEffort = effort;
      else delete config.advisorEffort;
      continue;
    }

    Object.assign(config, { [key]: parsed.value });
  }
};

const pluginOptionsFromEnv = (
  env: Record<string, string | undefined>,
  warnings: string[],
): ConfigLayer => {
  const values: ConfigLayer = {};
  const stringFields = [
    ["ADVISOR_MODEL", "advisorModel"],
    ["ADVISOR_FALLBACK_MODEL", "advisorFallbackModel"],
    ["ADVISOR_EFFORT", "advisorEffort"],
  ] as const;
  for (const [envKey, configKey] of stringFields) {
    if (env[envKey] !== undefined) {
      values[configKey] = env[envKey];
    }
  }

  for (const [envKey, configKey] of [
    ["ADVISOR_BUDGET", "advisorBudget"],
    ["ADVISOR_TIMEOUT_MS", "advisorTimeoutMs"],
    ["ADVISOR_MAX_OUTPUT_TOKENS", "advisorMaxOutputTokens"],
  ] as const) {
    if (env[envKey] === undefined || env[envKey] === "") continue;
    const number = Number(env[envKey]);
    values[configKey] = Number.isSafeInteger(number) ? number : env[envKey];
  }

  for (const [envKey, configKey] of [
    ["ADVISOR_DISABLE_SAME_MODEL", "advisorDisableSameModel"],
    ["ADVISOR_OUTCOME_LOGGING", "outcomeLogging"],
  ] as const) {
    const value = env[envKey];
    if (value === undefined || value === "") {
      continue;
    }
    if (value.toLowerCase() === "true") {
      values[configKey] = true;
    } else if (value.toLowerCase() === "false") {
      values[configKey] = false;
    } else {
      warnings.push(`Invalid ${envKey}: expected "true" or "false"; the previous value was kept.`);
    }
  }

  return values;
};

export function loadAdvisorConfig(
  options: LoadAdvisorConfigOptions = {},
): LoadedAdvisorConfig {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const configDir =
    options.configDir ?? env.CLAUDE_CONFIG_DIR ?? join(homeDir, ".claude");
  const cwd = resolve(options.cwd ?? process.cwd());
  const globalPath = join(configDir, "advisor.json");
  const projectPath = join(cwd, ".claude", "advisor.json");
  const warnings: string[] = [];
  const config: AdvisorConfig = { ...DEFAULTS };
  const unknownFieldsByFile: Record<string, Record<string, unknown>> = {};

  applyLayer(pluginOptionsFromEnv(env, warnings), "plugin options", config, warnings);

  for (const path of [globalPath, projectPath]) {
    const layer = readLayer(path, warnings);
    if (!layer) {
      continue;
    }

    const unknown = Object.fromEntries(
      Object.entries(layer).filter(([key]) => !RECOGNIZED_KEYS.has(key)),
    );
    if (Object.keys(unknown).length > 0) {
      unknownFieldsByFile[path] = unknown;
      warnings.push(
        `Advisor configuration at ${path} contains unrecognized key(s) ${Object.keys(unknown)
          .map((key) => JSON.stringify(key))
          .join(", ")}; they were preserved but ignored.`,
      );
    }

    applyLayer(layer, path, config, warnings);
  }

  return { config, warnings, unknownFieldsByFile };
}
