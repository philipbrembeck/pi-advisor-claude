import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const AUTH_ENV_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_CUSTOM_HEADERS",
] as const;

export const MODEL_ENV_KEYS = [
  "ANTHROPIC_DEFAULT_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "ANTHROPIC_CUSTOM_MODEL_OPTION",
  "ANTHROPIC_CUSTOM_MODEL_OPTION_NAME",
] as const;

const RELEVANT_ENV_KEYS = [...AUTH_ENV_KEYS, ...MODEL_ENV_KEYS];
type RelevantEnvKey = (typeof RELEVANT_ENV_KEYS)[number];

export interface AuthConfig {
  baseUrl: string;
  apiKey?: string;
  authToken?: string;
  customHeaders: Record<string, string>;
  env: Record<string, string>;
  hasDirectAuth: boolean;
}

export interface ResolveAuthOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
  homeDir?: string;
  configDir?: string;
}

export class AuthConfigurationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AuthConfigurationError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const own = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

const settingsEnv = (path: string): Partial<Record<RelevantEnvKey, string>> => {
  if (!existsSync(path)) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new AuthConfigurationError(
      `Cannot read Claude settings at ${path}: the file is not valid JSON.`,
      { cause: error },
    );
  }

  if (!isRecord(parsed)) {
    throw new AuthConfigurationError(
      `Cannot read Claude settings at ${path}: expected a JSON object.`,
    );
  }

  if (parsed.env === undefined) {
    return {};
  }
  if (!isRecord(parsed.env)) {
    throw new AuthConfigurationError(
      `Cannot read Claude settings at ${path}: "env" must be an object.`,
    );
  }

  const result: Partial<Record<RelevantEnvKey, string>> = {};
  for (const key of RELEVANT_ENV_KEYS) {
    if (!own(parsed.env, key)) {
      continue;
    }
    const value = parsed.env[key];
    if (typeof value !== "string") {
      throw new AuthConfigurationError(
        `Cannot read Claude settings at ${path}: env.${key} must be a string.`,
      );
    }
    result[key] = value;
  }
  return result;
};

const validateBaseUrl = (value: string | undefined): string => {
  if (!value?.trim()) {
    return "https://api.anthropic.com";
  }

  let url: URL;
  try {
    url = new URL(value.trim());
  } catch (error) {
    throw new AuthConfigurationError(
      "Invalid ANTHROPIC_BASE_URL: expected an absolute http(s) URL.",
      { cause: error },
    );
  }

  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new AuthConfigurationError(
      "Invalid ANTHROPIC_BASE_URL: use an http(s) URL without credentials, query, or fragment.",
    );
  }

  return url.toString().replace(/\/+$/u, "");
};

const parseCustomHeaders = (value: string | undefined): Record<string, string> => {
  const headers: Record<string, string> = {};
  const lowerNames = new Set<string>();

  for (const [index, rawLine] of (value ?? "").split(/\r?\n/u).entries()) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }

    const colon = line.indexOf(":");
    if (colon < 1) {
      throw new AuthConfigurationError(
        `Invalid ANTHROPIC_CUSTOM_HEADERS entry on line ${index + 1}: expected "Name: Value".`,
      );
    }

    const name = line.slice(0, colon).trim();
    const headerValue = line.slice(colon + 1).trim();
    if (
      !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name) ||
      !/^[\t\x20-\x7e]*$/u.test(headerValue)
    ) {
      throw new AuthConfigurationError(
        `Invalid ANTHROPIC_CUSTOM_HEADERS entry on line ${index + 1}: invalid HTTP header name or value.`,
      );
    }

    const lowerName = name.toLowerCase();
    if (lowerNames.has(lowerName)) {
      throw new AuthConfigurationError(
        `Invalid ANTHROPIC_CUSTOM_HEADERS: duplicate header ${name}.`,
      );
    }
    if (lowerName === "content-type" || lowerName === "anthropic-version") {
      throw new AuthConfigurationError(
        `ANTHROPIC_CUSTOM_HEADERS cannot override the required ${name} protocol header.`,
      );
    }

    lowerNames.add(lowerName);
    headers[name] = headerValue;
  }

  return headers;
};

export function hasDirectAuth(
  auth: Pick<AuthConfig, "apiKey" | "authToken" | "customHeaders">,
): boolean {
  if (auth.apiKey || auth.authToken) {
    return true;
  }
  return Object.keys(auth.customHeaders).some((name) => {
    const lowerName = name.toLowerCase();
    return lowerName === "authorization" || lowerName === "x-api-key";
  });
}

export function resolveAuth(options: ResolveAuthOptions = {}): AuthConfig {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const configDir =
    options.configDir ?? env.CLAUDE_CONFIG_DIR ?? join(homeDir, ".claude");
  const cwd = resolve(options.cwd ?? process.cwd());
  const settingsValues = {
    ...settingsEnv(join(configDir, "settings.json")),
    ...settingsEnv(join(cwd, ".claude", "settings.json")),
  };
  const effectiveEnv: Partial<Record<RelevantEnvKey, string>> = { ...settingsValues };

  for (const key of RELEVANT_ENV_KEYS) {
    if (env[key] !== undefined) {
      if (env[key] === "") {
        delete effectiveEnv[key];
      } else {
        effectiveEnv[key] = env[key];
      }
    }
  }

  const apiKey = effectiveEnv.ANTHROPIC_API_KEY?.trim() || undefined;
  const authToken = effectiveEnv.ANTHROPIC_AUTH_TOKEN?.trim() || undefined;
  if (apiKey && authToken) {
    throw new AuthConfigurationError(
      "Set either ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN, not both; the credentials use different authentication headers.",
    );
  }

  const customHeaders = parseCustomHeaders(effectiveEnv.ANTHROPIC_CUSTOM_HEADERS);
  const customHeaderNames = new Set(
    Object.keys(customHeaders).map((name) => name.toLowerCase()),
  );
  if (
    (apiKey && customHeaderNames.has("x-api-key")) ||
    (authToken && customHeaderNames.has("authorization"))
  ) {
    throw new AuthConfigurationError(
      "ANTHROPIC_CUSTOM_HEADERS duplicates the authentication header configured by ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN.",
    );
  }

  const credentials = [
    apiKey ? "apiKey" : undefined,
    authToken ? "authToken" : undefined,
  ].filter((value): value is string => value !== undefined);
  const customAuthCount = Number(customHeaderNames.has("x-api-key")) +
    Number(customHeaderNames.has("authorization"));
  if (credentials.length > 0 && customAuthCount > 0) {
    throw new AuthConfigurationError(
      "ANTHROPIC_CUSTOM_HEADERS cannot add a second authentication scheme alongside ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN.",
    );
  }
  if (credentials.length === 0 && customAuthCount > 1) {
    throw new AuthConfigurationError(
      "ANTHROPIC_CUSTOM_HEADERS must use one authentication scheme: x-api-key or authorization.",
    );
  }

  const baseUrl = validateBaseUrl(effectiveEnv.ANTHROPIC_BASE_URL);
  const resolvedEnv: Record<string, string> = {};
  for (const key of RELEVANT_ENV_KEYS) {
    const value = effectiveEnv[key];
    if (value !== undefined && value !== "") {
      resolvedEnv[key] = value;
    }
  }

  const result = {
    baseUrl,
    customHeaders,
    env: resolvedEnv,
    hasDirectAuth: false,
    ...(apiKey ? { apiKey } : {}),
    ...(authToken ? { authToken } : {}),
  };
  result.hasDirectAuth = hasDirectAuth(result);
  return result;
}
