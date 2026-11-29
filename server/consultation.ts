import { randomUUID } from "node:crypto";
import { resolveAuth } from "./auth.js";
import type { AuthConfig } from "./auth.js";
import { callClaudeCli, ClaudeCliError } from "./claude-cli.js";
import type { ClaudeCliOptions } from "./claude-cli.js";
import type { AdvisorConfig, LoadedAdvisorConfig } from "./config.js";
import { loadAdvisorConfig } from "./config.js";
import { callMessagesApi, MessagesApiError, resolveAdvisorModelId } from "./client.js";
import type { MessagesClientOptions } from "./client.js";
import type { MessagesRequest, MessagesResponse } from "./client.js";
import { buildAdvisorFollowUpPrompt, buildAdvisorPrompt, ADVISOR_SYSTEM } from "./prompts.js";
import type { AdvisorPromptInput } from "./prompts.js";
import { normalizeUsage } from "./usage.js";
import type { NormalizedUsage } from "./usage.js";
import {
  consumeAdvisorCall,
  releaseAdvisorCall,
  reserveAdvisorCall,
} from "./budget.js";
import type {
  AdvisorCallReservation,
  BudgetSkipReason,
  ConsumeBudgetResult,
  ReserveBudgetResult,
} from "./budget.js";
import {
  claimAdvisorFollowUp,
  publishAdvisorFollowUp,
  releaseAdvisorFollowUpClaim,
} from "./follow-up.js";
import type { FollowUpClaim, FollowUpSkipReason } from "./follow-up.js";
import { issueAdvisorAdvice } from "./outcomes.js";

export interface AdvisorToolInput extends AdvisorPromptInput {
  activeModel?: string;
  contextTrusted?: boolean;
  followUpTo?: string;
  force?: boolean;
  sessionId?: string;
  toolUseId?: string;
}

export type AdvisorConsultationResult =
  | {
      kind: "skip";
      skipReason: "same-model" | BudgetSkipReason | FollowUpSkipReason;
      text: string;
      notices: string[];
    }
  | {
      kind: "success";
      adviceId: string;
      advisor: string;
      text: string;
      usage?: NormalizedUsage;
      notices: string[];
    };

export interface ConsultationBudgetController {
  reserve: (sessionId: string | undefined, callId: string | undefined, limit: number) => Promise<ReserveBudgetResult>;
  consume: (sessionId: string, reservation: AdvisorCallReservation, limit: number) => Promise<ConsumeBudgetResult>;
  release: (sessionId: string, reservation: AdvisorCallReservation) => Promise<void>;
}

export interface ConsultationDependencies {
  loadConfig?: () => LoadedAdvisorConfig;
  resolveAuth?: () => AuthConfig;
  messagesClient?: (
    request: MessagesRequest,
    options?: MessagesClientOptions,
  ) => Promise<MessagesResponse>;
  cliClient?: (
    request: MessagesRequest,
    options?: ClaudeCliOptions,
  ) => Promise<MessagesResponse>;
  budgetController?: ConsultationBudgetController;
  dataDir?: string;
  issueAdvice?: (sessionId: string, adviceId: string, adviceText: string, trigger: "consultation" | "follow-up") => Promise<void>;
  log?: (event: Record<string, unknown>) => void;
}

export interface FallbackRunner<Value> {
  model: string;
  run: () => Promise<Value>;
}

export function validateAdvisorInput(
  input: Pick<AdvisorToolInput, "question" | "draft" | "context" | "contextTrusted" | "followUpTo">,
): string | undefined {
  if (input.followUpTo?.trim()) {
    if (!input.question?.trim()) return "Follow-up calls require a new non-empty question";
    if (input.draft !== undefined) return "Follow-up calls accept a question and followUpTo only; drafts are not allowed";
    return undefined;
  }
  if (input.question?.trim() || input.draft?.trim()) {
    return undefined;
  }
  if (input.contextTrusted === true && input.context?.trim()) {
    return undefined;
  }
  return "No transcript context available; provide a non-empty question or draft";
}

