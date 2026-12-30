import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { understandTranscript } from "../llm-gateway";
import { speechUnderstandingSchema, validateSpeakerMetadata } from "../speech-understanding-schema";
import {
  normalizeTranslatedTexts,
  normalizeTranslatedUtterances,
  renderTranslations,
  renderTranslatedUtterances,
  renderSpeechUnderstanding,
} from "../transcript-sections";
import { log, keyHash } from "../log";
import { withProgress } from "../progress";
import { toolConfig } from "../tool-config";
import { handleToolError, requireApiKey } from "../tool-errors";
import { transcriptIdSchema } from "../transcript-id";

function speechUnderstandingRateLimitMessage(retryAfterSeconds: number | undefined): string {
  const wait =
    retryAfterSeconds !== undefined
      ? `Wait ${retryAfterSeconds} second${retryAfterSeconds === 1 ? "" : "s"}, then retry once.`
      : "Retry shortly.";
  return `Speech Understanding rate limit reached (30 requests/min on paid accounts, 2/min free). ${wait}`;
}

export function registerUnderstandTranscript(server: McpServer): void {
  server.registerTool(
    "understand_transcript",
    toolConfig("understand_transcript", () => ({
      title: "Run Speech Understanding on a Transcript",
      description:
        "Run Speech Understanding features on an ALREADY-COMPLETED transcript without re-submitting " +
        "the audio: translation, speaker_identification, custom_formatting, summarization (chaptered, " +
        "with timestamps + headlines), and action_items. First submit_transcript, then poll " +
        "get_transcript until status=completed, then call this with the transcript_id. If the need is " +
        "known before transcription, prefer passing speech_understanding to submit_transcript instead. " +
        "speaker_identification (and translation's match_original_utterance) only work if the " +
        "transcript was created with speaker_labels=true.",
      annotations: {
        // Not read-only: every call is a billable LLM Gateway run, so clients should ask first (issue #100).
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        transcript_id: transcriptIdSchema("The id of a completed transcript (from submit_transcript / get_transcript)."),
        speech_understanding: speechUnderstandingSchema.describe(
          "Feature requests, e.g. { request: { translation: { target_languages: ['es'] } } }. " +
            "Multiple features may be combined in one call."
        ),
      },
    })),
    async (args, extra) => {
      const start = Date.now();
      const apiKey = requireApiKey(extra);

      try {
        validateSpeakerMetadata(args.speech_understanding);
        if (Object.keys(args.speech_understanding.request).length === 0) {
          throw new Error("speech_understanding.request must name at least one feature.");
        }
        const response = await withProgress(extra, "Waiting for Speech Understanding", () =>
          understandTranscript(apiKey, {
            transcript_id: args.transcript_id,
            speech_understanding: args.speech_understanding,
          })
        );
        log({
          event: "tool_call",
          tool: "understand_transcript",
          keyHash: keyHash(apiKey),
          transcript_id: args.transcript_id,
          status: "success",
          latencyMs: Date.now() - start,
        });

        const requestId = response.request_id ? ` request_id=${response.request_id}` : "";
        const lines: string[] = [`transcript_id=${args.transcript_id}${requestId}`];
        const translatedTexts = normalizeTranslatedTexts(response.translated_texts);
        const utterances = normalizeTranslatedUtterances(response.utterances);

        if (translatedTexts) {
          lines.push(...renderTranslations(translatedTexts));
        }
        if (utterances?.some(u => u.translated_texts)) {
          lines.push(...renderTranslatedUtterances(utterances));
        }
        if (response.speech_understanding?.response) {
          lines.push(...renderSpeechUnderstanding(response.speech_understanding.response));
        }
        if (lines.length === 1) {
          lines.push("", "(no feature results returned — check the requested features and transcript)");
        }
        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
          structuredContent: {
            transcript_id: args.transcript_id,
            translated_texts: translatedTexts,
            speech_understanding: response.speech_understanding,
            utterances,
            request_id: response.request_id,
          },
        };
      } catch (err) {
        handleToolError(err, {
          tool: "understand_transcript",
          apiKey,
          start,
          transcriptId: args.transcript_id,
          notFoundMessage: `Transcript ${args.transcript_id} not found or deleted for this API key (404). Make sure it completed and belongs to the same key.`,
          rateLimitMessage: speechUnderstandingRateLimitMessage,
          errorEvent: "understanding_error",
        });
      }
    }
  );
}
