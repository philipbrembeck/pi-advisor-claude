import { describe, expect, test } from "bun:test";
import { resolveAuth } from "./auth.js";
import { callMessagesApi, MessagesApiError, resolveAdvisorModelId } from "./client.js";

const auth = (env: Record<string, string> = {}) =>
  resolveAuth({ env: { ANTHROPIC_API_KEY: "test-secret", ...env }, homeDir: "/tmp/no-home", cwd: "/tmp/no-project" });

describe("resolveAdvisorModelId", () => {
  test("maps built-in aliases to current Anthropic API IDs", () => {
    expect(resolveAdvisorModelId("opus")).toBe("claude-opus-5-5");
    expect(resolveAdvisorModelId("sonnet")).toBe("claude-sonnet-5-5");
    expect(resolveAdvisorModelId("haiku")).toBe("claude-haiku-4-5");
    expect(resolveAdvisorModelId("fable")).toBe("claude-fable-5-1");
  });

  test("honors provider alias overrides and the custom model option", () => {
    expect(
      resolveAdvisorModelId("opus", { ANTHROPIC_DEFAULT_OPUS_MODEL: "gateway/op-1[1m]" }),
    ).toBe("gateway/op-1");
    expect(
      resolveAdvisorModelId("Advisor Gateway", {
        ANTHROPIC_CUSTOM_MODEL_OPTION: "gateway/model-x",
        ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: "Advisor Gateway",
      }),
    ).toBe("gateway/model-x");
    expect(resolveAdvisorModelId("gateway/model-y")).toBe("gateway/model-y");
  });

  test("maps opusplan to Opus and resolves the configured default alias", () => {
    expect(resolveAdvisorModelId("opusplan")).toBe("claude-opus-5-5");
    expect(
      resolveAdvisorModelId("default", { ANTHROPIC_DEFAULT_MODEL: "sonnet" }),
    ).toBe("claude-sonnet-5-5");
  });
});