const sameModel = (
  executorModel: string,
  advisorModel: string,
  modelEnv: Record<string, string | undefined>,
): boolean =>
  resolveAdvisorModelId(executorModel, modelEnv).toLowerCase() ===
  resolveAdvisorModelId(advisorModel, modelEnv).toLowerCase();

const budgetSkipText: Record<BudgetSkipReason | FollowUpSkipReason, string> = {
  "session-context-unavailable": "Advisor call skipped: trusted session context is unavailable; reload the plugin and retry.",
  "session-context-changed": "Advisor call skipped: session activity changed before dispatch; no provider request was sent.",
  "state-unavailable": "Advisor call skipped: session budget state is unavailable; no provider request was sent.",
  "budget-exhausted": "Advisor call budget exhausted for this session.",
  "duplicate-call": "Duplicate Advisor tool call ignored.",
  "reservation-expired": "Advisor call reservation expired before dispatch; retry the call.",
  "follow-up-unavailable": "Follow-up unavailable: the advice ID is unknown, expired, or its in-memory context was cleared. Start a fresh consultation.",
  "follow-up-stale": "Follow-up unavailable: a new user turn or tool activity changed the session context. Start a fresh consultation.",
  "follow-up-limit": "Follow-up chain reached its maximum depth of three. Start a fresh consultation.",
  "follow-up-in-progress": "This follow-up is already being processed. Wait for it to finish before retrying.",
};

const isFallbackEligible = (error: Error): boolean =>
  (error instanceof MessagesApiError || error instanceof ClaudeCliError) && error.fallbackEligible;

