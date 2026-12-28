/** The Gateway substitutes the `{{ transcript }}` tag with transcript_id's text server-side. */
import { AssemblyAIError, requestWithRetry } from "./assemblyai";
import type { SpeechUnderstandingResponse } from "./transcript-sections";

const DEFAULT_LLM_GATEWAY_BASE_URL =
  process.env.ASSEMBLYAI_LLM_GATEWAY_BASE_URL ?? "https://llm-gateway.assemblyai.com";

export const LLM_GATEWAY_MODELS_URL = `${DEFAULT_LLM_GATEWAY_BASE_URL}/v1/models`;
export const LLM_GATEWAY_MODEL = "claude-haiku-5-5";

export const DEFAULT_SUMMARY_TOKENS = 1000;
/** Leaves room for the default model's reasoning, which counts toward max_tokens. */
export const DEFAULT_MODEL_SUMMARY_TOKENS = 4000;
export const MAX_SUMMARY_TOKENS = 8000;

/**
 * LLM calls can run longer than the 60 s request budget (deadline.ts leaves
 * the 300 s Fluid compute platform limit above it so they are not cut off).
 * Give them their own deadline below that platform limit instead.
 */
export const LLM_GATEWAY_TIMEOUT_MS = 240_000;

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
}

interface SummarizeOptions {
  transcript_id: string;
  prompt: string;
  model?: string;
  maxTokens?: number;
}

/** Gateway errors can echo the caller's model string, so keep their text out of the logged message. */
function withCallerOnlyReason(error: unknown): unknown {
  if (!(error instanceof AssemblyAIError)) return error;
  const prefix = `HTTP ${error.status}: `;
  if (!error.message.startsWith(prefix)) return error;
  const reason = error.message.slice(prefix.length);
  if (reason === "API error") return error;
  return new AssemblyAIError(
    `${prefix}API error`,
    error.status,
    error.transcriptId,
    [reason, error.detail].filter(Boolean).join("; "),
    error.retryAfterSeconds
  );
}

export async function summarizeViaLlmGateway(
  apiKey: string,
  options: SummarizeOptions
): Promise<string> {
  const normalizedPrompt = options.prompt.replace(/\{\{\s*transcript\s*\}\}/gi, "{{ transcript }}");
  const promptContent = normalizedPrompt.includes("{{ transcript }}")
    ? normalizedPrompt
    : `${normalizedPrompt}\n\n{{ transcript }}`;
  const model = options.model ?? LLM_GATEWAY_MODEL;
  const isDefaultModel = model === LLM_GATEWAY_MODEL;
  const body = {
    model,
    messages: [{ role: "user", content: promptContent }],
    transcript_id: options.transcript_id,
    max_tokens: options.maxTokens ?? (isDefaultModel ? DEFAULT_MODEL_SUMMARY_TOKENS : DEFAULT_SUMMARY_TOKENS),
    ...(isDefaultModel ? { reasoning_effort: "low" } : {}),
  };
  // retries=1: POST /v1/chat/completions is billable and non-idempotent; a retry on 5xx could double-charge.
  const data = await requestWithRetry<ChatCompletionResponse>(
    apiKey,
    "POST",
    "/v1/chat/completions",
    body,
    1,
    DEFAULT_LLM_GATEWAY_BASE_URL,
    LLM_GATEWAY_TIMEOUT_MS
  ).catch((error: unknown) => {
    throw withCallerOnlyReason(error);
  });
  if (!data || typeof data !== "object" || !Array.isArray(data.choices)) {
    throw new AssemblyAIError(
      "LLM Gateway accepted the request, but returned an invalid response. " +
        "The request may still have gone through, so repeating it could run it twice.",
      502
    );
  }
  const choice = data.choices[0];
  const content = choice?.message?.content;
  // Claude and Gemini models report truncation as "max_tokens", other models as "length".
  const truncated = choice?.finish_reason === "length" || choice?.finish_reason === "max_tokens";
  if (typeof content !== "string" || content.trim().length === 0) {
    if (truncated) {
      throw new Error("LLM Gateway reached the output token limit before writing any summary text. Raise max_tokens, or choose another model.");
    }
    throw new Error("LLM Gateway returned no summary content.");
  }
  if (truncated) {
    return `${content}\n\n[Note: Summary truncated because output reached token limit]`;
  }
  return content;
}

interface UnderstandOptions {
  transcript_id: string;
  speech_understanding: { request: Record<string, unknown> };
}

interface UnderstandingResponse {
  request_id?: string;
  translated_texts?: Record<string, string>;
  utterances?: Array<{
    speaker: string;
    text: string;
    start: number;
    end: number;
    translated_texts?: Record<string, string>;
  }>;
  speech_understanding?: { response?: SpeechUnderstandingResponse };
}

export async function understandTranscript(
  apiKey: string,
  options: UnderstandOptions
): Promise<UnderstandingResponse> {
  // retries=1: POST /v1/understanding is billable and non-idempotent; a retry on 5xx could double-charge.
  const data = await requestWithRetry<UnderstandingResponse>(
    apiKey,
    "POST",
    "/v1/understanding",
    { transcript_id: options.transcript_id, speech_understanding: options.speech_understanding },
    1,
    DEFAULT_LLM_GATEWAY_BASE_URL,
    LLM_GATEWAY_TIMEOUT_MS
  );
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new AssemblyAIError(
      "LLM Gateway accepted the request, but returned an invalid response. " +
        "The request may still have gone through, so repeating it could run it twice.",
      502
    );
  }
  return data;
}
