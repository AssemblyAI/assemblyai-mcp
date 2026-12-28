/** The Gateway substitutes the `{{ transcript }}` tag with transcript_id's text server-side. */
import { AssemblyAIError, requestWithRetry } from "./assemblyai";
import type { SpeechUnderstandingResponse } from "./transcript-sections";

const DEFAULT_LLM_GATEWAY_BASE_URL =
  process.env.ASSEMBLYAI_LLM_GATEWAY_BASE_URL ?? "https://llm-gateway.assemblyai.com";

export const LLM_GATEWAY_MODEL = "claude-sonnet-4-6";

/** Tool inputs are additive only: a model can be added here later, but not removed. */
export const SUMMARY_MODELS = [
  LLM_GATEWAY_MODEL,
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "gemini-3.8-flash",
  "gpt-5.6-luna",
  "qwen3.5-4b-32k-fast",
] as const;

export const DEFAULT_SUMMARY_TOKENS = 1000;
/** Fits the output limit of every model above. */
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
  model?: (typeof SUMMARY_MODELS)[number];
  maxTokens?: number;
}

export async function summarizeViaLlmGateway(
  apiKey: string,
  options: SummarizeOptions
): Promise<string> {
  const normalizedPrompt = options.prompt.replace(/\{\{\s*transcript\s*\}\}/gi, "{{ transcript }}");
  const promptContent = normalizedPrompt.includes("{{ transcript }}")
    ? normalizedPrompt
    : `${normalizedPrompt}\n\n{{ transcript }}`;
  const body = {
    model: options.model ?? LLM_GATEWAY_MODEL,
    messages: [{ role: "user", content: promptContent }],
    transcript_id: options.transcript_id,
    max_tokens: options.maxTokens ?? DEFAULT_SUMMARY_TOKENS,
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
  );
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
      throw new Error("LLM Gateway reached the output token limit before writing any summary text.");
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
