import { AssemblyAIError, parseRetryAfter, readErrorText } from "./assemblyai";

import { runWithBatchKeyProbe } from "./assemblyai";

export function ttsEnabled(): boolean {
  return process.env.TTS_ENABLED === "1";
}

export function ttsBaseUrl(): string {
  return process.env.ASSEMBLYAI_TTS_BASE_URL ?? "https://tts.us.assemblyai.com";
}

function tokenBaseUrl(): string {
  return process.env.ASSEMBLYAI_TOKEN_BASE_URL ?? "https://token.us.assemblyai.com";
}

/** The API's own limit: 1 to 5,000 Unicode code points per request. */
export const MAX_SPEECH_CHARS = 5000;

export const MAX_INLINE_SPEECH_CHARS = 1000;
export const INLINE_BIT_RATE = 48000;
export const MAX_INLINE_AUDIO_BYTES = 1_500_000;

export const SPEECH_TOKEN_TTL_SECONDS = 300;

export const SPEECH_TIMEOUT_MS = 50_000;

export const TOKEN_DEADLINE_MS = 15_000;
const TOKEN_ATTEMPTS = 2;
const TOKEN_BACKOFF_MS = 1_000;

export const SPEECH_LANGUAGES = [
  "english", "spanish", "german", "italian", "portuguese", "french", "japanese", "vietnamese",
  "chinese", "swedish", "dutch", "russian", "danish", "hindi", "arabic", "norwegian", "romanian",
  "finnish", "korean", "urdu", "catalan", "hebrew", "turkish", "cantonese", "afrikaans",
] as const;
export type SpeechLanguage = (typeof SPEECH_LANGUAGES)[number];

/** Not the whole catalog: the API has no endpoint to list voices, so an unknown voice ID only gets a warning. */
export const KNOWN_VOICES: Readonly<Record<string, SpeechLanguage>> = {
  "aai-aaliyah": "english", "aai-abdiel": "english", "aai-annabelle": "english", "aai-april": "english",
  "aai-arno": "english", "aai-audrey": "english", "aai-buford": "english", "aai-carrie": "english",
  "aai-charlotte": "english", "aai-cloyd": "english", "aai-dorsey": "english", "aai-ernest": "english",
  "aai-ewald": "english", "aai-gunnar": "english", "aai-hailey": "english", "aai-kyla": "english",
  "aai-lilla": "english", "aai-montgomery": "english", "aai-nancy": "english", "aai-percival": "english",
  "aai-peter": "english", "aai-sara": "english", "aai-selena": "english", "aai-steven": "english",
  "aai-titus": "english", "aai-troy": "english", "aai-yasmin": "english",
  "aai-arvid": "english", "aai-brayden": "english", "aai-darla": "english", "aai-gregorio": "english",
  "aai-hipolito": "english", "aai-hoyt": "english", "aai-irwin": "english", "aai-kendra": "english",
  "aai-lawanda": "english", "aai-wallace": "english",
  "aai-antonioluis": "spanish", "aai-constanza": "spanish", "aai-malvina": "spanish", "aai-oriol": "spanish",
  "aai-joseadrian": "spanish",
  "aai-gunther": "german", "aai-jorg": "german", "aai-magdalena": "german", "aai-horstpeter": "german",
  "aai-giada": "italian", "aai-donatien": "french", "aai-leonce": "french", "aai-benicio": "portuguese", "aai-nelson": "portuguese",
  "aai-marlize": "afrikaans", "aai-yasser": "arabic", "aai-heitung": "cantonese", "aai-javierfernando": "catalan",
  "aai-hongbin": "chinese", "aai-orla": "danish", "aai-corne": "dutch", "aai-soile": "finnish",
  "aai-oz": "hebrew", "aai-shubham": "hindi", "aai-kanon": "japanese", "aai-hyerim": "korean",
  "aai-espen": "norwegian", "aai-ina": "romanian", "aai-kliment": "russian", "aai-mauritz": "swedish",
  "aai-egemen": "turkish", "aai-dua": "urdu", "aai-tuan": "vietnamese",
};
type SpeechFormat = "mp3" | "wav";

