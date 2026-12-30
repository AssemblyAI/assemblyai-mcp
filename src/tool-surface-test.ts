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

type Tool = { name: string; title: string; description: string; inputSchema: { properties: Record<string, unknown> } };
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

const TITLES = {
  submit_transcript: "Submit AssemblyAI Transcript",
  get_transcript: "Get AssemblyAI Transcript",
  summarize_transcript: "Summarize AssemblyAI Transcript",
  understand_transcript: "Run Speech Understanding on a Transcript",
  delete_transcript: "Delete AssemblyAI Transcript",
};
const UPLOAD_TITLE = { create_upload_url: "Create AssemblyAI Upload Link" };
const SPEECH_TITLE = { create_speech: "Create Speech with AssemblyAI (Text to Speech)" };
const SURFACES = [
  { uploads: true, speech: true, titles: { ...TITLES, ...UPLOAD_TITLE, ...SPEECH_TITLE } },
  { uploads: false, speech: false, titles: TITLES },
  { uploads: true, speech: false, titles: { ...TITLES, ...UPLOAD_TITLE } },
  { uploads: false, speech: true, titles: { ...TITLES, ...SPEECH_TITLE } },
];

/** What the SDK sends for tools/list, by reference rather than as a serialized copy. */
async function rawResult(change?: (server: McpServer) => void): Promise<object> {
  const server = new McpServer({ name: "tool-surface-test", version: "1" });
  registerTools(server);
  change?.(server);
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

const uploadHost = (user: number) => `localhost:${3001 + (user % 2)}`;

type Call = { tool: string; args: (user: number) => Record<string, unknown>; upstream?: (user: number) => string };

const CALLS: Call[] = [
  { tool: "submit_transcript", args: (user) => ({ audio_url: `https://example.com/${marker(user)}.mp3` }) },
  { tool: "get_transcript", args: (user) => ({ transcript_id: marker(user) }) },
  { tool: "summarize_transcript", args: (user) => ({ transcript_id: marker(user) }) },
  { tool: "understand_transcript", args: (user) => ({
    transcript_id: marker(user),
    speech_understanding: { request: { translation: { target_languages: ["es"] } } },
  }) },
  { tool: "delete_transcript", args: (user) => ({ transcript_id: marker(user) }) },
  { tool: "create_upload_url", args: () => ({}) },
  { tool: "create_speech", args: (user) => ({ text: marker(user), delivery: "inline" }) },
  // The token request does not carry the text.
  { tool: "create_speech", args: (user) => ({ text: marker(user), delivery: "file" }), upstream: (user) => `${userKey(user)} ` },
];

/** The token is encrypted, so every copy in the reply is decrypted and checked. */
function checkUpload(result: { content: { text: string }[]; structuredContent: Record<string, unknown> }, user: number): void {
  const { headers, command, windows_command, upload_link } = result.structuredContent;
  for (const [field, value] of Object.entries({ text: result.content[0]!.text, headers, command, windows_command })) {
    const text = JSON.stringify(value);
    assert.ok(/[\w-]{80,}/.test(text), `create_upload_url: ${field} has a token`);
    if (field !== "headers") assert.ok(text.includes(`http://${uploadHost(user)}/upload`), `create_upload_url: ${field} has the caller's host`);
  }
  assert.equal(upload_link, `http://${uploadHost(user)}/upload`);
  const all = JSON.stringify(result);
  for (const [token] of all.matchAll(/[\w-]{80,}/g)) {
    assert.equal(readUploadToken(token), userKey(user), "create_upload_url mixed up users");
  }
  assert.ok(!all.includes(uploadHost(user + 1)), "create_upload_url mixed up hosts");
}

/** Every call of one tool is in flight at once, then answered in reverse order. */
async function everyToolIsIsolated(): Promise<void> {
  const [listing] = await post(list(1));
  assert.deepEqual(listing!.result!.tools.map((tool) => tool.name).sort(), [...new Set(CALLS.map((call) => call.tool))].sort(),
    "a new tool needs an entry in CALLS");
  const realFetch = globalThis.fetch;
  try {
    for (const { tool: name, args, upstream: sentUpstream } of CALLS) {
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
          id: sent, status: "completed", text, token: text,
          choices: [{ message: { content: text } }],
          translated_texts: { es: text },
        });
      };
      await Promise.all(Array.from({ length: USERS }, async (_, user) => {
        const response = await POST(new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${userKey(user)}`,
            host: uploadHost(user),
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
          checkUpload(reply.result, user);
          return;
        }
        const audio = reply.result.content.find((item: { type: string }) => item.type === "audio")?.data ?? "";
        const seen = new Set(`${data} ${Buffer.from(audio, "base64")}`.match(MARKERS));
        assert.ok(seen.has(marker(user)), `${name} lost its own data`);
        for (const value of seen) assert.ok([userKey(user), marker(user)].includes(value), `${name} mixed up users: ${user} got ${value}`);
      }));
      const expected = name === "create_upload_url" ? [] : Array.from({ length: USERS }, (_, user) =>
        sentUpstream?.(user) ?? `${userKey(user)} ${marker(user)}`);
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

  const expected: Record<string, string> = {};
  for (const pass of [1, 2]) {
    for (const { uploads, speech, titles } of SURFACES) {
      setFlags(uploads, speech);
      const key = `${uploads}|${speech}`;
      const [reply] = await post(list(1));
      const tools = reply!.result!.tools;
      assert.deepEqual(tools.map((tool) => [tool.name, tool.title]), Object.entries(titles),
        `uploads ${uploads}, speech ${speech}, pass ${pass}`);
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

  const added = await rawResult((server) => {
    server.registerTool("only_here", { description: "local to one server" }, async () => ({ content: [] }));
  }) as { tools: Tool[] };
  assert.deepEqual(added.tools.map((tool) => tool.name), [...JSON.parse(full!).tools.map((tool: Tool) => tool.name), "only_here"],
    "a tool registered after registerTools is listed");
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
