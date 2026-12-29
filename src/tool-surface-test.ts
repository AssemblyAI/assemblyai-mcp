/**
 * Offline tests for the shared tool definitions: schemas are converted once per
 * process, every flag combination gets its own list, and nothing a request does
 * changes what the next request sees.
 */
import assert from "node:assert/strict";

import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import { POST } from "../app/mcp/[[...path]]/route";
import { registerTools } from "./server";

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

  const upstreamFetch = globalThis.fetch;
  globalThis.fetch = async (_, init) => {
    const key = new Headers(init?.headers).get("authorization");
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 10));
    return Response.json({ id: "t", status: "completed", text: `KEY=${key}=` });
  };
  try {
    await Promise.all(Array.from({ length: 200 }, async (_, i) => {
      const response = await POST(new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer isolation-key-${i}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call",
          params: { name: "get_transcript", arguments: { transcript_id: `t${i}` } } }),
      }));
      const text = await response.text();
      assert.deepEqual([...new Set(text.match(/KEY=.*?=/g))], [`KEY=isolation-key-${i}=`]);
      assert.ok(text.includes(`"id":${i}}`), text);
    }));
  } finally {
    globalThis.fetch = upstreamFetch;
  }

  console.log("Shared tool definition tests passed");
}

// mcp-handler 1.1.0 keeps a global cleanup interval with no disposal API.
run().then(() => process.exit(0), (err) => {
  console.error(err);
  process.exit(1);
});
