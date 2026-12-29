/** AssemblyAI expects the raw API key in `Authorization`, with no `Bearer ` prefix. */

import { AsyncLocalStorage } from "node:async_hooks";

import type {
  SpeechUnderstandingResponse,
  ContentSafetyLabels,
  IabCategoriesResult,
  AutoHighlightsResult,
} from "./transcript-sections";
import { isValidTranscriptId } from "./transcript-id";
import { remainingMs, RETURN_RESERVE_MS } from "./deadline";

const DEFAULT_BASE_URL =
  process.env.ASSEMBLYAI_BASE_URL ?? "https://api.assemblyai.com";

const DEFAULT_REDACT_PII_POLICIES = [
  "person_name",
  "phone_number",
  "email_address",
  "us_social_security_number",
  "credit_card_number",
];

export class AssemblyAIError extends Error {
  status: number;
  transcriptId: string | undefined;
  /** Upstream error details can echo caller input, so they stay out of `message`, which is logged. */
  detail: string | undefined;
  retryAfterSeconds: number | undefined;
  /** Set when the upstream error body has no recognized field. It can echo caller input, so never log it. */
  unrecognizedBody: string | undefined;
  /** Set when `message` quotes the upstream error body, which can echo caller input. logError logs this instead. */
  logMessage: string | undefined;