export async function consultAdvisor(
  input: AdvisorToolInput,
  dependencies: ConsultationDependencies = {},
  signal?: AbortSignal,
): Promise<AdvisorConsultationResult> {
  const validationError = validateAdvisorInput(input);
  if (validationError) {
    throw new TypeError(`Validation error: ${validationError}.`);
  }

  const startedAt = performance.now();
  const log = dependencies.log ?? ((event: Record<string, unknown>) => {
    console.error(JSON.stringify(event));
  });
  const emit = (event: Record<string, unknown>) => {
    try {
      log(event);
    } catch {
      // Logging must never change consultation behavior.
    }
  };
  let stage = "preflight";

  try {
    const loaded = (dependencies.loadConfig ?? (() => loadAdvisorConfig()))();
    const auth = (dependencies.resolveAuth ?? (() => resolveAuth()))();
    let model = resolveAdvisorModelId(loaded.config.advisorModel, auth.env);
    const activeModel = input.activeModel?.trim();

    if (
      !input.followUpTo?.trim() &&
      loaded.config.advisorDisableSameModel &&
      activeModel &&
      sameModel(activeModel, model, auth.env)
    ) {
      emit({ event: "consultation_skipped", reason: "same-model", model });
      return {
        kind: "skip",
        skipReason: "same-model",
        text: "Advisor disabled: executor and advisor are the same model.",
        notices: loaded.warnings,
      };
    }

    if (!input.sessionId || !input.toolUseId) {
      emit({ event: "consultation_skipped", reason: "session-context-unavailable" });
      return {
        kind: "skip",
        skipReason: "session-context-unavailable",
        text: budgetSkipText["session-context-unavailable"],
        notices: loaded.warnings,
      };
    }

    const dataDir = dependencies.dataDir ?? process.env.CLAUDE_PLUGIN_DATA;
    const budgetController = dependencies.budgetController ?? {
      reserve: (sessionId: string | undefined, callId: string | undefined, limit: number) =>
        reserveAdvisorCall(sessionId, callId, limit, dataDir),
      consume: (sessionId: string, reservation: AdvisorCallReservation, limit: number) =>
        consumeAdvisorCall(sessionId, reservation, limit, dataDir),
      release: (sessionId: string, reservation: AdvisorCallReservation) =>
        releaseAdvisorCall(sessionId, reservation, dataDir),
    };
    const reserved = await budgetController.reserve(
      input.sessionId,
      input.toolUseId,
      loaded.config.advisorBudget,
    );
    if (!reserved.ok) {
      emit({ event: "consultation_skipped", reason: reserved.reason });
      return {
        kind: "skip",
        skipReason: reserved.reason,
        text: budgetSkipText[reserved.reason],
        notices: loaded.warnings,
      };
    }

    let budgetConsumed = false;
    let followUpClaim: FollowUpClaim | undefined;
    try {
      if (input.followUpTo?.trim()) {
        const followUp = await claimAdvisorFollowUp(
          input.sessionId,
          input.followUpTo,
          reserved.reservation.snapshot,
          dataDir,
        );
        if (!followUp.ok) {
          emit({ event: "consultation_skipped", reason: followUp.reason });
          return {
            kind: "skip",
            skipReason: followUp.reason,
            text: budgetSkipText[followUp.reason],
            notices: loaded.warnings,
          };
        }
        followUpClaim = followUp.claim;
        model = followUpClaim.payload.model;
        if (
          loaded.config.advisorDisableSameModel &&
          activeModel &&
          sameModel(activeModel, model, auth.env)
        ) {
          emit({ event: "consultation_skipped", reason: "same-model", model });
          return {
            kind: "skip",
            skipReason: "same-model",
            text: "Advisor disabled: executor and advisor are the same model.",
            notices: loaded.warnings,
          };
        }
      }
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Advisor operation cancelled.");
      }
      const consumed = await budgetController.consume(
        input.sessionId,
        reserved.reservation,
        loaded.config.advisorBudget,
      );
      if (!consumed.ok) {
        emit({ event: "consultation_skipped", reason: consumed.reason });
        return {
          kind: "skip",
          skipReason: consumed.reason,
          text: budgetSkipText[consumed.reason],
          notices: loaded.warnings,
        };
      }
      budgetConsumed = true;

      const prompt = followUpClaim
        ? buildAdvisorFollowUpPrompt(followUpClaim.payload.messages, input.question!.trim())
        : buildAdvisorPrompt(input);
      const userPromptForHistory = followUpClaim ? input.question!.trim() : prompt;
      const systemPrompt = followUpClaim?.payload.systemPrompt ?? ADVISOR_SYSTEM;
      const request: MessagesRequest = {
        model,
        systemPrompt,
        prompt,
        auth,
        ...(loaded.config.advisorEffort ? { effort: loaded.config.advisorEffort } : {}),
        ...(signal ? { signal } : {}),
      };
      const notices = [...loaded.warnings];
      if (!followUpClaim && !input.context?.trim()) {
        notices.push(
          "No trusted transcript context was attached; the Advisor reviewed only the supplied question or draft.",
        );
      }
      const transport = auth.hasDirectAuth ? "messages_api" : "claude_cli";
      const fallbackRef = loaded.config.advisorFallbackModel?.trim();
      const fallbackModel = fallbackRef
        ? resolveAdvisorModelId(fallbackRef, auth.env)
        : undefined;
      const callModel = async (attemptModel: string): Promise<MessagesResponse> => {
        const attemptRequest = { ...request, model: attemptModel };
        stage = transport;
        emit({
          event: attemptModel === model ? "consultation_start" : "consultation_fallback_start",
          transport,
          model: attemptModel,
        });
        return auth.hasDirectAuth
          ? await (dependencies.messagesClient
              ? dependencies.messagesClient(attemptRequest, {
                  timeoutMs: loaded.config.advisorTimeoutMs,
                  maxTokens: loaded.config.advisorMaxOutputTokens,
                })
              : callMessagesApi(attemptRequest, {
                  timeoutMs: loaded.config.advisorTimeoutMs,
                  maxTokens: loaded.config.advisorMaxOutputTokens,
                }))
          : await (dependencies.cliClient
              ? dependencies.cliClient(attemptRequest, { timeoutMs: loaded.config.advisorTimeoutMs })
              : callClaudeCli(attemptRequest, { timeoutMs: loaded.config.advisorTimeoutMs }));
      };
      const fallback: FallbackRunner<MessagesResponse> | undefined = fallbackModel
        ? {
            model: fallbackModel,
            run: async () => {
              if (
                loaded.config.advisorDisableSameModel &&
                activeModel &&
                sameModel(activeModel, fallbackModel, auth.env)
              ) {
                emit({ event: "consultation_fallback_skipped", reason: "same-model", model: fallbackModel });
                throw new Error("Fallback Advisor model is the same as the active Executor model.");
              }
              return callModel(fallbackModel);
            },
          }
        : undefined;
      const attempted = await runWithFallback(
        model,
        () => callModel(model),
        fallback,
        (error) => !signal?.aborted && isFallbackEligible(error),
      );
      const response = attempted.value;
      const usage = normalizeUsage(response.usage, response.billing);
      const adviceId = randomUUID();
      const advisor = response.model || attempted.model;
      if (attempted.model !== model) {
        notices.push(`Primary Advisor model ${model} failed; fallback model ${attempted.model} supplied this response.`);
      }
      if (loaded.config.outcomeLogging) {
        try {
          await (dependencies.issueAdvice ?? issueAdvisorAdvice)(
            input.sessionId,
            adviceId,
            response.text,
            followUpClaim ? "follow-up" : "consultation",
            dataDir,
          );
        } catch {
          notices.push("Outcome metadata could not be stored; this adviceId may not accept an outcome record.");
        }
      }
      const cached = await publishAdvisorFollowUp({
        sessionId: input.sessionId,
        adviceId,
        model: advisor,
        systemPrompt,
        userPrompt: userPromptForHistory,
        assistantText: response.text,
        markers: reserved.reservation.snapshot,
        ...(followUpClaim ? { previousClaim: followUpClaim } : {}),
      }, dataDir);
      if (!cached) {
        notices.push(
          "Follow-up context was not cached because session state changed or storage was unavailable; start a fresh consultation next time.",
        );
      }
      emit({
        event: "consultation_complete",
        advisor,
        usage: usage ?? "unavailable",
        ms: Math.round(performance.now() - startedAt),
      });

      return {
        kind: "success",
        adviceId,
        advisor,
        text: response.text,
        ...(usage ? { usage } : {}),
        notices,
      };
    } finally {
      if (!budgetConsumed) {
        await budgetController.release(input.sessionId, reserved.reservation).catch(() => undefined);
      }
      if (followUpClaim) {
        await releaseAdvisorFollowUpClaim(input.sessionId, followUpClaim, dataDir).catch(() => undefined);
      }
    }
  } catch (error) {
    const errorStage = error instanceof MessagesApiError
      ? "messages_api"
      : error instanceof ClaudeCliError
        ? "claude_cli"
        : stage;
    emit({ event: "consultation_failed", stage: errorStage });
    throw error;
  }
}

