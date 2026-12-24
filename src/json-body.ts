import { logError } from "./log";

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

// The MCP SDK answers invalid input with one message per bad value, each repeating the object keys that lead to it.
export const MAX_JSON_ELEMENTS = 10_000;
export const MAX_JSON_KEY_CHARS = 128;

const tooLargeToValidate = () =>
  rpcError(
    400,
    -32600,
    `Invalid Request: the request body is limited to ${MAX_JSON_ELEMENTS} array items and object members, ` +
      `and object keys to ${MAX_JSON_KEY_CHARS} characters.`,
  );

function exceedsJsonLimits(body: unknown): boolean {
  let count = 0;
  const pending = [body];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === null || typeof node !== "object") continue;
    const keys = Array.isArray(node) ? [] : Object.keys(node);
    const children: unknown[] = Array.isArray(node) ? node : Object.values(node);
    count += children.length;
    if (count > MAX_JSON_ELEMENTS || keys.some((key) => key.length > MAX_JSON_KEY_CHARS)) return true;
    for (const child of children) pending.push(child);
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

/**
 * Reads a request body, stopping as soon as it's bigger than MAX_BODY_BYTES.
 * Returns the raw bytes: the body only needs UTF-8 decoding when it's
 * actually going to be parsed as JSON, which the caller decides.
 */
async function readCappedBytes(req: Request): Promise<Buffer | undefined> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return undefined;
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      // Don't await: cancel on a tee branch settles only once the other branch is cancelled too.
      reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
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
): (req: Request) => Promise<Response> {
  return async (req) => {
    // mcp-handler never answers HEAD, which Next.js sends to the GET export.
    if (req.method === "HEAD") return new Response(null, { status: 405, headers: { Allow: "POST, OPTIONS" } });
    if (req.method !== "POST") return handler(req);
    let bytes: Buffer | undefined;
    try {
      bytes = await readCappedBytes(req.clone());
    } catch (err) {
      logError({ event: "mcp_read_error", status: "error" }, err);
      return rpcError(400, -32700, "Parse error: the request body stream was interrupted or aborted.");
    }
    if (bytes === undefined) return tooLarge();
    const contentType = req.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      // req.json(), which mcp-handler reads the body with, ignores one leading UTF-8 BOM.
      const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
      if (exceedsJsonDepth(text, MAX_JSON_DEPTH)) return tooDeep();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return rpcError(400, -32700, "Parse error: the request body is not valid JSON.");
      }
      if (exceedsJsonLimits(body)) return tooLargeToValidate();
      if (cancelsOwnRequest(body)) return selfCancelling();
    }
    return handler(req);
  };
}
