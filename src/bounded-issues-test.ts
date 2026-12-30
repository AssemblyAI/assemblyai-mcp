import assert from "node:assert/strict";

import { POST } from "../app/mcp/[[...path]]/route";
import { MAX_ISSUES } from "./bounded-issues";

const AUDIO = "https://example.com/a.mp3";
const upstream: Record<string, unknown>[] = [];
globalThis.fetch = async (_, init) => {
  upstream.push(JSON.parse(String(init?.body)));
  return Response.json({ id: "0c1f2a3b-1111-4222-8333-444455556666", status: "queued" });
};
console.log = () => {};

interface Answer {
  id: unknown;
  result?: { isError?: boolean; content: { text: string }[] };
  error?: { code: number; message: string };
}

async function post(body: unknown): Promise<{ status: number; bytes: number; answers: Answer[]; first: Answer }> {
  const res = await POST(new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      authorization: "Bearer bounded-issues-test",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  }));
  const text = await res.text();
  const answers: Answer[] = res.headers.get("content-type")?.includes("event-stream")
    ? text.split("\n").filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5)))
    : [JSON.parse(text)];
  assert.ok(answers[0], `no answer: ${text.slice(0, 300)}`);
  return { status: res.status, bytes: Buffer.byteLength(text), answers, first: answers[0] };
}

const call = (name: string, args: object, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const submit = (args: object, id?: number) => call("submit_transcript", { audio_url: AUDIO, ...args }, id);
const initialize = (clientInfo: object, capabilities: object = {}) => ({
  jsonrpc: "2.0", id: "init-1", method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities, clientInfo: { name: "test", version: "1", ...clientInfo } },
});

async function errorText(body: unknown): Promise<string> {
  const { first } = await post(body);
  assert.equal(first.result?.isError, true);
  return first.result?.content[0]?.text ?? "";
}

