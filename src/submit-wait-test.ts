/**
 * Offline tests for the short wait inside submit_transcript, on a virtual clock.
 *
 * Run with: npx tsx src/submit-wait-test.ts   (part of `npm test`)
 */
import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { getTranscriptStatus } from "./assemblyai";
import { withRequestClock } from "./deadline";
import { registerTools } from "./server";

const ID = "5551722f-0000-4f8e-9e8b-7d0d0b2f1a3c";
const POLL = "Call get_transcript with this transcript_id every ~3s until status is completed or error.";
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

type Reply = (signal: AbortSignal) => Response | Promise<Response>;
const status = (value: string): Reply => () => Response.json({ id: ID, status: value, audio_url: "https://x.test/a", text: null });
const hang: Reply = (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));

let apiKey = "test-key";
let keys = 0;
const server = new McpServer({ name: "submit-wait-test", version: "1" });
registerTools(server);
const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
await server.connect(serverSide);
const send = clientSide.send.bind(clientSide);
clientSide.send = (message, options) =>
  send(message, { ...options, authInfo: { token: apiKey, clientId: "c", scopes: [] } });
const client = new Client({ name: "submit-wait-test", version: "1" });
await client.connect(clientSide);

mock.method(console, "log", () => {});
mock.timers.enable({ apis: ["setTimeout", "Date"] });
AbortSignal.timeout = (ms) => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
  return controller.signal;
};

interface Run {
  posts: number;
  gets: number[];
  tookMs: number;
  result: { isError?: boolean; structuredContent?: Record<string, unknown>; content?: Array<{ text?: string }> };
}

async function submit(
  replies: Reply[],
  opts: { key?: string; args?: Record<string, unknown>; submitMs?: number; disconnectAtMs?: number; record?: object } = {}
): Promise<Run> {
  apiKey = opts.key ?? `key-${keys++}`;
  const start = Date.now();
  const gets: number[] = [];
  let posts = 0;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts++;
      if (opts.submitMs) await new Promise((resolve) => setTimeout(resolve, opts.submitMs));
      return Response.json({ id: ID, status: "queued", ...opts.record });
    }
    gets.push(Date.now() - start);
    const reply = replies[Math.min(gets.length, replies.length) - 1];
    assert(reply, "unexpected status check");
    return reply(init!.signal!);
  }) as typeof fetch;
  const connection = new AbortController();
  let result: Run["result"] | undefined;
  void withRequestClock((_req: Request) =>
    client.callTool({ name: "submit_transcript", arguments: { audio_url: "https://example.com/a.mp3", ...opts.args } })
  )(new Request("http://localhost/mcp", { signal: connection.signal })).then((r) => { result = r as Run["result"]; });
  for (let i = 0; i < 20; i++) await flush();
  while (!result) {
    assert(Date.now() - start < 60_000, "submit_transcript never answered");
    if (opts.disconnectAtMs !== undefined && Date.now() - start >= opts.disconnectAtMs) connection.abort();
    mock.timers.tick(100);
    for (let i = 0; i < 10; i++) await flush();
  }
  const tookMs = Date.now() - start;
  const before = gets.length;
  if (!opts.key) for (let i = 0; i < 200; i++) { mock.timers.tick(100); await flush(); }
  assert.equal(gets.length, before, "no status check after the answer");
  return { posts, gets, tookMs, result };
}

function assertSubmitted(run: Run): void {
  assert.notEqual(run.result.isError, true);
  assert.deepEqual(run.result.structuredContent, { transcript_id: ID, status: "queued", next_step: POLL });
  assert.equal(run.result.content?.[0]?.text, `Submitted. transcript_id=${ID} status=queued. ${POLL}`);
  assert.equal(run.posts, 1);
}

test("a job that finishes while waiting is returned as completed, with no polling advice", async () => {
  const run = await submit([status("queued"), status("processing"), status("completed")]);
  assert.equal(run.posts, 1);
  assert.equal(run.gets.length, 3);
  assert.deepEqual(Object.keys(run.result.structuredContent!), ["transcript_id", "status", "next_step"]);
  assert.equal(run.result.structuredContent!.status, "completed");
  assert.match(String(run.result.structuredContent!.next_step), /call get_transcript .* now, without waiting/);
  assert.match(run.result.content![0]!.text!, new RegExp(`transcript_id=${ID} status=completed`));
});

test("a job that fails while waiting is reported as error", async () => {
  const run = await submit([status("processing"), status("error")]);
  assert.notEqual(run.result.isError, true);
  assert.equal(run.gets.length, 2);
  assert.equal(run.result.structuredContent!.transcript_id, ID);
  assert.equal(run.result.structuredContent!.status, "error");
  assert.match(String(run.result.structuredContent!.next_step), /transcription failed: call get_transcript .* see why/);
});

test("a long job is answered within 8 s, after at most 5 checks, as before", async () => {
  const run = await submit([status("queued")]);
  assertSubmitted(run);
  assert(run.gets.length >= 1 && run.gets.length <= 5, `${run.gets.length} checks`);
  assert(run.tookMs <= 8_100, `${run.tookMs} ms`);
});

test("a slow submit shortens the wait instead of adding to it", async () => {
  const slow = await submit([status("queued")], { submitMs: 5_000 });
  assertSubmitted(slow);
  assert(slow.gets.length >= 1 && slow.gets.length <= 2, `${slow.gets.length} checks`);
  assert(slow.tookMs <= 8_100);
  const tooSlow = await submit([], { submitMs: 7_500 });
  assertSubmitted(tooSlow);
  assert.equal(tooSlow.gets.length, 0);
});

