import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { getTranscript, getRedactedAudio, AssemblyAIError, type TranscriptRecord } from "../assemblyai";
import { log, logError, keyHash } from "../log";
import { handleToolError, requireApiKey } from "../tool-errors";
import {
  formatMs,
  formatScore,
  renderTranslations,
  renderTranslatedUtterances,
  renderSpeechUnderstanding,
  renderContentSafety,
  renderContentSafetyEvidence,
  renderEntityEvidence,
  renderTopics,
  renderHighlights,
  renderUnredactedText,
  renderRedactedAudio,
  renderWarnings,
  normalizeTranslatedTexts,
  normalizeTranslatedUtterances,
  type SpeechUnderstandingResponse,
  type ContentSafetyLabels,
  type IabCategoriesResult,
  type AutoHighlightsResult,
  type TranslatedUtterance,
} from "../transcript-sections";
import { transcriptIdSchema } from "../transcript-id";

/** AssemblyAI's documented, permanent 400: "A redacted audio file for this transcript ID doesn't exist." */
const REDACTED_AUDIO_MISSING = /doesn['’]t exist|does not exist/i;

const REDACTED_AUDIO_MISSING_STEP =
  "No redacted audio file exists for this transcript, and calling get_transcript again will not create one. " +
  "To get redacted audio, submit the audio again with redact_pii: true and redact_pii_audio: true.";

const FEATURE_RESULTS = {
  speaker_labels: "utterances",
  sentiment_analysis: "sentiment_analysis_results",
  entity_detection: "entities",
  auto_highlights: "auto_highlights_result",
  content_safety: "content_safety_labels",
  iab_categories: "iab_categories_result",
} as const satisfies Partial<Record<keyof TranscriptRecord, keyof TranscriptRecord>>;

type Feature = keyof typeof FEATURE_RESULTS;

/** The API answers null, with no warning, for a feature it did not run. A feature that ran and found nothing has an empty result. */
function skippedFeatures(record: TranscriptRecord): Feature[] {
  if (record.status !== "completed" || !record.text) return [];
  return (Object.keys(FEATURE_RESULTS) as Feature[]).filter(
    (feature) => record[feature] === true && record[FEATURE_RESULTS[feature]] == null
  );
}

function skippedFeaturesStep(features: Feature[], s: ShapedTranscript): string {
  return (
    `AssemblyAI returned no result for ${features.join(", ")}. This is not the same as finding nothing, so tell the user. ` +
    (s.language_detection && s.language_code
      ? `The detected language is ${s.language_code}, and some features do not support every language.`
      : "Some features do not support every language.")
  );
}

export function registerGetTranscript(server: McpServer): void {
  server.registerTool(
    "get_transcript",
    {
      title: "Get AssemblyAI Transcript",
      description:
        "Fetch the current state of a transcript by id. " +
        "Returns the full transcript when `status` is `completed`, an error message when `status` is `error`, " +
        "or just the in-progress status (`queued` / `processing`) otherwise. " +
        "Poll this tool every ~3 seconds after `submit_transcript` until you see `completed` or `error`. " +
        "Per-word timestamps are left out unless you set `include_words` (only for word-level tasks such as subtitles); " +
          "they come per utterance with speaker_labels, otherwise as a top-level `words` list.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        transcript_id: transcriptIdSchema("The transcript id returned by submit_transcript."),
        include_words: z
          .boolean()
          .optional()
          .describe(
            "Also return per-word timestamps: inside each utterance for speaker_labels transcripts, " +
              "otherwise as a top-level `words` list. " +
              "Large: about 17 KB per minute of audio. Leave unset unless the task needs word-level timing."
          ),
      },
    },
    async (args, extra) => {
      const start = Date.now();
      const apiKey = requireApiKey(extra);

      try {
        const record = await getTranscript(apiKey, args.transcript_id);
        let redactedAudioUrl: string | undefined;
        let redactedAudioPending = false;
        let redactedAudioError: string | undefined;
        let redactedAudioMissing = false;
        if (record.is_deleted !== true && record.status === "completed" && record.redact_pii_audio === true) {
          try {
            const audio = await getRedactedAudio(apiKey, args.transcript_id);
            redactedAudioUrl =
              typeof audio.redacted_audio_url === "string" && audio.redacted_audio_url.length > 0
                ? audio.redacted_audio_url
                : undefined;
            redactedAudioPending = redactedAudioUrl === undefined;
          } catch (err) {
            // Any other 400, 200 with no URL, or 504 from our own deadline means not ready yet; any other failure means unavailable (the link expires after ~24h).
            if (err instanceof AssemblyAIError && err.status === 400 && REDACTED_AUDIO_MISSING.test(err.unrecognizedBody ?? err.message)) {
              redactedAudioMissing = true;
              redactedAudioError = "HTTP 400";
            } else if (err instanceof AssemblyAIError && (err.status === 400 || err.status === 504)) {
              redactedAudioPending = true;
            } else {
              redactedAudioError = err instanceof AssemblyAIError ? `HTTP ${err.status}` : "unknown error";
            }
            logError(
              {
                event: "redacted_audio_unavailable",
                level: "warn",
                tool: "get_transcript",
                keyHash: keyHash(apiKey),
                transcript_id: args.transcript_id,
                status: "error",
              },
              err
            );
          }
        }
        const shaped = shape(record, redactedAudioUrl, args.include_words === true);
        if (redactedAudioPending) shaped.redacted_audio_pending = true;
        if (redactedAudioError) shaped.redacted_audio_error = redactedAudioError;
        if (shaped.status === "queued" || shaped.status === "processing") {
          shaped.next_step = (shaped.throttled ? "AssemblyAI reports this transcript is throttled. " : "") +
            "Not finished yet. Call get_transcript again with the same transcript_id in ~3 seconds.";
        } else if (redactedAudioPending) {
          shaped.next_step = "The redacted audio is not ready yet. Call get_transcript again shortly to get redacted_audio_url.";
        } else if (redactedAudioMissing) {
          shaped.next_step = REDACTED_AUDIO_MISSING_STEP;
        }
        if (shaped.skipped_features) {
          const step = skippedFeaturesStep(shaped.skipped_features, shaped);
          shaped.next_step = shaped.next_step ? `${shaped.next_step} ${step}` : step;
        }
        log({
          event: "tool_call",
          tool: "get_transcript",
          keyHash: keyHash(apiKey),
          transcript_id: record.id,
          assemblyai_status: record.status,
          status: "success",
          latencyMs: Date.now() - start,
        });
        return {
          content: [{ type: "text" as const, text: formatTranscript(shaped, record, redactedAudioMissing) }],
          structuredContent: shaped as unknown as Record<string, unknown>,
        };
      } catch (err) {
        handleToolError(err, {
          tool: "get_transcript",
          apiKey,
          start,
          transcriptId: args.transcript_id,
          rateLimitMessage: (seconds) =>
            seconds === 0
              ? "Rate limited by AssemblyAI. You can call get_transcript again now."
              : seconds !== undefined
                ? `Rate limited by AssemblyAI. Wait ${seconds} second${seconds === 1 ? "" : "s"} before calling get_transcript again.`
                : "Rate limited by AssemblyAI. Wait ~60 seconds before calling get_transcript again — much longer than the usual ~3 seconds.",
          errorEvent: "tool_error",
        });
      }
    }
  );
}

