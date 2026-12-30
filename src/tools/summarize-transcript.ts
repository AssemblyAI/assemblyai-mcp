import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import {
  summarizeViaLlmGateway,
  DEFAULT_MODEL_SUMMARY_TOKENS,
  DEFAULT_SUMMARY_TOKENS,
  LLM_GATEWAY_MODEL,
  LLM_GATEWAY_MODELS_URL,
  MAX_SUMMARY_TOKENS,
} from "../llm-gateway";
import { log, keyHash } from "../log";
import { withProgress } from "../progress";
import { toolConfig } from "../tool-config";
import { handleToolError, requireApiKey } from "../tool-errors";
import { transcriptIdSchema } from "../transcript-id";

const STYLE_PROMPTS = {
  bullets:
    "Provide a brief summary of the transcript in bullet-point format. Focus on the key points and main takeaways.",
  paragraph:
    "Provide a concise paragraph summary of the transcript. Capture the main topics and conclusions.",
  headline: "Provide a single-sentence headline that captures the main topic of the transcript.",
  action_items:
    "List the action items mentioned in the transcript as bullet points. If there are none, say so.",
};

const LLM_GATEWAY_RATE_LIMITS_URL = "https://www.assemblyai.com/docs/llm-gateway/rate-limits";

function llmGatewayRateLimitMessage(retryAfterSeconds: number | undefined): string {
  const wait =
    retryAfterSeconds !== undefined
      ? `Wait ${retryAfterSeconds} second${retryAfterSeconds === 1 ? "" : "s"}, then retry once.`
      : "Wait a moment, then retry once.";
  return (
    "LLM Gateway rate limit reached. It limits requests and tokens per minute, by account tier " +
    `(${LLM_GATEWAY_RATE_LIMITS_URL}). ${wait}`
  );
}

export function registerSummarizeTranscript(server: McpServer): void {
  server.registerTool(
    "summarize_transcript",
    toolConfig("summarize_transcript", () => ({
      title: "Summarize AssemblyAI Transcript",
      description:
        "Generate a summary of a COMPLETED transcript using AssemblyAI's LLM Gateway. " +
        "First submit_transcript, then poll get_transcript until status=completed, then call this " +
        "with the transcript_id. Choose a `style` or pass a `custom_prompt` for a tailored summary." +
        " For a CHAPTERED summary with timestamps/headlines, or decision-aware action items, use the " +
        "`understand_transcript` tool (summarization / action_items features) instead — this tool is " +
        "the freeform/custom-prompt option.",
      annotations: {
        // Not read-only: every call is a billable LLM Gateway run, so clients should ask first (issue #100).
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        transcript_id: transcriptIdSchema("The id of a completed transcript (from submit_transcript / get_transcript)."),
        style: z
          .enum(["bullets", "paragraph", "headline", "action_items", "custom"])
          .optional()
          .default("bullets")
          .describe("Summary style. Use 'custom' together with custom_prompt for a tailored summary."),
        custom_prompt: z
          .string()
          .optional()
          .describe("Instruction used when style='custom' (or to override the canned style prompt)."),
        model: z
          .string()
          .optional()
          .describe(
            `Id of any LLM Gateway model (default ${LLM_GATEWAY_MODEL}); ids are listed at ${LLM_GATEWAY_MODELS_URL}. ` +
              "Price, context size and region vary by model. " +
              "Omit unless the user asks for a model or their account has no access to the default."
          ),
        max_tokens: z
          .number()
          .int()
          .min(1)
          .max(MAX_SUMMARY_TOKENS)
          .optional()
          .describe(
            `Output token limit (default ${DEFAULT_MODEL_SUMMARY_TOKENS} for ${LLM_GATEWAY_MODEL}, ${DEFAULT_SUMMARY_TOKENS} for other models; max ${MAX_SUMMARY_TOKENS}). ` +
              "Raise it when a summary comes back truncated; a model's reasoning tokens count toward it."
          ),
      },
    })),
    async (args, extra) => {
      const start = Date.now();
      const apiKey = requireApiKey(extra);

      // ||-style check: models often fill an unused optional param with "", and a
      // blank custom_prompt would reach the gateway as a prompt with no instruction.
      const customPrompt = args.custom_prompt?.trim() ? args.custom_prompt : undefined;

      const model = args.model?.trim() || LLM_GATEWAY_MODEL;

      if (args.style === "custom" && !customPrompt) {
        throw new Error(
          "style='custom' requires a custom_prompt. Either provide custom_prompt or choose a built-in style (bullets, paragraph, headline, action_items)."
        );
      }

      const prompt = customPrompt ?? STYLE_PROMPTS[args.style === "custom" ? "bullets" : args.style];

      try {
        const summary = await withProgress(extra, "Waiting for the LLM Gateway summary", () =>
          summarizeViaLlmGateway(apiKey, {
            transcript_id: args.transcript_id,
            prompt,
            model,
            maxTokens: args.max_tokens,
          })
        );
        log({
          event: "tool_call",
          tool: "summarize_transcript",
          keyHash: keyHash(apiKey),
          transcript_id: args.transcript_id,
          status: "success",
          latencyMs: Date.now() - start,
        });
        return {
          content: [{ type: "text" as const, text: summary }],
          structuredContent: {
            transcript_id: args.transcript_id,
            summary,
            style: customPrompt ? "custom" : args.style,
            model,
          },
        };
      } catch (err) {
        handleToolError(err, {
          tool: "summarize_transcript",
          apiKey,
          start,
          transcriptId: args.transcript_id,
          notFoundMessage:
            `LLM Gateway could not find transcript ${args.transcript_id} or model ${model} (404). Make sure the transcript has ` +
            `completed and belongs to this API key, and that the model is listed at ${LLM_GATEWAY_MODELS_URL}.`,
          rateLimitMessage: llmGatewayRateLimitMessage,
          errorEvent: "llm_gateway_error",
        });
      }
    }
  );
}
