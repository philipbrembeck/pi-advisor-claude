import type { AuthConfig } from "./auth.js";
import type { AdvisorEffort } from "./config.js";

// Fallback IDs match the Claude Code 2.1.292 aliases; provider-specific pins override them.
const DEFAULT_MODEL_IDS: Record<string, string> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-4-5",
  fable: "claude-fable-5-1",
};

const MAX_TIMEOUT_MS = 2_147_483_647;

const DEFAULT_MODEL_ENV: Record<string, string> = {
  opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
  haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  fable: "ANTHROPIC_DEFAULT_FABLE_MODEL",
};

export type MessagesErrorKind =
  | "auth"
  | "availability"
  | "provider"
  | "invalid-response"
  | "truncated"
  | "cancelled";

export class MessagesApiError extends Error {
  readonly fallbackEligible: boolean;

  constructor(
    message: string,
    readonly kind: MessagesErrorKind,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "MessagesApiError";
    this.fallbackEligible = ["auth", "availability", "provider", "truncated"].includes(kind);
  }
}

export interface MessagesRequest {
  model: string;
  systemPrompt: string;
  prompt: string;
  auth: AuthConfig;
  effort?: AdvisorEffort;
  signal?: AbortSignal;
}

export interface MessagesResponse {
  model: string;
  text: string;
  usage?: unknown;
  billing?: unknown;
}

export type MessagesFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface MessagesClientOptions {
  fetchImpl?: MessagesFetch;
  timeoutMs?: number;
  maxTokens?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const trimModelSuffix = (model: string): string => model.replace(/\[1m\]$/iu, "");

export function resolveAdvisorModelId(
  modelRef: string,
  modelEnv: Record<string, string | undefined> = {},
): string {
  const model = trimModelSuffix(modelRef.trim());
  const normalized = model.toLowerCase();

  if (normalized === "custom" || normalized === modelEnv.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME?.trim().toLowerCase()) {
    const custom = modelEnv.ANTHROPIC_CUSTOM_MODEL_OPTION?.trim();
    if (custom) {
      return trimModelSuffix(custom);
    }
  }

  if (normalized === "default") {
    const configuredDefault = modelEnv.ANTHROPIC_DEFAULT_MODEL?.trim();
    if (configuredDefault && configuredDefault.toLowerCase() !== "default") {
      return resolveAdvisorModelId(configuredDefault, modelEnv);
    }
    return DEFAULT_MODEL_IDS.opus!;
  }

  const alias = normalized === "opusplan" ? "opus" : normalized;
  const envKey = DEFAULT_MODEL_ENV[alias];
  if (envKey) {
    const configured = modelEnv[envKey]?.trim();
    return trimModelSuffix(configured || DEFAULT_MODEL_IDS[alias]!);
  }

  if (normalized === "best") {
    const configured = modelEnv.ANTHROPIC_DEFAULT_FABLE_MODEL?.trim();
    return trimModelSuffix(configured || DEFAULT_MODEL_IDS.fable!);
  }

  return model;
}

const messagesUrl = (baseUrl: string): string => {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/u, "");
  if (path.endsWith("/v1/messages")) {
    url.pathname = path;
  } else if (path.endsWith("/v1")) {
    url.pathname = `${path}/messages`;
  } else {
    url.pathname = `${path}/v1/messages`;
  }
  return url.toString();
};

const redact = (message: string, auth: AuthConfig): string => {
  const secrets = [
    auth.apiKey,
    auth.authToken,
    ...Object.values(auth.customHeaders),
  ].filter((secret): secret is string => Boolean(secret));
  let safe = message;
  for (const secret of secrets) {
    safe = safe.replaceAll(secret, "[redacted]");
  }
  return safe.slice(0, 2000);
};

const errorMessage = (body: unknown): string | undefined => {
  if (!isRecord(body)) {
    return undefined;
  }
  if (typeof body.error === "string") {
    return body.error;
  }
  if (isRecord(body.error) && typeof body.error.message === "string") {
    return body.error.message;
  }
  if (typeof body.message === "string") {
    return body.message;
  }
  return undefined;
};

