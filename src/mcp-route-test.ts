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
  { name: "uploads and speech on", redis: undefined, kv: undefined, optionalTools: true },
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
  const spoofed = await POST(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { ...headers, accept: "application/json, text/event-stream", "content-type": "text/plain; a=application/json" },
    body: "not JSON",
  }));
  assert.equal(spoofed.status, 415);
  const mixed = await POST(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { ...headers, accept: "application/json, text/event-stream", "content-type": "Application/JSON; Charset=UTF-8" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
  }));
  assert.equal(mixed.status, 200);
  assert.match(await mixed.text(), /"id":9/);
  const initialized = JSON.parse(data);
  assert.equal(initialized.id, 1);
  assert.equal(initialized.result.protocolVersion, "2025-03-26");
  const manifest = (await import("../server.json", { with: { type: "json" } })).default;
  assert.equal(initialized.result.serverInfo.name, manifest.name);
  assert.equal(initialized.result.serverInfo.version, manifest.version);
  assert.ok(initialized.result.capabilities.tools);

  // Claude Code loads only tool names and these instructions at session start.
  const instructions = initialized.result.instructions;
  assert.equal(typeof instructions, "string", "initialize returns server instructions");
  assert.ok(instructions.length <= 2048, `instructions are ${instructions.length} characters`);
  assert.match(instructions, /In ChatGPT only, pass a file the user attached in `file` and omit `audio_url`/,
    "initialize explains ChatGPT attachments regardless of local upload configuration");
  const listing = await POST(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { ...headers, accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  }));
  const listed = (await listing.text()).split("\n").find((line) => line.startsWith("data:"));
  assert.ok(listed, "tools/list answers");
  const tools: { name: string; inputSchema: { properties?: object } }[] = JSON.parse(listed.slice(5)).result.tools;
  const toolNames = tools.map((tool) => tool.name);
  assert.equal(toolNames.includes("create_upload_url"), Boolean(process.env.UPLOAD_TOKEN_SECRET));
  assert.equal(toolNames.includes("create_speech"), process.env.TTS_ENABLED === "1");
  const mentioned = new Set([...instructions.matchAll(/`(\w+)`/g)].map((match) => match[1]));
  for (const name of toolNames) assert.ok(mentioned.has(name), `instructions mention ${name}`);
  const known = new Set([...toolNames, ...tools.flatMap((tool) => Object.keys(tool.inputSchema.properties ?? {})), "transcript_id"]);
  for (const name of mentioned) assert.ok(known.has(name), `instructions name ${name}, which this server does not offer`);

  // Clients show MCP prompts as commands, such as /mcp__assemblyai__transcribe in Claude Code.
  const rpc = async (method: string, params: object = {}) => {
    const res = await POST(new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...headers, accept: "application/json, text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method, params }),
    }));
    const line = (await res.text()).split("\n").find((l) => l.startsWith("data:"));
    assert.ok(line, `${method} answers`);
    return JSON.parse(line.slice(5));
  };
  assert.ok(initialized.result.capabilities.prompts, "initialize offers prompts");
  const prompts: { name: string; description: string; arguments: { name: string; required: boolean }[] }[] =
    (await rpc("prompts/list")).result.prompts;
  assert.deepEqual(prompts.map((p) => [p.name, ...p.arguments.map((a) => a.name)].join(" ")),
    ["transcribe recording", "meeting-notes recording", "translate language recording"]);
  for (const prompt of prompts) {
    assert.ok(prompt.description, `${prompt.name} has a description`);
    assert.ok(prompt.arguments.every((a) => a.required), `${prompt.name} arguments are required`);
    const { messages } = (await rpc("prompts/get", {
      name: prompt.name, arguments: { recording: "https://example.com/standup.mp3", language: "German" },
    })).result;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].role, "user");
    const text: string = messages[0].content.text;
    assert.ok(text.includes("https://example.com/standup.mp3"), `${prompt.name} passes on the recording`);
    assert.equal(text.includes("German"), prompt.name === "translate");
    const named = [...text.matchAll(/`(\w+)`/g)].map((match) => match[1] ?? "");
    for (const name of named) assert.ok(known.has(name), `${prompt.name} names ${name}, which this server does not offer`);
    assert.equal(named.includes("create_upload_url"), Boolean(process.env.UPLOAD_TOKEN_SECRET));
    assert.equal((await rpc("prompts/get", { name: prompt.name, arguments: {} })).error?.code, -32602);
  }

  mock.module("next/headers", { namedExports: { headers: async () => new Headers({ host: "localhost:3000" }) } });
  // @ts-expect-error this project has no react-dom types
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { default: Home } = await import("../app/page");
  const homepage = renderToStaticMarkup(await Home());
  for (const { name } of prompts) assert.ok(homepage.includes(`<code>${name}</code>`), `the homepage lists the ${name} prompt`);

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

  const savedFetch = globalThis.fetch;
  try {
    let key: string | null = null;
    globalThis.fetch = async (_, init) => {
      key = new Headers(init?.headers).get("authorization");
      return Response.json({ id: "test", status: "completed", text: "hello" });
    };
    const call = await POST(new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...headers, accept: "application/json, text/event-stream", "content-type": 'Application/JSON; profile="a,b"' },
      body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call",
        params: { name: "get_transcript", arguments: { transcript_id: "test" } } }),
    }));
    assert.equal(call.status, 200);
    assert.match(await call.text(), /hello/);
    assert.equal(key, "route-test-api-key");
  } finally {
    globalThis.fetch = savedFetch;
  }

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

  // JSON-RPC 2.0 section 6: an empty batch is an Invalid Request (-32600), not 202 Accepted.
  const emptyBatch = await POST(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { ...headers, accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: "[]",
  }));
  assert.equal(emptyBatch.status, 400, "POST /mcp empty batch answers 400");
  const emptyBatchBody = await emptyBatch.json() as { error?: { code?: number }; id?: unknown };
  assert.equal(emptyBatchBody.error?.code, -32600, "POST /mcp empty batch returns JSON-RPC -32600");
  assert.equal(emptyBatchBody.id, null, "POST /mcp empty batch returns id: null");

  // Declared Content-Length > 4 MB cancels the source stream without leaving a tee clone open.
  const { MAX_BODY_BYTES } = await import("./json-body");
  let sourceCancelled = false;
  const oversized = new ReadableStream<Uint8Array>({
    start() {},
    cancel() { sourceCancelled = true; },
  });
  const tooBig = await POST(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", "content-length": String(MAX_BODY_BYTES + 1) },
    body: oversized,
    duplex: "half",
  } as RequestInit));
  assert.equal(tooBig.status, 413, "oversized declared Content-Length returns 413");
  assert.equal(sourceCancelled, true, "oversized declared Content-Length cancels source body");

  await verifyDisconnectSafety(POST, headers);

  assert.deepEqual(urls, [], "no request path connects to Redis");
  redisMock.restore();
}