  constructor(message: string, status: number, transcriptId?: string, detail?: string, retryAfterSeconds?: number) {
    super(message);
    this.name = "AssemblyAIError";
    this.status = status;
    this.transcriptId = transcriptId;
    this.detail = detail;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Retry-After is either delay-seconds or an HTTP-date (RFC 9110 §10.2.3). */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  const text = value?.trim() ?? "";
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  // Date.parse also accepts free-form strings such as "wait 10". Only accept HTTP date forms.
  const standard = /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/i;
  const rfc850 = /^[A-Za-z]{6,9}, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT$/i;
  const asctime = /^[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/;
  if (!standard.test(text) && !rfc850.test(text) && !asctime.test(text)) return undefined;
  const at = Date.parse(asctime.test(text) ? text + " GMT" : text);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

interface TranscriptSubmitOptions {
  audio_url: string;
  speaker_labels?: boolean;
  sentiment_analysis?: boolean;
  entity_detection?: boolean;
  redact_pii?: boolean;
  redact_pii_policies?: string[];
  redact_pii_sub?: "entity_name" | "hash";
  punctuate?: boolean;
  format_text?: boolean;
  prompt?: string;
  keyterms_prompt?: string[];
  language_code?: string;
  language_codes?: string[];
  language_detection?: boolean;
  language_detection_options?: {
    expected_languages?: string[];
    fallback_language?: string;
    code_switching?: boolean;
    code_switching_confidence_threshold?: number;
    localization?: string[];
  };
  language_confidence_threshold?: number;
  // universal-3-5-pro is deprecated but still accepted.
  speech_models?: Array<"assemblyai-stt-3-7" | "universal-2" | "universal-3-5-pro">;
  temperature?: number;
  speaker_options?: { min_speakers_expected?: number; max_speakers_expected?: number };
  filter_profanity?: boolean;
  speech_threshold?: number;
  content_safety?: boolean;
  content_safety_confidence?: number;
  redact_pii_audio?: boolean;
  redact_pii_audio_quality?: "mp3" | "wav";
  redact_pii_audio_options?: {
    override_audio_redaction_method?: "silence";
    return_redacted_no_speech_audio?: boolean;
  };
  redact_pii_return_unredacted?: boolean;
  redact_static_entities?: Record<string, string[]>;
  speech_understanding?: { request: Record<string, unknown> };
  multichannel?: boolean;
  disfluencies?: boolean;
  custom_spelling?: Array<{ from: string[]; to: string }>;
  audio_start_from?: number;
  audio_end_at?: number;
  domain?: string;
  remove_audio_tags?: "all" | "speaker";
  iab_categories?: boolean;
  auto_highlights?: boolean;
  webhook_url?: string;
  webhook_auth_header_name?: string;
  webhook_auth_header_value?: string;
}

export interface TranscriptRecord {
  id: string;
  status: "queued" | "processing" | "completed" | "error";
  throttled?: boolean | null;
  text?: string;
  confidence?: number | null;
  language_code?: string | null;
  language_confidence?: number | null;
  language_detection?: boolean | null;
  webhook_url?: string | null;
  webhook_status_code?: number | null;
  webhook_auth?: boolean | null;
  speech_model_used?: string;
  audio_channels?: number | null;
  unredacted_utterances?: TranscriptRecord["utterances"] | null;
  unredacted_words?: TranscriptRecord["words"] | null;
  redact_pii_return_unredacted?: boolean | null;
  audio_duration?: number | null;
  words?: Array<{ text: string; start: number; end: number; confidence: number; speaker: string | null }>;
  utterances?: Array<{
    speaker: string;
    text: string;
    start: number;
    end: number;
    translated_texts?: Record<string, string>;
    words?: Array<{ text: string; start: number; end: number; confidence: number; speaker: string | null }>;
  }>;
  summary?: string;
  error?: string;
  sentiment_analysis_results?: Array<{
    text: string;
    sentiment: string;
    confidence?: number | null;
    start: number;
    end: number;
    speaker: string | null;
  }>;
  entities?: Array<{ text: string; entity_type: string; start: number; end: number }>;
  translated_texts?: Record<string, string>;
  speech_understanding?: { request?: unknown; response?: SpeechUnderstandingResponse };
  content_safety?: boolean | null;
  iab_categories?: boolean | null;
  auto_highlights?: boolean | null;
  content_safety_labels?: ContentSafetyLabels;
  iab_categories_result?: IabCategoriesResult;
  auto_highlights_result?: AutoHighlightsResult;
  is_deleted?: boolean;
  unredacted_text?: string;
  redact_pii_audio?: boolean;
  metadata?: { domain_used?: string | null; warnings?: Array<string | { message: string }> };
}

const HANDLED_KEYS = new Set<keyof TranscriptSubmitOptions>([
  "audio_url",
  "speech_models",
  "speaker_labels",
  "sentiment_analysis",
  "entity_detection",
  "redact_pii",
  "redact_pii_policies",
  "redact_pii_sub",
]);

export async function submitTranscript(
  apiKey: string,
  options: TranscriptSubmitOptions
): Promise<TranscriptRecord> {
  const payload: Record<string, unknown> = {
    audio_url: options.audio_url,
    // Pin the model list so selection doesn't drift with API-side defaults.
    speech_models: options.speech_models ?? ["assemblyai-stt-3-7", "universal-2"],
  };
  if (options.speaker_labels) payload.speaker_labels = true;
  if (options.sentiment_analysis) payload.sentiment_analysis = true;
  if (options.entity_detection) payload.entity_detection = true;
  if (options.redact_pii) {
    payload.redact_pii = true;
    payload.redact_pii_policies = options.redact_pii_policies ?? DEFAULT_REDACT_PII_POLICIES;
    payload.redact_pii_sub = options.redact_pii_sub ?? "entity_name";
  }
  for (const [key, value] of Object.entries(options)) {
    if (HANDLED_KEYS.has(key as keyof TranscriptSubmitOptions)) continue;
    if (value !== undefined) payload[key] = value;
  }
  // retries=1: POST /v2/transcript is billable and non-idempotent; a retry on 5xx could double-charge.
  const record = await requestWithRetry<TranscriptRecord>(apiKey, "POST", "/v2/transcript", payload, 1);
  if (!isRecord(record) || typeof record.id !== "string" || record.id.length === 0) {
    throw new AssemblyAIError(
      "AssemblyAI accepted the request, but did not return a transcript id. " +
        "The request may still have gone through, so repeating it could run it twice.",
      502
    );
  }
  return record;
}

function transcriptPath(transcriptId: string): string {
  if (!isValidTranscriptId(transcriptId)) {
    throw new AssemblyAIError("Invalid transcript_id: use the id returned by submit_transcript.", 400);
  }
  return `/v2/transcript/${transcriptId}`;
}

export async function getTranscript(
  apiKey: string,
  transcriptId: string
): Promise<TranscriptRecord> {
  const record = await requestWithRetry<TranscriptRecord>(
    apiKey,
    "GET",
    transcriptPath(transcriptId)
  );
  if (!isRecord(record) || typeof record.id !== "string" || record.id.length === 0 || typeof record.status !== "string") {
    throw new AssemblyAIError("AssemblyAI returned an invalid transcript record.", 502);
  }
  return record;
}

const MAX_STATUS_BYTES = 64 * 1024;

/** One GET, not retried. Reads only up to `status`: the full record of a long recording is megabytes. */
export async function getTranscriptStatus(
  apiKey: string,
  transcriptId: string,
  signal: AbortSignal
): Promise<TranscriptRecord["status"] | undefined> {
  const response = await fetch(`${DEFAULT_BASE_URL}${transcriptPath(transcriptId)}`, {
    headers: { Authorization: apiKey },
    signal,
    redirect: "error",
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new AssemblyAIError(
      `HTTP ${response.status}: status check failed.`,
      response.status,
      undefined,
      undefined,
      parseRetryAfter(response.headers.get("retry-after"))
    );
  }
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  while (bytes < MAX_STATUS_BYTES) {
    const { done, value } = await reader.read();
    if (done) return undefined;
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
    const status = topLevelString(text, "status");
    if (status === undefined) continue;
    if (status === "queued" || status === "processing") {
      // Read the short rest so the connection can be reused.
      while (bytes < MAX_STATUS_BYTES) {
        const rest = await reader.read();
        if (rest.done) return status;
        bytes += rest.value.byteLength;
      }
    }
    void reader.cancel().catch(() => {});
    return status === "queued" || status === "processing" || status === "completed" || status === "error"
      ? status
      : undefined;
  }
  void reader.cancel().catch(() => {});
  return undefined;
}

/** Finds a string field of the root object in JSON that may be cut off. Text inside strings never matches. */
function topLevelString(json: string, name: string): string | undefined {
  let depth = 0;
  for (const [token, key, value] of json.matchAll(/"((?:[^"\\]|\\.)*)"(?:\s*:\s*"((?:[^"\\]|\\.)*)")?|["{}[\]]/gs)) {
    if (token === "{" || token === "[") depth++;
    else if (token === "}" || token === "]") depth--;
    else if (token === '"') return undefined;
    else if (depth === 1 && key === name && value !== undefined) return value;
  }
  return undefined;
}

interface RedactedAudioResponse {
  status: string;
  redacted_audio_url?: string;
}

export async function getRedactedAudio(
  apiKey: string,
  transcriptId: string
): Promise<RedactedAudioResponse> {
  return requestWithRetry<RedactedAudioResponse>(
    apiKey,
    "GET",
    `${transcriptPath(transcriptId)}/redacted-audio`,
    undefined,
    1
  );
}

export async function deleteTranscript(
  apiKey: string,
  transcriptId: string
): Promise<void> {
  // retries=1: a retried DELETE after a slow success 404s and reports a successful deletion as a failure.
  await requestWithRetry<void>(
    apiKey,
    "DELETE",
    transcriptPath(transcriptId),
    undefined,
    1,
    DEFAULT_BASE_URL,
    undefined,
    true
  );
}

export const UPLOAD_TIMEOUT_MS = 50_000;

/** Below this much time left, do not start an attempt or retry: it could not finish. */
const MIN_ATTEMPT_MS = 1_000;

/** Not retried: the body is a one-shot upload, and a retry after a slow success stores the file twice. */
export async function uploadFile(
  apiKey: string,
  data: ArrayBuffer,
  timeoutMs: number = UPLOAD_TIMEOUT_MS
): Promise<{ upload_url: string }> {
  if (!(timeoutMs >= MIN_ATTEMPT_MS)) {
    throw new AssemblyAIError(
      "Not enough time left in this request to upload the file to AssemblyAI. Try again.",
      504
    );
  }
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(`${DEFAULT_BASE_URL}/v2/upload`, {
      method: "POST",
      headers: { Authorization: apiKey, "Content-Type": "application/octet-stream" },
      body: data,
      signal,
      redirect: "error",
    });
    if (!response.ok) {
      let err: AssemblyAIError;
      try {
        err = await errorFromResponse(response);
      } catch {
        void response.body?.cancel().catch(() => {});
        err = new AssemblyAIError(`HTTP ${response.status}: failed to read AssemblyAI error response.`, response.status);
      }
      throw err;
    }
    body = await response.json();
  } catch (err) {
    if (err instanceof AssemblyAIError) throw err;
    if (signal.aborted || (err instanceof Error && err.name === "TimeoutError")) {
      throw new AssemblyAIError(
        `AssemblyAI upload did not finish within ${Math.round(timeoutMs / 1000)} s. Try again shortly.`,
        504
      );
    }
    throw err;
  }
  const rawUploadUrl = (body as { upload_url?: unknown } | null)?.upload_url;
  if (typeof rawUploadUrl !== "string" || rawUploadUrl.trim().length === 0) {
    throw new AssemblyAIError("AssemblyAI upload returned no upload_url.", 502);
  }
  const uploadUrl = rawUploadUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(uploadUrl);
  } catch {
    throw new AssemblyAIError("AssemblyAI upload returned an invalid upload_url.", 502);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new AssemblyAIError("AssemblyAI upload returned an invalid upload_url.", 502);
  }
  return { upload_url: uploadUrl };
}

function timeoutError(method: "GET" | "POST" | "DELETE", timeoutMs: number): AssemblyAIError {
  return new AssemblyAIError(
    `AssemblyAI did not answer within ${Math.round(timeoutMs / 1000)} s. ` +
      (method === "GET"
        ? "This is usually temporary; try again."
        : "The request may still have gone through, so repeating it could run it twice."),
    504
  );
}

/** One deadline covers all attempts, backoffs and body reads. The default is what remains of the 60 s request budget, so sign-in time counts. */
async function attemptRequest<T>(
  apiKey: string,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
  retries = 3,
  baseUrl: string = DEFAULT_BASE_URL,
  timeoutMs: number = remainingMs() - RETURN_RESERVE_MS,
  onStatus?: (status: number) => void,
  allowNonJsonSuccess = false
): Promise<T> {
  if (!(timeoutMs >= MIN_ATTEMPT_MS)) {
    throw new AssemblyAIError(
      "Not enough time left in this request to call AssemblyAI, so nothing was sent. Call the tool again.",
      504
    );
  }
  const deadline = Date.now() + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  let lastError: unknown;
  let attempts = 0;
  for (let attempt = 0; attempt < retries; attempt++) {
    if (attempt > 0) {
      // Back off only between attempts, and only if the next one still fits.
      const retryAfterMs =
        lastError instanceof AssemblyAIError && lastError.retryAfterSeconds !== undefined
          ? lastError.retryAfterSeconds * 1000
          : 0;
      const delayMs = Math.max(2 ** (attempt - 1) * 1000, retryAfterMs);
      if (deadline - Date.now() < delayMs + MIN_ATTEMPT_MS) break;
      await sleep(delayMs);
    }
    attempts++;
    let response: Response | undefined;
    let text: string;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: apiKey,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal,
        redirect: "error",
      });
      onStatus?.(response.status);
      // fetch resolves at the headers, so a dropped connection can still fail while the body is read.
      text = response.status >= 400 ? await readErrorText(response) : await response.text();
    } catch (err) {
      if (response && response.status >= 400 && response.status < 500) {
        throw new AssemblyAIError(
          `HTTP ${response.status}: failed to read AssemblyAI error response: ${String(err)}`,
          response.status,
          undefined,
          undefined,
          parseRetryAfter(response.headers.get("retry-after"))
        );
      }
      if (signal.aborted) throw timeoutError(method, timeoutMs);
      if (response?.ok && method !== "GET") {
        throw new AssemblyAIError(
          `AssemblyAI accepted the request (HTTP ${response.status}), but the response was cut off: ${String(err)}. ` +
            "The request may still have gone through, so repeating it could run it twice.",
          502
        );
      }
      lastError = err;
      continue;
    }

    const retryAfterSeconds = parseRetryAfter(response.headers.get("retry-after"));
    if (response.status >= 500) {
      lastError = errorFromText(response.status, text, retryAfterSeconds);
      continue;
    }
    if (response.status >= 400) throw errorFromText(response.status, text, retryAfterSeconds);
    if (!response.ok) {
      throw new AssemblyAIError(`AssemblyAI returned an unexpected response (HTTP ${response.status}).`, 502);
    }
    if (allowNonJsonSuccess) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      if (method !== "GET") {
        throw new AssemblyAIError(
          `AssemblyAI accepted the request (HTTP ${response.status}), but the response was not valid JSON. ` +
            "The request may still have gone through, so repeating it could run it twice.",
          502
        );
      }
      throw new AssemblyAIError(
        `AssemblyAI returned an invalid JSON response (HTTP ${response.status}).`,
        502
      );
    }
  }

  if (lastError instanceof AssemblyAIError) throw lastError;
  throw new AssemblyAIError(
    `AssemblyAI request failed after ${attempts} attempt${attempts === 1 ? "" : "s"}: ${String(lastError)}`,
    502
  );
}

