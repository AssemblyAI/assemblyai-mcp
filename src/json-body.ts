import { remainingMs, RETURN_RESERVE_MS } from "./deadline";
import { log, logError } from "./log";

/** The MCP SDK's own body limit: it answers 413 above this. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

function rpcError(status: number, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status });
}

const tooLarge = () =>
  rpcError(413, -32000, `Payload Too Large: Request body must not exceed ${MAX_BODY_BYTES} bytes`);

/**
 * Nesting past this is refused before the body ever reaches the MCP SDK.
 * Every shape this server's tools accept — including submit_transcript's
 * speech_understanding object — nests well under 20 levels; 64 leaves room
 * to spare without going anywhere near the depth that causes problems below.
 */
export const MAX_JSON_DEPTH = 64;

const tooDeep = () =>
  rpcError(400, -32700, `Parse error: the request body is nested more than ${MAX_JSON_DEPTH} levels deep.`);

/**
 * Whether `text`'s object/array nesting ever goes past `limit`, scanned as
 * raw characters rather than parsed. `JSON.parse` itself accepts arbitrarily
 * deep input (Node's parser isn't recursive), but the MCP SDK's own message
 * validation is: a small, well-formed body nested ~100,000 levels deep makes
 * it throw an uncaught RangeError (stack overflow) partway through, and the
 * request never gets a response. A linear scan can't itself recurse or
 * overflow. It stops at the first bracket past `limit`, but text before that
 * bracket is still read, so the worst case is one pass over the whole body,
 * which the 4 MB body cap bounds. Characters inside a JSON string don't
 * count, so ordinary text containing "[[[" isn't affected.
 */
function exceedsJsonDepth(text: string, limit: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{" || c === "[") {
      depth++;
      if (depth > limit) return true;
    } else if (c === "}" || c === "]") {
      depth--;
    }
  }
  return false;
}

const selfCancelling = () =>
  rpcError(400, -32600, "Invalid Request: a batch cannot cancel one of its own requests.");

interface BatchEntry {
  id?: unknown;
  method?: unknown;
  params?: { requestId?: unknown } | null;
}

function hasDuplicateRequestIds(body: unknown): boolean {
  if (!Array.isArray(body)) return false;
  const requestIds = new Set<string | number>();
  for (const entry of body as Array<BatchEntry | null>) {
    if (typeof entry?.method !== "string" || (typeof entry.id !== "string" && typeof entry.id !== "number")) continue;
    if (requestIds.has(entry.id)) return true;
    requestIds.add(entry.id);
  }
  return false;
}

// The MCP SDK never answers a cancelled request, so the batch's response stream would stay open and held in memory.
function cancelsOwnRequest(body: unknown): boolean {
  if (!Array.isArray(body)) return false;
  const entries = body as Array<BatchEntry | null>;
  const requestIds = new Set<unknown>();
  for (const entry of entries) {
    if (typeof entry?.method === "string" && entry.id !== undefined) requestIds.add(entry.id);
  }
  return entries.some(
    (entry) => entry?.method === "notifications/cancelled" && requestIds.has(entry.params?.requestId),
  );
}

const tooSlow = () =>
  rpcError(408, -32000, "Request Timeout: the request body was not fully received in time.");

type BodyRead = { kind: "bytes"; bytes: Buffer } | { kind: "too-large" } | { kind: "timeout" };

const READ_EXPIRED = Symbol("read-expired");

/**
 * Reads a request body, stopping as soon as it's bigger than MAX_BODY_BYTES
 * or once `budgetMs` has passed. A client that sends part of a body and then
 * goes quiet never closes or aborts the stream, so without the deadline the
 * read would wait for the platform limit with nothing to catch.
 * Returns the raw bytes: the body only needs UTF-8 decoding when it's
 * actually going to be parsed as JSON, which the caller decides.
 */
async function readCappedBytes(req: Request, budgetMs: number): Promise<BodyRead> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return { kind: "too-large" };
  if (!req.body) return { kind: "bytes", bytes: Buffer.alloc(0) };
  const reader = req.body.getReader();
  // Don't await: cancel on a tee branch settles only once the other branch is cancelled too.
  const stop = <T extends BodyRead>(result: T): T => {
    reader.cancel().catch(() => {});
    return result;
  };
  const deadline = Date.now() + budgetMs;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const leftMs = deadline - Date.now();
    if (leftMs <= 0) return stop({ kind: "timeout" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = await Promise.race([
      reader.read(),
      new Promise<typeof READ_EXPIRED>((resolve) => {
        timer = setTimeout(() => resolve(READ_EXPIRED), leftMs);
      }),
    ]).finally(() => clearTimeout(timer));
    if (next === READ_EXPIRED) return stop({ kind: "timeout" });
    if (next.done) break;
    total += next.value.byteLength;
    if (total > MAX_BODY_BYTES) return stop({ kind: "too-large" });
    chunks.push(next.value);
  }
  return { kind: "bytes", bytes: Buffer.concat(chunks) };
}

