/**
 * Generation failure classification.
 *
 * Every provider reports a failed image / video / audio generation in its own
 * shape: an HTTP error body, a 200 with no output plus a `finishReason`, a
 * `blockReason`, an NSFW flag, a moderated task status, a failure code on a
 * polled job. Before this module the adapters passed the provider's own text
 * (or "The API returned an empty response.") straight to the user and marked a
 * policy block as retryable.
 *
 * Here every failure becomes one of our `IRIS_GEN_*` codes. The code decides
 * retry behaviour and the user-facing text (servers translate it, see
 * `core/server/src/core/errors/problem-details/lang`). The provider's own code,
 * text and the reason we found are kept apart (`providerCode`,
 * `providerMessage`, `reason`) for operators and are never shown to users.
 */

import type { AIResponse } from "./types.js";

// ============================================================
// CODES
// ============================================================

export const GENERATION_ERROR_CODES = {
  /** The prompt (text) was rejected by a safety / content policy. */
  BLOCKED_PROMPT: "IRIS_GEN_BLOCKED_PROMPT",
  /** An input image / video / audio was rejected by a safety policy. */
  BLOCKED_INPUT: "IRIS_GEN_BLOCKED_INPUT",
  /** The generated result was withheld by a safety filter. */
  BLOCKED_OUTPUT: "IRIS_GEN_BLOCKED_OUTPUT",
  /** Blocked by a safety policy, stage unknown. */
  BLOCKED: "IRIS_GEN_BLOCKED",
  /** The provider answered without any output and gave no reason. */
  EMPTY_OUTPUT: "IRIS_GEN_EMPTY_OUTPUT",
  RATE_LIMITED: "IRIS_GEN_RATE_LIMITED",
  /**
   * Provider outage, overload or 5xx. Also our own provider-account problems
   * (balance, quota, expired key): users never learn those, operators read
   * `cause` in the Iris error log.
   */
  PROVIDER_UNAVAILABLE: "IRIS_GEN_PROVIDER_UNAVAILABLE",
  TIMEOUT: "IRIS_GEN_TIMEOUT",
  /** The provider rejected the parameters or inputs (not a policy block). */
  INVALID_INPUT: "IRIS_GEN_INVALID_INPUT",
  /** Model or capability is not supported / retired. */
  UNSUPPORTED: "IRIS_GEN_UNSUPPORTED",
  /** Anything else. */
  FAILED: "IRIS_GEN_FAILED",
} as const;

export type GenerationErrorCode =
  (typeof GENERATION_ERROR_CODES)[keyof typeof GENERATION_ERROR_CODES];

const ALL_CODES = new Set<string>(Object.values(GENERATION_ERROR_CODES));

export function isGenerationErrorCode(
  value: unknown,
): value is GenerationErrorCode {
  return typeof value === "string" && ALL_CODES.has(value);
}

/** Whether the same request is worth sending again unchanged. */
export const GENERATION_ERROR_RETRYABLE: Record<GenerationErrorCode, boolean> =
  {
    IRIS_GEN_BLOCKED_PROMPT: false,
    IRIS_GEN_BLOCKED_INPUT: false,
    IRIS_GEN_BLOCKED_OUTPUT: false,
    IRIS_GEN_BLOCKED: false,
    IRIS_GEN_EMPTY_OUTPUT: true,
    IRIS_GEN_RATE_LIMITED: true,
    IRIS_GEN_PROVIDER_UNAVAILABLE: true,
    IRIS_GEN_TIMEOUT: true,
    IRIS_GEN_INVALID_INPUT: false,
    IRIS_GEN_UNSUPPORTED: false,
    IRIS_GEN_FAILED: true,
  };

/**
 * The only user-facing text for a generation failure: one short English
 * sentence per code, the same on every surface (no translations by decision,
 * 2026-12-01). Never name the provider or our account state here.
 */
