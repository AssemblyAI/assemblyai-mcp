import manifest from "../../../server.json";
import { createMcpHandler, withMcpAuth } from "mcp-handler";

import { withRequestKeyProbes } from "../../../src/assemblyai";
import { withRequestClock } from "../../../src/deadline";
import { serverInstructions } from "../../../src/instructions";
import { withJsonBodyCheck } from "../../../src/json-body";
import { RESOURCE_METADATA_PATH, withMissingCredentialsChallenge, withOAuthExchange } from "../../../src/oauth";
import { registerPrompts } from "../../../src/prompts";
import { registerTools } from "../../../src/server";

// mcp-handler matches the req.url pathname exactly.
const handler = createMcpHandler(
  (server) => {
    registerTools(server);
    registerPrompts(server);
  },
  {
    serverInfo: { name: manifest.name, version: manifest.version },
    instructions: serverInstructions(),
  },
  {
    streamableHttpEndpoint: "/mcp",
    // The spec replaced HTTP+SSE with streamable HTTP in 2025-03-26. SSE needs
    // Redis to join /sse and /message across Vercel instances; we run neither.
    disableSse: true,
  }
);

async function verifyToken(_req: Request, bearer?: string) {
  if (!bearer || bearer.trim().length === 0) return undefined;
  return {
    token: bearer.trim(),
    scopes: [],
    clientId: "mcp-client",
  };
}

const authed = withRequestClock(
  withRequestKeyProbes(
    withOAuthExchange(
      withMissingCredentialsChallenge(
        withMcpAuth(withJsonBodyCheck(handler), verifyToken, {
          required: true,
          resourceMetadataPath: RESOURCE_METADATA_PATH,
        })
      )
    )
  )
);

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, mcp-session-id, mcp-protocol-version, last-event-id",
  "Access-Control-Expose-Headers": "mcp-session-id, WWW-Authenticate, Retry-After",
};

export function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}

function drainOnCancel(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let cancelled = false;
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const read = reader.read();
      pending = read;
      try {
        const { done, value } = await read;
        if (pending === read) pending = null;
        if (cancelled) return;
        if (done) {
          reader.releaseLock();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        if (pending === read) pending = null;
        if (!cancelled) controller.error(err);
      }
    },
    cancel() {
      // mcp-handler writes to its internal ReadableStream controller without checking closure, so keep draining until it ends.
      cancelled = true;
      void (async () => {
        try {
          const prev = pending ? await pending : null;
          if (!prev?.done) {
            while (!(await reader.read()).done) {}
          }
        } catch {
          // Producer already terminated.
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // Stream still closing.
          }
        }
      })();
    },
  });
}

async function wrapped(req: Request) {
  const res = await authed(req);
  const out = res.body
    ? new Response(drainOnCancel(res.body), {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      })
    : res;
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    out.headers.set(key, value);
  }
  return out;
}

export { wrapped as GET, wrapped as POST, wrapped as DELETE };