async function longErrorsAreCut() {
  // Issue #207: 100,000 invalid keyterms in one call.
  const flood = await post(submit({ keyterms_prompt: Array(100_000).fill(0) }));
  assert.ok(flood.bytes < 100_000, `100,000 invalid keyterms got a ${flood.bytes} byte response`);
  const floodLines = (flood.first.result?.content[0]?.text ?? "").split("\n");
  assert.equal(floodLines.length, MAX_ISSUES + 1);
  assert.match(floodLines[MAX_ISSUES] ?? "", /^at least \d+ more problems at keyterms_prompt$/);

  const counted = (await errorText(submit({ keyterms_prompt: ["ok", ...Array(500).fill(0)] }))).split("\n");
  assert.equal(
    counted[0],
    "MCP error -32602: Input validation error: Invalid arguments for tool submit_transcript: " +
      "Invalid input: expected string, received number at keyterms_prompt[1]",
  );
  assert.equal(counted[MAX_ISSUES - 1], `Invalid input: expected string, received number at keyterms_prompt[${MAX_ISSUES}]`);
  assert.equal(counted[MAX_ISSUES], "480 more problems at keyterms_prompt");

  const nested: [string, object][] = [
    ["redact_static_entities", submit({ redact_static_entities: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i}`, 0])) })],
    ["redact_static_entities", submit({ redact_static_entities: { A: Array(300).fill(0), B: Array(300).fill(0) } })],
    ["redact_static_entities", submit({ redact_static_entities: { ["k".repeat(500)]: Array(300).fill(0) } })],
    ["custom_spelling", submit({ custom_spelling: Array(300).fill({ from: [0, "a"] }) })],
    ["speech_understanding", call("understand_transcript", {
      transcript_id: "abc", speech_understanding: { request: { translation: { target_languages: Array(300).fill(0) } } },
    })],
  ];
  for (const [field, body] of nested) {
    const text = await errorText(body);
    assert.equal(text.split("\n").length, MAX_ISSUES + 1, `${field}: ${text.slice(0, 300)}`);
    assert.match(text, new RegExp(`\\n\\d+ more problems at ${field}$`));
    assert.ok(text.length < 5_000, `${field}: ${text.length} characters`);
  }
}

async function shortErrorsAreUnchanged() {
  const prefix = "MCP error -32602: Input validation error: Invalid arguments for tool submit_transcript: ";
  const text = await errorText(submit({
    speaker_labels: "yes",
    keyterms_prompt: ["ok", 5, null],
    redact_static_entities: { A: ["x", 1], B: 2 },
    custom_spelling: [{ from: [], to: "b" }, 3, { from: ["a"] }],
  }));
  assert.equal(text, prefix + [
    "Invalid input: expected boolean, received string at speaker_labels",
    "Invalid input: expected string, received number at keyterms_prompt[1]",
    "Invalid input: expected string, received null at keyterms_prompt[2]",
    "Invalid input: expected string, received number at redact_static_entities.A[1]",
    "Invalid input: expected array, received number at redact_static_entities.B",
    "Too small: expected array to have >=1 items at custom_spelling[0].from",
    "Invalid input: expected object, received number at custom_spelling[1]",
    "Invalid input: expected string, received undefined at custom_spelling[2].to",
  ].join("\n"));
  const all = (await errorText(submit({ keyterms_prompt: Array(MAX_ISSUES).fill(0) }))).split("\n");
  assert.equal(all.length, MAX_ISSUES);
  assert.doesNotMatch(all.join("\n"), /more problem/);
}

async function initializeErrorsAreCut() {
  const flood = await post(initialize({ icons: Array(5_000).fill(0) }));
  assert.ok(flood.bytes < 100_000, `5,000 invalid icons got a ${flood.bytes} byte response`);
  assert.equal(flood.status, 200);
  assert.equal(flood.first.id, "init-1");
  assert.equal(flood.first.error?.code, -32603);
  const issues = JSON.parse(flood.first.error?.message ?? "") as { path: unknown[]; message: string }[];
  assert.equal(issues.length, MAX_ISSUES + 1);
  assert.deepEqual(issues[0]?.path, ["params", "clientInfo", "icons", 0]);
  assert.match(issues[MAX_ISSUES]?.message ?? "", /more problems$/);

  const batch = await post([initialize({ icons: Array(5_000).fill(0) }), { jsonrpc: "2.0", id: 2, method: "ping" }]);
  assert.equal(batch.status, 200);
  assert.ok(batch.bytes < 100_000, `batch got a ${batch.bytes} byte response`);
  assert.deepEqual(batch.answers.find((answer) => answer.id === 2)?.result, {}, "the rest of the batch is still answered");
  assert.equal(batch.answers.find((answer) => answer.id === "init-1")?.error?.code, -32603);

  const few = await post(initialize({ icons: [0] }));
  assert.equal(few.first.error?.code, -32603);
  assert.equal(JSON.parse(few.first.error?.message ?? "").length, 1);

  const valid = await post(initialize({ icons: Array(5_000).fill({ src: "data:," }) }, { experimental: { x: {} } }));
  assert.ok(valid.first.result, "5,000 valid icons still initialize");
}

async function largeValidCallsPass() {
  const terms = Array.from({ length: 1_000 }, (_, i) => `term ${i}`);
  const spelling = Array.from({ length: 2_600 }, (_, i) => ({ from: [`a${i}`], to: `b${i}` }));
  const { answers } = await post([
    ...Array.from({ length: 10 }, (_, i) => submit({ keyterms_prompt: terms }, i + 1)),
    submit({ custom_spelling: spelling }, 11),
  ]);
  assert.equal(answers.length, 11);
  for (const answer of answers) assert.ok(!answer.result?.isError, answer.result?.content[0]?.text.slice(0, 300));
  assert.equal(upstream.length, 11);
  assert.equal(upstream.filter((body) => JSON.stringify(body.keyterms_prompt) === JSON.stringify(terms)).length, 10);
  assert.equal(upstream.filter((body) => JSON.stringify(body.custom_spelling) === JSON.stringify(spelling)).length, 1);
}

await shortErrorsAreUnchanged();
await longErrorsAreCut();
await initializeErrorsAreCut();
assert.equal(upstream.length, 0, "an invalid call never reaches AssemblyAI");
await largeValidCallsPass();
console.info("bounded validation errors: all passed");
process.exit(0);
