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
  if (progressToken === undefined || extra.signal?.aborted) return work();
  let progress = 0;
  const timer = setInterval(() => {
    progress++;
    extra
      .sendNotification({ method: "notifications/progress", params: { progressToken, progress, message } })
      .catch(() => {});
  }, PROGRESS_INTERVAL_MS);
  const stop = () => clearInterval(timer);
  extra.signal?.addEventListener("abort", stop, { once: true });
  try {
    return await work();
  } finally {
    clearInterval(timer);
    extra.signal?.removeEventListener("abort", stop);
  }
}