type WordTiming = NonNullable<NonNullable<TranscriptRecord["utterances"]>[number]["words"]>[number];

interface ShapedTranscript {
  transcript_id: string;
  status: TranscriptRecord["status"] | "deleted";
  deleted?: boolean;
  throttled?: boolean;
  text?: string;
  confidence?: number;
  language_code?: string;
  language_confidence?: number;
  language_detection?: boolean;
  webhook_status_code?: number;
  webhook_auth?: boolean;
  speech_model_used?: string;
  audio_duration?: number;
  speakers?: Array<TranslatedUtterance & { words?: WordTiming[] }>;
  words?: WordTiming[];
  summary?: string;
  error?: string;
  sentiment?: TranscriptRecord["sentiment_analysis_results"];
  entities?: Array<{ text: string; entity_type: string; start: number; end: number }>;
  translated_texts?: Record<string, string>;
  speech_understanding?: { request?: unknown; response?: SpeechUnderstandingResponse };
  content_safety_labels?: ContentSafetyLabels;
  iab_categories_result?: IabCategoriesResult;
  auto_highlights_result?: AutoHighlightsResult;
  unredacted_text?: string;
  redacted_audio_url?: string;
  redacted_audio_pending?: boolean;
  redacted_audio_error?: string;
  skipped_features?: Feature[];
  /** Claude Code shows the model only structuredContent. */
  next_step?: string;
  metadata?: { domain_used?: string | null; warnings?: Array<string | { message: string }> };
}

