import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { registerSubmitTranscript } from "./tools/submit-transcript";
import { registerGetTranscript } from "./tools/get-transcript";
import { registerSummarizeTranscript } from "./tools/summarize-transcript";
import { registerUnderstandTranscript } from "./tools/understand-transcript";
import { registerDeleteTranscript } from "./tools/delete-transcript";
import { registerCreateUploadUrl } from "./tools/create-upload-url";
import { registerCreateSpeech } from "./tools/create-speech";
import { toolFlags } from "./tool-config";
import { uploadsConfigured } from "./upload-token";
import { ttsEnabled } from "./tts";

function registerAll(server: McpServer): void {
  registerSubmitTranscript(server);
  registerGetTranscript(server);
  registerSummarizeTranscript(server);
  registerUnderstandTranscript(server);
  registerDeleteTranscript(server);
  if (uploadsConfigured()) registerCreateUploadUrl(server);
  if (ttsEnabled()) registerCreateSpeech(server);
}

const lists = new Map<string, unknown>();

/** Reuses one tools/list result per flag set, until a tool on this server is added or changed. */
export function registerTools(server: McpServer): void {
  const flags = toolFlags();
  let changed = false;
  const setRequestHandler = server.server.setRequestHandler;
  server.server.setRequestHandler = ((schema: unknown, handler: (...args: unknown[]) => unknown) => {
    const cached = (...args: unknown[]) => {
      if (changed) return handler(...args);
      if (!lists.has(flags)) lists.set(flags, handler(...args));
      return lists.get(flags);
    };
    setRequestHandler.call(server.server, schema as never, (schema === ListToolsRequestSchema ? cached : handler) as never);
  }) as typeof setRequestHandler;
  registerAll(server);
  server.server.setRequestHandler = setRequestHandler;

  const sendToolListChanged = server.sendToolListChanged;
  server.sendToolListChanged = () => {
    changed = true;
    sendToolListChanged.call(server);
  };
}
