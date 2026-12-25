import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";

/** MCP SDK clients give up after 60 s by default unless progress resets their timer. */
export const PROGRESS_INTERVAL_MS = 10_000;

export async function withProgress<T>(
  extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
  message: string,
  work: () => Promise<T>
): Promise<T> {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined || progressToken === null || progressToken === "") return work();
  let progress = 0;
  const timer = setInterval(() => {
    progress++;
    try {
      Promise.resolve(
        extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress, message } })
      ).catch(() => {});
    } catch {
    }
  }, PROGRESS_INTERVAL_MS);
  timer.unref?.();
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}
