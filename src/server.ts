import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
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

const lists = new Map<string, () => object>();

function toolList(): () => object {
  const template = new McpServer({ name: "template", version: "0" });
  let convert: (() => object) | undefined;
  template.server.setRequestHandler = ((schema: unknown, handler: () => object) => {
    if (schema === ListToolsRequestSchema) convert = handler;
  }) as typeof template.server.setRequestHandler;
  registerAll(template);

  if (!convert) throw new Error("The MCP SDK did not set a tools/list handler");
  const listTools = convert;
  let listed: object | undefined;
  return () => (listed ??= listTools());
}

export function registerTools(server: McpServer): void {
  registerAll(server);
  const flags = toolFlags();
  let list = lists.get(flags);
  if (!list) {
    list = toolList();
    lists.set(flags, list);
  }
  server.server.setRequestHandler(ListToolsRequestSchema, list);
}