async function verifyDisconnectSafety(
  routePost: (req: Request) => Promise<Response>,
  baseHeaders: Record<string, string>,
) {
  const http = await import("node:http");
  const { createRequire } = await import("node:module");
  const reqRequire = createRequire(import.meta.url);
  const { pipeToNodeResponse } = reqRequire("next/dist/server/pipe-readable.js") as {
    pipeToNodeResponse: (
      readable: ReadableStream<Uint8Array>,
      res: import("node:http").ServerResponse,
    ) => Promise<void>;
  };

  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => { unhandled.push(err); };
  process.on("unhandledRejection", onUnhandled);
  const originalFetch = globalThis.fetch;

  let upstreamStarted = () => {};
  let finishUpstream = () => {};
  let upstreamCalls = 0;

  globalThis.fetch = (async () => {
    upstreamCalls++;
    upstreamStarted();
    await new Promise<void>((r) => { finishUpstream = r; });
    return Response.json({ error: "Invalid API key" }, { status: 401 });
  }) as typeof fetch;

  const toolBody = (id: number) => JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name: "get_transcript",
      arguments: { transcript_id: "01234567-89ab-cdef-0123-456789abcdef" },
    },
  });

  try {
    // 1) Direct Web response body cancel while an upstream tool call is still running
    const readyDirect = new Promise<void>((r) => { upstreamStarted = r; });
    const directRes = await routePost(new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...baseHeaders, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: toolBody(10),
    }));
    assert.equal(directRes.status, 200, "streaming POST /mcp starts with 200 before client disconnect");
    await readyDirect;
    await directRes.body?.cancel();
    finishUpstream();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(unhandled.length, 0, `direct res.body.cancel() caused unhandled rejection: ${String(unhandled[0])}`);

    // 2) Cancel mid-read while pull() already has a reader.read() in flight, plus HTTP socket destroy via pipeToNodeResponse
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const webRes = await routePost(new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: Buffer.concat(chunks),
      }));
      res.statusCode = webRes.status;
      webRes.headers.forEach((v, k) => res.setHeader(k, v));
      if (webRes.body) await pipeToNodeResponse(webRes.body, res).catch(() => {});
      else res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as { port: number }).port;
      const readyHttp = new Promise<void>((r) => { upstreamStarted = r; });
      const client = http.request({
        hostname: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          authorization: baseHeaders.authorization ?? "Bearer test-token",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
      });
      client.on("error", () => {});
      client.write(toolBody(11));
      client.end();
      await readyHttp;
      await new Promise((r) => setTimeout(r, 20));
      client.destroy();
      await new Promise((r) => setTimeout(r, 50));
      finishUpstream();
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(unhandled.length, 0, `HTTP socket abort caused unhandled rejection: ${String(unhandled[0])}`);

      // 3) Batch of multiple tool calls still drains cleanly without crashing on late writes
      const readyBatch = new Promise<void>((r) => {
        let count = 0;
        upstreamStarted = () => { if (++count === 2) r(); };
      });
      const finishers: Array<() => void> = [];
      globalThis.fetch = (async () => {
        upstreamStarted();
        await new Promise<void>((r) => { finishers.push(r); });
        return Response.json({ error: "Invalid API key" }, { status: 401 });
      }) as typeof fetch;
      const batchRes = await routePost(new Request("http://localhost/mcp", {
        method: "POST",
        headers: { ...baseHeaders, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: `[${toolBody(12)},${toolBody(13)}]`,
      }));
      const batchReader = batchRes.body!.getReader();
      const firstPull = batchReader.read();
      await readyBatch;
      await batchReader.cancel();
      await firstPull.catch(() => {});
      for (const done of finishers) {
        done();
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(unhandled.length, 0, `in-flight pull + cancel caused unhandled rejection: ${String(unhandled[0])}`);
    } finally {
      server.close();
    }
    assert.ok(upstreamCalls >= 2, "upstream fetch was exercised during disconnect scenarios");

    // 4) Completed non-cancelled stream still delivers the full SSE payload and CORS headers
    globalThis.fetch = (async () =>
      Response.json({
        id: "01234567-89ab-cdef-0123-456789abcdef",
        status: "completed",
        text: "Hello world.",
      })) as typeof fetch;
    const okRes = await routePost(new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...baseHeaders, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: toolBody(14),
    }));
    assert.equal(okRes.status, 200, "completed streaming response keeps status 200");
    assert.equal(okRes.headers.get("access-control-allow-origin"), "*", "completed streaming response keeps CORS headers");
    const okText = await okRes.text();
    assert.match(okText, /Hello world\./, "completed streaming response delivers full payload");
  } finally {
    globalThis.fetch = originalFetch;
    process.off("unhandledRejection", onUnhandled);
  }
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
    delete env.UPLOAD_TOKEN_SECRET;
    delete env.TTS_ENABLED;
    if (scenario.redis !== undefined) env.REDIS_URL = scenario.redis;
    if (scenario.kv !== undefined) env.KV_URL = scenario.kv;
    if (scenario.optionalTools) Object.assign(env, { UPLOAD_TOKEN_SECRET: "route-test-secret-".repeat(3), TTS_ENABLED: "1" });
    const child = spawnSync(process.execPath, [
      "--import", "tsx", "--experimental-test-module-mocks", fileURLToPath(import.meta.url), "--case",
    ], { env, encoding: "utf8", timeout: 10_000 });
    assert.equal(child.status, 0, `${scenario.name}: ${child.error ?? ""}\n${child.stdout}\n${child.stderr}`);
    console.log(`  ✓ ${scenario.name}: real route auth, streamable HTTP, SSE 404, no Redis`);
  }
  console.log(`\n${cases.length} route environment cases passed`);
}