describe("callMessagesApi", () => {
  test("sends a Messages API request with credentials, system prompt, and resolved model", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const response = new Response(
      JSON.stringify({
        model: "gateway/model-x",
        content: [{ type: "text", text: "Independent advice." }],
        usage: { input_tokens: 20, output_tokens: 5 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

    const result = await callMessagesApi(
      {
        model: "opus",
        systemPrompt: "Advisor rules",
        prompt: "Review this.",
        auth: auth({
          ANTHROPIC_BASE_URL: "https://gateway.example/api",
          ANTHROPIC_DEFAULT_OPUS_MODEL: "gateway/model-x",
        }),
      },
      {
        fetchImpl: (async (input, init) => {
          capturedUrl = String(input);
          capturedInit = init;
          return response;
        }),
      },
    );

    expect(capturedUrl).toBe("https://gateway.example/api/v1/messages");
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get("x-api-key")).toBe("test-secret");
    expect(headers.get("anthropic-version")).toBe("2023-06-01");
    expect(JSON.parse(String(capturedInit?.body))).toEqual({
      model: "gateway/model-x",
      max_tokens: 64_000,
      system: "Advisor rules",
      messages: [{ role: "user", content: "Review this." }],
    });
    expect(result).toMatchObject({ model: "gateway/model-x", text: "Independent advice." });
  });

  test("uses a configurable finite output cap, effort, and no plugin timer when timeout is zero", async () => {
    let capturedInit: RequestInit | undefined;
    await callMessagesApi(
      {
        model: "opus",
        systemPrompt: "rules",
        prompt: "question",
        auth: auth(),
        effort: "xhigh",
      },
      {
        timeoutMs: 0,
        maxTokens: 32_000,
        fetchImpl: async (_input, init) => {
          capturedInit = init;
          return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
        },
      },
    );
    const body = JSON.parse(String(capturedInit?.body));
    expect(body.max_tokens).toBe(32_000);
    expect(body.output_config).toEqual({ effort: "xhigh" });
    expect(capturedInit?.signal).toBeUndefined();
  });

  test("preserves caller cancellation when the plugin timeout is disabled", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      callMessagesApi(
        { model: "opus", systemPrompt: "rules", prompt: "question", auth: auth(), signal: controller.signal },
        { timeoutMs: 0, fetchImpl: async (_input, init) => {
          expect(init?.signal?.aborted).toBe(true);
          throw new Error("cancelled by caller");
        } },
      ),
    ).rejects.toMatchObject({ kind: "cancelled" });
  });

  test("uses bearer auth and preserves an already-complete Messages path", async () => {
    let capturedUrl = "";
    let capturedHeaders: Headers | undefined;
    await callMessagesApi(
      {
        model: "claude-opus-5-5",
        systemPrompt: "rules",
        prompt: "question",
        auth: resolveAuth({
          env: {
            ANTHROPIC_BASE_URL: "https://gateway.example/v1/messages",
            ANTHROPIC_AUTH_TOKEN: "token-secret",
          },
          homeDir: "/tmp/no-home",
          cwd: "/tmp/no-project",
        }),
      },
      {
        fetchImpl: (async (input, init) => {
          capturedUrl = String(input);
          capturedHeaders = new Headers(init?.headers);
          return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
        }),
      },
    );
    expect(capturedUrl).toBe("https://gateway.example/v1/messages");
    expect(capturedHeaders?.get("authorization")).toBe("Bearer token-secret");
  });

  test("classifies direct API auth failure and redacts credentials", async () => {
    try {
      await callMessagesApi(
        { model: "opus", systemPrompt: "rules", prompt: "question", auth: auth() },
        {
          fetchImpl: (async () =>
            new Response(JSON.stringify({ error: { message: "rejected test-secret" } }), { status: 401 })),
        },
      );
      throw new Error("expected API call to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(MessagesApiError);
      expect(error).toMatchObject({ kind: "auth", status: 401, fallbackEligible: true });
      expect((error as Error).message).not.toContain("test-secret");
      expect((error as Error).message).toContain("[redacted]");
    }
  });

  test("rejects empty text and max-token truncated output", async () => {
    for (const body of [
      { content: [{ type: "image", source: {} }] },
      { content: [{ type: "text", text: "partial" }], stop_reason: "max_tokens" },
    ]) {
      await expect(
        callMessagesApi(
          { model: "opus", systemPrompt: "rules", prompt: "question", auth: auth() },
          {
            fetchImpl: (async () =>
              new Response(JSON.stringify(body), { status: 200 })),
          },
        ),
      ).rejects.toBeInstanceOf(MessagesApiError);
    }
  });

  test("classifies a timeout while reading the response as an availability failure", async () => {
    const cause = new Error("body aborted");
    await expect(
      callMessagesApi(
        { model: "opus", systemPrompt: "rules", prompt: "question", auth: auth() },
        { timeoutMs: 10, fetchImpl: async (_input, init) => {
          const response = new Response(null, { status: 200 });
          response.text = () => new Promise((_resolve, reject) => {
            if (init!.signal!.aborted) reject(cause);
            else init!.signal!.addEventListener("abort", () => reject(cause), { once: true });
          });
          return response;
        } },
      ),
    ).rejects.toMatchObject({ kind: "availability", fallbackEligible: true, cause });
  });

  test("classifies caller cancellation while reading the response as cancelled", async () => {
    const controller = new AbortController();
    const cause = new Error("body aborted");
    await expect(
      callMessagesApi(
        { model: "opus", systemPrompt: "rules", prompt: "question", auth: auth(), signal: controller.signal },
        { fetchImpl: async () => {
          const response = new Response(null, { status: 200 });
          response.text = async () => { controller.abort(); throw cause; };
          return response;
        } },
      ),
    ).rejects.toMatchObject({ kind: "cancelled", fallbackEligible: false, cause });
  });

  test("classifies other response read failures as invalid responses", async () => {
    const cause = new Error("body read failed");
    await expect(
      callMessagesApi(
        { model: "opus", systemPrompt: "rules", prompt: "question", auth: auth() },
        { fetchImpl: async () => {
          const response = new Response(null, { status: 200 });
          response.text = async () => { throw cause; };
          return response;
        } },
      ),
    ).rejects.toMatchObject({ kind: "invalid-response", status: 200, fallbackEligible: false, cause });
  });

  test("classifies network failures as availability failures", async () => {
    await expect(
      callMessagesApi(
        { model: "opus", systemPrompt: "rules", prompt: "question", auth: auth() },
        { fetchImpl: async () => { throw new Error("socket closed"); } },
      ),
    ).rejects.toMatchObject({ kind: "availability", fallbackEligible: true });
  });
});