function shape(record: TranscriptRecord, redactedAudioUrl?: string, includeWords = false): ShapedTranscript {
  if (record.is_deleted === true) return { transcript_id: record.id, status: "deleted", deleted: true };
  const out: ShapedTranscript = {
    transcript_id: record.id,
    status: record.status,
  };
  if (typeof record.throttled === "boolean") out.throttled = record.throttled;
  if (record.text !== undefined) out.text = record.text;
  if (typeof record.confidence === "number") out.confidence = record.confidence;
  if (record.language_code != null) out.language_code = record.language_code;
  if (record.language_confidence != null) out.language_confidence = record.language_confidence;
  if (record.language_detection != null) out.language_detection = record.language_detection;
  if (record.webhook_status_code != null) out.webhook_status_code = record.webhook_status_code;
  if (record.webhook_auth != null) out.webhook_auth = record.webhook_auth;
  if (record.speech_model_used !== undefined) out.speech_model_used = record.speech_model_used;
  if (typeof record.audio_duration === "number") out.audio_duration = record.audio_duration;
  // The API sends explicit nulls for missing data.
  if (record.utterances != null && record.utterances.length > 0) {
    const speakers = normalizeTranslatedUtterances(record.utterances);
    out.speakers = includeWords ? speakers : speakers?.map(({ words: _words, ...u }) => u);
  } else if (includeWords && record.words != null && record.words.length > 0) {
    // No speaker_labels: utterances are null and the words only exist at the top level.
    out.words = record.words;
  }
  if (record.summary !== undefined) out.summary = record.summary;
  if (record.error !== undefined) out.error = record.error;
  if (record.sentiment_analysis_results && record.sentiment_analysis_results.length > 0)
    out.sentiment = record.sentiment_analysis_results;
  if (record.entities && record.entities.length > 0) out.entities = record.entities;
  const translatedTexts = normalizeTranslatedTexts(record.translated_texts);
  if (translatedTexts) out.translated_texts = translatedTexts;
  if (record.speech_understanding != null) {
    const su = record.speech_understanding;
    const formatting = su.response?.custom_formatting;
    // Clone only the affected path: preserve every other SU field and never
    // mutate the API response when applying the per-word opt-in.
    out.speech_understanding = !includeWords && formatting?.formatted_utterances
      ? {
          ...su,
          response: {
            ...su.response,
            custom_formatting: {
              ...formatting,
              formatted_utterances: formatting.formatted_utterances.map(({ words: _words, ...u }) => u),
            },
          },
        }
      : su;
  }
  if (record.content_safety_labels != null) out.content_safety_labels = record.content_safety_labels;
  if (record.iab_categories_result != null) out.iab_categories_result = record.iab_categories_result;
  if (record.auto_highlights_result != null) out.auto_highlights_result = record.auto_highlights_result;
  if (record.unredacted_text != null) out.unredacted_text = record.unredacted_text;
  if (redactedAudioUrl !== undefined) out.redacted_audio_url = redactedAudioUrl;
  if (record.metadata != null) out.metadata = record.metadata;
  const skipped = skippedFeatures(record);
  if (skipped.length > 0) out.skipped_features = skipped;
  return out;
}

