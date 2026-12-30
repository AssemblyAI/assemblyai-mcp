/**
 * Offline tests for the shared tool schemas: they are built once per process,
 * every flag combination gets its own list, handlers are never shared, and no
 * request sees another request's key or data.
 */
import assert from "node:assert/strict";

import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import { POST } from "../app/mcp/[[...path]]/route";
import { registerTools } from "./server";
import { readUploadToken } from "./upload-token";

type Tool = { name: string; description: string; inputSchema: { properties: Record<string, unknown> } };
type Reply = { id: number; result?: { tools: Tool[] }; error?: { code: number; message: string } };

function setFlags(uploads: boolean, speech: boolean): void {
  if (uploads) process.env.UPLOAD_TOKEN_SECRET = "tool-surface-test-secret-0123456789abcdef";
  else delete process.env.UPLOAD_TOKEN_SECRET;
  process.env.TTS_ENABLED = speech ? "1" : "0";
}

async function post(body: unknown): Promise<Reply[]> {
  const response = await POST(new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      authorization: "Bearer tool-surface-test-key",
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  }));
  assert.equal(response.status, 200);
  return (await response.text()).split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)));
}

const list = (id: number, params?: unknown) => ({ jsonrpc: "2.0", id, method: "tools/list", params });
const ping = (id: number) => ({ jsonrpc: "2.0", id, method: "ping" });

/** What the SDK sends for tools/list, by reference rather than as a serialized copy. */
async function rawResult(): Promise<object> {
  const server = new McpServer({ name: "tool-surface-test", version: "1" });
  registerTools(server);
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const answer = new Promise<JSONRPCMessage>((resolve) => { client.onmessage = (message) => resolve(message); });
  await server.connect(transport);
  await client.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const message = await answer;
  await server.close();
  assert.ok("result" in message);
  return message.result;
}

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  Object.values(value).forEach(deepFreeze);
}

type Registered = { config: { inputSchema: unknown }; handler: unknown };

function registrations(): Map<string, Registered> {
  const server = new McpServer({ name: "tool-surface-test", version: "1" });
  const seen = new Map<string, Registered>();
  const register = server.registerTool.bind(server);
  server.registerTool = ((name, config, handler) => {
    seen.set(name, { config: config as Registered["config"], handler });
    return register(name, config, handler);
  }) as typeof server.registerTool;
  registerTools(server);
  return seen;
}

function handlersArePerRequest(): void {
  const [first, second] = [registrations(), registrations()];
  assert.equal(first.size, 7);
  for (const [name, { config, handler }] of first) {
    assert.ok(handler !== second.get(name)!.handler, `${name}: a handler must not be shared between requests`);
    assert.ok(config.inputSchema === second.get(name)!.config.inputSchema, `${name}: the schema is built once`);
  }
}

const USERS = 25;
const userKey = (user: number) => `isolation-key-${user}-end`;
const marker = (user: number) => `marker-${user}-end`;
const MARKERS = /(?:isolation-key|marker)-\d+-end/g;

const CALLS: Record<string, (user: number) => Record<string, unknown>> = {
  submit_transcript: (user) => ({ audio_url: `https://example.com/${marker(user)}.mp3` }),
  get_transcript: (user) => ({ transcript_id: marker(user) }),
  summarize_transcript: (user) => ({ transcript_id: marker(user) }),
  understand_transcript: (user) => ({
    transcript_id: marker(user),
    speech_understanding: { request: { translation: { target_languages: ["es"] } } },
  }),
  delete_transcript: (user) => ({ transcript_id: marker(user) }),
  create_upload_url: () => ({}),
  create_speech: (user) => ({ text: marker(user), delivery: "inline" }),
};