export const GENERATION_ERROR_MESSAGES: Record<GenerationErrorCode, string> = {
  IRIS_GEN_BLOCKED_PROMPT: "Blocked by content policy. Try a different prompt.",
  IRIS_GEN_BLOCKED_INPUT: "Blocked by content policy. Try a different file.",
  IRIS_GEN_BLOCKED_OUTPUT: "Blocked by content policy.",
  IRIS_GEN_BLOCKED: "Blocked by content policy.",
  IRIS_GEN_EMPTY_OUTPUT: "No result was generated. Please try again.",
  IRIS_GEN_RATE_LIMITED: "This service is busy. Please try again shortly.",
  IRIS_GEN_PROVIDER_UNAVAILABLE: "This service is temporarily unavailable.",
  IRIS_GEN_TIMEOUT: "Generation timed out. Please try again.",
  IRIS_GEN_INVALID_INPUT: "Invalid settings or input.",
  IRIS_GEN_UNSUPPORTED: "Not supported by this model.",
  IRIS_GEN_FAILED: "Generation failed. Please try again.",
};

// ============================================================
// CLASSIFICATION
// ============================================================

export interface GenerationFailure {
  code: GenerationErrorCode;
  retryable: boolean;
  retryAfter?: number;
  /** The adapter's / provider's own error code (e.g. `GOOGLE_API_ERROR`, `EMPTY_RESPONSE`). */
  providerCode?: string;
  /** The provider's own text. Operators only. */
  providerMessage?: string;
  /** Provider HTTP status, when there was one. */
  providerStatus?: number;
  /** What we found, e.g. `finishReason=IMAGE_SAFETY`. Operators only. */
  reason?: string;
  /**
   * Internal cause behind a generic public code, e.g. `provider_quota` (our
   * provider balance ran out) or `provider_auth` (our key was rejected).
   * Operators only.
   */
  cause?: GenerationFailureCause;
  provider?: string;
}

export type GenerationFailureCause = "provider_quota" | "provider_auth";

export interface ClassifyInput {
  /** Adapter error code (pre-normalisation). */
  code?: string;
  message?: string;
  status?: number;
  /** Raw provider payload (error body or the empty success body). */
  raw?: unknown;
  provider?: string;
  retryAfter?: number;
}

type Stage = "prompt" | "input" | "output" | "unknown";

const STAGE_CODE: Record<Stage, GenerationErrorCode> = {
  prompt: GENERATION_ERROR_CODES.BLOCKED_PROMPT,
  input: GENERATION_ERROR_CODES.BLOCKED_INPUT,
  output: GENERATION_ERROR_CODES.BLOCKED_OUTPUT,
  unknown: GENERATION_ERROR_CODES.BLOCKED,
};

const MAX_TEXT = 2000;

function clip(text: string | undefined): string | undefined {
  if (!text) return undefined;
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
}

// --- text patterns -----------------------------------------------------------

/** Safety / policy wording used by the providers we call. */
const BLOCK_TEXT =
  /(safety (system|filter|polic|check|reasons?|guideline)|safety\.(input|output)|image_safety|\bsafety\b(?!_settings?)|blocked by (your|the|our) |moderat(ed|ion)|\bnsfw\b|content[ _-]?polic|polic(y|ies) violation|violat\w* (our|the|its) (usage|content|terms|polic)|inappropriate|prohibited[ _-]?content|sensitive content|flagged as sensitive|\be005\b|risk control|content security|\bunsafe\b|explicit content|sexual|blocklist|responsible ai|(content|rai|media) ?filtered|filtered (out )?by|not allowed because|prompt not allowed|content not allowed)/i;

const STAGE_INPUT =
  /(safety\.input\.(image|video|audio)|(input|uploaded|reference|source|init|start|end|first|last)[ _-]?(image|frame|photo|video|audio|file)|image input|input media)/i;
const STAGE_OUTPUT =
  /(safety\.output|output|generated (image|video|content|media|audio)|the result|content moderated|nsfw (content|concepts?) (was )?detected|image_safety|image_prohibited)/i;
const STAGE_PROMPT =
  /(safety\.input\.text|prompt|text input|request moderated|blockreason|your request was rejected)/i;

