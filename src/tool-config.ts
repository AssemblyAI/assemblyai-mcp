import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { ttsEnabled } from "./tts";
import { uploadsConfigured } from "./upload-token";

interface ToolConfig<Input> {
  title: string;
  description: string;
  annotations: ToolAnnotations;
  _meta?: Record<string, unknown>;
  inputSchema: Input;
}

const configs = new Map<string, unknown>();

/** The environment flags that tool descriptions and the tool list depend on. */
export function toolFlags(): string {
  return `${uploadsConfigured()}|${ttsEnabled()}`;
}

/** Builds a tool's schemas once per process. Handlers stay outside, so each request gets its own. */
export function toolConfig<Shape extends z.ZodRawShape>(
  name: string,
  build: () => ToolConfig<Shape>
): ToolConfig<z.ZodObject<Shape>> {
  const key = `${name}|${toolFlags()}`;
  let config = configs.get(key) as ToolConfig<z.ZodObject<Shape>> | undefined;
  if (!config) {
    const built = build();
    config = { ...built, inputSchema: z.object(built.inputSchema) };
    configs.set(key, config);
  }
  return config;
}