/** Every call of one tool is in flight at once, then answered in reverse order. */
async function everyToolIsIsolated(): Promise<void> {
  const [listing] = await post(list(1));
  assert.deepEqual(listing!.result!.tools.map((tool) => tool.name).sort(), Object.keys(CALLS).sort(),
    "a new tool needs an entry in CALLS");
  const realFetch = globalThis.fetch;
  try {
    for (const [name, args] of Object.entries(CALLS)) {
      const waiting: (() => void)[] = [];
      const upstream: string[] = [];
      globalThis.fetch = async (url, init) => {
        const key = new Headers(init?.headers).get("authorization")!;
        const sent = `${url} ${init?.body ?? ""}`.match(MARKERS)?.[0] ?? "";
        upstream.push(`${key} ${sent}`);
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (waiting.length === USERS) waiting.reverse().forEach((release) => release());
        });
        if (String(url).endsWith("/v1/speech")) {
          return new Response(`${key} ${sent}`, { headers: { "content-type": "audio/mpeg" } });
        }
        const text = `${key} ${sent}`;
        return Response.json({
          id: sent, status: "completed", text,
          choices: [{ message: { content: text } }],
          translated_texts: { es: text },
        });
      };
      await Promise.all(Array.from({ length: USERS }, async (_, user) => {
        const response = await POST(new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${userKey(user)}`,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: user, method: "tools/call", params: { name, arguments: args(user) } }),
        }));
        const data = (await response.text()).split("\n").find((line) => line.startsWith("data:"))!;
        const reply = JSON.parse(data.slice(5));
        assert.equal(reply.id, user);
        assert.ok(reply.result && !reply.result.isError, `${name}: ${data}`);
        if (name === "create_upload_url") {
          const { headers } = reply.result.structuredContent;
          assert.equal(readUploadToken(headers.Authorization.slice("Bearer ".length)), userKey(user), `${name} mixed up users`);
          return;
        }
        const audio = reply.result.content.find((item: { type: string }) => item.type === "audio")?.data ?? "";
        const seen = new Set(`${data} ${Buffer.from(audio, "base64")}`.match(MARKERS));
        assert.ok(seen.has(marker(user)), `${name} lost its own data`);
        for (const value of seen) assert.ok([userKey(user), marker(user)].includes(value), `${name} mixed up users: ${user} got ${value}`);
      }));
      const expected = name === "create_upload_url" ? [] : Array.from({ length: USERS }, (_, user) => `${userKey(user)} ${marker(user)}`);
      assert.deepEqual(upstream.sort(), expected.sort(), `${name} mixed up users in its upstream calls`);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
}

async function run() {
  setFlags(true, true);
  const cold = await post([list(1), ping(2), list(3)]);
  assert.deepEqual(cold.map((reply) => reply.id), [1, 2, 3], "the first batch in a process is answered in order");
  assert.deepEqual(cold[2]!.result, cold[0]!.result);

  assert.ok(await rawResult() === await rawResult(), "tools/list is converted once and reused");

  const names: Record<string, string[]> = {};
  const expected: Record<string, string> = {};
  for (const pass of [1, 2]) {
    for (const [uploads, speech] of [[true, true], [false, false], [true, false], [false, true]] as const) {
      setFlags(uploads, speech);
      const key = `${uploads}|${speech}`;
      const [reply] = await post(list(1));
      const tools = reply!.result!.tools;
      names[key] = tools.map((tool) => tool.name);
      assert.equal(names[key].includes("create_upload_url"), uploads, `${key}, pass ${pass}`);
      assert.equal(names[key].includes("create_speech"), speech, `${key}, pass ${pass}`);
      assert.equal(tools[0]!.description.includes("create_upload_url"), uploads, "submit_transcript describes local uploads");
      expected[key] ??= JSON.stringify(reply!.result);
      assert.equal(JSON.stringify(reply!.result), expected[key], `${key} is unchanged on pass ${pass}`);
    }
  }

  setFlags(true, true);
  const full = expected["true|true"];
  deepFreeze(await rawResult());
  for (const { config } of registrations().values()) {
    for (const [field, value] of Object.entries(config)) if (field !== "inputSchema") deepFreeze(value);
    Object.freeze(config);
  }
  for (const params of [undefined, {}, { cursor: "any" }, { unknown: 1 }, { _meta: { progressToken: 7 } }]) {
    const [reply] = await post(list(4, params));
    assert.equal(JSON.stringify(reply!.result), full, `params ${JSON.stringify(params)}`);
  }
  const [badCursor] = await post(list(5, { cursor: 5 }));
  assert.ok(badCursor!.error, "a cursor that is not a string is refused");
  const [afterError] = await post(list(6));
  assert.equal(JSON.stringify(afterError!.result), full, "an error does not change the shared list");

  const batch = await post(Array.from({ length: 20 }, (_, id) => list(id)));
  assert.deepEqual(batch.map((reply) => reply.id), Array.from({ length: 20 }, (_, id) => id));
  for (const reply of batch) assert.equal(JSON.stringify(reply.result), full);

  const own = new McpServer({ name: "tool-surface-test", version: "1" });
  registerTools(own);
  own.registerTool("only_here", { description: "local to one server" }, async () => ({ content: [] }));
  const [after] = await post(list(7));
  assert.equal(JSON.stringify(after!.result), full, "a tool added to one server does not reach another");

  handlersArePerRequest();
  await everyToolIsIsolated();

  console.log("Shared tool definition tests passed");
}

// mcp-handler 1.1.0 keeps a global cleanup interval with no disposal API.
run().then(() => process.exit(0), (err) => {
  console.error(err);
  process.exit(1);
});