export class TtsError extends AssemblyAIError {
  code: string | undefined;
  retryAfterSeconds: number | undefined;

  constructor(message: string, status: number, code?: string, retryAfterSeconds?: number) {
    super(message, status);
    this.name = "TtsError";
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface SpeechOptions {
  text: string;
  voice_id?: string;
  language?: SpeechLanguage;
  format: SpeechFormat;
  bit_rate?: number;
}

export function speechRequestBody(options: SpeechOptions): Record<string, unknown> {
  const body: Record<string, unknown> = { text: options.text };
  if (options.voice_id) body.voice_id = options.voice_id;
  if (options.language) body.language = options.language;
  if (options.format === "wav") {
    body.encoding = "pcm_s16le";
    body.container = "wav";
  } else {
    body.encoding = "mp3";
    if (options.bit_rate) body.bit_rate = options.bit_rate;
  }
  body.stream = false;
  return body;
}

interface SpeechResult {
  audio: Buffer;
  mimeType: string;
  voiceId: string | undefined;
  language: string | undefined;
  billedCharacters: number | undefined;
  durationMs: number | undefined;
}

function numberHeader(response: Response, name: string): number | undefined {
  const raw = response.headers.get(name);
  if (raw === null || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

async function safeErrorText(response: Response): Promise<{ text: string; readFailed: boolean }> {
  try {
    return { text: await readErrorText(response), readFailed: false };
  } catch {
    void response.body?.cancel().catch(() => {});
    return { text: "", readFailed: true };
  }
}

/** Codes safe to log. Any other value came from the response and could echo the speech or the key. */
export const LOGGABLE_TTS_CODES: ReadonlySet<string> = new Set([
  "at_capacity", "biometric_terms_not_accepted", "delivery_uncertain", "insufficient_funds", "invalid_parameter",
  "rate_limited", "unauthorized", "voice_blocked", "voice_expired", "voice_not_found", "voice_not_paired",
]);

function parseTtsError(text: string, status: number, retryAfter?: number): TtsError {
  let message = text;
  let code: string | undefined;
  try {
    const raw = JSON.parse(text);
    // A nested envelope fills in whatever the outer body does not usably give.
    const bodies = [raw, raw?.error].filter((v) => v && typeof v === "object" && !Array.isArray(v));
    const firstText = (...keys: string[]): string | undefined =>
      keys.flatMap((key) => bodies.map((body) => body[key])).find((v) => typeof v === "string" && v.trim())?.trim();
    code = firstText("code");
    const delay = bodies.map((body) => body.retry_after_seconds).find((v) => Number.isFinite(v) && v >= 0);
    if (delay !== undefined) retryAfter = delay;
    const summary = firstText("message", "error", "detail");
    const details: string[] = [];
    for (const item of bodies.map((body) => body.errors).find((v) => Array.isArray(v) && v.length > 0)?.slice(0, 10) ?? []) {
      const detail = [item?.param, item?.message].filter((v) => typeof v === "string" && v.trim()).join(": ");
      if (detail) details.push(detail);
    }
    const param = firstText("param") ?? "";
    const described = [summary, ...details].filter(Boolean).join("; ");
    if (described) message = param && !described.includes(param) ? `${param}: ${described}` : described;
  } catch {
    // Plain-text proxy errors use the same output limit.
  }
  return new TtsError(`HTTP ${status}: ${message.slice(0, 500)}`, status, code, retryAfter);
}

async function ttsError(response: Response): Promise<TtsError> {
  const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
  const { text, readFailed } = await safeErrorText(response);
  if (readFailed) {
    return new TtsError(`HTTP ${response.status}: failed to read error response`, response.status, undefined, retryAfter);
  }
  return parseTtsError(text, response.status, retryAfter);
}

/** The speech was already synthesized, so it was billed. */
export class AudioTooLargeError extends Error {
  constructor(
    readonly bytes: number,
    readonly exact: boolean
  ) {
    super(`The audio is ${exact ? "" : "more than "}${bytes} bytes.`);
    this.name = "AudioTooLargeError";
  }
}

/** The API answered 200, so the speech was synthesized and may have been billed. */
export class AudioCutOffError extends Error {
  constructor(
    readonly billedCharacters: number | undefined,
    cause: unknown
  ) {
    super(`The audio was cut off before it arrived: ${String(cause)}`);
    this.name = "AudioCutOffError";
  }
}

async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = numberHeader(response, "content-length");
  if (declared !== undefined && declared > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new AudioTooLargeError(declared, true);
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      void reader.cancel().catch(() => {});
      throw new AudioTooLargeError(maxBytes, false);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

export interface SpeechLimits {
  timeoutMs?: number;
  maxBytes?: number;
}

/** Not retried: an error status costs nothing, and the calling agent can call again. */
export async function createSpeech(
  apiKey: string,
  options: SpeechOptions,
  limits: SpeechLimits = {}
): Promise<SpeechResult> {
  return runWithBatchKeyProbe(apiKey, `${ttsBaseUrl()}/v1/speech`, limits.timeoutMs ?? SPEECH_TIMEOUT_MS,
    onStatus => sendSpeech(apiKey, options, limits, onStatus));
}

async function sendSpeech(
  apiKey: string, options: SpeechOptions, limits: SpeechLimits, onStatus?: (status: number) => void
): Promise<SpeechResult> {
  const signal = AbortSignal.timeout(limits.timeoutMs ?? SPEECH_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${ttsBaseUrl()}/v1/speech`, {
      method: "POST",
      headers: { Authorization: apiKey, "Content-Type": "application/json" },
      body: JSON.stringify(speechRequestBody(options)),
      signal,
      redirect: "error",
    });
  } catch (err) {
    if (signal.aborted || (err instanceof Error && err.name === "TimeoutError")) throw err;
    throw new TtsError(
      "The speech service could not be reached. The request may have been billed. Do not retry the same text.",
      502,
      "delivery_uncertain"
    );
  }
  onStatus?.(response.status);
  if (!response.ok) throw await ttsError(response);
  const rawContentType = response.headers.get("content-type");
  const mimeType = ((rawContentType ?? "audio/mpeg").split(";")[0] ?? "audio/mpeg").trim();
  if (rawContentType !== null && !/^audio\//i.test(mimeType) && mimeType.toLowerCase() !== "application/octet-stream") {
    void response.body?.cancel().catch(() => {});
    throw new TtsError(
      `The speech service returned unexpected content (${mimeType}). The request may have been billed. Do not retry the same text.`,
      502,
      "delivery_uncertain"
    );
  }
  let audio: Buffer;
  try {
    audio =
      limits.maxBytes === undefined
        ? Buffer.from(await response.arrayBuffer())
        : await readCapped(response, limits.maxBytes);
  } catch (err) {
    if (err instanceof AudioTooLargeError) throw err;
    if (signal.aborted) {
      if (err instanceof Error && err.name === "TimeoutError") throw err;
      if (signal.reason instanceof Error && signal.reason.name === "TimeoutError") throw signal.reason;
      throw Object.assign(new Error("The speech service timed out."), { name: "TimeoutError" });
    }
    throw new AudioCutOffError(numberHeader(response, "x-tts-billed-characters"), err);
  }
  return {
    audio,
    mimeType,
    voiceId: response.headers.get("x-tts-voice-id") ?? undefined,
    language: response.headers.get("x-tts-language") ?? undefined,
    billedCharacters: numberHeader(response, "x-tts-billed-characters"),
    durationMs: numberHeader(response, "x-tts-audio-duration-ms"),
  };
}

// product: "tts" alone does not keep the token off other products, so deny every other one explicitly.
export const TOKEN_PRODUCTS = [
  "tts",
  "streaming",
  "speech_to_speech",
  "sync",
  "dictation",
  "llm_gateway",
] as const;

export const TTS_TOKEN_ACCESS: Readonly<Record<(typeof TOKEN_PRODUCTS)[number], { readonly enabled: boolean }>> =
  Object.fromEntries(TOKEN_PRODUCTS.map((product) => [product, { enabled: product === "tts" }])) as Record<
    (typeof TOKEN_PRODUCTS)[number],
    { readonly enabled: boolean }
  >;

export async function createTtsToken(
  apiKey: string,
  expiresInSeconds: number,
  deadlineMs: number = TOKEN_DEADLINE_MS
): Promise<string> {
  return runWithBatchKeyProbe(apiKey, `${tokenBaseUrl()}/v1/token`, deadlineMs,
    onStatus => mintToken(apiKey, expiresInSeconds, deadlineMs, onStatus));
}

async function mintToken(
  apiKey: string, expiresInSeconds: number, deadlineMs: number, onStatus?: (status: number) => void
): Promise<string> {
  // Retrying is safe here: a token costs nothing, unlike the speech itself.
  const signal = AbortSignal.timeout(deadlineMs);
  let lastError: unknown;
  for (let attempt = 0; attempt < TOKEN_ATTEMPTS; attempt++) {
    try {
      if (attempt > 0) await sleepUnlessAborted(TOKEN_BACKOFF_MS, signal);
      const response = await fetch(`${tokenBaseUrl()}/v1/token`, {
        method: "POST",
        headers: { Authorization: apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ product: "tts", expires_in_seconds: expiresInSeconds, access: TTS_TOKEN_ACCESS }),
        signal,
        redirect: "error",
      });
      // The token service can encode invalid keys as a 404. Wait for its error body.
      if (response.status !== 404) onStatus?.(response.status);
      if (response.status >= 500) {
        lastError = new AssemblyAIError((await tokenError(response)).message, response.status);
        if (signal.aborted) throw lastError;
        continue;
      }
      if (!response.ok) {
        const { message, invalidKey } = await tokenError(response);
        // The token host answers a bad key with 404 "Invalid API key"; report it as the 401 it is.
        const status = response.status === 404 && invalidKey ? 401 : response.status;
        throw new AssemblyAIError(message, status);
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch (parseErr) {
        if (signal.aborted || !(parseErr instanceof SyntaxError)) throw parseErr;
        throw new AssemblyAIError("The token service returned an invalid response.", 502);
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new AssemblyAIError("The token service returned an invalid response.", 502);
      }
      const { token } = body as { token?: unknown };
      if (typeof token !== "string" || token.trim().length === 0 || !/^[\x21-\x7e]+$/.test(token)) {
        throw new AssemblyAIError("The token service returned no token.", 502);
      }
      return token;
    } catch (err) {
      if (err instanceof AssemblyAIError) throw err;
      if (signal.aborted) {
        throw new AssemblyAIError(
          `The token service did not answer within ${deadlineMs / 1000} seconds. ` +
            "This is temporary; nothing was billed. Call again once; if it fails again, tell the user.",
          504
        );
      }
      lastError = err;
    }
  }
  if (lastError instanceof AssemblyAIError) throw lastError;
  throw new AssemblyAIError(`The token service could not be reached: ${String(lastError)}`, 502);
}

/** Token errors are logged, so report only the summary, never `errors[]` details that could echo the key. */
async function tokenError(response: Response): Promise<{ message: string; invalidKey: boolean }> {
  const { text, readFailed } = await safeErrorText(response);
  const summary = readFailed ? "failed to read error response" : tokenErrorSummary(text);
  // The raw body covers fields the summary skips; the parsed summary covers escaped text.
  const invalidKey = [text, summary].some((v) => /invalid api key/i.test(v));
  return { message: `HTTP ${response.status}: ${summary.slice(0, 500)}`, invalidKey };
}

function tokenErrorSummary(text: string): string {
  try {
    const raw = JSON.parse(text);
    for (const body of [raw, raw?.error]) {
      for (const key of ["error", "message", "detail"] as const) {
        if (body && typeof body === "object" && typeof body[key] === "string" && body[key].trim().length > 0) {
          return body[key].trim();
        }
      }
    }
    if (raw?.error && typeof raw.error === "object") return "no error message was given";
  } catch {
  }
  return text;
}

function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