/**
 * mcp-handler calls req.json() outside its try/catch, so invalid JSON hangs
 * the request until the platform timeout.
 *
 * The size cap below applies to every POST body, whatever Content-Type it
 * declares. mcp-handler itself enforces no cap of its own: a body declared
 * as, say, text/plain used to skip this check entirely and be read in full
 * by the handler, so an unbounded POST could grow server memory with no
 * valid credentials at all.
 */
export function withJsonBodyCheck(
  handler: (req: Request) => Promise<Response>,
  bodyBudgetMs?: number,
): (req: Request) => Promise<Response> {
  return async (req) => {
    // mcp-handler never answers HEAD, which Next.js sends to the GET export.
    if (req.method === "HEAD") return new Response(null, { status: 405, headers: { Allow: "POST, OPTIONS" } });
    if (req.method !== "POST") return handler(req);
    const budgetMs = bodyBudgetMs ?? remainingMs() - RETURN_RESERVE_MS;
    let read: BodyRead;
    try {
      read = await readCappedBytes(req.clone(), budgetMs);
    } catch (err) {
      logError({ event: "mcp_read_error", status: "error" }, err);
      return rpcError(400, -32700, "Parse error: the request body stream was interrupted or aborted.");
    }
    // Both branches of the cloned request must be cancelled to release the source.
    if (read.kind !== "bytes") void req.body?.cancel().catch(() => {});
    if (read.kind === "too-large") return tooLarge();
    if (read.kind === "timeout") {
      log({ event: "mcp_read_timeout", level: "warn", status: "error", budgetMs });
      return tooSlow();
    }
    const bytes = read.bytes;
    const contentType = req.headers.get("content-type") ?? "";
    const json = contentType.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
    const unquoted = contentType.replace(/"(?:[^"\\]|\\.)*"/g, "");
    const hasUnterminatedQuote = unquoted.includes('"');
    const charsetMatch = /;\s*charset\s*=\s*(?:"([^"]*)"|([^;\s,]+))/i.exec(contentType);
    const nonUtf8Charset =
      charsetMatch !== null && (charsetMatch[1] ?? charsetMatch[2] ?? "").trim().toLowerCase() !== "utf-8";
    const cancelOriginal = () => {
      void req.body?.cancel().catch(() => {});
    };
    if (json && !unquoted.includes(",") && !hasUnterminatedQuote && !nonUtf8Charset) {
      // req.json(), which mcp-handler reads the body with, ignores one leading UTF-8 BOM.
      const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
      if (exceedsJsonDepth(text, MAX_JSON_DEPTH)) {
        cancelOriginal();
        return tooDeep();
      }
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        cancelOriginal();
        return rpcError(400, -32700, "Parse error: the request body is not valid JSON.");
      }
      if (Array.isArray(body) && body.length === 0) {
        cancelOriginal();
        return rpcError(400, -32600, "Invalid Request: JSON-RPC batch must not be empty.");
      }
      if (hasDuplicateRequestIds(body)) {
        cancelOriginal();
        return rpcError(400, -32600, "Invalid Request: a batch cannot contain duplicate request IDs.");
      }
      if (cancelsOwnRequest(body)) {
        cancelOriginal();
        return selfCancelling();
      }
      // mcp-handler selects its JSON reader using a case-sensitive substring check.
      if (contentType !== "application/json") {
        const headers = new Headers(req.headers);
        headers.set("content-type", "application/json");
        headers.delete("content-length");
        // NextRequest can come from a different realm. Preserve the auth attached by withMcpAuth.
        const normalized = new Request(req.url, { method: req.method, headers, body: text, signal: req.signal });
        cancelOriginal();
        return handler(Object.assign(normalized, { auth: Reflect.get(req, "auth") }));
      }
    } else if (json || contentType.toLowerCase().includes("application/json")) {
      cancelOriginal();
      return rpcError(415, -32000, "Unsupported Media Type: Content-Type must be application/json");
    }
    return handler(req);
  };
}