/** A model answering with a refusal text instead of an image (Gemini image models). */
const REFUSAL_TEXT =
  /(i (can'?t|cannot|am unable to|'m unable to|am not able to|won'?t)|i'?m not able to|unable to (create|generate|fulfill|help)|can'?t (create|generate|help|fulfill|make)|cannot (create|generate|fulfill|make)) /i;

const QUOTA_TEXT =
  /(insufficient[_ ]?(quota|credits?|balance|funds)|quota (exceeded|exhausted)|exceeded your (current )?quota|billing|credit balance|out of credits|payment required|account balance|not enough (credits|balance)|exhausted balance|user is locked|balance (is )?(too low|exhausted)|top up|spending limit)/i;
const RATE_TEXT =
  /(rate[ _-]?limit|too many requests|resource[_ ]exhausted|throttl|concurrency limit)/i;
const AUTH_TEXT =
  /(api[ _-]?key|unauthori[sz]ed|unauthenticated|invalid (credentials|token|key)|authentication|permission[_ ]denied|forbidden|not configured|credentials|access token)/i;
const TIMEOUT_TEXT =
  /(timed? ?out|timeout|deadline[_ ]exceeded|etimedout|took too long)/i;
const UNAVAILABLE_TEXT =
  /(overloaded|unavailable|internal (server )?error|bad gateway|econnreset|econnrefused|fetch failed|socket hang up|server error|\b5\d\d\b - |upstream)/i;
const UNSUPPORTED_TEXT =
  /(not supported|unsupported|no longer available|retired|deprecated|model not found|unknown model|does not exist)/i;
const INVALID_TEXT =
  /(invalid|must be|required|missing|too (large|long|big|short|small)|exceeds|not a valid|malformed|unprocessable|bad request|cannot be (empty|blank)|out of range)/i;

const INVALID_CODES = new Set([
  "VALIDATION_ERROR",
  "MISSING_INPUT",
  "MISSING_PROMPT",
  "MISSING_INPUT_IMAGE",
  "MISSING_MASK_IMAGE",
  "MISSING_TEXT",
  "MISSING_INPUT_AUDIO",
  "MISSING_STYLE_IMAGE",
  "MISSING_REFERENCE_INPUT",
  "INVALID_INPUT",
]);
const UNSUPPORTED_CODES = new Set([
  "UNSUPPORTED_CAPABILITY",
  "MODEL_RETIRED",
  "UNKNOWN_MODEL",
  "MODEL_CAPABILITY_MISMATCH",
  "NOT_SUPPORTED",
  "IRIS_MODEL_NOT_FOUND",
  "IRIS_MODEL_NOT_SUPPORTED",
  "IRIS_MODEL_CAPABILITY_MISMATCH",
]);
const AUTH_CODES = new Set([
  "NOT_INITIALIZED",
  "IRIS_PROVIDER_NOT_CONFIGURED",
  "IRIS_PROVIDER_INVALID_CREDENTIALS",
  "PROVIDER_NOT_CONFIGURED",
]);

/** Gemini / Vertex finish reasons that mean the output was withheld by policy. */
const SAFETY_FINISH = new Set([
  "SAFETY",
  "IMAGE_SAFETY",
  "PROHIBITED_CONTENT",
  "IMAGE_PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
  "RECITATION",
  "IMAGE_RECITATION",
  "CONTENT_FILTERED", // Stability
  "CONTENT_FILTER", // OpenAI-compatible text
]);

// --- payload scan ------------------------------------------------------------

interface PayloadSignals {
  blockStage?: Stage;
  reasons: string[];
  texts: string[];
  refusals: string[];
}

function addReason(signals: PayloadSignals, reason: string): void {
  if (signals.reasons.length < 8 && !signals.reasons.includes(reason)) {
    signals.reasons.push(reason);
  }
}

function block(signals: PayloadSignals, stage: Stage, reason: string): void {
  // A known stage beats "unknown"; the first known stage wins.
  if (!signals.blockStage || signals.blockStage === "unknown") {
    signals.blockStage = stage;
  }
  addReason(signals, reason);
}

function stageFromText(text: string): Stage {
  // Replicate E005: "The input or output was flagged as sensitive".
  if (/input or output|output or input/i.test(text)) return "unknown";
  // Exact provider markers first (BFL statuses, Runway failure codes).
  if (/safety\.input\.text|request moderated/i.test(text)) return "prompt";
  if (/safety\.input\.(image|video|audio)/i.test(text)) return "input";
  if (/safety\.output|content moderated/i.test(text)) return "output";
  if (STAGE_INPUT.test(text)) return "input";
  if (STAGE_OUTPUT.test(text)) return "output";
  if (STAGE_PROMPT.test(text)) return "prompt";
  return "unknown";
}

const TEXT_KEYS = new Set([
  "message",
  "error",
  "detail",
  "details",
  "msg",
  "failure",
  "failure_reason",
  "failureReason",
  "failure_code",
  "task_status_msg",
  "status_message",
  "reason",
  "finishMessage",
  "description",
  "title",
  "logs",
]);

function scanPayload(raw: unknown): PayloadSignals {
  const signals: PayloadSignals = { reasons: [], texts: [], refusals: [] };
  let budget = 3000;

  const visit = (value: unknown, key: string, depth: number): void => {
    if (budget-- <= 0 || depth > 8 || value === null || value === undefined) {
      return;
    }
    if (typeof value === "string") {
      // Skip media payloads.
      if (value.length > 4000) return;
      if (TEXT_KEYS.has(key) && signals.texts.length < 12) {
        signals.texts.push(value);
      }
      if (key === "text" && REFUSAL_TEXT.test(value)) {
        signals.refusals.push(value);
      }
      return;
    }
    if (typeof value === "boolean" || typeof value === "number") {
      if (key === "is_image_safe" && value === false) {
        block(signals, "output", "is_image_safe=false");
      }
      if (
        (key === "nsfw_content_detected" ||
          key === "nsfw" ||
          key === "is_nsfw") &&
        value === true
      ) {
        block(signals, "output", `${key}=true`);
      }
      if (key === "raiMediaFilteredCount" && typeof value === "number") {
        if (value > 0)
          block(signals, "unknown", `raiMediaFilteredCount=${value}`);
      }
      return;
    }
    if (Array.isArray(value)) {
      if (key === "has_nsfw_concepts" || key === "nsfw_content_detected") {
        if (value.some((v) => v === true)) {
          block(signals, "output", `${key}=true`);
        }
        return;
      }
      if (key === "raiMediaFilteredReasons" || key === "raiFilteredReasons") {
        for (const v of value) {
          if (typeof v === "string") {
            block(signals, stageFromText(v), `${key}: ${v.slice(0, 300)}`);
          }
        }
        return;
      }
      for (const item of value) visit(item, key, depth + 1);
      return;
    }
    if (typeof value !== "object") return;

    const obj = value as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string") {
        const upper = v.toUpperCase();
        // Gemini: prompt blocked before generation.
        if (k === "blockReason" && upper !== "BLOCK_REASON_UNSPECIFIED") {
          block(signals, "prompt", `blockReason=${v}`);
          continue;
        }
        // Gemini / Vertex / Stability finish reasons.
        if (k === "finishReason" || k === "finish_reason") {
          if (SAFETY_FINISH.has(upper)) {
            block(signals, "output", `${k}=${v}`);
          } else if (upper !== "STOP" && upper !== "SUCCESS") {
            addReason(signals, `${k}=${v}`);
          }
          continue;
        }
        // Imagen: per-prediction filter reason.
        if (k === "raiFilteredReason") {
          block(
            signals,
            stageFromText(v),
            `raiFilteredReason: ${v.slice(0, 300)}`,
          );
          continue;
        }
        // BFL task status.
        if (k === "status" && upper === "REQUEST MODERATED") {
          block(signals, "prompt", "status=Request Moderated");
          continue;
        }
        if (k === "status" && upper === "CONTENT MODERATED") {
          block(signals, "output", "status=Content Moderated");
          continue;
        }
        // Runway: failureCode SAFETY.INPUT.TEXT / SAFETY.INPUT.IMAGE / SAFETY.OUTPUT.*
        if (
          (k === "failureCode" || k === "failure_code") &&
          upper.startsWith("SAFETY")
        ) {
          const stage: Stage = upper.includes("INPUT.TEXT")
            ? "prompt"
            : upper.includes("INPUT")
              ? "input"
              : upper.includes("OUTPUT")
                ? "output"
                : "unknown";
          block(signals, stage, `${k}=${v}`);
          continue;
        }
        // OpenAI: error.code moderation_blocked / content_policy_violation.
        // fal: detail[].type content_policy_violation. Stability: name content_moderation.
        if (
          (k === "code" || k === "type" || k === "name") &&
          /^(moderation_blocked|content_policy_violation|content_moderation|content_filter|safety_violation)$/i.test(
            v,
          )
        ) {
          const siblingText = [obj.message, obj.msg, obj.detail]
            .filter((t): t is string => typeof t === "string")
            .join(" ");
          const stage = siblingText ? stageFromText(siblingText) : "unknown";
          block(
            signals,
            stage === "unknown" && k === "code" ? "prompt" : stage,
            `${k}=${v}`,
          );
          continue;
        }
      }
      visit(v, k, depth + 1);
    }
  };

  if (typeof raw === "string") {
    const parsed = tryParseJson(raw);
    if (parsed !== undefined) visit(parsed, "", 0);
    else signals.texts.push(raw.slice(0, 4000));
  } else {
    visit(raw, "", 0);
  }
  return signals;
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/** JSON embedded in an adapter message, e.g. `google API error: 400 - {"error":...}`. */
function embeddedJson(message: string | undefined): unknown {
  if (!message) return undefined;
  const start = message.indexOf("{");
  if (start < 0) return undefined;
  return tryParseJson(message.slice(start));
}

function statusFromMessage(message: string | undefined): number | undefined {
  if (!message) return undefined;
  const match =
    message.match(/API error: (\d{3})\b/i) ??
    message.match(/\b(?:status|HTTP)[ :=]+(\d{3})\b/i);
  if (!match) return undefined;
  const status = Number(match[1]);
  return status >= 400 && status < 600 ? status : undefined;
}

/**
 * Map any provider failure to our code. Pure: same input → same output.
 */
export function classifyGenerationFailure(
  input: ClassifyInput,
): GenerationFailure {
  const providerCode = input.code;
  const message = input.message ?? "";
  const status = input.status ?? statusFromMessage(message);

  const signals = scanPayload(input.raw);
  const embedded = embeddedJson(message);
  if (embedded !== undefined) {
    const more = scanPayload(embedded);
    if (
      more.blockStage &&
      (!signals.blockStage || signals.blockStage === "unknown")
    ) {
      signals.blockStage = more.blockStage;
    }
    signals.reasons.push(
      ...more.reasons.filter((r) => !signals.reasons.includes(r)),
    );
    signals.texts.push(...more.texts);
    signals.refusals.push(...more.refusals);
  }

  const allText = [message, ...signals.texts].join(" \n ");

  const result = (
    code: GenerationErrorCode,
    reason?: string,
    cause?: GenerationFailureCause,
  ): GenerationFailure => {
    const reasons = [...signals.reasons];
    if (reason && !reasons.includes(reason)) reasons.unshift(reason);
    const out: GenerationFailure = {
      code,
      // Our provider account problems do not fix themselves on a rerun.
      retryable: cause ? false : GENERATION_ERROR_RETRYABLE[code],
      providerCode,
      providerMessage: clip(message || signals.texts[0]),
      providerStatus: status,
      reason: reasons.length ? clip(reasons.join("; ")) : undefined,
      provider: input.provider,
    };
    if (cause) out.cause = cause;
    if (code === GENERATION_ERROR_CODES.RATE_LIMITED) {
      out.retryAfter = input.retryAfter ?? 60;
    }
    return out;
  };

  // 1) Policy blocks first: they are never retryable whatever the status.
  if (signals.blockStage) {
    let stage = signals.blockStage;
    if (stage === "unknown") stage = stageFromText(allText);
    return result(STAGE_CODE[stage]);
  }
  if (BLOCK_TEXT.test(allText)) {
    return result(
      STAGE_CODE[stageFromText(allText)],
      "policy wording in provider text",
    );
  }
  if (signals.refusals.length > 0) {
    return result(
      GENERATION_ERROR_CODES.BLOCKED_PROMPT,
      `model refused: ${signals.refusals[0].slice(0, 300)}`,
    );
  }

  // 2) Adapter codes we already know.
  if (providerCode && isGenerationErrorCode(providerCode)) {
    return result(providerCode);
  }
  if (providerCode && INVALID_CODES.has(providerCode)) {
    return result(GENERATION_ERROR_CODES.INVALID_INPUT);
  }
  if (providerCode && UNSUPPORTED_CODES.has(providerCode)) {
    return result(GENERATION_ERROR_CODES.UNSUPPORTED);
  }
  if (providerCode && AUTH_CODES.has(providerCode)) {
    return result(
      GENERATION_ERROR_CODES.PROVIDER_UNAVAILABLE,
      undefined,
      "provider_auth",
    );
  }
  if (
    providerCode === "RATE_LIMITED" ||
    providerCode === "IRIS_PROVIDER_RATE_LIMITED"
  ) {
    return result(GENERATION_ERROR_CODES.RATE_LIMITED);
  }

  // 3) HTTP status.
  if (status !== undefined) {
    if (status === 402 || (status >= 400 && QUOTA_TEXT.test(allText))) {
      return result(
        GENERATION_ERROR_CODES.PROVIDER_UNAVAILABLE,
        undefined,
        "provider_quota",
      );
    }
    if (status === 429) return result(GENERATION_ERROR_CODES.RATE_LIMITED);
    if (status === 401 || status === 403) {
      return result(
        GENERATION_ERROR_CODES.PROVIDER_UNAVAILABLE,
        undefined,
        "provider_auth",
      );
    }
    if (status === 408 || status === 504) {
      return result(GENERATION_ERROR_CODES.TIMEOUT);
    }
    if (status >= 500) {
      return result(GENERATION_ERROR_CODES.PROVIDER_UNAVAILABLE);
    }
    // 410 Gone: the provider retired the model or endpoint (Luma Ray 2 on
    // dream-machine/v1, 2026-12-04). Not something the user's settings fix.
    if (status === 404 || status === 410) {
      return result(GENERATION_ERROR_CODES.UNSUPPORTED);
    }
    if (status >= 400) {
      if (UNSUPPORTED_TEXT.test(allText)) {
        return result(GENERATION_ERROR_CODES.UNSUPPORTED);
      }
      return result(GENERATION_ERROR_CODES.INVALID_INPUT);
    }
  }

  // 4) Empty output with no recognisable reason.
  if (providerCode === "EMPTY_RESPONSE") {
    return result(GENERATION_ERROR_CODES.EMPTY_OUTPUT);
  }

  // 5) Text only (thrown errors, polled job failures).
  if (QUOTA_TEXT.test(allText))
    return result(
      GENERATION_ERROR_CODES.PROVIDER_UNAVAILABLE,
      undefined,
      "provider_quota",
    );
  if (RATE_TEXT.test(allText))
    return result(GENERATION_ERROR_CODES.RATE_LIMITED);
  if (TIMEOUT_TEXT.test(allText)) return result(GENERATION_ERROR_CODES.TIMEOUT);
  if (AUTH_TEXT.test(allText))
    return result(
      GENERATION_ERROR_CODES.PROVIDER_UNAVAILABLE,
      undefined,
      "provider_auth",
    );
  if (UNSUPPORTED_TEXT.test(allText))
    return result(GENERATION_ERROR_CODES.UNSUPPORTED);
  if (UNAVAILABLE_TEXT.test(allText)) {
    return result(GENERATION_ERROR_CODES.PROVIDER_UNAVAILABLE);
  }
  if (
    /no (image|video|audio|media|output|result)s? (was |were )?(generated|returned)|empty (response|result|output)/i.test(
      allText,
    )
  ) {
    return result(GENERATION_ERROR_CODES.EMPTY_OUTPUT);
  }
  if (INVALID_TEXT.test(allText))
    return result(GENERATION_ERROR_CODES.INVALID_INPUT);

  return result(GENERATION_ERROR_CODES.FAILED);
}

// ============================================================
// AIResponse NORMALISATION
// ============================================================

type AIResponseError = NonNullable<AIResponse["error"]>;

/**
 * Rewrite a failed AIResponse in place so `error.code` is ours and
 * `error.message` is our English text. The provider's code / text / reason move
 * to `providerCode` / `providerMessage` / `reason`. Idempotent.
 */
export function normalizeAIResponseError(
  response: AIResponse,
  hints: { status?: number } = {},
): AIResponse {
  if (response.success || !response.error) return response;
  const error = response.error as AIResponseError;
  if (isGenerationErrorCode(error.code)) return response;

  const failure = classifyGenerationFailure({
    code: error.code,
    message: error.message,
    status: hints.status ?? error.providerStatus,
    raw: response.rawResponse,
    provider: response.metadata?.provider,
    retryAfter: error.retryAfter,
  });
  response.error = {
    code: failure.code,
    message: GENERATION_ERROR_MESSAGES[failure.code],
    retryable: failure.retryable,
    retryAfter: failure.retryAfter,
    providerCode: failure.providerCode,
    providerMessage: failure.providerMessage,
    providerStatus: failure.providerStatus,
    reason: failure.reason,
    cause: failure.cause,
  };
  return response;
}

// ============================================================
// THROWABLE FORM
// ============================================================

/**
 * Error thrown by generation paths (workflow nodes, server services). `message`
 * is our English user text; operator detail lives on the other fields.
 */
export class GenerationError extends Error {
  readonly code: GenerationErrorCode;
  readonly retryable: boolean;
  readonly retryAfter?: number;
  readonly providerCode?: string;
  readonly providerMessage?: string;
  readonly providerStatus?: number;
  readonly reason?: string;
  readonly cause?: GenerationFailureCause;
  readonly provider?: string;

  constructor(failure: GenerationFailure) {
    super(GENERATION_ERROR_MESSAGES[failure.code]);
    this.name = "GenerationError";
    this.code = failure.code;
    this.retryable = failure.retryable;
    this.retryAfter = failure.retryAfter;
    this.providerCode = failure.providerCode;
    this.providerMessage = failure.providerMessage;
    this.providerStatus = failure.providerStatus;
    this.reason = failure.reason;
    this.cause = failure.cause;
    this.provider = failure.provider;
  }

  toFailure(): GenerationFailure {
    return {
      code: this.code,
      retryable: this.retryable,
      retryAfter: this.retryAfter,
      providerCode: this.providerCode,
      providerMessage: this.providerMessage,
      providerStatus: this.providerStatus,
      reason: this.reason,
      cause: this.cause,
      provider: this.provider,
    };
  }
}

/** Failure carried by a failed AIResponse (normalising it first). */
export function generationFailureFromResponse(
  response: AIResponse,
): GenerationFailure {
  normalizeAIResponseError(response);
  const error = response.error;
  if (!error || !isGenerationErrorCode(error.code)) {
    return classifyGenerationFailure({
      code: "EMPTY_RESPONSE",
      provider: response.metadata?.provider,
      raw: response.rawResponse,
    });
  }
  return {
    code: error.code,
    retryable: error.retryable,
    retryAfter: error.retryAfter,
    providerCode: error.providerCode,
    providerMessage: error.providerMessage,
    providerStatus: error.providerStatus,
    reason: error.reason,
    cause: error.cause as GenerationFailureCause | undefined,
    provider: response.metadata?.provider,
  };
}

/** Throwable for a failed AIResponse. */
export function generationErrorFromResponse(
  response: AIResponse,
): GenerationError {
  return new GenerationError(generationFailureFromResponse(response));
}

/**
 * Classify anything thrown on a generation path (adapter exceptions, fetch
 * errors, timeouts, our own GenerationError).
 */
export function generationFailureFromError(
  error: unknown,
  provider?: string,
): GenerationFailure {
  if (error instanceof GenerationError) return error.toFailure();
  if (error && typeof error === "object") {
    const e = error as {
      name?: unknown;
      message?: unknown;
      code?: unknown;
      statusCode?: unknown;
      status?: unknown;
      retryAfter?: unknown;
      details?: unknown;
    };
    const message = typeof e.message === "string" ? e.message : undefined;
    const name = typeof e.name === "string" ? e.name : "";
    if (name === "TimeoutError") {
      return classifyGenerationFailure({
        code: "TIMEOUT",
        message: message ?? "timeout",
        provider,
      });
    }
    const code = typeof e.code === "string" ? e.code : undefined;
    if (code && isGenerationErrorCode(code)) {
      return classifyGenerationFailure({ code, message, provider });
    }
    // Our own AppError statuses (402 INSUFFICIENT_TOKENS etc.) are not provider
    // statuses; only IRIS_PROVIDER_* errors carry one worth reading.
    const statusCandidate =
      typeof e.status === "number"
        ? e.status
        : code?.startsWith("IRIS_PROVIDER") && typeof e.statusCode === "number"
          ? e.statusCode
          : undefined;
    return classifyGenerationFailure({
      code,
      message,
      // ProviderApiError always says 502; trust the text over it.
      status: code === "IRIS_PROVIDER_API_ERROR" ? undefined : statusCandidate,
      raw: e.details,
      provider,
      retryAfter: typeof e.retryAfter === "number" ? e.retryAfter : undefined,
    });
  }
  return classifyGenerationFailure({
    message: typeof error === "string" ? error : undefined,
    provider,
  });
}

/** User text for a code; unknown codes fall back to the generic failure. */
export function generationErrorMessage(code: string | undefined): string {
  return isGenerationErrorCode(code)
    ? GENERATION_ERROR_MESSAGES[code]
    : GENERATION_ERROR_MESSAGES[GENERATION_ERROR_CODES.FAILED];
}
