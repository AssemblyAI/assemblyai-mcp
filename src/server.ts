import { McpServer, type RegisteredTool, type ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AnySchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { registerSubmitTranscript } from "./tools/submit-transcript";
import { registerGetTranscript } from "./tools/get-transcript";
import { registerSummarizeTranscript } from "./tools/summarize-transcript";
import { registerUnderstandTranscript } from "./tools/understand-transcript";
import { registerDeleteTranscript } from "./tools/delete-transcript";
import { registerCreateUploadUrl } from "./tools/create-upload-url";
import { registerCreateSpeech } from "./tools/create-speech";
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

interface ToolSurface {
  tools: [name: string, tool: RegisteredTool][];
  list: () => object;
}

const surfaces = new Map<string, ToolSurface>();

function buildSurface(): ToolSurface {
  const template = new McpServer({ name: "template", version: "0" });
  let convert: (() => object) | undefined;
  template.server.setRequestHandler = ((schema: unknown, handler: () => object) => {
    if (schema === ListToolsRequestSchema) convert = handler;
  }) as typeof template.server.setRequestHandler;

  const tools: ToolSurface["tools"] = [];
  const register = template.registerTool.bind(template);
  template.registerTool = ((name, config, handler) => {
    const tool = register(name, config, handler);
    tools.push([name, tool]);
    return tool;
  }) as typeof template.registerTool;
  registerAll(template);

  if (!convert) throw new Error("The MCP SDK did not set a tools/list handler");
  const listTools = convert;
  let listed: object | undefined;
  return { tools, list: () => (listed ??= listTools()) };
}

/** Schemas are built once per process and shared by every request; the server stays per request. */
export function registerTools(server: McpServer): void {
  const key = `${uploadsConfigured()}|${ttsEnabled()}`;
  let surface = surfaces.get(key);
  if (!surface) {
    surface = buildSurface();
    surfaces.set(key, surface);
  }
  for (const [name, tool] of surface.tools) {
    server.registerTool(name, tool, tool.handler as ToolCallback<AnySchema>);
  }
  server.server.setRequestHandler(ListToolsRequestSchema, surface.list);
}