export const MAX_ERROR_BODY_BYTES = 16384;

export async function readErrorText(response: Response, maxBytes = MAX_ERROR_BODY_BYTES): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      const keep = Math.max(0, maxBytes - (total - value.byteLength));
      if (keep > 0) chunks.push(value.slice(0, keep));
      // Cancelling one tee branch can wait for its unread sibling indefinitely.
      void reader.cancel().catch(() => {});
      total = maxBytes;
      break;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

interface KeyProbe {
  result: Promise<boolean>;
  rejected?: boolean;
}

const requestKeyProbes = new AsyncLocalStorage<Map<string, KeyProbe>>();
const MAX_KEY_PROBE_WAIT_MS = 250;

export function withRequestKeyProbes<Req, Res>(
  handler: (req: Req) => Promise<Res>
): (req: Req) => Promise<Res> {
  return (req) => requestKeyProbes.run(new Map(), () => handler(req));
}

async function probeRejected(probe: KeyProbe, timeoutMs: number): Promise<boolean> {
  if (probe.rejected !== undefined) return probe.rejected;
  if (timeoutMs <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      probe.result,
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function requestWithRetry<T>(
  apiKey: string,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
  retries = 3,
  baseUrl: string = DEFAULT_BASE_URL,
  timeoutMs?: number,
  allowNonJsonSuccess = false
): Promise<T> {
  let responded = false;
  const send = (onStatus?: (status: number) => void) =>
    attemptRequest<T>(apiKey, method, path, body, retries, baseUrl, timeoutMs, (status) => {
      responded = true;
      onStatus?.(status);
    }, allowNonJsonSuccess).catch((error: unknown) => {
      if (method !== "GET" && !responded && error instanceof AssemblyAIError && error.status === 502) {
        throw new AssemblyAIError(
          `${error.message}. No response arrived, so the request may still have gone through, ` +
            "and repeating it could run it twice.",
          502
        );
      }
      throw error;
    });

  return runWithBatchKeyProbe(apiKey, baseUrl, timeoutMs, send);
}

/** `service` must differ for services that judge keys separately, even when they share a host. */
export async function runWithBatchKeyProbe<T>(
  apiKey: string,
  service: string,
  timeoutMs: number | undefined,
  send: (onStatus?: (status: number) => void) => Promise<T>
): Promise<T> {
  const probes = requestKeyProbes.getStore();
  if (!probes) return send();

  const probeKey = `${service}\u0000${apiKey}`;
  const existing = probes.get(probeKey);
  if (existing) {
    const spareMs = (timeoutMs ?? remainingMs() - RETURN_RESERVE_MS) - MIN_ATTEMPT_MS;
    if (await probeRejected(existing, Math.min(MAX_KEY_PROBE_WAIT_MS, spareMs))) {
      throw new AssemblyAIError("AssemblyAI rejected the API key (401).", 401);
    }
    return send();
  }

  let resolve!: (rejected: boolean) => void;
  const probe: KeyProbe = { result: new Promise<boolean>(r => { resolve = r; }) };
  probes.set(probeKey, probe);
  const settle = (rejected: boolean) => {
    if (probe.rejected !== undefined) return;
    probe.rejected = rejected;
    resolve(rejected);
  };
  try {
    const result = await send(status => settle(status === 401));
    settle(false);
    return result;
  } catch (error) {
    settle(error instanceof AssemblyAIError && error.status === 401);
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function errorFromResponse(response: Response): Promise<AssemblyAIError> {
  const text = await readErrorText(response);
  return errorFromText(response.status, text, parseRetryAfter(response.headers.get("retry-after")));
}

function errorFieldText(value: unknown, depth = 0): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (depth >= 2 || value === null || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    const parts = value.slice(0, 10)
      .map((item) => errorFieldText(item, depth + 1) ??
        (item && typeof item === "object" ? fallbackDetail(item) : undefined))
      .filter((v): v is string => Boolean(v));
    return parts.length > 0 ? parts.join("; ") : undefined;
  }
  const obj = value as Record<string, unknown>;
  const msg =
    errorFieldText(obj.msg, depth + 1) ??
    errorFieldText(obj.message, depth + 1) ??
    errorFieldText(obj.error, depth + 1) ??
    errorFieldText(obj.detail, depth + 1) ??
    errorFieldText(obj.reason, depth + 1) ??
    (depth > 0 ? errorFieldText(obj.code, depth + 1) : undefined);
  if (!msg) return undefined;
  const loc = Array.isArray(obj.loc)
    ? obj.loc.filter((part): part is string | number => typeof part === "string" || typeof part === "number").join(".")
    : typeof obj.field === "string" ? obj.field : "";
  return loc ? `${loc}: ${msg}` : msg;
}

function fallbackDetail(value: object): string | undefined {
  try {
    const text = JSON.stringify(value, (key, item) =>
      /input|token|password|secret|auth|api[_-]?key/i.test(key) ? undefined : item
    );
    return text === "{}" || text === "[]" ? undefined : text.slice(0, 500);
  } catch {
    return undefined;
  }
}

function errorFromText(status: number, text: string, retryAfterSeconds?: number): AssemblyAIError {
  try {
    const body = JSON.parse(text);
    const reasons = gatewayErrorReasons(body);
    const value = body?.error || body?.message || body?.detail;
    // Validation fields can echo user input. Keep them in caller-only detail, never in the logged message.
    const fields: unknown[] = [body?.error, body?.message, body?.detail];
    const details = fields.map((item) => {
      if (typeof item === "boolean" || typeof item === "number") return String(item);
      if (typeof item === "string" && (typeof value === "boolean" || typeof value === "number")) return item;
      if (item === null || typeof item !== "object") return undefined;
      const formatted = errorFieldText(item);
      if (formatted) return formatted;
      if (item === body.error) {
        if (typeof body.message === "string" && body.message) return body.message;
        if (typeof body.detail === "string" && body.detail) return body.detail;
        if (typeof body.error.code !== "string") return fallbackDetail(item);
        const field = typeof body.error.field === "string" ? body.error.field : "";
        return field ? `${field}: ${body.error.code}` : body.error.code;
      }
      return fallbackDetail(item);
    }).filter((part): part is string => Boolean(part));
    if (!value && typeof body?.code === "string") {
      details.push(body.code);
      for (const field of [body.title, body.reason]) {
        const detail = errorFieldText(field) ??
          (field && typeof field === "object" ? fallbackDetail(field) : undefined);
        if (detail) details.push(detail);
      }
      // A field map can have a key named "message" alongside other validation errors.
      const errors = body.errors;
      const validation = errors && typeof errors === "object" && !Array.isArray(errors)
        ? fallbackDetail(errors)
        : errorFieldText(errors);
      if (validation) details.push(validation);
    }
    if (details.length) reasons.unshift(details.join("; ").slice(0, 500));
    if (value || reasons.length) {
      const message = typeof value === "string" ? value : "API error";
      return upstreamTextError(status, message, reasons.join("; ") || undefined, retryAfterSeconds);
    }
    const detail = body !== null && typeof body === "object" ? fallbackDetail(body) : text.slice(0, 500);
    return unrecognizedBodyError(status, text, detail, retryAfterSeconds);
  } catch {
  }
  // A JSON body cut off at MAX_ERROR_BODY_BYTES does not parse but can still echo user input.
  const cutOff = Buffer.byteLength(text) >= MAX_ERROR_BODY_BYTES;
  if ((cutOff ? /^\s*["{[\d-]/ : /^\s*(?:"|\{\s*"|\[\s*["{[])/).test(text)) {
    return unrecognizedBodyError(status, text, text.slice(0, 500), retryAfterSeconds);
  }
  return upstreamTextError(status, text.slice(0, 500), undefined, retryAfterSeconds);
}

function upstreamTextError(
  status: number, message: string, detail: string | undefined, retryAfterSeconds?: number
): AssemblyAIError {
  const error = new AssemblyAIError(`HTTP ${status}: ${message}`, status, undefined, detail, retryAfterSeconds);
  error.logMessage = `HTTP ${status}: API error`;
  return error;
}

function unrecognizedBodyError(
  status: number, text: string, detail: string | undefined, retryAfterSeconds?: number
): AssemblyAIError {
  const error = new AssemblyAIError(`HTTP ${status}: API error`, status, undefined, detail, retryAfterSeconds);
  error.unrecognizedBody = text.slice(0, 500);
  return error;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function gatewayErrorReasons(body: unknown): string[] {
  const errors = (body as { metadata?: { errors?: unknown } })?.metadata?.errors;
  if (!Array.isArray(errors)) return [];
  return errors
    .filter((e): e is string => typeof e === "string" && e.length > 0)
    .slice(0, 10)
    .map((e) => e.slice(0, 300));
}