function withoutStatus<T extends { status?: string }>(result: T): T {
  const copy = { ...result };
  delete copy.status;
  return copy;
}

/** Some MCP clients show the model only content[].text, so everything the agent needs must appear here. */
function formatTranscript(
  s: ShapedTranscript,
  requested: Pick<TranscriptRecord, "content_safety" | "iab_categories" | "auto_highlights" | "words" | "webhook_url">,
  redactedAudioMissing: boolean
): string {
  if (s.status === "deleted") return `status=deleted transcript_id=${s.transcript_id}. This transcript was deleted.`;
  const webhookLines: string[] = [];
  if (requested.webhook_url !== null && (s.webhook_status_code !== undefined || s.webhook_auth !== undefined)) {
    webhookLines.push("", "--- webhook delivery (reported values) ---");
    if (s.webhook_status_code !== undefined) webhookLines.push(`webhook_status_code=${s.webhook_status_code}`);
    if (s.webhook_auth !== undefined) webhookLines.push(`webhook_auth=${s.webhook_auth}`);
  }
  const throttle = s.throttled === undefined ? "" : ` throttled=${s.throttled}`;
  if (s.status === "error") {
    return [`status=error transcript_id=${s.transcript_id}${throttle} error="${s.error ?? ""}"`, ...webhookLines].join("\n");
  }
  if (s.status !== "completed") {
    const guidance = s.next_step ?? "Not finished yet — call get_transcript again with the same id in ~3 seconds.";
    return [`status=${s.status} transcript_id=${s.transcript_id}${throttle}. ${guidance}`, ...webhookLines].join("\n");
  }

  const lines: string[] = [];
  const errorField = typeof s.error === "string" && s.error.length > 0 ? ` error="${s.error}"` : "";
  lines.push(`status=completed transcript_id=${s.transcript_id}${throttle}${s.speech_model_used ? ` speech_model_used=${s.speech_model_used}` : ""}${s.audio_duration !== undefined ? ` audio_duration=${s.audio_duration}s` : ""}${errorField}`);

  if (s.confidence !== undefined) lines.push(`confidence=${s.confidence}`);
  if (s.language_code !== undefined) lines.push(`language_code=${s.language_code}`);
  if (s.language_confidence !== undefined) lines.push(`language_confidence=${s.language_confidence}`);
  if (s.language_detection !== undefined) lines.push(`language_detection=${s.language_detection}`);

  if (s.text) {
    lines.push("");
    lines.push("--- text ---");
    lines.push(s.text);
  } else if ((s.text === "" || s.text === null) && !s.error && !s.speakers?.length && !requested.words?.length) {
    lines.push("", "--- text ---", "No speech was transcribed. This result is final.");
  }

  if (s.speakers && s.speakers.length > 0) {
    lines.push("");
    lines.push("--- utterances (per-speaker segments; start/end are milliseconds from audio start) ---");
    for (const u of s.speakers) {
      lines.push(`[${u.speaker}] ${formatMs(u.start)}–${formatMs(u.end)}: ${u.text}`);
    }
  }

  if (s.speakers && s.speakers.some((u) => u.words && u.words.length > 0)) {
    lines.push("");
    lines.push("--- words (start/end are milliseconds from audio start) ---");
    for (const u of s.speakers) {
      for (const w of u.words ?? []) lines.push(`[${w.speaker ?? u.speaker}] ${w.start}–${w.end}: ${w.text}`);
    }
  } else if (s.words && s.words.length > 0) {
    lines.push("");
    lines.push("--- words (start/end are milliseconds from audio start) ---");
    for (const w of s.words) lines.push(`${w.speaker ? `[${w.speaker}] ` : ""}${w.start}–${w.end}: ${w.text}`);
  }

  if (s.sentiment && s.sentiment.length > 0) {
    lines.push("");
    lines.push("--- sentiment (per-sentence; start/end are mm:ss) ---");
    for (const r of s.sentiment) {
      const who = r.speaker ? ` (Speaker ${r.speaker})` : "";
      const conf = r.confidence !== undefined && r.confidence !== null ? ` ${formatScore(r.confidence)}` : "";
      lines.push(`[${r.sentiment}${conf}] ${formatMs(r.start)}–${formatMs(r.end)}${who}: ${r.text}`);
    }
  }

  if (s.entities && s.entities.length > 0) {
    lines.push("");
    lines.push("--- entities ---");
    for (const e of s.entities) {
      lines.push(`${e.entity_type}: ${e.text}`);
    }
    lines.push(...renderEntityEvidence(s.entities));
  }

  if (s.summary) {
    lines.push("");
    lines.push("--- summary ---");
    lines.push(s.summary);
  }

  if (s.translated_texts) {
    lines.push(...renderTranslations(s.translated_texts));
  }
  if (s.speakers && s.speakers.length > 0) {
    lines.push(...renderTranslatedUtterances(s.speakers));
  }
  if (s.speech_understanding?.response) {
    lines.push(...renderSpeechUnderstanding(s.speech_understanding.response));
  }
  const contentSafetyLabels = requested.content_safety === false && s.content_safety_labels
    ? withoutStatus(s.content_safety_labels)
    : s.content_safety_labels;
  const iabCategoriesResult = requested.iab_categories === false && s.iab_categories_result
    ? withoutStatus(s.iab_categories_result)
    : s.iab_categories_result;
  const autoHighlightsResult = requested.auto_highlights === false && s.auto_highlights_result
    ? withoutStatus(s.auto_highlights_result)
    : s.auto_highlights_result;
  if (contentSafetyLabels && (
    (contentSafetyLabels.status !== undefined && contentSafetyLabels.status !== "success") ||
    (contentSafetyLabels.summary && Object.keys(contentSafetyLabels.summary).length > 0)
  )) {
    lines.push(...renderContentSafety(contentSafetyLabels));
  }
  if (contentSafetyLabels) {
    lines.push(...renderContentSafetyEvidence(contentSafetyLabels));
  }
  if (iabCategoriesResult && (
    (iabCategoriesResult.status !== undefined && iabCategoriesResult.status !== "success") ||
    (iabCategoriesResult.summary && Object.keys(iabCategoriesResult.summary).length > 0)
  )) {
    lines.push(...renderTopics(iabCategoriesResult));
  }
  if (autoHighlightsResult && (
    (autoHighlightsResult.status !== undefined && autoHighlightsResult.status !== "success") ||
    (autoHighlightsResult.results && autoHighlightsResult.results.length > 0)
  )) {
    lines.push(...renderHighlights(autoHighlightsResult));
  }
  if (s.unredacted_text) {
    lines.push(...renderUnredactedText(s.unredacted_text));
  }
  if (s.skipped_features) {
    lines.push("", "--- skipped features ---", skippedFeaturesStep(s.skipped_features, s));
  }
  if (s.metadata?.warnings && s.metadata.warnings.length > 0) {
    lines.push(...renderWarnings(s.metadata.warnings));
  }
  if (s.redacted_audio_url) {
    lines.push(...renderRedactedAudio(s.redacted_audio_url));
  } else if (redactedAudioMissing) {
    lines.push(
      "",
      `(redacted audio unavailable (${s.redacted_audio_error}) — no redacted audio file exists for this transcript; ` +
        "submit the audio again with redact_pii: true and redact_pii_audio: true to get one)"
    );
  } else if (s.redacted_audio_error) {
    lines.push(
      "",
      `(redacted audio unavailable (${s.redacted_audio_error}) — the link may have expired ~24h after transcription)`
    );
  } else if (s.redacted_audio_pending) {
    lines.push("", "(redacted audio not ready yet — call get_transcript again shortly)");
  }

  return [...lines, ...webhookLines].join("\n");
}