const failures: Array<[string, Reply, number?]> = [
  ["500", () => Response.json({ error: "boom" }, { status: 500 })],
  ["404", () => Response.json({ error: "not found" }, { status: 404 })],
  ["401", () => Response.json({ error: "bad key" }, { status: 401 })],
  ["429 without Retry-After", () => new Response("slow down", { status: 429 }), 1],
  ["429 with a long Retry-After", () => new Response("", { status: 429, headers: { "retry-after": "30" } }), 1],
  ["503 with a long Retry-After", () => new Response("", { status: 503, headers: { "retry-after": "30" } }), 1],
  ["dropped connection", () => Promise.reject(new TypeError("fetch failed"))],
  ["connection dropped in the body", () => new Response(new ReadableStream({ pull: (c) => c.error(new TypeError("reset")) }))],
  ["no answer", hang, 1],
  ["invalid JSON", () => new Response("<html>nope</html>")],
  ["empty body", () => new Response("")],
  ["unknown status", status("paused")],
];
for (const [name, reply, checks] of failures) {
  test(`status check failure (${name}) still returns the accepted job`, async () => {
    const run = await submit([reply]);
    assertSubmitted(run);
    assert(run.tookMs <= 8_100, `${run.tookMs} ms`);
    if (checks !== undefined) assert.equal(run.gets.length, checks);
    else assert(run.gets.length > 1 && run.gets.length <= 5, `${run.gets.length} checks`);
  });
}

test("a failed check does not hide a later completed status", async () => {
  const run = await submit([failures[1]![1], failures[0]![1], status("completed")]);
  assert.equal(run.result.structuredContent!.status, "completed");
  assert.equal(run.posts, 1);
});

test("a short Retry-After is honored before the next check", async () => {
  const run = await submit([() => new Response("", { status: 429, headers: { "retry-after": "4" } }), status("completed")]);
  assert.equal(run.gets.length, 2);
  assert(run.gets[1]! - run.gets[0]! >= 4_000, run.gets.join());
  assert.equal(run.result.structuredContent!.status, "completed");
});

test("a client disconnect stops the checks and submits nothing again", async () => {
  const between = await submit([status("queued")], { disconnectAtMs: 2_000 });
  assert.equal(between.gets.length, 1);
  assert.equal(between.posts, 1);
  const during = await submit([hang], { disconnectAtMs: 2_000 });
  assert.equal(during.gets.length, 1);
  assert(during.tookMs < 3_000);
  assert.equal(during.posts, 1);
});

test("webhook callers, throttled jobs and finished submits are not held", async () => {
  for (const opts of [
    { args: { webhook_url: "https://example.com/hook" } },
    { record: { throttled: true } },
    { record: { status: "completed" } },
  ]) {
    const run = await submit([], opts);
    assert.equal(run.gets.length, 0);
    assert.equal(run.tookMs, 0);
  }
});

test("files sent one after another are held once, and a later submit is held again", async () => {
  const waits: number[] = [];
  for (let i = 0; i < 20; i++) {
    const run = await submit([status("queued")], { key: "batch" });
    assertSubmitted(run);
    waits.push(run.gets.length);
    mock.timers.tick(3_000);
  }
  assert(waits[0]! > 0);
  assert.deepEqual(waits.slice(1), Array(19).fill(0));
  assert((await submit([status("completed")], { key: "someone-else" })).gets.length === 1);
  mock.timers.tick(10_000);
  assert((await submit([status("completed")], { key: "batch" })).gets.length === 1);
});

test("submits sent at the same time are all held", async () => {
  let gets = 0;
  apiKey = "parallel";
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    if (init?.method !== "POST") gets++;
    return Response.json({ id: ID, status: init?.method === "POST" ? "queued" : "completed" });
  }) as typeof fetch;
  const results = Promise.all([1, 2, 3].map(() => withRequestClock((_req: Request) =>
    client.callTool({ name: "submit_transcript", arguments: { audio_url: "https://example.com/a.mp3" } })
  )(new Request("http://localhost/mcp"))));
  for (let i = 0; i < 20; i++) { await flush(); mock.timers.tick(100); }
  assert.deepEqual((await results).map((r) => (r.structuredContent as { status: string }).status), Array(3).fill("completed"));
  assert.equal(gets, 3);
});

const encoder = new TextEncoder();
async function readStatus(prefix: string): Promise<{ status: string | undefined; chunks: number; cancelled: boolean }> {
  let chunks = 0;
  let cancelled = false;
  globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(encoder.encode(chunks++ === 0 ? prefix : "x".repeat(16_384)));
      if (chunks > 1_000) controller.close();
    },
    cancel() { cancelled = true; },
  }))) as typeof fetch;
  const found = await getTranscriptStatus("test-key", ID, new AbortController().signal);
  return { status: found, chunks, cancelled };
}

test("the status read stops early on a huge record", async () => {
  const done = await readStatus(`{"id":"${ID}","language_code":"en","status":"completed","text":"`);
  assert.equal(done.status, "completed");
  assert(done.chunks <= 3 && done.cancelled, JSON.stringify(done));
  const never = await readStatus(`{"id":"${ID}","text":"`);
  assert.equal(never.status, undefined);
  assert(never.chunks <= 7 && never.cancelled, JSON.stringify(never));
});

test("only the root status field counts, wherever the bytes are cut", async () => {
  const body = JSON.stringify({
    id: ID, prompt: 'say \\"status":"error" {"status":"error"} \\', nested: [{ status: "error" }], none: null, n: 1, status: "processing",
  });
  for (let size = 1; size <= body.length; size++) {
    const chunks = body.match(new RegExp(`[^]{1,${size}}`, "g"))!;
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { for (const c of chunks) controller.enqueue(encoder.encode(c)); controller.close(); },
    }))) as typeof fetch;
    assert.equal(await getTranscriptStatus("test-key", ID, new AbortController().signal), "processing", `chunk size ${size}`);
  }
});
