/**
 * Offline route regression tests: keep the real mcp-handler and auth wrappers,
 * replacing only Redis's network client so any connection attempt is recorded.
 * The route serves streamable HTTP only; legacy SSE is off and must never reach
 * Redis, even when a Redis URL is present. Each environment gets a fresh process
 * because the route captures env at import.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { mock } from "node:test";

const cases = [
  { name: "no Redis", redis: undefined, kv: undefined },
  { name: "REDIS_URL set", redis: "redis://127.0.0.1:6379/1", kv: undefined },
  { name: "KV_URL set", redis: undefined, kv: "redis://127.0.0.1:6379/2" },
];

async function runCase() {
  const urls: string[] = [];
  const createClient = ({ url }: { url: string }) => {
    urls.push(url);
    return Object.assign(new EventEmitter(), {
      connect: async () => {},
      subscribe: async () => {},
      unsubscribe: async () => {},
      publish: async () => 0,
    });
  };
  const redisMock = mock.module("redis", {
    defaultExport: { createClient },
    namedExports: { createClient },
  });
  // Dynamic import is essential: Redis must be mocked and env set before the
  // exported route (and the dependency's singleton state) is initialized.
  const { GET, POST, DELETE } = await import("../app/mcp/[[...path]]/route");
  assert.equal(GET, POST);
  assert.equal(GET, DELETE);

  const headers = { authorization: "Bearer route-test-api-key" };
  const unauthorized = await GET(new Request("http://localhost/mcp/sse"));
  assert.equal(unauthorized.status, 401, "auth still runs before routing");
  assert.match(unauthorized.headers.get("www-authenticate") ?? "", /oauth-protected-resource/);

  // Next.js sends HEAD to the GET export, and it must get an answer (#208).
  const head = async (path: string, init: Record<string, string>) => {
    const answer = await Promise.race([
      GET(new Request(`http://localhost${path}`, { method: "HEAD", headers: init })),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1000)),
    ]);
    assert.ok(answer, `HEAD ${path}: no response within 1 s`);
    return answer;
  };
  for (const path of ["/mcp", "/mcp/sse", "/mcp/anything"]) {
    const refused = await head(path, headers);
    assert.equal(refused.status, 405, `HEAD ${path} with a token`);
    assert.equal(refused.headers.get("allow"), "POST, OPTIONS");
    assert.equal(refused.headers.get("access-control-allow-origin"), "*");
    assert.equal(await refused.text(), "");
  }
  const anonymous = await head("/mcp", {});
  assert.equal(anonymous.status, 401, "auth still runs before the method check");
  assert.match(anonymous.headers.get("www-authenticate") ?? "", /oauth-protected-resource/);

  // Exercise the actual streamable HTTP POST endpoint, not a mocked handler.
  const response = await POST(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { ...headers, accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "route-test", version: "1" } },
    }),
  }));
  assert.equal(response.status, 200);
  const payload = await response.text();
  const data = payload.startsWith("event:") ? payload.split("\n").find((line) => line.startsWith("data:"))?.slice(5) : payload;
  assert.ok(data, payload);
  const initialized = JSON.parse(data);
  assert.equal(initialized.id, 1);
  assert.equal(initialized.result.protocolVersion, "2025-03-26");
  assert.ok(initialized.result.capabilities.tools);

  // A batch that cancels its own request must still get a complete response (#204).
  const selfCancel = await POST(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { ...headers, accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
    ]),
  }));
  const answer = await Promise.race([
    selfCancel.text(),
    new Promise<string>((resolve) => setTimeout(() => resolve("no complete response within 1 s"), 1000)),
  ]);
  assert.match(answer, /"code":-32600/, `self-cancelling batch: HTTP ${selfCancel.status}, ${answer}`);
  assert.equal(selfCancel.status, 400);

  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
  globalThis.fetch = async () => {
    upstreamCalls++;
    await new Promise((resolve) => setTimeout(resolve, 30));
    return Response.json({ id: "5551722f-ffff-4f8e-9e8b-7d0d0b2f1a3c", status: "queued" });
  };
  try {
    for (const id of [1, "a", 0, ""]) {
      const duplicate = await POST(new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...headers, accept: "application/json, text/event-stream", "content-type": "application/json" },
        body: JSON.stringify([
          { jsonrpc: "2.0", id, method: "ping" },
          { jsonrpc: "2.0", id, method: "tools/call", params: {
            name: "submit_transcript", arguments: { audio_url: "https://example.com/audio.mp3" },
          } },
        ]),
      }));
      const text = await duplicate.text();
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(duplicate.status, 400, `duplicate ID ${JSON.stringify(id)}: ${text}; upstreamCalls=${upstreamCalls}`);
      assert.equal(upstreamCalls, 0, "invalid batch must not start billable work");
      const body = JSON.parse(text);
      assert.equal(body.error.code, -32600);
      assert.match(body.error.message, /duplicate/i);
      assert.equal(body.id, null);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }

  for (const ids of [[1, 2], [1, "1"]]) {
    const unique = await POST(new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...headers, accept: "application/json, text/event-stream", "content-type": "application/json" },
      body: JSON.stringify([
        ...ids.map((id) => ({ jsonrpc: "2.0", id, method: "ping" })),
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
      ]),
    }));
    assert.equal(unique.status, 200);
    const results = (await unique.text()).split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)));
    assert.equal(results.length, 2, "unique IDs and repeated notifications keep both responses");
    assert.deepEqual(new Set(results.map((result) => result.id)), new Set(ids));
  }

  // Legacy SSE endpoints are gone: a clean 404, not a stream or a Redis error.
  const sse = await GET(new Request("http://localhost/mcp/sse", {
    headers: { ...headers, accept: "text/event-stream" },
  }));
  assert.equal(sse.status, 404, "GET /mcp/sse is not served");
  const message = await POST(new Request("http://localhost/mcp/message?sessionId=legacy", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  }));
  assert.equal(message.status, 404, "POST /mcp/message is not served");

  const abortedStream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0"'));
    },
    pull(c) {
      c.error(new TypeError("terminated"));
    },
  });
  const aborted = await POST(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: abortedStream,
    duplex: "half",
  } as RequestInit));
  assert.equal(aborted.status, 400, "POST /mcp with aborted body answers 400");
  const abortedBody = await aborted.json() as { error?: { code?: number }; id?: unknown };
  assert.equal(abortedBody.error?.code, -32700, "POST /mcp aborted body returns JSON-RPC -32700");
  assert.equal(abortedBody.id, null, "POST /mcp aborted body returns id: null");

  assert.deepEqual(urls, [], "no request path connects to Redis");
  redisMock.restore();
}

if (process.argv.includes("--case")) {
  await runCase();
  // mcp-handler 1.1.0 keeps a global cleanup interval with no disposal API.
  process.exit(0);
} else {
  for (const scenario of cases) {
    const env = { ...process.env };
    delete env.REDIS_URL;
    delete env.KV_URL;
    if (scenario.redis !== undefined) env.REDIS_URL = scenario.redis;
    if (scenario.kv !== undefined) env.KV_URL = scenario.kv;
    const child = spawnSync(process.execPath, [
      "--import", "tsx", "--experimental-test-module-mocks", fileURLToPath(import.meta.url), "--case",
    ], { env, encoding: "utf8", timeout: 10_000 });
    assert.equal(child.status, 0, `${scenario.name}: ${child.error ?? ""}\n${child.stdout}\n${child.stderr}`);
    console.log(`  ✓ ${scenario.name}: real route auth, streamable HTTP, SSE 404, no Redis`);
  }
  console.log(`\n${cases.length} route environment cases passed`);
}