const errorKindForStatus = (status: number): MessagesErrorKind => {
  if (status === 401 || status === 403) {
    return "auth";
  }
  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return "availability";
  }
  return "provider";
};

export async function callMessagesApi(
  request: MessagesRequest,
  options: MessagesClientOptions = {},
): Promise<MessagesResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 600_000;
  const maxTokens = options.maxTokens ?? 64_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError("Messages API timeout must be a safe integer from 0 through the platform maximum.");
  }
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
    throw new RangeError("Messages API max_tokens must be a positive safe integer.");
  }
  const model = resolveAdvisorModelId(request.model, request.auth.env);
  const headers = new Headers({
    accept: "application/json",
    "anthropic-version": "2023-06-01",
    "content-type": "application/json",
  });

  if (request.auth.apiKey) {
    headers.set("x-api-key", request.auth.apiKey);
  }
  if (request.auth.authToken) {
    headers.set("authorization", `Bearer ${request.auth.authToken}`);
  }
  for (const [name, value] of Object.entries(request.auth.customHeaders)) {
    headers.set(name, value);
  }

  const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const signal = request.signal && timeoutSignal
    ? AbortSignal.any([request.signal, timeoutSignal])
    : request.signal ?? timeoutSignal;
  let response: Response;
  try {
    response = await fetchImpl(messagesUrl(request.auth.baseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        system: request.systemPrompt,
        messages: [{ role: "user", content: request.prompt }],
        ...(request.effort ? { output_config: { effort: request.effort } } : {}),
      }),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (request.signal?.aborted) {
      throw new MessagesApiError("Messages API request was cancelled.", "cancelled", undefined, { cause: error });
    }
    if (timeoutSignal?.aborted) {
      throw new MessagesApiError(`Messages API request timed out after ${timeoutMs} ms.`, "availability", undefined, { cause: error });
    }
    throw new MessagesApiError(
      `Messages API network request failed: ${redact(error instanceof Error ? error.message : String(error), request.auth)}`,
      "availability",
      undefined,
      { cause: error },
    );
  }

  let bodyText: string;
  try {
    bodyText = await response.text();
  } catch (error) {
    if (request.signal?.aborted) {
      throw new MessagesApiError("Messages API request was cancelled.", "cancelled", undefined, { cause: error });
    }
    if (timeoutSignal?.aborted) {
      throw new MessagesApiError(`Messages API request timed out after ${timeoutMs} ms.`, "availability", undefined, { cause: error });
    }
    throw new MessagesApiError(
      `Messages API response could not be read (HTTP ${response.status}).`,
      "invalid-response",
      response.status,
      { cause: error },
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(bodyText);
  } catch (error) {
    if (!response.ok) {
      const message = redact(bodyText || response.statusText || "no error details", request.auth);
      throw new MessagesApiError(
        `Messages API returned HTTP ${response.status}: ${message}`,
        errorKindForStatus(response.status),
        response.status,
        { cause: error },
      );
    }
    throw new MessagesApiError(
      `Messages API returned invalid JSON (HTTP ${response.status}).`,
      "invalid-response",
      response.status,
      { cause: error },
    );
  }

  if (!response.ok) {
    const message = redact(errorMessage(payload) ?? response.statusText ?? "no error details", request.auth);
    throw new MessagesApiError(
      `Messages API returned HTTP ${response.status}: ${message}`,
      errorKindForStatus(response.status),
      response.status,
    );
  }

  if (!isRecord(payload) || !Array.isArray(payload.content)) {
    throw new MessagesApiError(
      "Messages API returned an invalid response: expected a content array.",
      "invalid-response",
      response.status,
    );
  }

  const text = payload.content
    .flatMap((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n")
    .trim();
  if (!text) {
    throw new MessagesApiError(
      "Advisor returned no usable text in the Messages API response.",
      "invalid-response",
      response.status,
    );
  }

  if (payload.stop_reason === "max_tokens") {
    throw new MessagesApiError(
      "Advisor response reached max_tokens and may be truncated; increase the output limit or use a fallback model.",
      "truncated",
      response.status,
    );
  }

  return {
    model: typeof payload.model === "string" ? payload.model : model,
    text,
    ...(payload.usage !== undefined ? { usage: payload.usage } : {}),
    billing: payload,
  };
}