/** Injectable primary→fallback attempt chain. The fallback runs at most once. */
export async function runWithFallback<Value>(
  primaryModel: string,
  primary: () => Promise<Value>,
  fallback?: FallbackRunner<Value>,
  shouldFallback: (error: Error) => boolean = () => true,
): Promise<{ model: string; value: Value }> {
  try {
    return { model: primaryModel, value: await primary() };
  } catch (primaryThrown) {
    const primaryError = primaryThrown instanceof Error
      ? primaryThrown
      : new Error(String(primaryThrown));
    if (!fallback || !shouldFallback(primaryError)) {
      throw primaryError;
    }

    if (fallback.model.toLowerCase() === primaryModel.toLowerCase()) {
      throw new Error(
        `Advisor model ${primaryModel} failed: ${primaryError.message}. Fallback Advisor model ${fallback.model} was not tried because it is the same model.`,
        { cause: primaryError },
      );
    }
    if (!shouldFallback(primaryError)) {
      throw primaryError;
    }

    try {
      return { model: fallback.model, value: await fallback.run() };
    } catch (fallbackThrown) {
      const fallbackError = fallbackThrown instanceof Error
        ? fallbackThrown
        : new Error(String(fallbackThrown));
      throw new Error(
        `Advisor model ${primaryModel} failed: ${primaryError.message}. Fallback Advisor model ${fallback.model} failed: ${fallbackError.message}.`,
        { cause: fallbackError },
      );
    }
  }
}

export type { AdvisorConfig };
