import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { listTranscripts } from "../assemblyai";
import { log, keyHash } from "../log";
import { handleToolError, requireApiKey } from "../tool-errors";
import { transcriptIdSchema } from "../transcript-id";

const CREATED_ON_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

interface CompactTranscriptRow {
  id: string;
  status: "queued" | "processing" | "completed" | "error";
  created?: string;
  audio_duration?: number;
}

function extractBeforeId(prevUrl: string | null | undefined): string | undefined {
  if (!prevUrl) return undefined;
  try {
    return new URL(prevUrl).searchParams.get("before_id") || undefined;
  } catch {
    return undefined;
  }
}

function formatTranscriptList(rows: CompactTranscriptRow[], nextBeforeId: string | undefined): string {
  if (rows.length === 0) return "No transcripts found.";
  const lines = rows.map((t) => {
    const parts = [t.id, `status=${t.status}`];
    if (t.created) parts.push(`created=${t.created}`);
    if (t.audio_duration !== undefined) parts.push(`audio_duration=${t.audio_duration}s`);
    return parts.join("  ");
  });
  if (nextBeforeId) {
    lines.push("", `next_before_id=${nextBeforeId} (pass as before_id for older transcripts)`);
  }
  return lines.join("\n");
}

export function registerListTranscripts(server: McpServer): void {
  server.registerTool(
    "list_transcripts",
    {
      title: "List AssemblyAI Transcripts",
      description:
        "List recent transcripts for this API key (newest first, up to the last 30 days) without transcript text. " +
        "Use this to recover a transcript_id after context loss or to find transcripts for compliance cleanup.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .default(10)
          .describe("Maximum number of transcripts to return (1–50, default 10)."),
        status: z
          .enum(["queued", "processing", "completed", "error"])
          .optional()
          .describe("Filter by transcript status."),
        created_on: z
          .string()
          .regex(CREATED_ON_PATTERN, "created_on must be YYYY-MM-DD.")
          .optional()
          .describe("Filter to transcripts created on this UTC date (YYYY-MM-DD)."),
        before_id: transcriptIdSchema(
          "Return transcripts created before this transcript id (for paging to older results)."
        ).optional(),
      },
    },
    async (args, extra) => {
      const start = Date.now();
      const apiKey = requireApiKey(extra);

      try {
        const data = await listTranscripts(apiKey, {
          limit: args.limit,
          status: args.status,
          created_on: args.created_on,
          before_id: args.before_id,
        });
        const transcripts: CompactTranscriptRow[] = (data.transcripts ?? []).map((t) => ({
          id: t.id,
          status: t.status,
          ...(t.created ? { created: t.created } : {}),
          ...(typeof t.audio_duration === "number" ? { audio_duration: t.audio_duration } : {}),
        }));
        const nextBeforeId =
          transcripts.length > 0 ? extractBeforeId(data.page_details?.prev_url) : undefined;
        log({
          event: "tool_call",
          tool: "list_transcripts",
          keyHash: keyHash(apiKey),
          count: transcripts.length,
          status: "success",
          latencyMs: Date.now() - start,
        });
        return {
          content: [{ type: "text" as const, text: formatTranscriptList(transcripts, nextBeforeId) }],
          structuredContent: {
            transcripts,
            ...(nextBeforeId ? { next_before_id: nextBeforeId } : {}),
          },
        };
      } catch (err) {
        handleToolError(err, {
          tool: "list_transcripts",
          apiKey,
          start,
          errorEvent: "tool_error",
        });
      }
    }
  );
}
