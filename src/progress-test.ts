/**
 * Progress notifications while an LLM Gateway call runs (issue #216).
 *
 * Run with: npx tsx src/progress-test.ts   (part of `npm test`)
 *
 *   1. summarize_transcript sends increasing progress while the gateway call runs, and stops after
 *   2. understand_transcript does the same
 *   3. no progressToken: no progress notifications
 *   4. a gateway error stops the progress
 *   5. a client with a short timeout and resetTimeoutOnProgress gets the result instead of a timeout
 */
import { mock } from "node:test";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Progress } from "@modelcontextprotocol/sdk/types.js";

import { registerTools } from "./server";

let passed = 0;
let failed = 0;
function assert(name: string, condition: boolean, detail?: string) {
  if (condition) {
    console.log(`  ✓ ${name}`);
    passed++;
  } else {
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

interface ToolResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

const INTERVAL_MS = 10_000;

let gatewayCalls = 0;
let settle: ((response: Response) => void) | undefined;
globalThis.fetch = (async () => {
  gatewayCalls++;
  return new Promise<Response>((resolve) => {
    settle = resolve;
  });
}) as typeof fetch;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function answerGateway(response: Response): void {
  if (!settle) throw new Error("no gateway call is waiting");
  settle(response);
}

async function connect(): Promise<Client> {
  const server = new McpServer({ name: "progress-test", version: "1" });
  registerTools(server);
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const send = clientSide.send.bind(clientSide);
  clientSide.send = (message, options) =>
    send(message, { ...options, authInfo: { token: "test-key", clientId: "c", scopes: [] } });
  const client = new Client({ name: "progress-test", version: "1" });
  await client.connect(clientSide);
  return client;
}

async function whileGatewayRuns(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  response: Response,
  ticks: number,
  withProgress = true
): Promise<{ result: ToolResult | undefined; error: unknown; progress: Progress[]; afterSettle: number }> {
  const progress: Progress[] = [];
  settle = undefined;
  const call = client
    .callTool({ name, arguments: args }, undefined, withProgress ? { onprogress: (p) => progress.push(p) } : {})
    .then((result) => ({ result: result as ToolResult, error: undefined }), (error) => ({ result: undefined, error }));
  while (!settle) await flush();
  for (let i = 0; i < ticks; i++) {
    mock.timers.tick(INTERVAL_MS);
    await flush();
  }
  answerGateway(response);
  const { result, error } = await call;
  const before = progress.length;
  mock.timers.tick(INTERVAL_MS * 3);
  await flush();
  return { result, error, progress, afterSettle: progress.length - before };
}

async function run() {
  console.log("Running progress tests…\n");
  mock.timers.enable({ apis: ["setInterval"] });
  const client = await connect();
  const summary = json(200, { choices: [{ message: { content: "the summary" } }] });

  const s = await whileGatewayRuns(client, "summarize_transcript", { transcript_id: "abc" }, summary, 3);
  assert("1. summarize_transcript still returns the summary", s.result?.isError !== true &&
    s.result?.structuredContent?.summary === "the summary", JSON.stringify(s.result ?? String(s.error)));
  assert("1. one progress notification per 10 s while the gateway call runs",
    s.progress.length === 3, JSON.stringify(s.progress));
  assert("1. progress increases with each notification",
    s.progress.every((p, i) => i === 0 || p.progress > s.progress[i - 1]!.progress), JSON.stringify(s.progress));
  assert("1. no progress after the call settles", s.afterSettle === 0, `${s.afterSettle} late notifications`);

  const u = await whileGatewayRuns(
    client,
    "understand_transcript",
    { transcript_id: "abc", speech_understanding: { request: { action_items: {} } } },
    json(200, { speech_understanding: { response: { action_items: { status: "success", items: [] } } } }),
    2
  );
  assert("2. understand_transcript still returns its result", u.result?.isError !== true &&
    u.result?.structuredContent?.transcript_id === "abc", JSON.stringify(u.result ?? String(u.error)));
  assert("2. understand_transcript sends progress while the gateway call runs",
    u.progress.length === 2 && u.afterSettle === 0, JSON.stringify(u.progress));

  const notifications: string[] = [];
  client.fallbackNotificationHandler = async (n) => {
    notifications.push(n.method);
  };
  const quiet = await whileGatewayRuns(client, "summarize_transcript", { transcript_id: "abc" },
    json(200, { choices: [{ message: { content: "quiet" } }] }), 3, false);
  assert("3. without a progressToken no progress is sent",
    quiet.result?.isError !== true && !notifications.includes("notifications/progress"),
    `${JSON.stringify(quiet.result)} ${notifications.join(",")}`);
  client.fallbackNotificationHandler = undefined;

  const err = await whileGatewayRuns(client, "summarize_transcript", { transcript_id: "abc" },
    json(500, { error: "gateway down" }), 1);
  assert("4. a gateway error still reaches the caller", err.result?.isError === true, JSON.stringify(err.result));
  assert("4. a gateway error stops the progress", err.progress.length === 1 && err.afterSettle === 0,
    `${err.progress.length} before, ${err.afterSettle} after`);

  // 5. The SDK client's own timer uses setTimeout (not mocked). With a 300 ms timeout and
  // resetTimeoutOnProgress, the call only survives 900 ms of gateway time if progress arrives.
  settle = undefined;
  const progress: Progress[] = [];
  const call = client
    .callTool({ name: "summarize_transcript", arguments: { transcript_id: "abc" } }, undefined, {
      timeout: 300,
      resetTimeoutOnProgress: true,
      onprogress: (p) => progress.push(p),
    })
    .then((result) => ({ result: result as ToolResult, error: undefined }), (error) => ({ result: undefined, error }));
  while (!settle) await flush();
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    mock.timers.tick(INTERVAL_MS);
  }
  answerGateway(json(200, { choices: [{ message: { content: "late summary" } }] }));
  const late = await call;
  assert("5. a call longer than the client timeout gets its result, not -32001",
    late.result?.structuredContent?.summary === "late summary" && progress.length >= 5,
    `${late.error instanceof Error ? late.error.message : JSON.stringify(late.result)} after ${progress.length} progress`);

  assert("the gateway was called once per tool call", gatewayCalls === 5, `${gatewayCalls} calls`);

  // 6. Cancelling extra.signal stops progress notifications immediately without waiting for work() to settle.
  {
    const { withProgress } = await import("./progress");
    const ac = new AbortController();
    let sent = 0;
    let resolveWork!: () => void;
    const p = withProgress(
      {
        _meta: { progressToken: "cancel-tok" },
        signal: ac.signal,
        sendNotification: async () => { sent++; },
      } as unknown as Parameters<typeof withProgress>[0],
      "Working",
      () => new Promise<void>((r) => { resolveWork = r; })
    );
    mock.timers.tick(INTERVAL_MS);
    await flush();
    const beforeAbort = sent;
    ac.abort();
    mock.timers.tick(INTERVAL_MS * 3);
    await flush();
    const afterAbort = sent;
    resolveWork();
    await p;
    assert("6. aborting extra.signal stops progress notifications", beforeAbort === 1 && afterAbort === 1,
      `before=${beforeAbort} after=${afterAbort}`);

    const preAborted = new AbortController();
    preAborted.abort();
    let preSent = 0;
    await withProgress(
      {
        _meta: { progressToken: "pre-abort-tok" },
        signal: preAborted.signal,
        sendNotification: async () => { preSent++; },
      } as unknown as Parameters<typeof withProgress>[0],
      "Working",
      async () => {
        mock.timers.tick(INTERVAL_MS * 2);
        await flush();
      }
    );
    assert("6. pre-aborted extra.signal sends no progress notifications", preSent === 0, `sent=${preSent}`);
  }

  mock.timers.reset();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
