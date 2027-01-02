
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { registerTools } from "./server";
import { log, logError, MAX_LOG_FIELD_CHARS, MAX_LOG_STACK_CHARS } from "./log";
import { MAX_BODY_BYTES, MAX_JSON_DEPTH, withJsonBodyCheck } from "./json-body";
import { renderSuSummary } from "./transcript-sections";

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  bytes: Uint8Array | null;
}

let calls: FetchCall[] = [];
let nextResponses: Array<Response | (() => Response)> = [];

const originalFetch = globalThis.fetch;

function captureHeaders(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  const h = new Headers(init?.headers);
  h.forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
}

function installMockFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const bytes = init?.body instanceof ArrayBuffer ? new Uint8Array(init.body.slice(0)) : null;
    const body = init?.body && !bytes ? String(init.body) : null;
    calls.push({ url, method, headers: captureHeaders(init), body, bytes });

    if (nextResponses.length === 0) {
      throw new Error(`Mock fetch: no queued response for ${method} ${url}`);
    }
    const next = nextResponses.shift()!;
    return typeof next === "function" ? next() : next;
  }) as typeof fetch;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function resetMock(responses: Array<Response | (() => Response)>) {
  calls = [];
  nextResponses = responses;
}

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

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  bearerForExtra: string
): Promise<ToolResult> {
  return (await client.callTool({
    name,
    arguments: args,
    _meta: { bearerForExtra },
  })) as ToolResult;
}

async function withClientServer<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const server = new McpServer({ name: "smoke", version: "0.0.0" });

  const originalRegister = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: unknown, cb: unknown) => {
    const wrapped = async (args: unknown, extra: { _meta?: { bearerForExtra?: string }; authInfo?: { token: string } }) => {
      const bearer = extra._meta?.bearerForExtra;
      if (bearer) {
        extra.authInfo = { token: bearer } as { token: string };
      }
      return (cb as (a: unknown, e: unknown) => Promise<unknown>)(args, extra);
    };
    return originalRegister(name, config as never, wrapped as never);
  }) as typeof server.registerTool;

  registerTools(server);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "smoke", version: "0.0.0" });
  await client.connect(clientTransport);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

async function run() {
  installMockFetch();
  console.log("Running smoke tests…\n");

  await withClientServer(async (client) => {
    for (const tool of ["submit_transcript", "get_transcript"]) {
      for (const throttled of [true, false, null, undefined]) {
        const record = { id: "txn-throttle", status: "queued", throttled };
        resetMock([jsonResponse(200, record)]);
        const args = tool === "submit_transcript"
          ? { audio_url: "https://example.com/audio.wav" }
          : { transcript_id: record.id };
        const result = await callTool(client, tool, args, "k");
        const structured = result.structuredContent ?? {};
        const text = result.content?.[0]?.text ?? "";
        const expected = typeof throttled === "boolean";
        assert(
          `${tool}: report throttled=${throttled} only when the API supplies a boolean`,
          !result.isError && calls.length === 1 && structured.status === "queued" &&
            (expected ? structured.throttled === throttled && text.includes(`throttled=${throttled}`)
              : !("throttled" in structured) && !text.includes("throttled=")) &&
            text.includes("AssemblyAI reports this transcript is throttled.") === (throttled === true) &&
            String(structured.next_step).includes("AssemblyAI reports this transcript is throttled.") === (throttled === true),
          JSON.stringify({ structured, text, calls: calls.length })
        );
      }
    }
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-1", status: "queued" })]);
    const result = await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://example.com/x.mp3" },
      "raw-key-no-prefix"
    );
    assert("1. submit_transcript happy path → not isError", result.isError !== true);
    assert(
      "1. submit_transcript returns transcript_id from AssemblyAI",
      result.structuredContent?.transcript_id === "txn-1"
    );
    assert(
      "2. the key reaches AssemblyAI as the raw Authorization header",
      calls[0]?.headers["authorization"] === "raw-key-no-prefix",
      `got: ${calls[0]?.headers["authorization"]}`
    );
    const body1 = JSON.parse(calls[0]?.body ?? "{}");
    assert(
      "1. every submission pins speech_models to assemblyai-stt-3-7 + universal-2",
      JSON.stringify(body1.speech_models) === JSON.stringify(["assemblyai-stt-3-7", "universal-2"]),
      JSON.stringify(body1)
    );
  });

  await withClientServer(async (client) => {
    resetMock([]);
    const result = await callTool(client, "submit_transcript", { audio_url: "file:///etc/passwd" }, "k");
    const text = (result.content?.[0]?.text ?? "").toLowerCase();
    assert(
      "3. submit_transcript rejects file:// URL before calling AssemblyAI",
      result.isError === true && text.includes("http") && calls.length === 0,
      `isError=${result.isError} text=${text} calls=${calls.length}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(401, { error: "Invalid API key" })]);
    const result = await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://example.com/x.mp3" },
      "bad-key"
    );
    const text = result.content?.[0]?.text ?? "";
    assert(
      "4. AssemblyAI 401 surfaces as friendly error",
      result.isError === true && text.includes("AssemblyAI rejected the API key"),
      `isError=${result.isError} text=${text}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-9",
        status: "completed",
        text: "hello world",
        speech_model_used: "assemblyai-stt-3-7",
        audio_duration: 5,
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-9" }, "k");
    assert(
      "5. get_transcript completed returns status=completed",
      result.structuredContent?.status === "completed"
    );
    assert(
      "5. get_transcript completed returns text",
      result.structuredContent?.text === "hello world"
    );
    assert(
      "5. get_transcript surfaces speech_model_used in structuredContent",
      result.structuredContent?.speech_model_used === "assemblyai-stt-3-7"
    );
    const text5 = result.content?.[0]?.text ?? "";
    assert(
      "5. get_transcript text payload includes full transcript text",
      text5.includes("hello world"),
      `payload: ${text5}`
    );
    assert(
      "5. get_transcript text payload includes speech_model_used",
      text5.includes("speech_model_used=assemblyai-stt-3-7"),
      `payload: ${text5}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, { id: "txn-null-duration", status: "completed", text: "hello", audio_duration: null }),
      jsonResponse(200, { id: "txn-zero-duration", status: "completed", text: "hello", audio_duration: 0 }),
    ]);
    const nullDuration = await callTool(client, "get_transcript", { transcript_id: "txn-null-duration" }, "k");
    const zeroDuration = await callTool(client, "get_transcript", { transcript_id: "txn-zero-duration" }, "k");
    const nullText = nullDuration.content?.[0]?.text ?? "";
    const zeroText = zeroDuration.content?.[0]?.text ?? "";
    assert(
      "5a. null audio_duration is omitted from text output",
      !nullText.includes("audio_duration=") && !("audio_duration" in (nullDuration.structuredContent ?? {})),
      `payload: ${nullText}`
    );
    assert(
      "5a. zero audio_duration still renders in text output",
      zeroText.includes("audio_duration=0s") && zeroDuration.structuredContent?.audio_duration === 0,
      `payload: ${zeroText}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-d",
        status: "completed",
        text: "A hello. B hi there.",
        audio_duration: 4,
        utterances: [
          { speaker: "A", text: "hello.", start: 0, end: 1200 },
          { speaker: "B", text: "hi there.", start: 1500, end: 3000 },
        ],
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-d" }, "k");
    const text5b = result.content?.[0]?.text ?? "";
    assert(
      "5b. utterances appear in text payload (not just structuredContent)",
      text5b.includes("[A]") && text5b.includes("[B]") && text5b.includes("hi there"),
      `payload: ${text5b}`
    );
    assert(
      "5b. timestamps appear in text payload",
      /\d+:\d{2}/.test(text5b),
      `payload: ${text5b}`
    );
  });

  for (const status of ["completed", "queued", "processing", "error"]) {
    for (const webhookFields of [
      { webhook_status_code: 503, webhook_auth: true },
      { webhook_status_code: 200, webhook_auth: false },
      { webhook_status_code: 0, webhook_auth: false },
      { webhook_status_code: 503 },
      { webhook_auth: true },
      {},
      { webhook_status_code: null, webhook_auth: null },
    ]) {
      await withClientServer(async (client) => {
        resetMock([jsonResponse(200, {
          id: "txn-webhook",
          status,
          text: "Synthetic transcript.",
          error: status === "error" ? "Synthetic failure." : undefined,
          webhook_auth_header_name: "X-Webhook-Secret",
          webhook_auth_header_value: "synthetic-webhook-secret",
          ...webhookFields,
        })]);
        const result = await callTool(client, "get_transcript", { transcript_id: "txn-webhook" }, "k");
        const text = result.content?.[0]?.text ?? "";
        for (const key of ["webhook_status_code", "webhook_auth"] as const) {
          const value = webhookFields[key];
          assert(
            `webhook ${status}: ${key}=${value} preserved in structured and readable output`,
            value == null
              ? !(key in (result.structuredContent ?? {})) && !text.includes(`${key}=`)
              : result.structuredContent?.[key] === value && text.includes(`${key}=${value}`),
            JSON.stringify(result)
          );
        }
        assert(
          `webhook ${status}: labeled section only when diagnostics are reported`,
          text.includes("--- webhook delivery (reported values) ---") ===
            (webhookFields.webhook_status_code != null || webhookFields.webhook_auth != null)
        );
        assert(
          `webhook ${status}: transcript status and existing output preserved`,
          result.structuredContent?.status === status && text.startsWith(`status=${status}`) &&
            (status !== "completed" || text.includes("Synthetic transcript.")) &&
            (status !== "error" || text.includes("Synthetic failure."))
        );
        const output = JSON.stringify(result);
        assert(
          `webhook ${status}: authentication header secrets excluded`,
          !output.includes("webhook_auth_header_") && !output.includes("synthetic-webhook-secret") &&
            !output.includes("X-Webhook-Secret")
        );
        assert(
          `webhook ${status}: one read and no submission or retry`,
          calls.length === 1 && calls[0]?.method === "GET"
        );
      });
    }
  }

  // The API always sends webhook_auth, so a null webhook_url is what says no webhook was set.
  for (const status of ["completed", "queued", "processing", "error"]) {
    await withClientServer(async (client) => {
      const base = { id: "txn-no-webhook", status, text: "Synthetic transcript.", error: status === "error" ? "Synthetic failure." : undefined };
      const read = async (webhookFields: object) => {
        resetMock([jsonResponse(200, { ...base, ...webhookFields })]);
        return callTool(client, "get_transcript", { transcript_id: base.id }, "k");
      };
      const absent = await read({});
      const none = await read({ webhook_url: null, webhook_status_code: null, webhook_auth: false });
      assert(
        `no webhook ${status}: text is the same as without webhook fields`,
        !none.isError && none.content?.[0]?.text === absent.content?.[0]?.text,
        none.content?.[0]?.text
      );
      assert(`no webhook ${status}: webhook_auth stays in structuredContent`, none.structuredContent?.webhook_auth === false);

      const pending = await read({ webhook_url: "https://example.com/hook", webhook_status_code: null, webhook_auth: false });
      assert(
        `webhook set, no delivery yet ${status}: section kept, URL not returned`,
        (pending.content?.[0]?.text ?? "").endsWith("\n--- webhook delivery (reported values) ---\nwebhook_auth=false") &&
          !JSON.stringify(pending).includes("example.com/hook"),
        JSON.stringify(pending)
      );
    });
  }

  for (const metadata of [
    { confidence: 0.42, language_code: "es", language_confidence: 0.98, language_detection: true },
    { confidence: 0, language_code: "en", language_confidence: 0, language_detection: false },
    {},
    { confidence: null, language_code: null, language_confidence: null, language_detection: null },
  ]) {
    await withClientServer(async (client) => {
      resetMock([jsonResponse(200, {
        id: "txn-language",
        status: "completed",
        text: "hello",
        ...metadata,
      })]);
      const result = await callTool(client, "get_transcript", { transcript_id: "txn-language" }, "k");
      const lines = result.content?.[0]?.text?.split("\n") ?? [];
      for (const key of ["confidence", "language_code", "language_confidence", "language_detection"] as const) {
        const value = metadata[key];
        assert(
          `get_transcript preserves ${key}=${value} in structured and readable output`,
          value == null
            ? !(key in (result.structuredContent ?? {})) && !lines.some(line => line.startsWith(`${key}=`))
            : result.structuredContent?.[key] === value && lines.includes(`${key}=${value}`),
          JSON.stringify(result)
        );
      }
    });
  }

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-2", status: "processing" })]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-2" }, "k");
    assert(
      "6. get_transcript in-progress returns status without erroring",
      result.isError !== true && result.structuredContent?.status === "processing"
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(500, { error: "server error" }),
      jsonResponse(502, { error: "bad gateway" }),
      jsonResponse(200, { id: "txn-3", status: "completed", text: "ok" }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-3" }, "k");
    assert(
      "7. 5xx retries then succeeds",
      result.structuredContent?.status === "completed" && calls.length === 3
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(404, { error: "not found" })]);
    const result = await callTool(client, "get_transcript", { transcript_id: "missing" }, "k");
    const text = (result.content?.[0]?.text ?? "").toLowerCase();
    assert("8. 4xx does not retry (only 1 call)", calls.length === 1);
    assert(
      "8. 4xx surfaces error",
      result.isError === true && (text.includes("not found") || text.includes("404")),
      `isError=${result.isError} text=${text}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(429, { error: "rate limit exceeded" })]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-rl" }, "k");
    const text = (result.content?.[0]?.text ?? "").toLowerCase();
    assert(
      "8b. 429 → rate limit message with a longer backoff than the ~3s poll",
      result.isError === true && text.includes("rate limit") && text.includes("60"),
      `isError=${result.isError} text=${text}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-s", status: "queued" })]);
    await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://example.com/x.mp3", sentiment_analysis: true },
      "k"
    );
    const body = JSON.parse(calls[0]?.body ?? "{}");
    assert("9. sentiment_analysis flag set in payload", body.sentiment_analysis === true, JSON.stringify(body));
    assert(
      "9. speech_models pinned to assemblyai-stt-3-7 + universal-2",
      JSON.stringify(body.speech_models) === JSON.stringify(["assemblyai-stt-3-7", "universal-2"]),
      JSON.stringify(body)
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-e", status: "queued" })]);
    await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://example.com/x.mp3", entity_detection: true },
      "k"
    );
    const body = JSON.parse(calls[0]?.body ?? "{}");
    assert("10. entity_detection flag set in payload", body.entity_detection === true, JSON.stringify(body));
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-r", status: "queued" })]);
    await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://example.com/x.mp3", redact_pii: true },
      "k"
    );
    const body = JSON.parse(calls[0]?.body ?? "{}");
    assert("11. redact_pii flag set", body.redact_pii === true, JSON.stringify(body));
    assert(
      "11. default redact_pii_policies applied",
      Array.isArray(body.redact_pii_policies) && body.redact_pii_policies.includes("person_name"),
      JSON.stringify(body)
    );
    assert("11. default redact_pii_sub = entity_name", body.redact_pii_sub === "entity_name", JSON.stringify(body));
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-sum", status: "queued" })]);
    await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://example.com/x.mp3", summarization: true },
      "k"
    );
    const body = JSON.parse(calls[0]?.body ?? "{}");
    assert(
      "12. no deprecated summarization params",
      body.summarization === undefined && body.summary_model === undefined && body.summary_type === undefined,
      JSON.stringify(body)
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-ai",
        status: "completed",
        text: "Acme is great.",
        audio_duration: 3,
        sentiment_analysis_results: [
          { text: "Acme is great.", sentiment: "POSITIVE", confidence: 0.97, start: 0, end: 1500, speaker: "A" },
        ],
        entities: [{ text: "Acme", entity_type: "organization", start: 0, end: 400 }],
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-ai" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert("13. sentiment section present", text.includes("--- sentiment") && text.includes("POSITIVE"), text);
    assert("13. entities section present", text.includes("--- entities") && text.includes("organization: Acme"), text);
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { choices: [{ message: { content: "- point one\n- point two" } }] })]);
    const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-ai" }, "k");
    assert("14. posts to LLM Gateway host", (calls[0]?.url ?? "").includes("llm-gateway"), calls[0]?.url);
    const body = JSON.parse(calls[0]?.body ?? "{}");
    assert("14. sends transcript_id", body.transcript_id === "txn-ai", JSON.stringify(body));
    assert(
      "14. prompt includes {{ transcript }} tag",
      typeof body.messages?.[0]?.content === "string" && body.messages[0].content.includes("{{ transcript }}"),
      JSON.stringify(body)
    );
    const text = result.content?.[0]?.text ?? "";
    assert("14. returns summary content", text.includes("point one"), text);
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { choices: [{ message: { content: " \n\t" }, finish_reason: "stop" }] })]);
    const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-ai" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "14d. whitespace-only gateway output errors as missing summary content",
      result.isError === true && text.includes("LLM Gateway returned no summary content"),
      `isError=${result.isError} text=${JSON.stringify(text)}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { choices: [{ message: { content: "custom summary" } }] })]);
    await callTool(
      client,
      "summarize_transcript",
      { transcript_id: "txn-ai", style: "custom", custom_prompt: "Summarize: {{ transcript }}" },
      "k"
    );
    const body = JSON.parse(calls[0]?.body ?? "{}");
    const content = body.messages?.[0]?.content ?? "";
    const occurrences = (content.match(/\{\{ transcript \}\}/g) ?? []).length;
    assert(
      "14b. prompt does not duplicate {{ transcript }} tag when already present",
      occurrences === 1 && content === "Summarize: {{ transcript }}",
      content
    );
  });

  await withClientServer(async (client) => {
    for (const customPrompt of ["Extract dates from {{transcript}}.", "Summarize:\n{{  Transcript  }}"]) {
      resetMock([jsonResponse(200, { choices: [{ message: { content: "ok" } }] })]);
      await callTool(
        client,
        "summarize_transcript",
        { transcript_id: "txn-ai", style: "custom", custom_prompt: customPrompt },
        "k"
      );
      const body = JSON.parse(calls[0]?.body ?? "{}");
      const content = body.messages?.[0]?.content ?? "";
      const occurrences = (content.match(/\{\{ transcript \}\}/g) ?? []).length;
      assert(
        `14c. #164 normalizes ${JSON.stringify(customPrompt)} to {{ transcript }} without duplicating`,
        occurrences === 1 && !/\{\{(?! transcript \}\})/i.test(content),
        content
      );
    }
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        choices: [
          {
            message: { content: "- point one\n- point two" },
            finish_reason: "length",
          },
        ],
      }),
    ]);
    const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-ai" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "14b. truncation notice appended when finish_reason is length",
      text.includes("[Note: Summary truncated because output reached token limit]"),
      text
    );
  });

  for (const [finishReason, truncated] of [["max_tokens", true], ["end_turn", false]] as const) {
    await withClientServer(async (client) => {
      resetMock([
        jsonResponse(200, { choices: [{ message: { content: "- point one\n- point two" }, finish_reason: finishReason }] }),
      ]);
      const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-ai" }, "k");
      const text = result.content?.[0]?.text ?? "";
      assert(
        `14e. truncation notice ${truncated ? "appended" : "absent"} when finish_reason is ${finishReason}`,
        text.includes("[Note: Summary truncated because output reached token limit]") === truncated,
        text
      );
    });
  }

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { choices: [{ message: { content: "" }, finish_reason: "max_tokens" }] })]);
    const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-ai" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "14f. empty content with finish_reason max_tokens errors as output token limit",
      result.isError === true && text.includes("output token limit"),
      `isError=${result.isError} text=${JSON.stringify(text)}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { choices: [{ message: { content: "   \n\t  " }, finish_reason: "max_tokens" }] })]);
    const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-ai" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "14g. whitespace-only content with finish_reason max_tokens errors as output token limit",
      result.isError === true && text.includes("output token limit"),
      `isError=${result.isError} text=${JSON.stringify(text)}`
    );
  });

  for (const [content, finishReason, expected] of [
    [[], "stop", "LLM Gateway returned no summary content"],
    [{ text: "unexpected" }, "max_tokens", "output token limit"],
  ] as const) {
    await withClientServer(async (client) => {
      resetMock([jsonResponse(200, { choices: [{ message: { content }, finish_reason: finishReason }] })]);
      const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-ai" }, "k");
      const text = result.content?.[0]?.text ?? "";
      assert(
        `14h. non-string summary with ${finishReason} returns the expected error without retry`,
        result.isError === true && text.includes(expected) && calls.length === 1,
        `calls=${calls.length} text=${text}`
      );
    });
  }

  for (const [header, wait] of [["1", "1 second "], ["12", "12 seconds "], ["bad", "~60 seconds "], ["", "~60 seconds "]]) {
    await withClientServer(async (client) => {
      resetMock([new Response("limited", { status: 429, headers: header ? { "Retry-After": header } : {} })]);
      const result = await callTool(client, "get_transcript", { transcript_id: "txn-poll" }, "k");
      assert("polling 429 wait " + wait, result.isError === true && calls.length === 1 &&
        !!result.content?.[0]?.text?.includes("Wait " + wait));
    });
  }

  for (const [options, model, maxTokens] of [
    [{}, "claude-haiku-5-5", 4000],
    [{ model: "" }, "claude-haiku-5-5", 4000],
    [{ model: "  " }, "claude-haiku-5-5", 4000],
    [{ model: " qwen3.5-4b-32k-fast " }, "qwen3.5-4b-32k-fast", 1000],
    [{ model: "a-model-added-later" }, "a-model-added-later", 1000],
    [{ model: "gemini-3.8-flash" }, "gemini-3.8-flash", 1000],
    [{ max_tokens: 8000 }, "claude-haiku-5-5", 8000],
    [{ model: "claude-haiku-5-5", max_tokens: 100 }, "claude-haiku-5-5", 100],
    [{ model: "claude-sonnet-4-6", max_tokens: 1 }, "claude-sonnet-4-6", 1],
  ] as const) {
    await withClientServer(async (client) => {
      resetMock([jsonResponse(200, { choices: [{ message: { content: "ok" } }] })]);
      const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-ai", ...options }, "k");
      const body = JSON.parse(calls[0]?.body ?? "{}");
      assert(
        `#68 summarize_transcript with ${JSON.stringify(options)} sends ${model} and ${maxTokens} tokens`,
        !result.isError && body.model === model && body.max_tokens === maxTokens && result.structuredContent?.model === model &&
          body.reasoning_effort === (model === "claude-haiku-5-5" ? "low" : undefined),
        `body=${calls[0]?.body} structured=${JSON.stringify(result.structuredContent)}`
      );
    });
  }

  for (const options of [{ max_tokens: 0 }, { max_tokens: 1.5 }, { max_tokens: 8001 }]) {
    await withClientServer(async (client) => {
      resetMock([]);
      let rejected = false;
      try {
        const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-ai", ...options }, "k");
        rejected = result.isError === true;
      } catch {
        rejected = true;
      }
      assert(
        `#68 summarize_transcript refuses ${JSON.stringify(options)} before calling the gateway`,
        rejected && calls.length === 0,
        `rejected=${rejected} calls=${calls.length}`
      );
    });
  }

  await withClientServer(async (client) => {
    const reason = "Your account does not have access to this LLM Gateway model";
    resetMock([jsonResponse(400, { code: 400, message: "invalid request body", metadata: { errors: [reason] } })]);
    const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-ai", model: "gpt-5.6-luna" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "#68 a model the account cannot use returns the gateway's reason without a retry",
      result.isError === true && text.includes(reason) && calls.length === 1,
      `calls=${calls.length} text=${text}`
    );
  });

  for (const [status, body] of [
    [400, JSON.stringify({ error: "unknown model MODEL_SENTINEL" })],
    [400, JSON.stringify({ message: "unknown model MODEL_SENTINEL" })],
    [400, "unknown model MODEL_SENTINEL"],
  ] as const) {
    await withClientServer(async (client) => {
      resetMock([new Response(body, { status })]);
      const lines: string[] = [];
      const originalLog = console.log;
      console.log = (line: string) => lines.push(line);
      let result: Awaited<ReturnType<typeof callTool>>;
      try {
        result = await callTool(client, "summarize_transcript", { transcript_id: "txn-ai", model: "MODEL_SENTINEL" }, "k");
      } finally {
        console.log = originalLog;
      }
      const logs = lines.join("\n");
      const text = result.content?.[0]?.text ?? "";
      assert(
        `summarize_transcript tells the caller, not the log, why the gateway refused the model: ${body}`,
        result.isError === true && calls.length === 1 && text.includes("unknown model MODEL_SENTINEL") &&
          logs.includes("llm_gateway_error") && !logs.includes("MODEL_SENTINEL"),
        `text=${text} logs=${logs}`
      );
    });
  }

  await withClientServer(async (client) => {
    resetMock([jsonResponse(404, { message: "Invalid endpoint or model" })]);
    const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-ai", model: "no-such-model" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "summarize_transcript 404 names both the transcript and the model as possible causes",
      result.isError === true && text.includes("txn-ai") && text.includes("no-such-model") && calls.length === 1,
      `calls=${calls.length} text=${text}`
    );
  });

  await withClientServer(async (client) => {
    const { tools } = await client.listTools();
    const model = tools.find((t) => t.name === "summarize_transcript")?.inputSchema.properties?.model as Record<string, unknown>;
    assert("summarize_transcript advertises model as an open string", model?.type === "string" && !("enum" in model), JSON.stringify(model));
  });

  await withClientServer(async (client) => {
    resetMock([]);
    const result = await callTool(
      client,
      "summarize_transcript",
      { transcript_id: "txn-ai", style: "custom" },
      "k"
    );
    const text = (result.content?.[0]?.text ?? "").toLowerCase();
    assert(
      "15. style=custom without custom_prompt errors before calling the gateway",
      result.isError === true && text.includes("custom_prompt") && calls.length === 0,
      `isError=${result.isError} text=${text} calls=${calls.length}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-p1", status: "queued" })]);
    await callTool(
      client,
      "submit_transcript",
      {
        audio_url: "https://example.com/x.mp3",
        prompt: "Cardiology consultation.",
        keyterms_prompt: ["AssemblyAI", "Universal-3"],
        language_code: "en_us",
        language_codes: ["en", "es"],
        language_detection: true,
        language_confidence_threshold: 0.6,
        temperature: 0.2,
        filter_profanity: true,
        speech_threshold: 0.5,
        content_safety: true,
        content_safety_confidence: 60,
        redact_pii: true,
        redact_pii_return_unredacted: true,
        multichannel: true,
        disfluencies: true,
        audio_start_from: 1000,
        audio_end_at: 9000,
        domain: "medical-v1",
        remove_audio_tags: "all",
        iab_categories: true,
        auto_highlights: true,
        webhook_url: "https://example.com/hook",
        webhook_auth_header_name: "X-Auth",
        webhook_auth_header_value: "secret",
      },
      "k"
    );
    const body = JSON.parse(calls[0]?.body ?? "{}");
    assert("16. prompt passes through", body.prompt === "Cardiology consultation.", JSON.stringify(body));
    assert(
      "16. keyterms_prompt passes through",
      JSON.stringify(body.keyterms_prompt) === JSON.stringify(["AssemblyAI", "Universal-3"]),
      JSON.stringify(body)
    );
    assert(
      "16. language params pass through",
      body.language_code === "en_us" &&
        JSON.stringify(body.language_codes) === JSON.stringify(["en", "es"]) &&
        body.language_detection === true &&
        body.language_confidence_threshold === 0.6,
      JSON.stringify(body)
    );
    assert(
      "16. guardrail scalars pass through",
      body.filter_profanity === true &&
        body.speech_threshold === 0.5 &&
        body.content_safety === true &&
        body.content_safety_confidence === 60 &&
        body.redact_pii_return_unredacted === true,
      JSON.stringify(body)
    );
    assert(
      "16. other STT params pass through",
      body.multichannel === true &&
        body.disfluencies === true &&
        body.audio_start_from === 1000 &&
        body.audio_end_at === 9000 &&
        body.domain === "medical-v1" &&
        body.remove_audio_tags === "all" &&
        body.iab_categories === true &&
        body.auto_highlights === true &&
        body.temperature === 0.2,
      JSON.stringify(body)
    );
    assert(
      "16. webhook params pass through",
      body.webhook_url === "https://example.com/hook" &&
        body.webhook_auth_header_name === "X-Auth" &&
        body.webhook_auth_header_value === "secret",
      JSON.stringify(body)
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-p2", status: "queued" })]);
    await callTool(client, "submit_transcript", { audio_url: "https://example.com/x.mp3" }, "k");
    const body = JSON.parse(calls[0]?.body ?? "{}");
    assert(
      "17. bare submit sends only audio_url + speech_models",
      JSON.stringify(Object.keys(body).sort()) === JSON.stringify(["audio_url", "speech_models"]),
      JSON.stringify(body)
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-p3", status: "queued" })]);
    await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://example.com/x.mp3", speech_models: ["universal-2"] },
      "k"
    );
    const body = JSON.parse(calls[0]?.body ?? "{}");
    assert(
      "18. explicit speech_models overrides the pin",
      JSON.stringify(body.speech_models) === JSON.stringify(["universal-2"]),
      JSON.stringify(body)
    );
  });

  await withClientServer(async (client) => {
    resetMock([]);
    const result = await callTool(
      client,
      "submit_transcript",
      {
        audio_url: "https://example.com/x.mp3",
        audio_start_from: 5000,
        audio_end_at: 1000,
      },
      "k"
    );
    const text = result.content?.[0]?.text ?? "";
    assert(
      "18b. inverted audio offsets error before calling AssemblyAI",
      result.isError === true &&
        text.includes("audio_start_from") &&
        text.includes("audio_end_at") &&
        calls.length === 0,
      `isError=${result.isError} text=${text} calls=${calls.length}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, { id: "txn-zero-start", status: "queued" }),
      jsonResponse(200, { id: "txn-start-only", status: "queued" }),
    ]);
    await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://example.com/x.mp3", audio_start_from: 0, audio_end_at: 1000 },
      "k"
    );
    await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://example.com/x.mp3", audio_start_from: 1000 },
      "k"
    );
    const zeroStartBody = JSON.parse(calls[0]?.body ?? "{}");
    const startOnlyBody = JSON.parse(calls[1]?.body ?? "{}");
    assert(
      "18c. valid and single-sided audio offsets still pass through",
      zeroStartBody.audio_start_from === 0 &&
        zeroStartBody.audio_end_at === 1000 &&
        startOnlyBody.audio_start_from === 1000 &&
        !("audio_end_at" in startOnlyBody),
      `zero=${JSON.stringify(zeroStartBody)} single=${JSON.stringify(startOnlyBody)}`
    );
  });

  await withClientServer(async (client) => {
    for (const [localization, valid] of [
      [["en_au"], true], [["en_uk"], true], [["en_ca"], false], [["en_au", "en_uk"], false],
    ] as const) {
      resetMock([jsonResponse(200, { id: "txn-locale", status: "queued" })]);
      const result = await callTool(client, "submit_transcript", {
        audio_url: "https://example.com/x.mp3", language_detection: true,
        language_detection_options: { localization },
      }, "k");
      const text = result.content?.[0]?.text ?? "";
      assert(`language detection localization: ${localization.join(",")}`, valid
        ? !result.isError && calls.length === 1 &&
          JSON.stringify(JSON.parse(calls[0]?.body ?? "{}").language_detection_options.localization) === JSON.stringify(localization)
        : result.isError === true && calls.length === 0 && text.includes("localization"), text);
    }
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-n1", status: "queued" })]);
    await callTool(
      client,
      "submit_transcript",
      {
        audio_url: "https://example.com/x.mp3",
        language_detection: true,
        language_detection_options: {
          expected_languages: ["en", "de"],
          fallback_language: "en",
          localization: ["en_uk"],
        },
        speaker_labels: true,
        speaker_options: { min_speakers_expected: 2, max_speakers_expected: 4 },
        redact_pii: true,
        redact_pii_audio: true,
        redact_pii_audio_options: { override_audio_redaction_method: "silence" },
        redact_static_entities: { INTERNAL_TOOL: ["Bearclaw"] },
        custom_spelling: [{ from: ["gothe"], to: "Goethe" }],
      },
      "k"
    );
    const body = JSON.parse(calls[0]?.body ?? "{}");
    assert(
      "19. language_detection_options passes through",
      JSON.stringify(body.language_detection_options) ===
        JSON.stringify({ expected_languages: ["en", "de"], fallback_language: "en", localization: ["en_uk"] }),
      JSON.stringify(body)
    );
    assert(
      "19. speaker_options passes through",
      JSON.stringify(body.speaker_options) === JSON.stringify({ min_speakers_expected: 2, max_speakers_expected: 4 }),
      JSON.stringify(body)
    );
    assert(
      "19. redact_pii_audio_options + static entities pass through",
      body.redact_pii_audio === true &&
        body.redact_pii_audio_options?.override_audio_redaction_method === "silence" &&
        JSON.stringify(body.redact_static_entities) === JSON.stringify({ INTERNAL_TOOL: ["Bearclaw"] }),
      JSON.stringify(body)
    );
    assert(
      "19. custom_spelling passes through",
      JSON.stringify(body.custom_spelling) === JSON.stringify([{ from: ["gothe"], to: "Goethe" }]),
      JSON.stringify(body)
    );
  });

  await withClientServer(async (client) => {
    resetMock([]);
    const result = await callTool(
      client,
      "submit_transcript",
      {
        audio_url: "https://example.com/x.mp3",
        speaker_labels: true,
        speaker_options: { min_speakers_expected: 5, max_speakers_expected: 2 },
      },
      "k"
    );
    const text = result.content?.[0]?.text ?? "";
    assert(
      "19b. impossible speaker bounds error before calling AssemblyAI",
      result.isError === true &&
        text.includes("min_speakers_expected") &&
        text.includes("max_speakers_expected") &&
        calls.length === 0,
      `isError=${result.isError} text=${text} calls=${calls.length}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, { id: "txn-speakers-equal", status: "queued" }),
      jsonResponse(200, { id: "txn-speakers-min", status: "queued" }),
      jsonResponse(200, { id: "txn-speakers-max", status: "queued" }),
    ]);
    await callTool(
      client,
      "submit_transcript",
      {
        audio_url: "https://example.com/x.mp3",
        speaker_labels: true,
        speaker_options: { min_speakers_expected: 2, max_speakers_expected: 2 },
      },
      "k"
    );
    await callTool(
      client,
      "submit_transcript",
      {
        audio_url: "https://example.com/x.mp3",
        speaker_labels: true,
        speaker_options: { min_speakers_expected: 5 },
      },
      "k"
    );
    await callTool(
      client,
      "submit_transcript",
      {
        audio_url: "https://example.com/x.mp3",
        speaker_labels: true,
        speaker_options: { max_speakers_expected: 4 },
      },
      "k"
    );
    const equal = JSON.parse(calls[0]?.body ?? "{}");
    const minOnly = JSON.parse(calls[1]?.body ?? "{}");
    const maxOnly = JSON.parse(calls[2]?.body ?? "{}");
    assert(
      "19c. equal and single-sided speaker bounds still pass through",
      JSON.stringify(equal.speaker_options) === JSON.stringify({ min_speakers_expected: 2, max_speakers_expected: 2 }) &&
        JSON.stringify(minOnly.speaker_options) === JSON.stringify({ min_speakers_expected: 5 }) &&
        JSON.stringify(maxOnly.speaker_options) === JSON.stringify({ max_speakers_expected: 4 }),
      `equal=${JSON.stringify(equal)} min=${JSON.stringify(minOnly)} max=${JSON.stringify(maxOnly)}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-su", status: "queued" })]);
    await callTool(
      client,
      "submit_transcript",
      {
        audio_url: "https://example.com/x.mp3",
        speaker_labels: true,
        speech_understanding: {
          request: {
            translation: { target_languages: ["es"], formal: true },
            summarization: { summary_type: "bullets" },
            action_items: {},
          },
        },
      },
      "k"
    );
    const body = JSON.parse(calls[0]?.body ?? "{}");
    assert(
      "20. speech_understanding.request nests correctly",
      JSON.stringify(body.speech_understanding?.request?.translation) ===
        JSON.stringify({ target_languages: ["es"], formal: true }) &&
        body.speech_understanding?.request?.summarization?.summary_type === "bullets" &&
        JSON.stringify(body.speech_understanding?.request?.action_items) === "{}",
      JSON.stringify(body)
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-empty-su", status: "queued" })]);
    const result = await callTool(client, "submit_transcript", {
      audio_url: "https://example.com/x.mp3",
      speech_understanding: { request: {} },
    }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "20a. empty inline Speech Understanding request fails before submission",
      result.isError === true && text.includes("speech_understanding.request") && calls.length === 0,
      `calls=${calls.length} text=${text}`
    );
  });

  // zod violations are rejected at the MCP protocol layer, so callTool throws instead of returning isError.
  await withClientServer(async (client) => {
    resetMock([]);
    let rejected = false;
    try {
      const result = await callTool(
        client,
        "submit_transcript",
        {
          audio_url: "https://example.com/x.mp3",
          speech_understanding: { translation: { target_languages: ["es"] } },
        },
        "k"
      );
      rejected = result.isError === true;
    } catch {
      rejected = true;
    }
    assert(
      "21. missing request wrapper rejected before calling AssemblyAI",
      rejected && calls.length === 0,
      `rejected=${rejected} calls=${calls.length}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-su1",
        status: "completed",
        text: "hello",
        audio_duration: 5,
        translated_texts: { es: "hola mundo", de: "hallo welt" },
        speech_understanding: {
          response: {
            translation: { status: "success" },
            speaker_identification: { status: "success", mapping: { A: "Michel Martin" } },
            custom_formatting: { status: "success", formatted_text: "Call me at (555)123-4567" },
          },
        },
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-su1" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "22. translation sections per language",
      text.includes("--- translation:es ---") && text.includes("hola mundo") && text.includes("--- translation:de ---"),
      text
    );
    assert(
      "22. speaker_identification section",
      text.includes("--- speaker_identification") && text.includes("A → Michel Martin"),
      text
    );
    assert(
      "22. custom_formatting section",
      text.includes("--- custom_formatting") && text.includes("(555)123-4567"),
      text
    );
    assert(
      "22. structuredContent carries translated_texts + speech_understanding",
      (result.structuredContent?.translated_texts as Record<string, string>)?.es === "hola mundo" &&
        result.structuredContent?.speech_understanding !== undefined,
      JSON.stringify(result.structuredContent)
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-su2",
        status: "completed",
        text: "hello",
        audio_duration: 40,
        speech_understanding: {
          response: {
            summarization: {
              status: "success",
              summary_type: "paragraph",
              block_summary: "High-level summary of the wildfire smoke situation.",
              summary: [{ start: 240, end: 37100, text: "Wildfire smoke discussion.", headline: "Wildfire Smoke" }],
            },
            action_items: {
              status: "success",
              items: [{ action_item: "Check air quality daily.", quote: "check the air quality", timestamp: 9520 }],
            },
          },
        },
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-su2" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "23. su_summary section with headline + timestamps",
      text.includes("--- su_summary") && text.includes("Wildfire Smoke") && text.includes("0:00–0:37"),
      text
    );
    assert(
      "23. su_block_summary section with executive overview",
      text.includes("--- su_block_summary ---") && text.includes("High-level summary of the wildfire smoke situation."),
      text
    );
    assert(
      "23. action_items section with quote + timestamp",
      text.includes("--- action_items ---") && text.includes("Check air quality daily.") && text.includes("0:09"),
      text
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-g1",
        status: "completed",
        text: "[PERSON_NAME] reported the fire.",
        audio_duration: 30,
        content_safety_labels: {
          summary: { disasters: 0.9 },
          severity_score_summary: { disasters: { low: 0.56, medium: 0.44, high: 0 } },
        },
        iab_categories_result: { summary: { "NewsAndPolitics>Weather": 0.99 } },
        auto_highlights_result: { results: [{ count: 1, rank: 0.12, text: "wildfire smoke" }, { count: 3, rank: 0.08, text: "air quality" }] },
        unredacted_text: "Jane Doe reported the fire.",
        metadata: { domain_used: null, warnings: [{ message: "'ur' is not supported in assemblyai-stt-3-7" }] },
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-g1" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "24. content_safety section with severity",
      text.includes("--- content_safety") && text.includes("disasters: 0.90") && text.includes("medium=0.44"),
      text
    );
    assert(
      "24. topics section",
      text.includes("--- topics") && text.includes("NewsAndPolitics>Weather: 0.99"),
      text
    );
    assert(
      "24. highlights section",
      text.includes("--- highlights") && text.includes('3× "air quality"'),
      text
    );
    assert(
      "24. highlights render most-relevant first",
      text.indexOf('1× "wildfire smoke"') >= 0 && text.indexOf('1× "wildfire smoke"') < text.indexOf('3× "air quality"'),
      text
    );
    assert(
      "24. unredacted_text section",
      text.includes("--- unredacted_text") && text.includes("Jane Doe reported the fire."),
      text
    );
    assert(
      "24. warnings section",
      text.includes("--- warnings") && text.includes("'ur' is not supported"),
      text
    );
    assert(
      "24. structuredContent gains guardrail fields",
      result.structuredContent?.content_safety_labels !== undefined &&
        result.structuredContent?.iab_categories_result !== undefined &&
        result.structuredContent?.auto_highlights_result !== undefined &&
        result.structuredContent?.unredacted_text === "Jane Doe reported the fire." &&
        result.structuredContent?.metadata !== undefined,
      JSON.stringify(result.structuredContent)
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-g2",
        status: "completed",
        text: "hi",
        audio_duration: 3,
        metadata: { domain_used: null, warnings: ["Universal-3 Pro fallback"] },
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-g2" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "24b. warnings section renders string array without undefined",
      text.includes("--- warnings") && text.includes("- Universal-3 Pro fallback") && !text.includes("undefined"),
      text
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, { id: "txn-ra", status: "completed", text: "hi", audio_duration: 3, redact_pii_audio: true }),
      jsonResponse(200, { status: "redacted_audio_ready", redacted_audio_url: "https://cdn.example/redacted.mp3" }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-ra" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "25. fetches /redacted-audio when flag present",
      calls.length === 2 && (calls[1]?.url ?? "").endsWith("/v2/transcript/txn-ra/redacted-audio"),
      calls.map((c) => c.url).join(", ")
    );
    assert(
      "25. redacted_audio section with URL + expiry note",
      text.includes("--- redacted_audio ---") &&
        text.includes("https://cdn.example/redacted.mp3") &&
        text.includes("24 hours"),
      text
    );
    assert(
      "25. structuredContent carries redacted_audio_url",
      result.structuredContent?.redacted_audio_url === "https://cdn.example/redacted.mp3",
      JSON.stringify(result.structuredContent)
    );
  });
  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, { id: "txn-rb", status: "completed", text: "hi", audio_duration: 3, redact_pii_audio: true }),
      jsonResponse(400, { error: "Redacted audio is not ready yet" }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-rb" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "25. not-ready redacted audio degrades gracefully (tool still succeeds)",
      result.isError !== true && text.includes("redacted audio not ready yet"),
      `isError=${result.isError} text=${text}`
    );
    assert(
      "25. structuredContent has no redacted_audio_url when fetch fails (400)",
      result.structuredContent?.redacted_audio_url === undefined,
      JSON.stringify(result.structuredContent)
    );
  });
  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, { id: "txn-rf", status: "completed", text: "hi", audio_duration: 3, redact_pii_audio: true }),
      // The documented body: https://www.assemblyai.com/docs/pre-recorded-audio/guides/common_errors_and_solutions
      jsonResponse(400, {
        error:
          "A redacted audio file for this transcript ID doesn't exist. " +
          "Try submitting the transcript again with`redact_pii_audio`set to`true`.",
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-rf" }, "k");
    const text = result.content?.[0]?.text ?? "";
    const sc = result.structuredContent;
    const nextStep = typeof sc?.next_step === "string" ? sc.next_step : "";
    assert(
      "25. a redacted audio file that doesn't exist is unavailable, not pending (#169)",
      result.isError !== true &&
        sc?.redacted_audio_pending === undefined &&
        sc?.redacted_audio_error === "HTTP 400" &&
        !text.includes("not ready yet") &&
        text.includes("no redacted audio file exists for this transcript"),
      `isError=${result.isError} text=${text} structuredContent=${JSON.stringify(sc)}`
    );
    assert(
      "25. the missing redacted audio next_step says to resubmit, not to poll (#169)",
      nextStep.includes("redact_pii_audio: true") && !/again shortly/.test(nextStep),
      JSON.stringify(sc)
    );
  });
  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, { id: "txn-rc", status: "completed", text: "hi", audio_duration: 3, redact_pii_audio: true }),
      jsonResponse(200, { status: "redacted_audio_processing" }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-rc" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "25. 200 without redacted_audio_url still degrades gracefully",
      result.isError !== true && text.includes("redacted audio not ready yet"),
      `isError=${result.isError} text=${text}`
    );
    assert(
      "25. structuredContent has no redacted_audio_url when 200 without URL",
      result.structuredContent?.redacted_audio_url === undefined,
      JSON.stringify(result.structuredContent)
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        request_id: "req-1",
        translated_texts: { es: "hola" },
        speech_understanding: {
          response: {
            translation: { status: "success" },
            action_items: {
              status: "success",
              items: [{ action_item: "Send the report.", quote: "send the report", timestamp: 4000 }],
            },
          },
        },
      }),
    ]);
    const result = await callTool(
      client,
      "understand_transcript",
      {
        transcript_id: "txn-u1",
        speech_understanding: { request: { translation: { target_languages: ["es"] }, action_items: {} } },
      },
      "k"
    );
    assert(
      "26. posts to LLM Gateway /v1/understanding",
      (calls[0]?.url ?? "").includes("llm-gateway") && (calls[0]?.url ?? "").endsWith("/v1/understanding"),
      calls[0]?.url
    );
    const body = JSON.parse(calls[0]?.body ?? "{}");
    assert(
      "26. sends transcript_id + speech_understanding.request",
      body.transcript_id === "txn-u1" &&
        JSON.stringify(body.speech_understanding?.request?.translation) ===
          JSON.stringify({ target_languages: ["es"] }),
      JSON.stringify(body)
    );
    const text = result.content?.[0]?.text ?? "";
    assert(
      "26. gateway request ID reaches text and structured clients",
      text.includes("request_id=req-1") && result.structuredContent?.request_id === "req-1",
      text
    );
    assert(
      "26. renders translation + action_items sections",
      text.includes("--- translation:es ---") && text.includes("hola") && text.includes("Send the report."),
      text
    );
    assert(
      "26. structuredContent carries the raw response",
      (result.structuredContent?.translated_texts as Record<string, string>)?.es === "hola",
      JSON.stringify(result.structuredContent)
    );
  });

  await withClientServer(async (client) => {
    const translated = { speaker: "A", text: "hello", start: 0, end: 1200, translated_texts: { es: "hola" } };
    for (const [label, utterances, hasTranslation] of [
      ["null entry", [null], false],
      ["non-array", { unexpected: true }, false],
      ["mixed entries", [null, translated], true],
    ] as const) {
      resetMock([jsonResponse(200, { request_id: "req-null-utt", utterances })]);
      const res = await callTool(
        client,
        "understand_transcript",
        { transcript_id: "txn-null-utt", speech_understanding: { request: { translation: { target_languages: ["es"] } } } },
        "k"
      );
      const text = res.content?.[0]?.text ?? "";
      assert(
        `understand_transcript preserves request ID and valid translations with ${label}`,
        !res.isError && calls.length === 1 && text.includes("req-null-utt") &&
          res.structuredContent?.request_id === "req-null-utt" && text.includes("es: hola") === hasTranslation,
        text
      );
    }
  });

  await withClientServer(async (client) => {
    resetMock([]);
    const result = await callTool(
      client,
      "understand_transcript",
      { transcript_id: "txn-u1", speech_understanding: { request: {} } },
      "k"
    );
    const text = result.content?.[0]?.text ?? "";
    assert(
      "26a. empty speech_understanding.request errors before the billable gateway call",
      result.isError === true && text.includes("speech_understanding.request") && calls.length === 0,
      `isError=${result.isError} text=${text} calls=${calls.length}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(404, { error: "transcript not found" })]);
    const result = await callTool(
      client,
      "understand_transcript",
      { transcript_id: "missing", speech_understanding: { request: { action_items: {} } } },
      "k"
    );
    const text = (result.content?.[0]?.text ?? "").toLowerCase();
    assert(
      "27. 404 → not found / deleted message",
      result.isError === true && text.includes("not found or deleted"),
      `isError=${result.isError} text=${text}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(401, { error: "Invalid API key" })]);
    const result = await callTool(
      client,
      "understand_transcript",
      { transcript_id: "txn-u1", speech_understanding: { request: { action_items: {} } } },
      "bad-key"
    );
    const text = result.content?.[0]?.text ?? "";
    assert(
      "27b. 401 → friendly bad-key error",
      result.isError === true && text.includes("AssemblyAI rejected the API key"),
      `isError=${result.isError} text=${text}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(429, { error: "rate limit exceeded" })]);
    const result = await callTool(
      client,
      "understand_transcript",
      { transcript_id: "txn-u1", speech_understanding: { request: { action_items: {} } } },
      "k"
    );
    const text = (result.content?.[0]?.text ?? "").toLowerCase();
    assert(
      "28. 429 → rate limit message with retry hint",
      result.isError === true && text.includes("rate limit") && text.includes("retry"),
      `isError=${result.isError} text=${text}`
    );
    const tools = await client.listTools();
    const summarize = tools.tools.find((t) => t.name === "summarize_transcript");
    assert(
      "28. summarize_transcript description mentions understand_transcript",
      (summarize?.description ?? "").includes("understand_transcript"),
      summarize?.description
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-del", status: "completed" })]);
    const result = await callTool(client, "delete_transcript", { transcript_id: "txn-del" }, "k");
    assert(
      "29. DELETE to /v2/transcript/{id}",
      calls[0]?.method === "DELETE" && (calls[0]?.url ?? "").endsWith("/v2/transcript/txn-del"),
      `${calls[0]?.method} ${calls[0]?.url}`
    );
    assert(
      "29. returns deleted confirmation",
      result.isError !== true && result.structuredContent?.deleted === true &&
        result.structuredContent?.transcript_id === "txn-del",
      JSON.stringify(result.structuredContent)
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(404, { error: "not found" })]);
    const result = await callTool(client, "delete_transcript", { transcript_id: "gone" }, "k");
    const text = (result.content?.[0]?.text ?? "").toLowerCase();
    assert(
      "30. 404 → already deleted or not found message",
      result.isError === true && text.includes("already deleted or not found"),
      `isError=${result.isError} text=${text}`
    );
  });

  // Sanitized live response reported in #62, with the transcript ID replaced.
  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-purged",
        is_deleted: true,
        status: "completed",
        audio_url: "http://deleted_by_user",
        text: "Deleted by user.",
        words: null,
        utterances: null,
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-purged" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "30b. get_transcript reports deleted status without the placeholder",
      text.includes("status=deleted") && !text.includes("Deleted by user."),
      text
    );
    assert(
      "30b. structuredContent has status=deleted and deleted=true",
      result.structuredContent?.status === "deleted" && result.structuredContent?.deleted === true,
      JSON.stringify(result.structuredContent)
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "said", status: "completed", text: "Deleted by user.", words: null, utterances: null })]);
    const result = await callTool(client, "get_transcript", { transcript_id: "said" }, "k");
    assert("spoken deletion phrase stays intact", result.structuredContent?.status === "completed" &&
      result.structuredContent.text === "Deleted by user.", JSON.stringify(result.structuredContent));
  });

  // 31. renderSpeechUnderstanding: mapping-only custom_formatting, failed-feature marker, empty action_items note
  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-su3",
        status: "completed",
        text: "hello",
        audio_duration: 10,
        speech_understanding: {
          response: {
            custom_formatting: { status: "success", mapping: { "555 123 4567": "(555) 123-4567" } },
          },
        },
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-su3" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "31a. mapping-only custom_formatting renders original → formatted lines",
      text.includes("--- custom_formatting") && text.includes("555 123 4567 → (555) 123-4567"),
      text
    );
  });
  await withClientServer(async (client) => {
    const id = "55517222-f677-48a6-9287-39c0aafd9ac1";
    resetMock([
      jsonResponse(200, {
        id,
        status: "completed",
        text: "Hello world.",
        utterances: [{ speaker: null, text: "Hello world.", start: 0, end: 1500, translated_texts: { es: "Hola mundo." } }],
        speech_understanding: {
          response: {
            custom_formatting: {
              status: "success",
              formatted_utterances: [{ speaker: undefined, start: 0, end: 1500, text: "Hello, world." }],
              mapping: { "one dollar": "$1" },
            },
          },
        },
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: id }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "31c. #163 custom_formatting renders formatted_utterances without formatted_text and omits missing speakers",
      !result.isError &&
        text.includes("--- custom_formatting (transcript with requested formats applied) ---\n0:00–0:01: Hello, world.\none dollar → $1") &&
        text.includes("--- utterances (per-speaker segments; start/end are milliseconds from audio start) ---\n0:00–0:01: Hello world.") &&
        text.includes("0:00–0:01 es: Hola mundo.") &&
        !text.includes("[undefined]") &&
        !text.includes("[null]"),
      text
    );
  });
  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-su4",
        status: "completed",
        text: "hello",
        audio_duration: 10,
        speech_understanding: { response: { speaker_identification: { status: "error" } } },
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-su4" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "31b. failed feature renders a visible (feature: status) marker",
      text.includes("(speaker_identification: error)"),
      text
    );
  });
  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-su5",
        status: "completed",
        text: "hello",
        audio_duration: 10,
        speech_understanding: { response: { action_items: { status: "success", items: [] } } },
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-su5" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "31c. empty action_items.items renders header + (none found)",
      text.includes("--- action_items ---") && text.includes("(none found)"),
      text
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-su-ai",
        status: "completed",
        text: "meeting transcript",
        audio_duration: 60,
        speech_understanding: {
          response: {
            action_items: {
              status: "success",
              items: [
                {
                  action_item: "Full item",
                  quote: "We need this done",
                  timestamp: 12000,
                },
                {
                  action_item: "Quote only",
                  quote: "Just do it",
                },
                {
                  action_item: "Timestamp only",
                  timestamp: 30000,
                },
                {
                  action_item: "Bare item",
                },
              ],
            },
          },
        },
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-su-ai" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "31d. action items render quote and timestamp safely without undefined or NaN",
      text.includes("- Full item (quote: \"We need this done\" @ 0:12)") &&
        text.includes("- Quote only (quote: \"Just do it\")") &&
        text.includes("- Timestamp only (@ 0:30)") &&
        text.includes("- Bare item") &&
        !text.includes("undefined") &&
        !text.includes("NaN"),
      text
    );
  });

  await withClientServer(async (client) => {
    resetMock([]);
    const result = await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://example.com/x.mp3", redact_pii_policies: ["person_name"] },
      "k"
    );
    const text = (result.content?.[0]?.text ?? "").toLowerCase();
    assert(
      "32. redact_pii_policies without redact_pii rejected before calling AssemblyAI",
      result.isError === true && text.includes("redact_pii: true") && calls.length === 0,
      `isError=${result.isError} text=${text} calls=${calls.length}`
    );
  });

  await withClientServer(async (client) => {
    for (const option of [
      { redact_pii_audio: true },
      { redact_pii_audio_quality: "wav" },
      { redact_pii_audio_options: { return_redacted_no_speech_audio: true } },
      { redact_pii_return_unredacted: true },
      { redact_static_entities: { INTERNAL: ["secret"] } },
      { redact_pii_sub: "hash" },
    ]) {
      resetMock([]);
      const res = await callTool(
        client,
        "submit_transcript",
        { audio_url: "https://example.com/x.mp3", ...option },
        "k"
      );
      const text = (res.content?.[0]?.text ?? "").toLowerCase();
      assert(
        `32b. ${Object.keys(option)[0]} without redact_pii rejected before calling AssemblyAI`,
        res.isError === true && text.includes("redact_pii: true") && calls.length === 0,
        `isError=${res.isError} text=${text} calls=${calls.length}`
      );
    }
    resetMock([jsonResponse(200, { id: "txn-pii", status: "queued" })]);
    const ok = await callTool(
      client,
      "submit_transcript",
      {
        audio_url: "https://example.com/x.mp3",
        redact_pii: true,
        redact_pii_audio: true,
        redact_static_entities: { INTERNAL: ["secret"] },
      },
      "k"
    );
    const sent = JSON.parse(calls[0]?.body ?? "{}") as Record<string, unknown>;
    assert(
      "32b. redact_pii_* options still pass through with redact_pii: true",
      ok.isError !== true &&
        sent.redact_pii === true &&
        sent.redact_pii_audio === true &&
        (sent.redact_static_entities as Record<string, string[]>)?.INTERNAL?.[0] === "secret",
      calls[0]?.body ?? "no call"
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(500, { error: "server error" })]);
    const result = await callTool(
      client,
      "understand_transcript",
      { transcript_id: "txn-u1", speech_understanding: { request: { action_items: {} } } },
      "k"
    );
    assert(
      "33. billable /v1/understanding is not retried on 5xx (exactly 1 call)",
      calls.length === 1 && result.isError === true,
      `calls=${calls.length} isError=${result.isError}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-pf", status: "queued" })]);
    await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://example.com/x.mp3", punctuate: false, format_text: false },
      "k"
    );
    const body = JSON.parse(calls[0]?.body ?? "{}");
    assert(
      "34. punctuate:false and format_text:false pass through explicitly",
      body.punctuate === false && body.format_text === false,
      JSON.stringify(body)
    );
  });

  await withClientServer(async (client) => {
    resetMock([]);
    let rejected = false;
    try {
      const result = await callTool(
        client,
        "submit_transcript",
        { audio_url: "https://example.com/x.mp3", speech_models: [] },
        "k"
      );
      rejected = result.isError === true;
    } catch {
      rejected = true;
    }
    assert(
      "35. speech_models: [] rejected before calling AssemblyAI",
      rejected && calls.length === 0,
      `rejected=${rejected} calls=${calls.length}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(500, { error: "server error" })]);
    const result = await callTool(client, "delete_transcript", { transcript_id: "txn-del2" }, "k");
    assert(
      "36. delete_transcript's DELETE is not retried on 5xx (exactly 1 call)",
      calls.length === 1 && result.isError === true,
      `calls=${calls.length} isError=${result.isError}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, { id: "txn-rd", status: "completed", text: "hi", audio_duration: 3, redact_pii_audio: true }),
      jsonResponse(502, { error: "bad gateway" }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-rd" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "37. redacted audio 5xx renders an unavailable note (not pending) and the tool still succeeds",
      result.isError !== true &&
        text.includes("redacted audio unavailable (HTTP 502)") &&
        result.structuredContent?.redacted_audio_error === "HTTP 502" &&
        result.structuredContent?.redacted_audio_pending === undefined,
      `isError=${result.isError} text=${text} structuredContent=${JSON.stringify(result.structuredContent)}`
    );
  });

  for (const missing of [
    { errors: ["A redacted audio file for this transcript ID does not exist."] },
    { error: "A redacted audio file for this transcript ID doesn't exist.", pending: false },
  ]) {
    await withClientServer(async (client) => {
      resetMock([
        jsonResponse(200, { id: "txn-rd", status: "completed", text: "hi", audio_duration: 3, redact_pii_audio: true }),
        jsonResponse(400, missing),
      ]);
      const result = await callTool(client, "get_transcript", { transcript_id: "txn-rd" }, "k");
      assert(
        `37. missing redacted audio reported in ${Object.keys(missing)[0]} is not pending (#407)`,
        result.isError !== true &&
          result.structuredContent?.redacted_audio_error === "HTTP 400" &&
          result.structuredContent?.redacted_audio_pending === undefined,
        JSON.stringify(result.structuredContent)
      );
    });
  }

  for (const pending of [
    { error: { message: "The output file does not exist" }, message: "Redacted audio is still processing" },
    { error: { message: "The output file does not exist", reason: "Redacted audio is still processing" } },
    { error: { message: "Redacted audio is still processing" }, detail: { message: "The output file does not exist" } },
    { message: "Redacted audio is still processing", detail: { message: "The output file does not exist" } },
    { message: "Redacted audio is still being processed.", detail: { message: "The output file does not exist" } },
  ]) {
    await withClientServer(async (client) => {
      resetMock([
        jsonResponse(200, { id: "txn-rd", status: "completed", text: "hi", audio_duration: 3, redact_pii_audio: true }),
        jsonResponse(400, pending),
      ]);
      const result = await callTool(client, "get_transcript", { transcript_id: "txn-rd" }, "k");
      assert(
        `37. redacted audio still processing in ${Object.keys(pending)[0]} stays pending (#407)`,
        result.structuredContent?.redacted_audio_pending === true &&
          result.structuredContent?.redacted_audio_error === undefined,
        JSON.stringify(result.structuredContent)
      );
    });
  }

  await withClientServer(async (client) => {
    resetMock([]);
    let rejected = false;
    try {
      const result = await callTool(
        client,
        "submit_transcript",
        {
          audio_url: "https://example.com/x.mp3",
          speech_understanding: {
            request: { action_items: {} },
            translation: { target_languages: ["es"] },
          },
        },
        "k"
      );
      rejected = result.isError === true;
    } catch {
      rejected = true;
    }
    assert(
      "38. misplaced feature key outside the request wrapper rejected (strict envelope)",
      rejected && calls.length === 0,
      `rejected=${rejected} calls=${calls.length}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-tu",
        status: "completed",
        text: "hello",
        audio_duration: 5,
        utterances: [
          { speaker: "A", text: "hello", start: 0, end: 1200, translated_texts: { es: "hola" } },
          { speaker: "B", text: "hi", start: 1500, end: 2600 },
        ],
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-tu" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "39. translated_utterances section renders per-utterance translation",
      text.includes("--- translated_utterances") && text.includes("[A] 0:00–0:01 es: hola"),
      text
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-nulls",
        status: "completed",
        text: "hello",
        audio_duration: 2,
        content_safety_labels: null,
        translated_texts: null,
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-nulls" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "40. explicit API nulls are dropped from structuredContent",
      result.structuredContent?.content_safety_labels === undefined &&
        result.structuredContent?.translated_texts === undefined,
      JSON.stringify(result.structuredContent)
    );
    assert(
      "40. no sections rendered for null fields",
      !text.includes("--- content_safety") && !text.includes("--- translation:"),
      text
    );
  });

  // Sanitized string response from the live reproduction in #161.
  // #161. JSON-stringified translated_texts must be parsed rather than character-split.
  await withClientServer(async (client) => {
    const id = "55517222-f677-48a6-9287-39c0aafd9ac1";
    resetMock([
      jsonResponse(200, {
        // Sanitized response shape from the live reproduction in #161.
        request_id: "req-161",
        translated_texts: JSON.stringify({ es: "Hola mundo", fr: "Bonjour le monde" }),
        utterances: [
          { speaker: "A", text: "Hello", start: 0, end: 1000, translated_texts: JSON.stringify({ es: "Hola" }) },
        ],
        speech_understanding: { response: { translation: { status: "success" } } },
      }),
    ]);
    const und = await callTool(
      client,
      "understand_transcript",
      { transcript_id: id, speech_understanding: { request: { translation: { target_languages: ["es"] } } } },
      "k"
    );
    const undText = und.content?.[0]?.text ?? "";
    const scTranslated = und.structuredContent?.translated_texts as Record<string, string> | undefined;
    const scUtterances = und.structuredContent?.utterances as Array<{ translated_texts?: Record<string, string> }> | undefined;
    assert(
      "40b. #161 understand_transcript parses JSON-stringified translated_texts in text and structuredContent",
      !und.isError &&
        undText.includes("--- translation:es ---\nHola mundo") &&
        undText.includes("--- translation:fr ---\nBonjour le monde") &&
        undText.includes("[A] 0:00–0:01 es: Hola") &&
        !undText.includes("--- translation:0 ---") &&
        scTranslated?.es === "Hola mundo" &&
        scTranslated?.fr === "Bonjour le monde" &&
        scUtterances?.[0]?.translated_texts?.es === "Hola",
      undText.slice(0, 400)
    );

    resetMock([
      jsonResponse(200, {
        id,
        status: "completed",
        text: "Hello",
        translated_texts: "{}",
        utterances: [{ speaker: "A", text: "Hello", start: 0, end: 1000, translated_texts: "not-json" }],
      }),
    ]);
    const gt = await callTool(client, "get_transcript", { transcript_id: id }, "k");
    const gtText = gt.content?.[0]?.text ?? "";
    assert(
      "40b. #161 empty or invalid stringified translated_texts emits no character sections",
      !gt.isError &&
        !gtText.includes("--- translation:") &&
        !gtText.includes("--- translated_utterances") &&
        gt.structuredContent?.translated_texts === undefined,
      gtText.slice(0, 400)
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-cs-null",
        status: "completed",
        text: "hi",
        audio_duration: 3,
        content_safety_labels: { summary: { disasters: null } },
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-cs-null" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "41. content_safety renders without throwing when a confidence value is non-numeric",
      result.isError !== true && text.includes("disasters: null"),
      text
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-sent-null",
        status: "completed",
        text: "hi",
        audio_duration: 3,
        sentiment_analysis_results: [
          {
            text: "great job",
            start: 0,
            end: null as unknown as number,
            sentiment: "POSITIVE",
            confidence: null,
          },
        ],
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-sent-null" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "41b. sentiment renders without throwing when confidence or timestamps are null",
      result.isError !== true && text.includes("--- sentiment") && text.includes("[POSITIVE] 0:00–0:00: great job"),
      text
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(429, { error: "rate limit exceeded" })]);
    const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-ai" }, "k");
    const text = (result.content?.[0]?.text ?? "").toLowerCase();
    assert(
      "42. summarize_transcript 429 → rate limit message with retry hint",
      result.isError === true && text.includes("rate limit") && text.includes("retry"),
      `isError=${result.isError} text=${text}`
    );
  });

  await withClientServer(async (client) => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const t of tools) {
      const a = t.annotations ?? {};
      assert(
        `43. ${t.name} has a title and explicit boolean behavior hints`,
        Boolean(t.title) && [a.readOnlyHint, a.destructiveHint, a.openWorldHint].every((hint) => typeof hint === "boolean"),
        JSON.stringify({ title: t.title, annotations: t.annotations })
      );
    }
    assert(
      "43. delete_transcript is marked destructive",
      byName.delete_transcript?.annotations?.destructiveHint === true,
      JSON.stringify(byName.delete_transcript?.annotations)
    );
    assert(
      "43. get_transcript is read-only and explicitly non-destructive",
      byName.get_transcript?.annotations?.readOnlyHint === true && byName.get_transcript?.annotations?.destructiveHint === false,
      JSON.stringify(byName.get_transcript?.annotations)
    );
    // Billable LLM Gateway calls must not claim read-only, or clients run them without asking (issue #100).
    for (const name of ["summarize_transcript", "understand_transcript"]) {
      assert(
        `43. ${name} is not marked read-only, and not destructive`,
        byName[name]?.annotations?.readOnlyHint === false && byName[name]?.annotations?.destructiveHint === false,
        JSON.stringify(byName[name]?.annotations)
      );
    }
  });

  {
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (line: string) => lines.push(line);
    try {
      logError(
        { event: "scrub_check" },
        new Error(
          "HTTP 400: could not download https://bucket.example.com/call.mp3?sig=abc and " +
            `token ${"FAKETOKEN" + "x".repeat(24)} was rejected`
        )
      );
    } finally {
      console.log = originalLog;
    }
    const out = lines.join("\n");
    assert(
      "44. logError removes URLs and long tokens, keeps the HTTP status",
      !out.includes("bucket.example.com") && !out.includes("FAKETOKENxxxx") && out.includes("HTTP 400") && out.includes("[url]"),
      out
    );
  }

  delete process.env.UPLOAD_TOKEN_SECRET;
  await withClientServer(async (client) => {
    const { tools } = await client.listTools();
    assert(
      "45. create_upload_url is not offered without UPLOAD_TOKEN_SECRET",
      !tools.some((t) => t.name === "create_upload_url"),
      tools.map((t) => t.name).join(", ")
    );
    const submit = JSON.stringify(tools.find((t) => t.name === "submit_transcript"));
    assert(
      "45. submit_transcript (description and parameters) doesn't mention uploads when they aren't offered",
      !submit.includes("create_upload_url") && !submit.includes("/upload/"),
      submit
    );
  });

  process.env.UPLOAD_TOKEN_SECRET = "test-secret-" + "s".repeat(32);
  let uploadToken = "";
  await withClientServer(async (client) => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "create_upload_url");
    assert(
      "46. create_upload_url is offered, titled, not read-only and not destructive",
      Boolean(tool?.title) && tool?.annotations?.readOnlyHint === false && tool?.annotations?.destructiveHint === false,
      JSON.stringify(tool)
    );
    assert(
      "46. submit_transcript points local files at create_upload_url",
      tools.find((t) => t.name === "submit_transcript")?.description?.includes("create_upload_url") === true
    );
    resetMock([]);
    const res = await callTool(client, "create_upload_url", {}, "test-key");
    const url = String(res.structuredContent?.upload_link ?? "");
    const headers = (res.structuredContent?.headers ?? {}) as Record<string, string>;
    uploadToken = /^Bearer ([\w-]+)$/.exec(headers.Authorization ?? "")?.[1] ?? "";
    const text = res.content?.[0]?.text ?? "";
    assert(
      "46. link is /upload with no token, comes with a curl command, calls no API",
      !res.isError && url === "https://mcp.assemblyai.com/upload" && text.includes("curl") && calls.length === 0,
      JSON.stringify(res)
    );
    assert(
      "46. headers carry the token and content type for clients that don't run curl",
      uploadToken.length > 0 && headers["Content-Type"] === "application/octet-stream",
      JSON.stringify(headers)
    );
    const urls = JSON.stringify(res).match(/https?:\/\/[^\s"'\\]+/g) ?? [];
    assert(
      "46. no URL in the output contains the token (request logs record URLs)",
      uploadToken.length > 0 && urls.length > 0 && urls.every((u) => !u.includes(uploadToken) && !/\/upload\/./.test(u)),
      urls.join(" ")
    );
    assert("46. the output does not contain the API key", !JSON.stringify(res).includes("test-key"), JSON.stringify(res));
    assert(
      "46. both commands send the token in the Authorization header",
      String(res.structuredContent?.command).includes(`-H 'Authorization: Bearer ${uploadToken}'`) &&
        String(res.structuredContent?.windows_command).includes(`-H "Authorization: Bearer ${uploadToken}"`),
      JSON.stringify(res.structuredContent)
    );
    assert(
      "46. the link is upload_link, not upload_url (that name is the printed AssemblyAI URL)",
      !("upload_url" in (res.structuredContent ?? {})),
      JSON.stringify(res.structuredContent)
    );
    assert(
      "46. the curl command single-quotes the link",
      String(res.structuredContent?.command ?? "").endsWith(`'${url}'`),
      String(res.structuredContent?.command)
    );
    const command = String(res.structuredContent?.command ?? "");
    const nextStep = String(res.structuredContent?.next_step ?? "");
    assert(
      "46. the curl command single-quotes the file path (#209)",
      command.includes("--data-binary @'/path/to/file' "),
      command
    );
    for (const [where, guidance] of [["text", text], ["next_step", nextStep]] as const) {
      assert(
        `46. ${where} says how to fill in a path with quotes or $ (#209)`,
        guidance.includes("write each ' in the path as '\\''") && guidance.includes("not ~ or a variable such as $HOME") &&
          guidance.includes("In PowerShell, always put single quotes") && guidance.includes("double each single quote") &&
          guidance.includes("use PowerShell if the path has a %"),
        guidance
      );
    }
    if (process.platform !== "win32") {
      const dir = mkdtempSync(join(tmpdir(), "upload-quoting-"));
      const names = [
        "plain.mp3", "two words.mp3", "call $5M review.mp3", "memo $(touch PWNED).mp3", "tick `touch PWNED`.mp3",
        "Sam's call.mp3", "'; touch PWNED; '.mp3", 'say "hi".mp3', "back\\slash.mp3", "bang!.mp3", "\u2018curly\u2019.mp3",
      ];
      for (const shell of ["sh", "bash"]) {
        for (const name of names) {
          const path = `${dir}/${name}`;
          const filled = command.replace("/path/to/file", () => path.replaceAll("'", "'\\''"));
          rmSync(`${dir}/PWNED`, { force: true });
          const run = spawnSync(
            shell,
            ["-c", `curl() { for a; do case "$a" in @*) printf %s "\${a#@}";; esac; done; }\n${filled}`],
            { cwd: dir, encoding: "utf8" }
          );
          assert(
            `46. ${shell}: the command reads exactly the file named ${JSON.stringify(name)} and runs nothing else (#209)`,
            run.status === 0 && run.stdout === path && !existsSync(`${dir}/PWNED`),
            JSON.stringify({ status: run.status, stdout: run.stdout, stderr: run.stderr })
          );
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
    assert(
      "46. the curl command works on curl < 7.76 (no --fail-with-body)",
      !String(res.structuredContent?.command ?? "").includes("--fail-with-body"),
      String(res.structuredContent?.command)
    );
    assert(
      "46. windows_command uses curl.exe, double quotes, and windows path",
      String(res.structuredContent?.windows_command ?? "").startsWith("curl.exe") &&
        String(res.structuredContent?.windows_command ?? "").endsWith(`"${url}"`) &&
        String(res.structuredContent?.windows_command ?? "").includes(`--data-binary "@C:\\path\\to\\file"`),
      String(res.structuredContent?.windows_command)
    );
  });

  {
    const { createUploadToken, readUploadToken, UPLOAD_TTL_MS } = await import("./upload-token");
    const now = Date.now();
    const { token } = createUploadToken("key-123", now);
    const tampered = token.slice(0, -2) + (token.endsWith("A") ? "BB" : "AA");
    assert("47. a fresh token yields the key", readUploadToken(token, now) === "key-123");
    assert("47. an expired token is refused", readUploadToken(token, now + UPLOAD_TTL_MS + 1) === undefined);
    assert("47. a tampered token is refused", readUploadToken(tampered, now) === undefined);
    assert("47. garbage is refused", readUploadToken("not-a-token", now) === undefined);
    process.env.UPLOAD_TOKEN_SECRET = "another-secret-" + "z".repeat(32);
    assert("47. a token from another secret is refused", readUploadToken(token, now) === undefined);
    process.env.UPLOAD_TOKEN_SECRET = "test-secret-" + "s".repeat(32);
  }

  {
    const route = await import("../app/upload/[[...token]]/route");
    const POST = (req: Request, token: string) => {
      req.headers.set("Authorization", `Bearer ${token}`);
      return route.POST(req, { params: Promise.resolve({}) });
    };
    const body = new Uint8Array([1, 2, 3, 4]);

    resetMock([jsonResponse(200, { upload_url: "https://cdn.assemblyai.com/upload/abc" })]);
    const ok = await POST(new Request("https://mcp.assemblyai.com/upload", { method: "POST", body }), uploadToken);
    const okBody = (await ok.json()) as { upload_url?: string };
    assert(
      "48. upload forwards to /v2/upload with the raw key and returns upload_url",
      ok.status === 200 &&
        okBody.upload_url === "https://cdn.assemblyai.com/upload/abc" &&
        calls.length === 1 &&
        calls[0]?.url.endsWith("/v2/upload") === true &&
        calls[0]?.method === "POST" &&
        calls[0]?.headers.authorization === "test-key" &&
        calls[0]?.headers["content-type"] === "application/octet-stream" &&
        Array.from(calls[0]?.bytes ?? []).join() === "1,2,3,4",
      JSON.stringify({ status: ok.status, okBody, calls })
    );

    resetMock([]);
    const bad = await POST(new Request("https://mcp.assemblyai.com/upload", { method: "POST", body }), "bogus");
    const badError = await bad.text();
    assert(
      "48. a bad token answers 401 without calling AssemblyAI and blames the token, not the link",
      bad.status === 401 && calls.length === 0 && badError.includes("token is invalid or has expired") && badError.includes("create_upload_url"),
      `${bad.status} ${badError}`
    );

    for (const [label, authorization] of [
      ["no Authorization header", undefined],
      ["a token without the Bearer scheme", uploadToken],
      ["another scheme", `Basic ${uploadToken}`],
      ["two tokens", `Bearer ${uploadToken} ${uploadToken}`],
    ] as const) {
      resetMock([]);
      const res = await route.POST(
        new Request(`https://mcp.assemblyai.com/upload?token=${uploadToken}`, {
          method: "POST",
          body,
          headers: authorization ? { Authorization: authorization } : {},
        }),
        { params: Promise.resolve({}) }
      );
      const error = await res.text();
      assert(
        `48. ${label} answers 401, ignores a token in the query and says where it goes`,
        res.status === 401 && calls.length === 0 && error.includes("Authorization: Bearer") && !error.includes(uploadToken),
        `${res.status} ${error}`
      );
    }

    resetMock([jsonResponse(200, { upload_url: "https://cdn.assemblyai.com/upload/abc" })]);
    const lowercase = await route.PUT(
      new Request("https://mcp.assemblyai.com/upload", {
        method: "PUT",
        body,
        headers: { Authorization: `bearer ${uploadToken}` },
      }),
      { params: Promise.resolve({}) }
    );
    assert("48. PUT and a lowercase bearer scheme also upload", lowercase.status === 200 && calls.length === 1, String(lowercase.status));

    for (const segments of [[uploadToken], [uploadToken, "file.mp3"]]) {
      for (const withHeader of [false, true]) {
        resetMock([]);
        const pathLogs: string[] = [];
        const pathLog = console.log;
        console.log = (line) => pathLogs.push(String(line));
        let gone: Response;
        try {
          gone = await route.POST(
            new Request(`https://mcp.assemblyai.com/upload/${segments.join("/")}`, {
              method: "POST",
              body,
              headers: withHeader ? { Authorization: `Bearer ${uploadToken}` } : {},
            }),
            { params: Promise.resolve({ token: segments }) }
          );
        } finally {
          console.log = pathLog;
        }
        const goneBody = await gone.text();
        assert(
          `48. a valid token in the path (${segments.length} segment, header: ${withHeader}) answers 410 without calling AssemblyAI`,
          gone.status === 410 && calls.length === 0 && goneBody.includes("create_upload_url") &&
            !goneBody.includes(uploadToken) && !pathLogs.join("").includes(uploadToken),
          `${gone.status} ${goneBody} ${pathLogs.join("")}`
        );
      }
    }

    resetMock([]);
    const empty = await POST(new Request("https://mcp.assemblyai.com/upload", { method: "POST" }), uploadToken);
    const emptyError = ((await empty.clone().json().catch(() => ({}))) as { error?: string }).error ?? "";
    assert("48. an empty body answers 400 without calling AssemblyAI", empty.status === 400 && calls.length === 0, String(empty.status));
    assert("48. the empty-body error gives the Windows command too", emptyError.includes('curl.exe --data-binary "@C:\\path\\to\\file"'), emptyError);
    assert("48. the empty-body error single-quotes the file path (#209)", emptyError.includes("curl --data-binary @'/path/to/file'"), emptyError);
    assert("48. the empty-body error gives PowerShell a single-quoted path (#209)", emptyError.includes("curl.exe --data-binary '@C:\\path\\to\\file'"), emptyError);

    resetMock([jsonResponse(401, { error: "Invalid API key" })]);
    const rejected = await POST(new Request("https://mcp.assemblyai.com/upload", { method: "POST", body }), uploadToken);
    assert("48. AssemblyAI's 401 passes through as 401", rejected.status === 401, String(rejected.status));

    resetMock([jsonResponse(422, { errors: ["unsupported codec"] })]);
    const uploadLogs: string[] = [];
    const uploadLog = console.log;
    console.log = (line) => uploadLogs.push(String(line));
    let invalid: Response;
    try {
      invalid = await POST(new Request("https://mcp.assemblyai.com/upload", { method: "POST", body }), uploadToken);
    } finally {
      console.log = uploadLog;
    }
    const invalidError = ((await invalid.json()) as { error?: string }).error;
    assert(
      "48. an upload validation error reaches the caller but not the log (#407)",
      invalid.status === 422 && calls.length === 1 &&
        invalidError === 'HTTP 422: API error ({"errors":["unsupported codec"]})' &&
        uploadLogs.length === 1 && !uploadLogs[0]?.includes("unsupported codec") && !uploadLogs[0]?.includes(uploadToken),
      `${invalid.status} ${invalidError} ${uploadLogs.join("")}`
    );

    resetMock([jsonResponse(503, { error: "unavailable" })]);
    const down = await POST(new Request("https://mcp.assemblyai.com/upload", { method: "POST", body }), uploadToken);
    assert("48. AssemblyAI's 5xx answers 502", down.status === 502, String(down.status));

    const { MAX_UPLOAD_BYTES } = await import("./upload-token");
    resetMock([]);
    const declared = await POST(
      new Request("https://mcp.assemblyai.com/upload", {
        method: "POST",
        body,
        headers: { "Content-Length": String(MAX_UPLOAD_BYTES + 1) },
      }),
      uploadToken
    );
    assert("48. a Content-Length over the limit answers 413 without calling AssemblyAI", declared.status === 413 && calls.length === 0, String(declared.status));

    resetMock([]);
    const chunk = new Uint8Array(1_000_000);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 20) return controller.close();
        sent++;
        controller.enqueue(chunk);
      },
    });
    const streamed = await POST(
      new Request("https://mcp.assemblyai.com/upload", { method: "POST", body: stream, duplex: "half" } as RequestInit),
      uploadToken
    );
    assert(
      "48. a body without Content-Length that passes the limit answers 413 and stops reading",
      streamed.status === 413 && calls.length === 0 && sent < 20,
      JSON.stringify({ status: streamed.status, sent })
    );

    resetMock([
      () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    ]);
    const hung = await POST(new Request("https://mcp.assemblyai.com/upload", { method: "POST", body }), uploadToken);
    assert("48. an upstream timeout answers 502", hung.status === 502, String(hung.status));

    resetMock([]);
    const abortedStream = new ReadableStream<Uint8Array>({
      pull() {
        throw new DOMException("The user aborted a request.", "AbortError");
      },
    });
    const aborted = await POST(
      new Request("https://mcp.assemblyai.com/upload", { method: "POST", body: abortedStream, duplex: "half" } as RequestInit),
      uploadToken
    );
    assert("48. an aborted client stream answers 400", aborted.status === 400, String(aborted.status));

    delete process.env.UPLOAD_TOKEN_SECRET;
    resetMock([]);
    const off = await POST(new Request("https://mcp.assemblyai.com/upload", { method: "POST", body }), uploadToken);
    const offBody = await off.text();
    assert(
      "48. uploads turned off: 404, no mention of create_upload_url, nothing forwarded",
      off.status === 404 && !offBody.includes("create_upload_url") && calls.length === 0,
      `${off.status} ${offBody}`
    );
  }
  delete process.env.UPLOAD_TOKEN_SECRET;

  {
    const record = {
      id: "txn-w",
      status: "completed",
      text: "hello there.",
      utterances: [
        {
          speaker: "A",
          text: "hello there.",
          start: 0,
          end: 900,
          words: [
            { text: "hello", start: 0, end: 400, confidence: 0.9, speaker: "A" },
            { text: "there.", start: 450, end: 900, confidence: 0.9, speaker: "A" },
          ],
        },
      ],
    };
    await withClientServer(async (client) => {
      resetMock([jsonResponse(200, record), jsonResponse(200, record)]);
      const plain = await callTool(client, "get_transcript", { transcript_id: "txn-w" }, "k");
      const speakers = (plain.structuredContent as { speakers?: Array<Record<string, unknown>> }).speakers ?? [];
      const plainText = plain.content?.[0]?.text ?? "";
      assert(
        "49. by default, utterances keep text and timing but no words",
        speakers.length === 1 && speakers[0]?.text === "hello there." && !("words" in (speakers[0] ?? {})) && !plainText.includes("--- words"),
        JSON.stringify(plain.structuredContent)
      );
      const full = await callTool(client, "get_transcript", { transcript_id: "txn-w", include_words: true }, "k");
      const fullSpeakers = (full.structuredContent as { speakers?: Array<{ words?: unknown[] }> }).speakers ?? [];
      const fullText = full.content?.[0]?.text ?? "";
      assert(
        "49. include_words returns the words and renders a words section",
        fullSpeakers[0]?.words?.length === 2 && fullText.includes("--- words") && fullText.includes("[A] 450–900: there."),
        fullText
      );
    });
  }

  {
    const record = {
      id: "txn-nw",
      status: "completed",
      text: "hello there.",
      utterances: null,
      words: [
        { text: "hello", start: 0, end: 400, confidence: 0.9, speaker: null },
        { text: "there.", start: 450, end: 900, confidence: 0.9, speaker: null },
      ],
    };
    await withClientServer(async (client) => {
      resetMock([jsonResponse(200, record), jsonResponse(200, record)]);
      const plain = await callTool(client, "get_transcript", { transcript_id: "txn-nw" }, "k");
      assert(
        "50. without include_words, top-level words stay out",
        !("words" in (plain.structuredContent ?? {})) && !(plain.content?.[0]?.text ?? "").includes("--- words"),
        JSON.stringify(plain.structuredContent)
      );
      const full = await callTool(client, "get_transcript", { transcript_id: "txn-nw", include_words: true }, "k");
      const words = (full.structuredContent as { words?: unknown[] }).words ?? [];
      const fullText = full.content?.[0]?.text ?? "";
      assert(
        "50. include_words returns top-level words when speaker_labels is off",
        words.length === 2 && fullText.includes("--- words") && fullText.includes("450–900: there.") && !fullText.includes("[null]"),
        fullText
      );
    });
  }

  {
    const { publicOrigin } = await import("./origin");
    assert(
      "51. a multi-proxy x-forwarded-host uses the first host",
      publicOrigin("mcp.assemblyai.com, edge.internal", "edge.internal") === "https://mcp.assemblyai.com"
    );
    assert("51. falls back to host, then the production host", publicOrigin(undefined, "localhost:3000") === "http://localhost:3000" && publicOrigin(null, null) === "https://mcp.assemblyai.com");
    // localhost.example.com is not local: it gets https, and only when allowed.
    process.env.PUBLIC_HOSTS = "localhost.example.com";
    assert("51. localhost.example.com gets https", publicOrigin("localhost.example.com", null) === "https://localhost.example.com");
    delete process.env.PUBLIC_HOSTS;
    assert(
      "51. a host with shell or URL syntax falls back to production",
      publicOrigin("example.com$(printf injected >&2)", null) === "https://mcp.assemblyai.com" &&
        publicOrigin("evil.com/x?", null) === "https://mcp.assemblyai.com" &&
        publicOrigin(null, "a'b.com") === "https://mcp.assemblyai.com"
    );
    assert("51. local IPv6 and ports still work", publicOrigin(null, "[::1]:3000") === "http://[::1]:3000" && publicOrigin("127.0.0.1:3001", null) === "http://127.0.0.1:3001");
  }

  // 51b. A header can only pick among trusted hosts, and the result always parses (issue #74).
  {
    const { publicOrigin } = await import("./origin");
    const saved = { ...process.env };
    for (const k of ["PUBLIC_HOSTS", "VERCEL_URL", "VERCEL_BRANCH_URL", "VERCEL_PROJECT_PRODUCTION_URL"]) delete process.env[k];
    const prod = "https://mcp.assemblyai.com";
    assert(
      "51b. an unknown x-forwarded-host falls back to production",
      publicOrigin("evil.example", "mcp.assemblyai.com") === prod && publicOrigin("evil.example, mcp.assemblyai.com", null) === prod
    );
    for (const bad of ["example.com:99999", "[:::]", "999.999.999.999", "mcp.assemblyai.com:70000", "[zz::1]"]) {
      const origin = publicOrigin(bad, null);
      let parses = true;
      try {
        new URL(origin);
      } catch {
        parses = false;
      }
      assert(`51b. ${JSON.stringify(bad)} falls back to production and parses`, origin === prod && parses, origin);
    }
    process.env.VERCEL_URL = "assemblyai-mcp-abc123-assemblyai.vercel.app";
    process.env.VERCEL_BRANCH_URL = "assemblyai-mcp-git-fix-assemblyai.vercel.app";
    assert(
      "51b. the deployment's own Vercel hostnames are allowed",
      publicOrigin("assemblyai-mcp-abc123-assemblyai.vercel.app", null) === "https://assemblyai-mcp-abc123-assemblyai.vercel.app" &&
        publicOrigin(null, "Assemblyai-Mcp-Git-Fix-Assemblyai.vercel.app") === "https://assemblyai-mcp-git-fix-assemblyai.vercel.app"
    );
    assert("51b. another vercel.app host is not", publicOrigin("attacker.vercel.app", null) === prod);
    process.env.PUBLIC_HOSTS = " mcp.example.org , https://other.example.net/ ";
    assert(
      "51b. PUBLIC_HOSTS adds self-hosted domains (scheme, path and spaces ignored)",
      publicOrigin("mcp.example.org", null) === "https://mcp.example.org" &&
        publicOrigin("other.example.net:8443", null) === "https://other.example.net:8443"
    );
    for (const local of ["localhost:9999", "127.1:8080", "[::1]:7777"]) {
      assert("51b. public host ignores forwarded loopback " + local, publicOrigin(local, "mcp.assemblyai.com") === prod);
      assert("51b. configured public host stays HTTPS", publicOrigin(local, "mcp.example.org:8443") === "https://mcp.example.org:8443");
    }
    assert("51b. local reverse proxy keeps its external port", publicOrigin("localhost:8080", "app:3000") === "http://localhost:8080");
    assert("51b. IPv4 shorthand for loopback is normalized", publicOrigin("127.1:3000", null) === "http://127.0.0.1:3000");
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }

  await withClientServer(async (client) => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "submit_transcript");
    const schema = tool?.inputSchema as {
      required?: string[];
      properties?: Record<string, { type?: string; properties?: Record<string, unknown>; required?: string[] }>;
    };
    const file = schema?.properties?.file;
    assert(
      "52. submit_transcript lists file in _meta openai/fileParams",
      JSON.stringify(tool?._meta?.["openai/fileParams"]) === JSON.stringify(["file"]),
      JSON.stringify(tool?._meta)
    );
    assert(
      "52. file declares all four properties and requires only download_url and file_id",
      file?.type === "object" &&
        JSON.stringify(Object.keys(file.properties ?? {}).sort()) ===
          JSON.stringify(["download_url", "file_id", "file_name", "mime_type"]) &&
        JSON.stringify([...(file.required ?? [])].sort()) === JSON.stringify(["download_url", "file_id"]),
      JSON.stringify(file)
    );
    assert(
      "52. neither audio_url nor file is required by the schema",
      !(schema?.required ?? []).includes("audio_url") && !(schema?.required ?? []).includes("file"),
      JSON.stringify(schema?.required)
    );

    const download = "https://files.oaiusercontent.com/file-abc?sig=xyz";
    resetMock([jsonResponse(200, { id: "txn-file", status: "queued" })]);
    const ok = await callTool(
      client,
      "submit_transcript",
      { file: { download_url: download, file_id: "file-abc", mime_type: "audio/mpeg", file_name: "call.mp3" } },
      "k"
    );
    const sent = JSON.parse(calls[0]?.body ?? "{}");
    assert(
      "52. a ChatGPT file is submitted with its download_url as audio_url, and no file field",
      ok.isError !== true && ok.structuredContent?.transcript_id === "txn-file" && sent.audio_url === download && !("file" in sent),
      JSON.stringify({ ok, sent })
    );

    resetMock([jsonResponse(200, { id: "txn-file2", status: "queued" })]);
    const emptyUrl = await callTool(
      client,
      "submit_transcript",
      { audio_url: "", file: { download_url: download, file_id: "file-abc" } },
      "k"
    );
    assert(
      "52. an empty audio_url next to a file uses the file",
      emptyUrl.isError !== true && JSON.parse(calls[0]?.body ?? "{}").audio_url === download,
      JSON.stringify({ emptyUrl, calls })
    );

    resetMock([]);
    const both = await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://example.com/x.mp3", file: { download_url: download, file_id: "file-abc" } },
      "k"
    );
    assert("52. audio_url and file together are refused without calling AssemblyAI", both.isError === true && calls.length === 0);

    resetMock([]);
    const neither = await callTool(client, "submit_transcript", {}, "k");
    assert(
      "52. no source at all is refused without calling AssemblyAI",
      neither.isError === true && calls.length === 0 && (neither.content?.[0]?.text ?? "").includes("audio_url"),
      JSON.stringify(neither)
    );

    resetMock([]);
    const badFile = await callTool(
      client,
      "submit_transcript",
      { file: { download_url: "file:///etc/passwd", file_id: "file-abc" } },
      "k"
    );
    assert("52. a file whose download_url is not http(s) is refused", badFile.isError === true && calls.length === 0);

    for (const [label, emptyFile] of [["null", null], ["{}", {}], ['{download_url: ""}', { download_url: "", file_id: "" }]] as const) {
      resetMock([jsonResponse(200, { id: "txn-empty", status: "queued" })]);
      const res = await callTool(client, "submit_transcript", { audio_url: "https://example.com/a.mp3", file: emptyFile }, "k");
      const sentBody = JSON.parse(calls[0]?.body ?? "{}");
      assert(
        `52. file: ${label} next to a public audio_url is ignored`,
        res.isError !== true && sentBody.audio_url === "https://example.com/a.mp3" && !("file" in sentBody),
        JSON.stringify(res)
      );
    }

    for (const [label, echo] of [["its file name", "call.mp3"], ["its download_url", download]] as const) {
      resetMock([jsonResponse(200, { id: "txn-echo", status: "queued" })]);
      const res = await callTool(
        client,
        "submit_transcript",
        { audio_url: echo, file: { download_url: download, file_id: "file-abc", file_name: "call.mp3" } },
        "k"
      );
      assert(
        `52. audio_url set to ${label} next to a file uses the file`,
        res.isError !== true && JSON.parse(calls[0]?.body ?? "{}").audio_url === download,
        JSON.stringify(res)
      );
    }

    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (line: string) => lines.push(line);
    try {
      resetMock([]);
      await callTool(client, "submit_transcript", {}, "k");
      await callTool(
        client,
        "submit_transcript",
        { audio_url: "https://example.com/x.mp3", file: { download_url: download, file_id: "file-abc" } },
        "k"
      );
      await callTool(client, "submit_transcript", { file: { download_url: "file:///etc/passwd", file_id: "f" } }, "k");
      await callTool(client, "submit_transcript", { file: null }, "k");
      await callTool(
        client,
        "submit_transcript",
        { file: { download_url: "file:///x", file_id: "f", _empty: "https://leak.example.com/secret?sig=1" } },
        "k"
      );
      await callTool(client, "submit_transcript", { file: { download_url: "", file_id: "f", _empty: "LEAK-2" } }, "k");
    } finally {
      console.log = originalLog;
    }
    const events = lines
      .map((l) => { try { return JSON.parse(l); } catch { return {}; } })
      .filter((e) => e.event === "bad_audio_url")
      .map((e) => `${e.sent}/${e.file_param}/${e.reason}`);
    assert(
      "52. bad_audio_url logs sent, file_param and reason (incl. an empty file from ChatGPT)",
      JSON.stringify(events) ===
        JSON.stringify([
          "none/absent/none",
          "both/set/conflict",
          "file/set/bad_url",
          "none/null/none",
          "file/set/bad_url",
          "none/no_download_url/none",
        ]),
      JSON.stringify(events)
    );
    assert(
      "52. a caller-supplied _empty value never reaches the logs",
      !lines.join("\n").includes("leak.example.com") && !lines.join("\n").includes("LEAK-2"),
      lines.filter((l) => l.includes("LEAK") || l.includes("leak")).join("\n")
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(500, { error: "server error" })]);
    const result = await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://example.com/x.mp3" },
      "k"
    );
    assert(
      "53. billable POST /v2/transcript is not retried on 5xx (exactly 1 call)",
      calls.length === 1 && result.isError === true,
      `calls=${calls.length} isError=${result.isError}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(500, { error: "server error" })]);
    const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-sum" }, "k");
    assert(
      "54. billable POST /v1/chat/completions is not retried on 5xx (exactly 1 call)",
      calls.length === 1 && result.isError === true,
      `calls=${calls.length} isError=${result.isError}`
    );
  });

  process.env.UPLOAD_TOKEN_SECRET = "test-secret-" + "s".repeat(32);
  await withClientServer(async (client) => {
    const link = "https://mcp.assemblyai.com/upload/tok-SECRET-abc123";
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (line: string) => lines.push(line);
    let res;
    try {
      resetMock([]);
      res = await callTool(client, "submit_transcript", { audio_url: link }, "k");
    } finally {
      console.log = originalLog;
    }
    const text = res.content?.[0]?.text ?? "";
    assert(
      "55. the /upload/<token> link is refused without calling AssemblyAI",
      res.isError === true && calls.length === 0 && text.includes("upload_url") && text.includes("curl"),
      JSON.stringify(res)
    );
    assert("55. the refusal does not echo the token", !text.includes("tok-SECRET-abc123"), text);
    assert(
      "55. the refusal is logged as reason upload_link, without the link",
      lines.some((l) => l.includes('"reason":"upload_link"')) && !lines.join("\n").includes("tok-SECRET"),
      lines.join("\n")
    );
    for (const [label, other] of [
      ["another host's /upload/ path", "https://example.com/upload/abc.mp3"],
      ["another host's bare /upload path", "https://example.com/upload"],
      ["another path on our host that starts with upload", "https://mcp.assemblyai.com/uploads/abc.mp3"],
      ["the AssemblyAI CDN upload_url", "https://cdn.assemblyai.com/upload/abc-123"],
      ["an encoded path on another host", "https://example.com/upload%2Fabc.mp3"],
    ]) {
      resetMock([jsonResponse(200, { id: "txn-ok", status: "queued" })]);
      const ok = await callTool(client, "submit_transcript", { audio_url: other }, "k");
      assert(`55. ${label} is still accepted`, ok.isError !== true && calls.length === 1, JSON.stringify(ok));
    }
    for (const [label, variant] of [
      ["tokenless", "https://mcp.assemblyai.com/upload"],
      ["tokenless trailing-slash", "https://mcp.assemblyai.com/upload/"],
      ["deeper-path", "https://mcp.assemblyai.com/upload/tok-SECRET-abc123/file.mp3"],
      ["encoded deeper-path", "https://mcp.assemblyai.com/upload%2Ftok-SECRET-abc123%2Ffile.mp3"],
      ["token-in-query", "https://mcp.assemblyai.com/upload?token=tok-SECRET-abc123"],
      ["trailing-dot host", "https://mcp.assemblyai.com./upload/tok-SECRET-abc123"],
      ["several-trailing-dots host", "https://mcp.assemblyai.com.../upload/tok-SECRET-abc123"],
      ["doubled leading slash", "https://mcp.assemblyai.com//upload/tok-SECRET-abc123"],
      ["empty path segment", "https://mcp.assemblyai.com/upload//tok-SECRET-abc123"],
      ["uppercase path", "https://mcp.assemblyai.com/UPLOAD/tok-SECRET-abc123"],
      ["explicit port", "https://mcp.assemblyai.com:8080/upload/tok-SECRET-abc123"],
      // Percent-encoded paths: new URL keeps them encoded, the router decodes them (issue #79).
      ["encoded slash", "https://mcp.assemblyai.com/upload%2Ftok-SECRET-abc123"],
      ["encoded letter", "https://mcp.assemblyai.com/uploa%64/tok-SECRET-abc123"],
      ["every slash encoded", "https://mcp.assemblyai.com/%2Fupload%2Ftok-SECRET-abc123"],
      ["double-encoded letter", "https://mcp.assemblyai.com/%2575pload/tok-SECRET-abc123"],
      ["encoded backslash", "https://mcp.assemblyai.com/upload%5Ctok-SECRET-abc123"],
      ["encoded dot segment", "https://mcp.assemblyai.com/x/%2e%2e/upload/tok-SECRET-abc123"],
      ["undecodable path", "https://mcp.assemblyai.com/upload/tok-SECRET-abc123%"],
      // Look-alike slashes (issue #107).
      ["fullwidth solidus", "https://mcp.assemblyai.com/upload\uFF0Ftok-SECRET-abc123"],
      ["encoded fullwidth solidus", "https://mcp.assemblyai.com/upload%EF%BC%8Ftok-SECRET-abc123"],
      ["fullwidth reverse solidus", "https://mcp.assemblyai.com/upload\uFF3Ctok-SECRET-abc123"],
      ["division slash", "https://mcp.assemblyai.com/upload\u2215tok-SECRET-abc123"],
      ["fraction slash", "https://mcp.assemblyai.com/upload\u2044tok-SECRET-abc123"],
      ["fullwidth letters", "https://mcp.assemblyai.com/\uFF55\uFF50\uFF4C\uFF4F\uFF41\uFF44/tok-SECRET-abc123"],
      // Normalizing creates a new escape after a decode round (PR #121 review).
      ["fullwidth percent escape", "https://mcp.assemblyai.com/upload\uFF052Ftok-SECRET-abc123"],
      ["fullwidth letters on an undecodable path", "https://mcp.assemblyai.com/\uFF55\uFF50\uFF4C\uFF4F\uFF41\uFF44\uFF0Ftok-SECRET-abc123%"],
      ["deeply stacked encoding", "https://mcp.assemblyai.com/upload%2525252525252Ftok-SECRET-abc123"],
    ]) {
      resetMock([]);
      const res = await callTool(client, "submit_transcript", { audio_url: variant }, "k");
      const variantText = res.content?.[0]?.text ?? "";
      assert(
        `55. the ${label} variant of the upload link is refused`,
        res.isError === true && calls.length === 0 && !variantText.includes("tok-SECRET"),
        `isError=${res.isError} calls=${calls.length} text=${variantText}`
      );
    }
    resetMock([]);
    const viaFileTokenless = await callTool(
      client,
      "submit_transcript",
      { file: { download_url: "https://mcp.assemblyai.com/upload", file_id: "x" } },
      "k"
    );
    assert(
      "55. the tokenless upload link passed via file.download_url is refused",
      viaFileTokenless.isError === true && calls.length === 0,
      `isError=${viaFileTokenless.isError} calls=${calls.length}`
    );
    resetMock([]);
    const viaFile = await callTool(
      client,
      "submit_transcript",
      { file: { download_url: "https://mcp.assemblyai.com/upload/tok-SECRET-abc123", file_id: "x" } },
      "k"
    );
    assert(
      "55. the upload link passed via file.download_url is refused",
      viaFile.isError === true && calls.length === 0 && !(viaFile.content?.[0]?.text ?? "").includes("tok-SECRET"),
      `isError=${viaFile.isError} calls=${calls.length}`
    );
    resetMock([]);
    const viaFileLookalike = await callTool(
      client,
      "submit_transcript",
      { file: { download_url: "https://mcp.assemblyai.com/upload\uFF0Ftok-SECRET-abc123", file_id: "x" } },
      "k"
    );
    assert(
      "55. a fullwidth-slash upload link passed via file.download_url is refused",
      viaFileLookalike.isError === true &&
        calls.length === 0 &&
        !(viaFileLookalike.content?.[0]?.text ?? "").includes("tok-SECRET"),
      `isError=${viaFileLookalike.isError} calls=${calls.length}`
    );
    // Trimming trailing dots must stay linear on a long run that does not end the hostname (issue #203).
    resetMock([jsonResponse(200, { id: "txn-dots", status: "queued" })]);
    const dotsStart = Date.now();
    const manyDots = await callTool(
      client,
      "submit_transcript",
      { audio_url: `https://${".".repeat(160_000)}a/x.mp3` },
      "k"
    );
    const dotsMs = Date.now() - dotsStart;
    assert(
      "55. a hostname holding 160,000 dots is checked in under a second",
      manyDots.isError !== true && calls.length === 1 && dotsMs < 1000,
      `isError=${manyDots.isError} calls=${calls.length} elapsedMs=${dotsMs}`
    );

    // Issue #215: webhook_url gets the same upload-link guard as audio_url.
    const webhookLines: string[] = [];
    console.log = (line: string) => webhookLines.push(line);
    let viaWebhook;
    try {
      resetMock([]);
      viaWebhook = await callTool(
        client,
        "submit_transcript",
        { audio_url: "https://assembly.ai/wildfires.mp3", webhook_url: link },
        "k"
      );
    } finally {
      console.log = originalLog;
    }
    const webhookText = viaWebhook.content?.[0]?.text ?? "";
    assert(
      "55b. the upload link in webhook_url is refused without calling AssemblyAI",
      viaWebhook.isError === true && calls.length === 0 && webhookText.includes("webhook_url"),
      JSON.stringify(viaWebhook)
    );
    assert("55b. the webhook_url refusal does not echo the token", !webhookText.includes("tok-SECRET"), webhookText);
    assert(
      "55b. the webhook_url refusal is logged as reason upload_link, without the link",
      webhookLines.some((l) => l.includes('"event":"bad_webhook_url"') && l.includes('"reason":"upload_link"')) &&
        !webhookLines.join("\n").includes("tok-SECRET"),
      webhookLines.join("\n")
    );
    for (const [label, variant] of [
      ["tokenless", "https://mcp.assemblyai.com/upload"],
      ["trailing-dot host", "https://mcp.assemblyai.com./upload/tok-SECRET-abc123"],
      ["encoded slash", "https://mcp.assemblyai.com/upload%2Ftok-SECRET-abc123"],
      ["fullwidth solidus", "https://mcp.assemblyai.com/upload\uFF0Ftok-SECRET-abc123"],
    ]) {
      resetMock([]);
      const res = await callTool(
        client,
        "submit_transcript",
        { audio_url: "https://assembly.ai/wildfires.mp3", webhook_url: variant },
        "k"
      );
      assert(
        `55b. the ${label} variant of the upload link in webhook_url is refused`,
        res.isError === true && calls.length === 0 && !(res.content?.[0]?.text ?? "").includes("tok-SECRET"),
        `isError=${res.isError} calls=${calls.length}`
      );
    }
    resetMock([]);
    const notHttp = await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://assembly.ai/wildfires.mp3", webhook_url: "ftp://example.com/hook" },
      "k"
    );
    assert(
      "55b. a webhook_url that is not http(s) is refused without calling AssemblyAI",
      notHttp.isError === true && calls.length === 0 && (notHttp.content?.[0]?.text ?? "").includes("webhook_url"),
      JSON.stringify(notHttp)
    );
    resetMock([jsonResponse(200, { id: "txn-hook", status: "queued" })]);
    const otherHostHook = await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://assembly.ai/wildfires.mp3", webhook_url: "https://example.com/upload/hook" },
      "k"
    );
    assert(
      "55b. another host's /upload/ webhook_url is still sent",
      otherHostHook.isError !== true &&
        calls.length === 1 &&
        JSON.parse(calls[0]?.body ?? "{}").webhook_url === "https://example.com/upload/hook",
      JSON.stringify(otherHostHook)
    );
  });

  await withClientServer(async (client) => {
    resetMock([]);
    const res = await callTool(client, "create_upload_url", {}, "k");
    const text = res.content?.[0]?.text ?? "";
    assert(
      "56. create_upload_url explains a blocked network: allow the host, public URL, or a local client",
      text.includes("Could not resolve host") && text.includes("mcp.assemblyai.com") &&
        text.includes("public URL") && text.includes("Claude Code") && text.includes("do not retry"),
      text
    );
  });

  {
    let reached = 0;
    const inner = async () => { reached++; return new Response("ok"); };
    const checked = withJsonBodyCheck(inner);
    const post = (body: string, type = "application/json") =>
      new Request("http://localhost/mcp", { method: "POST", headers: { "content-type": type }, body });
    const bad = await checked(post("not json"));
    const badBody = await bad.json();
    assert(
      "57. a non-JSON body gets 400 with JSON-RPC error -32700",
      bad.status === 400 && badBody?.error?.code === -32700 && badBody?.id === null && reached === 0,
      JSON.stringify(badBody)
    );
    const good = await checked(post('{"jsonrpc":"2.0","id":1,"method":"ping"}'));
    assert("57. a JSON body is passed on, still readable", good.status === 200 && reached === 1);
    await checked(post("not json", "text/plain"));
    await checked(new Request("http://localhost/mcp", { method: "GET" }));
    assert("57. other content types and GET are passed on unchanged", reached === 3);

    const big = "x".repeat(MAX_BODY_BYTES + 1);
    const declared = await checked(post(big));
    assert(
      "57. a body over the limit gets 413 before it reaches the handler",
      declared.status === 413 && (await declared.json())?.error?.code === -32000 && reached === 3
    );
    // A body that sends one byte and then goes quiet: no close, no abort, nothing to catch.
    // Without a deadline on the read this holds the function for the whole platform limit.
    let sourceCancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      cancel() { sourceCancelled = true; },
      start(controller) { controller.enqueue(new TextEncoder().encode("{")); },
      pull() { return new Promise<void>(() => {}); },
    });
    const beforeStall = Date.now();
    const pendingResponse = withJsonBodyCheck(inner, 250)(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stalled,
        duplex: "half",
      } as RequestInit)
    );
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => reject(new Error("Stalled request did not return within 5 seconds")), 5_000);
    });
    const stalledRes = await Promise.race([pendingResponse, deadline]).finally(() => clearTimeout(watchdog));
    const stalledBody = await stalledRes.json();
    assert(
      "57. a stalled body gets 408 within the body-read budget, without reaching the handler",
      sourceCancelled && stalledRes.status === 408 &&
        stalledBody?.error?.code === -32000 &&
        stalledBody?.id === null &&
        reached === 3 &&
        Date.now() - beforeStall < 5_000,
      `${stalledRes.status} after ${Date.now() - beforeStall} ms: ${JSON.stringify(stalledBody)}`
    );
    let pulled = 0;
    const chunk = new Uint8Array(1024 * 1024).fill(120);
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        if (pulled > 50) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const chunked = await checked(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: endless,
        duplex: "half",
      } as RequestInit)
    );
    assert(
      "57. a chunked body with no Content-Length stops being read once it passes the limit",
      chunked.status === 413 && pulled <= 8 && reached === 3,
      `status=${chunked.status} pulled=${pulled}`
    );
    const atLimit = await checked(post(JSON.stringify({ pad: "y".repeat(MAX_BODY_BYTES - 20) })));
    assert("57. a JSON body just under the limit is passed on", atLimit.status === 200 && reached === 4);

    const start = Date.now();
    const pathological = await checked(post("[".repeat(100_000) + "]".repeat(100_000)));
    const elapsedMs = Date.now() - start;
    const pathologicalBody = await pathological.json();
    assert(
      "57. a body nested ~100,000 levels deep (#126) is refused quickly, not passed to the handler",
      pathological.status === 400 && pathologicalBody?.error?.code === -32700 && reached === 4 && elapsedMs < 1000,
      `status=${pathological.status} reached=${reached} elapsedMs=${elapsedMs} body=${JSON.stringify(pathologicalBody)}`
    );

    const atDepthLimit = await checked(post("[".repeat(MAX_JSON_DEPTH) + "]".repeat(MAX_JSON_DEPTH)));
    assert("57. a body nested exactly at the depth limit is passed on", atDepthLimit.status === 200 && reached === 5);
    const overDepthLimit = await checked(post("[".repeat(MAX_JSON_DEPTH + 1) + "]".repeat(MAX_JSON_DEPTH + 1)));
    assert(
      "57. a body nested one level past the limit is refused",
      overDepthLimit.status === 400 && (await overDepthLimit.json())?.error?.code === -32700 && reached === 5
    );

    // Brackets inside a JSON string (e.g. transcript text, a custom prompt)
    // are data, not structure, and must not count toward the depth.
    const bracketsInString = await checked(
      post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { note: "[".repeat(1000) } }))
    );
    assert(
      "57. brackets inside a JSON string don't count toward nesting depth",
      bracketsInString.status === 200 && reached === 6
    );

    const bigNonJson = await checked(post(big, "text/plain"));
    assert(
      "57. a declared-oversized body with a non-JSON Content-Type also gets 413, not passed to the handler",
      bigNonJson.status === 413 && (await bigNonJson.json())?.error?.code === -32000 && reached === 6
    );
    // A string body gets Content-Type text/plain by default; bytes get none.
    const noContentType = new Request("http://localhost/mcp", { method: "POST", body: new TextEncoder().encode(big) });
    const headerAbsent = noContentType.headers.get("content-type") === null;
    const bigNoContentType = await checked(noContentType);
    assert(
      "57. a declared-oversized body with no Content-Type header also gets 413",
      headerAbsent && bigNoContentType.status === 413 && (await bigNoContentType.json())?.error?.code === -32000 && reached === 6,
      `content-type absent=${headerAbsent} status=${bigNoContentType.status}`
    );
    let pulledNonJson = 0;
    const chunkNonJson = new Uint8Array(1024 * 1024).fill(120);
    const endlessNonJson = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledNonJson++;
        if (pulledNonJson > 50) controller.close();
        else controller.enqueue(chunkNonJson);
      },
    });
    const chunkedNonJson = await checked(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: endlessNonJson,
        duplex: "half",
      } as RequestInit)
    );
    assert(
      "57. a chunked non-JSON body with no Content-Length also stops being read once it passes the limit",
      chunkedNonJson.status === 413 && pulledNonJson <= 8 && reached === 6,
      `status=${chunkedNonJson.status} pulled=${pulledNonJson}`
    );
    const atLimitNonJson = await checked(post("y".repeat(MAX_BODY_BYTES - 20), "text/plain"));
    assert(
      "57. a non-JSON body just under the limit is still passed on, unparsed",
      atLimitNonJson.status === 200 && reached === 7
    );

    const logLines: string[] = [];
    const origLog = console.log;
    let abortedJson: Response;
    let abortedNonJson: Response;
    console.log = (line: string) => logLines.push(line);
    try {
      const abortedJsonStream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0"'));
        },
        pull(c) {
          c.error(new DOMException("The user aborted a request.", "AbortError"));
        },
      });
      abortedJson = await checked(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: abortedJsonStream,
          duplex: "half",
        } as RequestInit)
      );

      const abortedNonJsonStream = new ReadableStream<Uint8Array>({
        pull() {
          throw new TypeError("terminated");
        },
      });
      abortedNonJson = await checked(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: abortedNonJsonStream,
          duplex: "half",
        } as RequestInit)
      );
    } finally {
      console.log = origLog;
    }
    const abortedJsonBody = await abortedJson.json();
    assert(
      "57. an aborted client stream answers 400 with JSON-RPC error -32700 (#159)",
      abortedJson.status === 400 &&
        abortedJsonBody?.error?.code === -32700 &&
        abortedJsonBody?.id === null &&
        reached === 7,
      JSON.stringify({ status: abortedJson.status, body: abortedJsonBody, reached })
    );
    assert(
      "57. an aborted non-JSON client stream also answers 400 (#159)",
      abortedNonJson.status === 400 && reached === 7,
      `status=${abortedNonJson.status}`
    );
    const parsedLogs = logLines.map((l) => JSON.parse(l));
    assert(
      "57. aborted streams log mcp_read_error without echoing request payload",
      parsedLogs.length === 2 &&
        parsedLogs.every((e) => e.event === "mcp_read_error" && e.level === "error") &&
        !logLines.some((l) => l.includes("jsonrpc")),
      JSON.stringify(logLines)
    );
    // Issue #188: req.json(), which mcp-handler reads the body with, ignores
    // one leading UTF-8 BOM, so the guard must not refuse that body.
    const parsedByHandler: unknown[] = [];
    const parsing = withJsonBodyCheck(async (req) => {
      parsedByHandler.push(await req.json());
      return new Response("ok");
    });
    const initialize = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "bom", version: "1" } },
    });
    const withBom = await parsing(post("\uFEFF" + initialize));
    assert(
      "57. a JSON body with a leading UTF-8 BOM (#188) is passed on, and the handler parses it",
      withBom.status === 200 && parsedByHandler.length === 1 &&
        (parsedByHandler[0] as { method?: string })?.method === "initialize",
      `status=${withBom.status} parsed=${JSON.stringify(parsedByHandler)}`
    );
    const refusedBeforeHandler = async (body: string) => {
      const before = parsedByHandler.length;
      const res = await parsing(post(body));
      return res.status === 400 && (await res.json())?.error?.code === -32700 && parsedByHandler.length === before;
    };
    assert("57. a BOM followed by invalid JSON still gets 400 with -32700", await refusedBeforeHandler("\uFEFFnot json"));
    assert(
      "57. only one leading BOM is ignored, as req.json() does: two get 400",
      await refusedBeforeHandler("\uFEFF\uFEFF" + initialize)
    );
    assert(
      "57. a BOM does not skip the depth limit",
      await refusedBeforeHandler("\uFEFF" + "[".repeat(MAX_JSON_DEPTH + 1) + "]".repeat(MAX_JSON_DEPTH + 1))
    );
  }

  {
    let reached = 0;
    const checked = withJsonBodyCheck(async () => { reached++; return new Response("ok"); });
    const send = (body: unknown) =>
      checked(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      );
    const ping = (id: number | string) => ({ jsonrpc: "2.0", id, method: "ping" });
    const cancel = (requestId: number | string) => ({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId },
    });

    const refused: Array<[string, unknown]> = [
      ["after the request", [ping(1), cancel(1)]],
      ["before the request", [cancel(1), ping(1)]],
      ["with a string id", [ping("a"), cancel("a")]],
      ["among other requests", [ping(1), ping(2), cancel(2)]],
    ];
    for (const [label, body] of refused) {
      const res = await send(body);
      const text = await res.text();
      assert(
        `#204 a batch cancelling its own request ${label} gets 400 -32600, not passed to the handler`,
        res.status === 400 && text.includes('"code":-32600') && reached === 0,
        `status=${res.status} reached=${reached} body=${text}`
      );
    }

    const passedOn: Array<[string, unknown]> = [
      ["a lone cancellation", cancel(1)],
      ["a batch of requests", [ping(1), ping(2)]],
      ["a batch cancelling another id", [ping(1), cancel(2)]],
      ["a cancellation whose id differs only in type", [ping(1), cancel("1")]],
      ["a client response beside a cancellation of its id", [{ jsonrpc: "2.0", id: 1, result: {} }, cancel(1)]],
      ["a batch of malformed entries", [null, 5, "x", [], { method: "notifications/cancelled", params: null }]],
    ];
    for (const [label, body] of passedOn) {
      const before = reached;
      const res = await send(body);
      assert(`#204 ${label} is passed on`, res.status === 200 && reached === before + 1, `status=${res.status}`);
    }
  }

  {
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (line: string) => lines.push(line);
    try {
      log({ event: "t", transcript_id: "x".repeat(100_000), nested: { v: "y".repeat(5_000) }, short: "ok" });
      const prose = "the audio file could not be read ".repeat(3_000);
      const err = new Error(prose);
      err.name = "Bad".repeat(1_000);
      logError({ event: "e", transcript_id: "z".repeat(100_000) }, err);
    } finally {
      console.log = originalLog;
    }
    const [first, second] = lines.map((l) => JSON.parse(l));
    assert(
      "58. long fields are cut to the limit with a count of dropped chars",
      first.transcript_id.length < MAX_LOG_FIELD_CHARS + 30 && first.transcript_id.endsWith("…[+99744 chars]") &&
        first.nested.v.length < MAX_LOG_FIELD_CHARS + 30 && first.short === "ok",
      JSON.stringify(first).slice(0, 300)
    );
    assert(
      "58. logError caps event fields, the error name, message and stack (long prose)",
      second.transcript_id.length < MAX_LOG_FIELD_CHARS + 30 && second.error.message.length < MAX_LOG_FIELD_CHARS + 30 &&
        second.error.name.length < MAX_LOG_FIELD_CHARS + 30 && second.error.stack.length < MAX_LOG_STACK_CHARS + 30 &&
        second.error.stack.includes("…[+"),
      JSON.stringify(second).slice(0, 300)
    );
    assert("58. a capped log line stays small", lines.every((l) => l.length < 5_000), String(lines.map((l) => l.length)));
  }

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-59", status: "queued" })]);
    const result = await callTool(
      client,
      "submit_transcript",
      { audio_url: "https://example.com/x.mp3", speech_models: ["assemblyai-stt-3-7"] },
      "k"
    );
    assert(
      "59. speech_models: ['assemblyai-stt-3-7'] is accepted",
      result.isError !== true,
      JSON.stringify(result.content)
    );
    const body = JSON.parse(calls[0]?.body ?? "{}");
    assert(
      "59. assemblyai-stt-3-7 is sent to AssemblyAI unchanged",
      JSON.stringify(body.speech_models) === JSON.stringify(["assemblyai-stt-3-7"]),
      JSON.stringify(body)
    );
  });

  process.env.UPLOAD_TOKEN_SECRET = "test-secret-" + "s".repeat(32);
  await withClientServer(async (client) => {
    resetMock([]);
    const res = await callTool(client, "create_upload_url", {}, "k");
    const command = String(res.structuredContent?.command ?? "");
    const text = res.content?.[0]?.text ?? "";
    assert(
      "60. the curl command sends Content-Type: application/octet-stream",
      command.includes("-H 'Content-Type: application/octet-stream'") && text.includes(command),
      command
    );
    assert(
      "60. the guidance says what to do on \"Bad request\"",
      text.includes('"Bad request"') && text.includes("Content-Type") && text.includes("double quotes in windows_command"),
      text
    );
  });
  delete process.env.UPLOAD_TOKEN_SECRET;

  {
    const bulletLines = renderSuSummary([
      { start: 0, end: 280000, headline: "Wildfire smoke", bullets: ["- Smoke reaches the US.", "Air quality drops."] },
    ]);
    const bulletText = bulletLines.join("\n");
    assert(
      "61. bullets chapters render each bullet, never \"undefined\"",
      !bulletText.includes("undefined") &&
        bulletText.includes("[0:00–4:40] Wildfire smoke") &&
        bulletText.includes("  - Smoke reaches the US.") &&
        bulletText.includes("  - Air quality drops."),
      bulletText
    );
    const multiText = renderSuSummary([
      { start: 0, end: 1000, headline: "Multi", bullets: "- First\n- Second\r\n\n- Third" },
    ]).join("\n");
    assert(
      "61. a multiline bullet string renders each bullet indented under its chapter",
      multiText.includes("  - First\n  - Second\n  - Third") && !/\n- /.test(multiText),
      multiText
    );
    const paraText = renderSuSummary([{ start: 0, end: 60000, headline: "Intro", text: "A short intro." }]).join("\n");
    assert("61. paragraph chapters render as before", paraText.includes("[0:00–1:00] Intro — A short intro."), paraText);
    const emptyText = renderSuSummary([{ start: 0, end: 1000, headline: "Empty" }]).join("\n");
    assert("61. a chapter with no text or bullets renders the headline only", !emptyText.includes("undefined"), emptyText);
  }
  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        speech_understanding: {
          response: {
            summarization: {
              status: "success",
              summary_type: "bullets",
              summary: [{ start: 0, end: 5000, headline: "Topic", bullets: ["One point."] }],
            },
          },
        },
      }),
    ]);
    const res = await callTool(
      client,
      "understand_transcript",
      { transcript_id: "txn-b", speech_understanding: { request: { summarization: { summary_type: "bullets" } } } },
      "k"
    );
    const text = res.content?.[0]?.text ?? "";
    assert(
      "61. understand_transcript text shows the bullets",
      !res.isError && text.includes("  - One point.") && !text.includes("undefined"),
      text
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(400, {
        metadata: { errors: ["target_language 'klingon' is invalid"] },
        request_id: "r",
        message: "invalid request body",
        code: 400,
      }),
    ]);
    const logged: string[] = [];
    const originalLog = console.log;
    console.log = (line: string) => logged.push(String(line));
    let res: ToolResult;
    try {
      res = await callTool(
        client,
        "understand_transcript",
        { transcript_id: "txn-k", speech_understanding: { request: { translation: { target_languages: ["klingon"] } } } },
        "k"
      );
    } finally {
      console.log = originalLog;
    }
    const text = res.content?.[0]?.text ?? "";
    assert(
      "62. the error is logged with its status, but without any upstream text (it can echo caller input)",
      logged.some((l) => l.includes("HTTP 400: API error")) && !logged.some((l) => /invalid request body|klingon/.test(l)),
      logged.join("\n").slice(0, 500)
    );
    assert(
      "62. understand_transcript error includes the metadata.errors reason",
      res.isError === true && text.includes("invalid request body") && text.includes("target_language 'klingon' is invalid"),
      text
    );
  });
  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(400, {
        metadata: { errors: ["one of messages or prompt required", "model nope is not supported"] },
        message: "invalid request body",
      }),
    ]);
    const res = await callTool(client, "summarize_transcript", { transcript_id: "txn-s" }, "k");
    const text = res.content?.[0]?.text ?? "";
    assert(
      "62. summarize_transcript error includes every metadata.errors reason",
      res.isError === true && text.includes("one of messages or prompt required") && text.includes("model nope is not supported"),
      text
    );
  });

  process.env.UPLOAD_TOKEN_SECRET = "test-secret-" + "s".repeat(32);
  await withClientServer(async (client) => {
    resetMock([]);
    const up = await callTool(client, "create_upload_url", {}, "k");
    const upNext = String(up.structuredContent?.next_step ?? "");
    assert(
      "63. create_upload_url next_step says to pass the printed upload_url to submit_transcript",
      upNext.includes("upload_url") && upNext.includes("submit_transcript") && upNext.includes("Bad request"),
      upNext
    );

    resetMock([jsonResponse(200, { id: "txn-n", status: "queued" })]);
    const sub = await callTool(client, "submit_transcript", { audio_url: "https://example.com/a.mp3" }, "k");
    assert(
      "63. submit_transcript next_step says to poll get_transcript",
      String(sub.structuredContent?.next_step ?? "").includes("get_transcript"),
      JSON.stringify(sub.structuredContent)
    );

    resetMock([jsonResponse(200, { id: "txn-n", status: "processing" })]);
    const pending = await callTool(client, "get_transcript", { transcript_id: "txn-n" }, "k");
    assert(
      "63. get_transcript while processing has a next_step",
      String(pending.structuredContent?.next_step ?? "").includes("get_transcript"),
      JSON.stringify(pending.structuredContent)
    );

    resetMock([jsonResponse(200, { id: "txn-n", status: "completed", text: "hi" })]);
    const done = await callTool(client, "get_transcript", { transcript_id: "txn-n" }, "k");
    assert(
      "63. a completed get_transcript has no next_step",
      !("next_step" in (done.structuredContent ?? {})),
      JSON.stringify(done.structuredContent)
    );
  });

  const badIds = ["..", ".", "a/b", "%2e%2e", "", "abc?x=1", "../upload"];
  await withClientServer(async (client) => {
    // Each tool's other arguments must be valid on their own, so a refusal
    // can only come from the id. The control call below proves that.
    const argsFor = (tool: string, id: string): Record<string, unknown> => {
      const args: Record<string, unknown> = { transcript_id: id };
      if (tool === "understand_transcript") args.speech_understanding = { request: { action_items: {} } };
      if (tool === "summarize_transcript") args.style = "bullets";
      return args;
    };
    for (const tool of ["get_transcript", "delete_transcript", "understand_transcript", "summarize_transcript"]) {
      resetMock([jsonResponse(200, { id: "x", status: "completed", text: "hi" })]);
      const control = await callTool(client, tool, argsFor(tool, "5551722-f677-48a6-9287-39c0aafd9ac1"), "k");
      assert(
        `64. control: ${tool} with a valid id and the same arguments reaches AssemblyAI`,
        calls.length > 0,
        JSON.stringify(control.content)
      );
      for (const id of badIds) {
        resetMock([jsonResponse(200, { id: "x", status: "completed", text: "hi" })]);
        const r = await callTool(client, tool, argsFor(tool, id), "k");
        assert(
          `64. ${tool} refuses transcript_id ${JSON.stringify(id)} with no fetch`,
          r.isError === true && calls.length === 0,
          `isError=${r.isError} calls=${calls.map((c) => c.method + " " + c.url).join(", ")}`
        );
      }
    }
    resetMock([jsonResponse(200, { id: "5551722-f677-48a6-9287-39c0aafd9ac1", status: "completed", text: "hi" })]);
    const ok = await callTool(client, "get_transcript", { transcript_id: "5551722-f677-48a6-9287-39c0aafd9ac1" }, "k");
    assert(
      "64. a normal transcript id still works",
      ok.isError !== true && (calls[0]?.url ?? "").endsWith("/v2/transcript/5551722-f677-48a6-9287-39c0aafd9ac1"),
      JSON.stringify(ok.content)
    );
  });
  {
    const { getTranscript, deleteTranscript, getRedactedAudio } = await import("./assemblyai");
    for (const [name, fn] of [["getTranscript", getTranscript], ["deleteTranscript", deleteTranscript], ["getRedactedAudio", getRedactedAudio]] as const) {
      resetMock([jsonResponse(200, {})]);
      let threw = false;
      try {
        await fn("k", "..");
      } catch {
        threw = true;
      }
      assert(`64. ${name}("..") throws with no fetch`, threw && calls.length === 0);
    }
  }
  // #84. Precise timestamp evidence is additive to the existing summaries.
  await withClientServer(async (client) => {
    const id = "55517222-f677-48a6-9287-39c0aafd9ac1";
    const record = {
      id, status: "completed",
      entities: [
        { entity_type: "person_name", text: "Ada", start: 0, end: 250 },
        { entity_type: "location", text: "London", start: 61234, end: 62999 },
      ],
      auto_highlights_result: { results: [
        { text: "second", count: 1, rank: 1, timestamps: [{ start: 90000, end: 90500 }] },
        { text: "key phrase", count: 2, rank: 2, timestamps: [{ start: 0, end: 250 }, { start: 61234, end: 62999 }] },
      ] },
      content_safety_labels: {
        summary: { violence: 0.9 },
        results: [
          { text: "first segment", labels: [{ label: "violence", confidence: 0.9 }], timestamp: { start: 0, end: 250 } },
          { text: "second segment", labels: [{ label: "violence", confidence: 0.8 }], timestamp: { start: 61234, end: 62999 } },
        ],
      },
    };
    resetMock([jsonResponse(200, record)]);
    const result = await callTool(client, "get_transcript", { transcript_id: id }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert("#84 legacy entities are unchanged", text.includes("--- entities ---\nperson_name: Ada\nlocation: London"));
    assert("#84 legacy highlights retain rank order and counts",
      text.includes('--- highlights (key phrases; count = occurrences) ---\n2× "key phrase"\n1× "second"'));
    assert("#84 legacy safety summary is unchanged",
      text.includes("--- content_safety (label: confidence 0–1) ---\nviolence: 0.90"));
    for (const [header, evidence] of [
      ["entity_evidence", [
        "person_name: Ada @ 0:00–0:00 (start=0ms end=250ms from audio start)",
        "location: London @ 1:01–1:02 (start=61234ms end=62999ms from audio start)",
      ]],
      ["highlight_evidence", [
        '"key phrase" @ 0:00–0:00 (start=0ms end=250ms from audio start)',
        '"key phrase" @ 1:01–1:02 (start=61234ms end=62999ms from audio start)',
        '"second" @ 1:30–1:30 (start=90000ms end=90500ms from audio start)',
      ]],
      ["content_safety_evidence", [
        "0:00–0:00 (start=0ms end=250ms from audio start) [violence: 0.90]: first segment",
        "1:01–1:02 (start=61234ms end=62999ms from audio start) [violence: 0.80]: second segment",
      ]],
    ] as const) {
      assert(`#84 ${header}: all precise ranges and labels render`,
        !result.isError && text.includes(`--- ${header} ---\n${evidence.join("\n")}`), text);
    }
    assert("#84 structured evidence is unchanged",
      ["entities", "auto_highlights_result", "content_safety_labels"].every((key) =>
        JSON.stringify(result.structuredContent?.[key]) === JSON.stringify(record[key as keyof typeof record])));

    for (const range of [undefined, null, {}, { start: 0 }, { start: "0", end: 250 },
      { start: -1, end: 250 }, { start: 250, end: 0 }, { start: null, end: 250 },
      { start: NaN, end: Infinity }]) {
      resetMock([jsonResponse(200, {
        id, status: "completed",
        entities: [{ entity_type: "person_name", text: "Ada", ...(range ?? {}) }],
        auto_highlights_result: { results: [{ count: 1, rank: 1, text: "key phrase", timestamps: [range] }] },
        content_safety_labels: { summary: { violence: 0.9 }, results: [{ text: "segment", timestamp: range }] },
      })]);
      const r = await callTool(client, "get_transcript", { transcript_id: id }, "k");
      const output = r.content?.[0]?.text ?? "";
      assert(`#84 malformed/absent range ${JSON.stringify(range)} is not fabricated`,
        !r.isError && !output.includes("_evidence ---") && !output.includes("NaN") &&
        output.includes("person_name: Ada") && output.includes('1× "key phrase"') && output.includes("violence: 0.90"));
    }
    for (const timestamps of [undefined, null, "invalid", [], [null, { start: 0, end: 0 }]]) {
      resetMock([jsonResponse(200, { id, status: "completed",
        auto_highlights_result: { results: [{ count: 1, rank: 1, text: "zero", timestamps }] },
        content_safety_labels: { results: [{ text: "zero segment", timestamp: { start: 0, end: 0 } }] },
      })]);
      const r = await callTool(client, "get_transcript", { transcript_id: id }, "k");
      const output = r.content?.[0]?.text ?? "";
      assert(`#84 timestamp collection ${JSON.stringify(timestamps)} is safe`,
        !r.isError && output.includes("content_safety_evidence") && !output.includes("--- content_safety (") &&
        output.includes("start=0ms end=0ms") &&
        output.includes("highlight_evidence") === (Array.isArray(timestamps) && timestamps.length > 0),
        output);
    }
  });

  // #83. Feature statuses must be visible to text-only clients.
  await withClientServer(async (client) => {
    const id = "55517222-f677-48a6-9287-39c0aafd9ac1";
    for (const status of ["unavailable", "error", "success", undefined]) {
      for (const populated of [false, true]) {
        const features = {
          content_safety_labels: { status, summary: populated ? { violence: 0.9 } : {} },
          iab_categories_result: { status, summary: populated ? { Technology: 0.8 } : {} },
          auto_highlights_result: { status, results: populated ? [{ count: 2, rank: 1, text: "key phrase" }] : [] },
        };
        resetMock([jsonResponse(200, { id, status: "completed", ...features })]);
        const result = await callTool(client, "get_transcript", { transcript_id: id }, "k");
        const text = result.content?.[0]?.text ?? "";
        for (const [feature, header, line] of [
          ["content_safety", "--- content_safety (label: confidence 0–1) ---", "violence: 0.90"],
          ["topics", "--- topics (IAB categories; relevance 0–1; top 10) ---", "Technology: 0.80"],
          ["highlights", "--- highlights (key phrases; count = occurrences) ---", '2× "key phrase"'],
        ] as const) {
          const unavailable = status !== undefined && status !== "success";
          assert(`#83 ${feature} ${status} populated=${populated}: correct text`,
            !result.isError && (unavailable ? text.includes(`(${feature}: ${status})`) && !text.includes(header)
              : populated ? text.includes(header + "\n" + line) && !text.includes(`(${feature}:`)
                : !text.includes(header) && !text.includes(`(${feature}:`)), text);
        }
        assert(`#83 ${status} populated=${populated}: structured data unchanged`,
          Object.entries(features).every(([key, value]) =>
            JSON.stringify(result.structuredContent?.[key]) === JSON.stringify(value)));
      }
    }
    for (const value of [undefined, null]) {
      resetMock([jsonResponse(200, { id, status: "completed", content_safety_labels: value,
        iab_categories_result: value, auto_highlights_result: value })]);
      const result = await callTool(client, "get_transcript", { transcript_id: id }, "k");
      assert(`#83 ${value}: absent features remain silent`,
        result.content?.[0]?.text === `status=completed transcript_id=${id}` &&
        !("content_safety_labels" in (result.structuredContent ?? {})) &&
        !("iab_categories_result" in (result.structuredContent ?? {})) &&
        !("auto_highlights_result" in (result.structuredContent ?? {})));
    }
  });

  // #250. Features the transcript never requested don't read as failed models.
  await withClientServer(async (client) => {
    const id = "55517222-f677-48a6-9287-39c0aafd9ac1";
    const unavailable = {
      content_safety_labels: { status: "unavailable", summary: {} },
      iab_categories_result: { status: "unavailable", summary: {} },
      auto_highlights_result: { status: "unavailable", results: [] },
    };
    resetMock([jsonResponse(200, {
      id, status: "completed", content_safety: false, iab_categories: false, auto_highlights: false, ...unavailable,
    })]);
    const unrequested = await callTool(client, "get_transcript", { transcript_id: id }, "k");
    const unrequestedText = unrequested.content?.[0]?.text ?? "";
    assert("#250 unrequested features print no unavailable notes",
      !unrequested.isError && !unrequestedText.includes("(content_safety:") &&
        !unrequestedText.includes("(topics:") && !unrequestedText.includes("(highlights:"), unrequestedText);
    assert("#250 unrequested feature data is unchanged in structuredContent",
      Object.entries(unavailable).every(([key, value]) =>
        JSON.stringify(unrequested.structuredContent?.[key]) === JSON.stringify(value)));

    resetMock([jsonResponse(200, {
      id, status: "completed", content_safety: true, iab_categories: true, auto_highlights: true, ...unavailable,
    })]);
    const requested = await callTool(client, "get_transcript", { transcript_id: id }, "k");
    const requestedText = requested.content?.[0]?.text ?? "";
    assert("#250 requested unavailable features keep their notes",
      !requested.isError && requestedText.includes("(content_safety: unavailable)") &&
        requestedText.includes("(topics: unavailable)") && requestedText.includes("(highlights: unavailable)"),
      requestedText);
  });

  // #82. The formatted utterance word gate applies through the real handler,
  // and must not mutate an API record reused by another caller.
  await withClientServer(async (client) => {
    const id = "55517222-f677-48a6-9287-39c0aafd9ac1";
    const words = Object.freeze([{ text: "Call", start: 0, end: 150, confidence: 0.99, speaker: "A" }]);
    const utterance = Object.freeze({ speaker: "A", text: "Call me", start: 0, end: 500, words, confidence: 0.98 });
    const source = Object.freeze({
      id, status: "completed", text: "Call me",
      metadata: { domain_used: "medical", warnings: [{ message: "note" }] },
      speech_understanding: Object.freeze({
        request: { custom_formatting: { formats: ["phone"] } }, extra: "preserve",
        response: Object.freeze({
          custom_formatting: Object.freeze({
            status: "success", formatted_text: "Call me", mapping: { call: "Call" },
            formatted_utterances: Object.freeze([utterance, Object.freeze({ speaker: "B", text: "Yes", start: 500, end: 600 })]),
          }),
          action_items: { status: "unavailable" },
        }),
      }),
    });
    const before = JSON.stringify(source);
    for (const includeWords of [undefined, false, true]) {
      // Return the exact frozen record, not a JSON clone, to detect mutation.
      resetMock([Object.assign(jsonResponse(200, source), { json: async () => source })]);
      const result = await callTool(client, "get_transcript", {
        transcript_id: id, ...(includeWords === undefined ? {} : { include_words: includeWords }),
      }, "k");
      const su = result.structuredContent?.speech_understanding as typeof source.speech_understanding;
      const formatting = su?.response.custom_formatting;
      assert(`#82 ${includeWords}: handler fetches valid UUID`, !result.isError && calls.length === 1);
      const first = formatting?.formatted_utterances[0];
      assert(`#82 ${includeWords}: nested words are opt-in`,
        includeWords === true ? !!first && "words" in first && JSON.stringify(first.words) === JSON.stringify(words)
          : !("words" in (formatting?.formatted_utterances[0] ?? {})));
      const expected = { ...utterance, words: undefined };
      assert(`#82 ${includeWords}: utterance fields survive`,
        JSON.stringify({ ...formatting?.formatted_utterances[0], words: undefined }) === JSON.stringify(expected));
      assert(`#82 ${includeWords}: request, status, mapping, other response and metadata survive`,
        JSON.stringify({ ...su, response: { ...su?.response, custom_formatting: { ...formatting, formatted_utterances: undefined } } }) ===
        JSON.stringify({ ...source.speech_understanding, response: { ...source.speech_understanding.response,
          custom_formatting: { ...source.speech_understanding.response.custom_formatting, formatted_utterances: undefined } } }) &&
        JSON.stringify(result.structuredContent?.metadata) === JSON.stringify(source.metadata));
      assert(`#82 ${includeWords}: API source is unchanged`, JSON.stringify(source) === before);
      assert(`#82 ${includeWords}: legacy formatting text survives`,
        (result.content?.[0]?.text ?? "").includes("[A] 0:00–0:00: Call me"));
    }
    for (const speech_understanding of [undefined, null, {}, { request: {} }, { response: {} },
      { response: { custom_formatting: { status: "success", formatted_utterances: [] } } }]) {
      resetMock([jsonResponse(200, { id, status: "completed", speech_understanding })]);
      const result = await callTool(client, "get_transcript", { transcript_id: id }, "k");
      assert(`#82 missing/empty SU ${JSON.stringify(speech_understanding)} is preserved`,
        !result.isError && JSON.stringify(result.structuredContent?.speech_understanding) === JSON.stringify(speech_understanding ?? undefined));
    }
  });
  // #577: formatted word timings are independently available in the text result.
  await withClientServer(async (client) => {
    const id = "55517222-f677-48a6-9287-39c0aafd9ac1";
    const originalWord = { text: "09/19/1991", start: 1400, end: 1840, confidence: 0.99, speaker: "A" };
    const formattedWord = { ...originalWord, text: "1991-09-19" };
    const utterance = { speaker: "A", text: originalWord.text, start: 1400, end: 1840, words: [originalWord] };
    const formattedUtterance = { ...utterance, text: formattedWord.text, words: [formattedWord] };
    const formatting = {
      status: "success", formatted_text: formattedWord.text,
      formatted_utterances: [formattedUtterance], mapping: { [originalWord.text]: formattedWord.text },
    };
    const source = {
      id, status: "completed", text: formattedWord.text, utterances: [utterance], words: [originalWord],
      speech_understanding: { response: { custom_formatting: formatting } },
    };
    const header = "--- formatted_words (start/end are milliseconds from audio start) ---";
    for (const includeWords of [true, false, undefined]) {
      resetMock([jsonResponse(200, source)]);
      const result = await callTool(client, "get_transcript", {
        transcript_id: id, ...(includeWords === undefined ? {} : { include_words: includeWords }),
      }, "k");
      const text = result.content?.[0]?.text ?? "";
      const expectedWords = includeWords === true;
      assert(`#577 ${includeWords}: formatted timings in text follow include_words`,
        !result.isError && calls.length === 1 && text.includes(header) === expectedWords &&
        text.includes("[A] 1400–1840: 1991-09-19") === expectedWords, text);
      assert(`#577 ${includeWords}: original timing and formatted utterance preserved`,
        text.includes("[A] 1400–1840: 09/19/1991") === expectedWords &&
        text.includes("[A] 0:01–0:01: 1991-09-19"), text);
      const su = result.structuredContent?.speech_understanding as typeof source.speech_understanding;
      const shapedUtterance = su?.response.custom_formatting.formatted_utterances[0];
      assert(`#577 ${includeWords}: structured formatted word timings unchanged`,
        !!shapedUtterance && JSON.stringify(shapedUtterance.words) ===
        JSON.stringify(expectedWords ? [formattedWord] : undefined));
    }
    const multiple = {
      ...formatting,
      formatted_utterances: [
        { ...formattedUtterance, words: [
          { ...formattedWord, text: "$42", speaker: null, start: 0, end: 320 },
          { ...formattedWord, text: "missing offset", start: null },
        ] },
        { ...formattedUtterance, speaker: "B", words: [
          { ...formattedWord, text: "invalid range", start: 1900, end: 1600 },
          { ...formattedWord, speaker: "C", text: "12%", start: 2080, end: 2390 },
        ] },
      ],
    };
    resetMock([jsonResponse(200, { ...source, speech_understanding: { response: { custom_formatting: multiple } } })]);
    const multipleResult = await callTool(client, "get_transcript", { transcript_id: id, include_words: true }, "k");
    const multipleText = multipleResult.content?.[0]?.text ?? "";
    assert("#577: formatted timing section preserves order, zero offsets and speaker labels",
      !multipleResult.isError && multipleText.split(header).length === 2 &&
      multipleText.includes("[A] 0–320: $42\n[C] 2080–2390: 12%"), multipleText);
    for (const customFormatting of [
      { ...formatting, formatted_utterances: [] },
      { ...formatting, formatted_utterances: [{ ...formattedUtterance, words: [] }] },
      { ...formatting, formatted_utterances: [{ ...formattedUtterance, words: undefined }] },
      { ...formatting, formatted_utterances: [{ ...formattedUtterance, words: [{ ...formattedWord, start: -1 }] }] },
      { ...formatting, status: "error" },
    ]) {
      resetMock([jsonResponse(200, { ...source, speech_understanding: { response: { custom_formatting: customFormatting } } })]);
      const result = await callTool(client, "get_transcript", { transcript_id: id, include_words: true }, "k");
      assert("#577: empty or failed formatted words do not render a timing section",
        !result.isError && !(result.content?.[0]?.text ?? "").includes(header));
    }
    resetMock([jsonResponse(200, { speech_understanding: source.speech_understanding })]);
    const understanding = await callTool(client, "understand_transcript", {
      transcript_id: id, speech_understanding: { request: { custom_formatting: { date: "yyyy-mm-dd", format_utterances: true } } },
    }, "k");
    assert("#577: post-hoc understanding text is unchanged",
      !understanding.isError && !(understanding.content?.[0]?.text ?? "").includes(header));
  });
  await withClientServer(async (client) => {
    const rateLimited = (retryAfter?: string) =>
      new Response(JSON.stringify({ error: "rate limit exceeded" }), {
        status: 429,
        headers: { "Content-Type": "application/json", ...(retryAfter !== undefined ? { "Retry-After": retryAfter } : {}) },
      });
    const summarize = async (retryAfter?: string) => {
      resetMock([rateLimited(retryAfter)]);
      const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-rl" }, "k");
      return { result, text: result.content?.[0]?.text ?? "" };
    };

    const withHeader = await summarize("12");
    assert(
      "#134 summarize 429 names the LLM Gateway and its limits, not Speech Understanding's",
      withHeader.result.isError === true &&
        withHeader.text.includes("LLM Gateway") &&
        withHeader.text.includes("https://www.assemblyai.com/docs/llm-gateway/rate-limits") &&
        !withHeader.text.includes("Speech Understanding") &&
        !withHeader.text.includes("2/min"),
      withHeader.text
    );
    assert("#134 summarize 429 passes on Retry-After", withHeader.text.includes("Wait 12 seconds"), withHeader.text);
    assert("#134 a 429 is not retried (billable POST)", calls.length === 1, String(calls.length));

    const inThirty = new Date(Date.now() + 30_000).toUTCString();
    const withDate = await summarize(inThirty);
    assert("#134 an HTTP-date Retry-After becomes seconds", /Wait (29|30) seconds/.test(withDate.text), withDate.text);

    for (const retryAfter of [undefined, "soon", "-5", ""]) {
      const { result, text } = await summarize(retryAfter);
      assert(
        `#134 summarize 429 with Retry-After ${JSON.stringify(retryAfter)} still names the LLM Gateway, with no made-up wait`,
        result.isError === true &&
          text.includes("LLM Gateway") &&
          text.toLowerCase().includes("retry") &&
          !/Wait \S+ seconds/.test(text) &&
          !text.includes("undefined") &&
          !text.includes("NaN"),
        text
      );
    }

    resetMock([rateLimited("12")]);
    const understand = await callTool(
      client,
      "understand_transcript",
      { transcript_id: "txn-rl", speech_understanding: { request: { action_items: {} } } },
      "k"
    );
    assert(
      "#134 understand_transcript keeps its Speech Understanding message",
      (understand.content?.[0]?.text ?? "").includes("Speech Understanding rate limit reached"),
      understand.content?.[0]?.text
    );
  });
  await withClientServer(async (client) => {
    const rateLimited = (retryAfter?: string) =>
      new Response(JSON.stringify({ error: "rate limit exceeded" }), {
        status: 429,
        headers: { "Content-Type": "application/json", ...(retryAfter !== undefined ? { "Retry-After": retryAfter } : {}) },
      });
    const understand = async (retryAfter?: string) => {
      resetMock([rateLimited(retryAfter)]);
      const result = await callTool(
        client,
        "understand_transcript",
        { transcript_id: "txn-rl", speech_understanding: { request: { action_items: {} } } },
        "k"
      );
      return { result, text: result.content?.[0]?.text ?? "" };
    };

    const withHeader = await understand("17");
    assert(
      "#294 understand_transcript 429 keeps Speech Understanding limits and passes on Retry-After",
      withHeader.result.isError === true &&
        withHeader.text.includes("Speech Understanding rate limit reached") &&
        withHeader.text.includes("30 requests/min") &&
        withHeader.text.includes("2/min free") &&
        withHeader.text.includes("Wait 17 seconds, then retry once.") &&
        !withHeader.text.includes("Retry shortly"),
      withHeader.text
    );
    assert("#294 a 429 is not retried (billable POST)", calls.length === 1, String(calls.length));

    const oneSecond = await understand("1");
    assert(
      "#294 understand_transcript 429 uses singular second for Retry-After: 1",
      oneSecond.result.isError === true &&
        oneSecond.text.includes("Wait 1 second, then retry once.") &&
        !oneSecond.text.includes("Wait 1 seconds"),
      oneSecond.text
    );

    const inThirty = new Date(Date.now() + 30_000).toUTCString();
    const withDate = await understand(inThirty);
    assert(
      "#294 an HTTP-date Retry-After becomes seconds",
      /Wait (29|30) seconds, then retry once\./.test(withDate.text),
      withDate.text
    );

    for (const retryAfter of [undefined, "soon", "-5", ""]) {
      const { result, text } = await understand(retryAfter);
      assert(
        `#294 understand_transcript 429 with Retry-After ${JSON.stringify(retryAfter)} keeps Retry shortly, with no made-up wait`,
        result.isError === true &&
          text.includes("Speech Understanding rate limit reached") &&
          text.includes("Retry shortly.") &&
          !/Wait \S+ seconds?/.test(text) &&
          !text.includes("undefined") &&
          !text.includes("NaN"),
        text
      );
    }
  });

  delete process.env.UPLOAD_TOKEN_SECRET;
  await withClientServer(async (client) => {
    resetMock([]);
    const result = await callTool(client, "submit_transcript", {
      audio_url: "https://example.com/x.mp3", speaker_labels: false, speaker_options: { min_speakers_expected: 2 },
    }, "k");
    assert("speaker_labels required for options", result.isError === true && calls.length === 0 &&
      !!result.content?.[0]?.text?.includes("speaker_labels: true"));
  });

  {
    await withClientServer(async (client) => {
      for (const [label, args] of [
        ["redact_pii_audio_quality without redact_pii_audio", { audio_url: "https://example.com/a.mp3", redact_pii: true, redact_pii_audio_quality: "wav" }],
        ["content_safety_confidence without content_safety", { audio_url: "https://example.com/a.mp3", content_safety_confidence: 80 }],
        ["language_detection_options without language_detection", { audio_url: "https://example.com/a.mp3", language_detection_options: { expected_languages: ["en", "es"] } }],
        ["webhook_auth_header_name without webhook_url", { audio_url: "https://example.com/a.mp3", webhook_auth_header_name: "X-Sig", webhook_auth_header_value: "secret" }],
        ["webhook_auth_header_name without webhook_auth_header_value", { audio_url: "https://example.com/a.mp3", webhook_url: "https://example.com/hook", webhook_auth_header_name: "X-Sig" }],
        ["webhook_auth_header_value without webhook_auth_header_name", { audio_url: "https://example.com/a.mp3", webhook_url: "https://example.com/hook", webhook_auth_header_value: "secret" }],
      ] as const) {
        resetMock([]);
        const res = await callTool(client, "submit_transcript", args, "k");
        assert(
          `#323 rejects ${label} before calling AssemblyAI`,
          res.isError === true && calls.length === 0,
          `isError=${res.isError} calls=${calls.length} text=${res.content?.[0]?.text ?? ""}`
        );
      }
      resetMock([jsonResponse(200, { id: "txn-valid-hook", status: "queued" })]);
      const ok = await callTool(client, "submit_transcript", {
        audio_url: "https://example.com/a.mp3",
        webhook_url: "https://example.com/hook",
        webhook_auth_header_name: "X-Sig",
        webhook_auth_header_value: "secret",
      }, "k");
      assert("#323 accepts properly paired webhook auth headers", ok.isError !== true && calls.length === 1);
    });
  }

  {
    await withClientServer(async (client) => {
      for (const [label, args] of [
        ["language_confidence_threshold without language_detection", { audio_url: "https://example.com/a.mp3", language_confidence_threshold: 0.9 }],
        ["language_confidence_threshold 0 without language_detection", { audio_url: "https://example.com/a.mp3", language_confidence_threshold: 0 }],
        ["language_confidence_threshold with language_detection false", { audio_url: "https://example.com/a.mp3", language_detection: false, language_confidence_threshold: 0.9 }],
      ] as const) {
        resetMock([]);
        const res = await callTool(client, "submit_transcript", args, "k");
        const text = res.content?.[0]?.text ?? "";
        assert(
          `#409 rejects ${label} before calling AssemblyAI`,
          res.isError === true &&
            calls.length === 0 &&
            text.includes("Set language_detection: true or remove language_confidence_threshold."),
          `isError=${res.isError} calls=${calls.length} text=${text}`
        );
      }
      resetMock([jsonResponse(200, { id: "txn-lang-conf", status: "queued" })]);
      const ok = await callTool(client, "submit_transcript", {
        audio_url: "https://example.com/a.mp3",
        language_detection: true,
        language_confidence_threshold: 0.9,
      }, "k");
      const body = JSON.parse(calls[0]?.body ?? "{}");
      assert(
        "#409 accepts language_confidence_threshold with language_detection true",
        ok.isError !== true &&
          calls.length === 1 &&
          (calls[0]?.url ?? "").includes("/v2/transcript") &&
          body.language_detection === true &&
          body.language_confidence_threshold === 0.9,
        `isError=${ok.isError} calls=${calls.length} body=${JSON.stringify(body)}`
      );
    });
  }

  // 65. a blank custom_prompt falls back to the style prompt instead of an empty instruction
  for (const blank of ["", "   "]) {
    await withClientServer(async (client) => {
      resetMock([jsonResponse(200, { choices: [{ message: { content: "- point" } }] })]);
      await callTool(
        client,
        "summarize_transcript",
        { transcript_id: "txn-ai", style: "headline", custom_prompt: blank },
        "k"
      );
      const content = JSON.parse(calls[0]?.body ?? "{}").messages?.[0]?.content ?? "";
      assert(
        `65. custom_prompt=${JSON.stringify(blank)} sends the headline style prompt`,
        content.startsWith("Provide a single-sentence headline") && content.includes("{{ transcript }}"),
        content
      );
    });
    await withClientServer(async (client) => {
      resetMock([]);
      const result = await callTool(
        client,
        "summarize_transcript",
        { transcript_id: "txn-ai", style: "custom", custom_prompt: blank },
        "k"
      );
      assert(
        `65. style=custom with custom_prompt=${JSON.stringify(blank)} errors before calling the gateway`,
        result.isError === true && calls.length === 0,
        `isError=${result.isError} calls=${calls.length}`
      );
    });
  }

  await withClientServer(async (client) => {
    const marker = "private-195-canary";
    const logs: string[] = [];
    const saved = console.log;
    try {
      console.log = (...args) => logs.push(JSON.stringify(args));
      for (const present of [true, false]) {
        const record = { id: "privacy", status: "completed", text: "[redacted]",
          ...(present ? { unredacted_text: marker, unredacted_utterances: [{ speaker: "A", start: 0, end: 2, text: marker }] } : {}) };
        resetMock([jsonResponse(200, record)]);
        const result = await callTool(client, "get_transcript", { transcript_id: "privacy" }, "k");
        assert("unredacted output follows API presence " + present,
          !result.isError && (result.structuredContent?.unredacted_text === marker) === present &&
          ("unredacted_utterances" in (result.structuredContent ?? {})) === present &&
          (result.content?.[0]?.text ?? "").includes(marker) === present, "unexpected unredacted fields");
      }
      const words = [{ text: marker, start: 0, end: 2, confidence: 1, speaker: "A" }];
      resetMock([jsonResponse(200, { id: "privacy", status: "completed", text: "[redacted]", redact_pii_return_unredacted: false,
        unredacted_utterances: [{ speaker: "A", start: 0, end: 2, text: marker, words }], unredacted_words: words })]);
      const optedOut = await callTool(client, "get_transcript", { transcript_id: "privacy", include_words: true }, "k");
      assert("an explicit redact_pii_return_unredacted: false hides unredacted utterances and words",
        !optedOut.isError && !JSON.stringify(optedOut).includes(marker), "unexpected unredacted fields");
      resetMock([jsonResponse(200, { id: "privacy", status: "completed", text: "[redacted]", unredacted_utterances: [null] })]);
      const nullEntry = await callTool(client, "get_transcript", { transcript_id: "privacy" }, "k");
      assert("a null unredacted utterance is skipped", !nullEntry.isError, JSON.stringify(nullEntry));
    } finally {
      console.log = saved;
    }
    assert("unredacted content stays out of tool logs", logs.some(line => line.includes("tool_call")) &&
      !logs.join("").includes(marker), "unexpected logging");
  });

  // #195. get_transcript preserves unredacted_utterances, unredacted_words, audio_channels, and renders domain_used.
  await withClientServer(async (client) => {
    const id = "55517222-f677-48a6-9287-39c0aafd9ac1";
    const source = Object.freeze({
      id,
      status: "completed" as const,
      text: "[PERSON_NAME] called.",
      audio_channels: 2,
      metadata: { domain_used: "medical-v1" },
      utterances: Object.freeze([
        Object.freeze({
          speaker: "1A",
          text: "[PERSON_NAME] called.",
          start: 0,
          end: 1200,
          words: Object.freeze([
            Object.freeze({ text: "[PERSON_NAME]", start: 0, end: 400, confidence: 0.99, speaker: "1A" }),
          ]),
        }),
      ]),
      unredacted_text: "Alice Smith called.",
      unredacted_utterances: Object.freeze([
        Object.freeze({
          speaker: "1A",
          text: "Alice Smith called.",
          start: 0,
          end: 1200,
          words: Object.freeze([
            Object.freeze({ text: "Alice", start: 0, end: 200, confidence: 0.99, speaker: "1A" }),
            Object.freeze({ text: "Smith", start: 210, end: 400, confidence: 0.99, speaker: "1A" }),
          ]),
        }),
      ]),
      unredacted_words: Object.freeze([
        Object.freeze({ text: "Alice", start: 0, end: 200, confidence: 0.99, speaker: "1A" }),
        Object.freeze({ text: "Smith", start: 210, end: 400, confidence: 0.99, speaker: "1A" }),
      ]),
    });
    const before = JSON.stringify(source);

    resetMock([Object.assign(jsonResponse(200, source), { json: async () => source })]);
    const noWords = await callTool(client, "get_transcript", { transcript_id: id }, "k");
    const scNoWords = noWords.structuredContent as Record<string, unknown>;
    const textNoWords = noWords.content?.[0]?.text ?? "";
    const unredactedU = scNoWords.unredacted_utterances as Array<Record<string, unknown>> | undefined;
    assert(
      "#195 without include_words: audio_channels, domain_used, and unredacted_utterances survive without word timings",
      !noWords.isError &&
        scNoWords.audio_channels === 2 &&
        Array.isArray(unredactedU) &&
        unredactedU.length === 1 &&
        unredactedU[0]?.text === "Alice Smith called." &&
        !("words" in (unredactedU[0] ?? {})) &&
        !("unredacted_words" in scNoWords) &&
        textNoWords.includes("audio_channels=2") &&
        textNoWords.includes("domain_used=medical-v1") &&
        textNoWords.includes("--- unredacted_utterances") &&
        textNoWords.includes("[1A] 0:00–0:01: Alice Smith called.") &&
        !textNoWords.includes("--- unredacted_words"),
      `keys=${Object.keys(scNoWords).join(",")} text=${textNoWords}`
    );
    assert("#195 source record is not mutated", JSON.stringify(source) === before);

    resetMock([Object.assign(jsonResponse(200, source), { json: async () => source })]);
    const withWords = await callTool(client, "get_transcript", { transcript_id: id, include_words: true }, "k");
    const scWords = withWords.structuredContent as Record<string, unknown>;
    const textWords = withWords.content?.[0]?.text ?? "";
    const unredactedUWithWords = scWords.unredacted_utterances as Array<{ words?: unknown[] }> | undefined;
    assert(
      "#195 with include_words: unredacted_utterances retain nested words",
      !withWords.isError &&
        unredactedUWithWords?.[0]?.words?.length === 2 &&
        textWords.includes("--- unredacted_words") &&
        textWords.includes("[1A] 0–200: Alice"),
      textWords
    );

    resetMock([
      jsonResponse(200, {
        id,
        status: "completed",
        text: "[PERSON_NAME] called.",
        unredacted_text: "Alice Smith called.",
        unredacted_words: [{ text: "Alice", start: 0, end: 200, confidence: 0.99, speaker: null }],
      }),
    ]);
    const topWords = await callTool(client, "get_transcript", { transcript_id: id, include_words: true }, "k");
    const scTop = topWords.structuredContent as Record<string, unknown>;
    const textTop = topWords.content?.[0]?.text ?? "";
    assert(
      "#195 with include_words and no unredacted_utterances: top-level unredacted_words are returned and rendered",
      !topWords.isError &&
        Array.isArray(scTop.unredacted_words) &&
        (scTop.unredacted_words as unknown[]).length === 1 &&
        textTop.includes("--- unredacted_words") &&
        textTop.includes("0–200: Alice") &&
        !textTop.includes("[null]"),
      textTop
    );
  });

  for (const redactedAudioUrl of [null, ""]) {
    await withClientServer(async (client) => {
      resetMock([
        jsonResponse(200, { id: "txn-redacted-null", status: "completed", text: "hi", redact_pii_audio: true }),
        jsonResponse(200, { status: "processing", redacted_audio_url: redactedAudioUrl }),
      ]);
      const result = await callTool(client, "get_transcript", { transcript_id: "txn-redacted-null" }, "k");
      const text = result.content?.[0]?.text ?? "";
      assert(
        `66. redacted_audio_url=${JSON.stringify(redactedAudioUrl)} reports redacted_audio_pending and next_step`,
        result.isError !== true &&
          result.structuredContent?.redacted_audio_pending === true &&
          result.structuredContent?.redacted_audio_url === undefined &&
          typeof result.structuredContent?.next_step === "string" &&
          text.includes("redacted audio not ready yet"),
        `structured=${JSON.stringify(result.structuredContent)} text=${text}`
      );
    });
  }

  for (const tool of ["submit_transcript", "understand_transcript"] as const) {
    for (const field of ["name", "role"]) {
      const opposite = field === "name" ? "role" : "name";
      for (const invalid of [{ [field]: "  " }, { [opposite]: "Host" }, {}]) {
        await withClientServer(async (client) => {
          resetMock([]);
          const result = await callTool(client, tool, {
            ...(tool === "submit_transcript" ? { audio_url: "https://example.com/x.mp3", speaker_labels: true } : { transcript_id: "txn-id" }),
            speech_understanding: { request: { speaker_identification: {
              speaker_type: field, speakers: [{ [field]: "Pat" }, invalid],
            } } },
          }, "k");
          assert(tool + " validates " + field + " for " + JSON.stringify(invalid), result.isError === true && calls.length === 0 &&
            !!result.content?.[0]?.text?.includes("speakers[1]." + field));
        });
      }
    }
  }

  for (const tool of ["submit_transcript", "understand_transcript"] as const) {
    for (const hints of [{ speakers: [{ name: "Pat", team: "Sales" }] }, { known_values: ["Pat"] }, {}]) {
      await withClientServer(async (client) => {
        resetMock([jsonResponse(200, { id: "txn-id", status: "queued" })]);
        const identification = { speaker_type: "name", ...hints };
        const result = await callTool(client, tool, {
          ...(tool === "submit_transcript" ? { audio_url: "https://example.com/x.mp3", speaker_labels: true } : { transcript_id: "txn-id" }),
          speech_understanding: { request: { speaker_identification: identification } },
        }, "k");
        const sent = JSON.parse(calls[0]?.body ?? "{}");
        assert(tool + " preserves speaker metadata", !result.isError && calls.length === 1 &&
          JSON.stringify(sent.speech_understanding?.request?.speaker_identification) === JSON.stringify(identification));
      });
    }
  }

  for (const tool of ["submit_transcript", "understand_transcript"] as const) {
    const source =
      tool === "submit_transcript"
        ? { audio_url: "https://example.com/x.mp3", speaker_labels: true }
        : { transcript_id: "txn-id" };

    for (const hints of [
      { speakers: [{ name: "Pat", role: "Host" }, { name: "Sam" }, { role: "Guest" }] },
      {},
    ]) {
      await withClientServer(async (client) => {
        resetMock([jsonResponse(200, { id: "txn-id", status: "queued" })]);
        const identification = { speaker_type: "name_role", ...hints };
        const result = await callTool(client, tool, {
          ...source,
          speech_understanding: { request: { speaker_identification: identification } },
        }, "k");
        const sent = JSON.parse(calls[0]?.body ?? "{}");
        assert(
          `#66 ${tool} sends name_role with ${JSON.stringify(hints)}`,
          !result.isError && calls.length === 1 &&
            JSON.stringify(sent.speech_understanding?.request?.speaker_identification) === JSON.stringify(identification),
          `calls=${calls.length} text=${result.content?.[0]?.text ?? ""}`
        );
      });
    }

    for (const invalid of [{}, { name: " ", role: "" }, { description: "Asks the questions" }]) {
      await withClientServer(async (client) => {
        resetMock([]);
        const result = await callTool(client, tool, {
          ...source,
          speech_understanding: { request: { speaker_identification: {
            speaker_type: "name_role", speakers: [{ name: "Pat" }, invalid],
          } } },
        }, "k");
        const text = result.content?.[0]?.text ?? "";
        assert(
          `#66 ${tool} refuses a name_role speaker with neither name nor role: ${JSON.stringify(invalid)}`,
          result.isError === true && calls.length === 0 && text.includes("speakers[1]") && text.includes("name or role"),
          `calls=${calls.length} text=${text}`
        );
      });
    }
  }

  // #341 isOwnUploadLink blocks unspecified bind addresses 0.0.0.0 and [::]
  {
    await withClientServer(async (client) => {
      for (const uploadUrl of [
        "http://0.0.0.0:3000/upload/tok123",
        "http://[::]:3000/upload/tok123",
      ]) {
        resetMock([]);
        const res = await callTool(client, "submit_transcript", { audio_url: uploadUrl }, "k");
        assert(
          `#341 audio_url on ${new URL(uploadUrl).host} is refused before calling AssemblyAI`,
          res.isError === true && calls.length === 0 && (res.content?.[0]?.text ?? "").includes("create_upload_url"),
          `isError=${res.isError} calls=${calls.length} text=${res.content?.[0]?.text ?? ""}`
        );
        resetMock([]);
        const wh = await callTool(client, "submit_transcript", { audio_url: "https://example.com/a.mp3", webhook_url: uploadUrl }, "k");
        assert(
          `#341 webhook_url on ${new URL(uploadUrl).host} is refused before calling AssemblyAI`,
          wh.isError === true && calls.length === 0 && (wh.content?.[0]?.text ?? "").includes("upload link"),
          `isError=${wh.isError} calls=${calls.length} text=${wh.content?.[0]?.text ?? ""}`
        );
      }
    });
  }

  {
    const prevPublic = process.env.PUBLIC_HOSTS;
    const prevVercel = process.env.VERCEL_URL;
    process.env.PUBLIC_HOSTS = "custom-mcp.example.com";
    process.env.VERCEL_URL = "preview-123.vercel.app";
    try {
      await withClientServer(async (client) => {
        for (const uploadUrl of [
          "https://custom-mcp.example.com/upload/tok123",
          "https://preview-123.vercel.app/upload/tok123",
          "http://127.0.0.1:3000/upload/tok123",
        ]) {
          resetMock([]);
          const res = await callTool(client, "submit_transcript", { audio_url: uploadUrl }, "k");
          const text = res.content?.[0]?.text ?? "";
          assert(
            `66. upload link on ${new URL(uploadUrl).host} is refused before calling AssemblyAI`,
            res.isError === true && text.includes("create_upload_url") && calls.length === 0,
            `isError=${res.isError} calls=${calls.length} text=${text}`
          );
        }
      });
    } finally {
      if (prevPublic === undefined) delete process.env.PUBLIC_HOSTS;
      else process.env.PUBLIC_HOSTS = prevPublic;
      if (prevVercel === undefined) delete process.env.VERCEL_URL;
      else process.env.VERCEL_URL = prevVercel;
    }
  }

  for (const include_words of [true, false]) {
    await withClientServer(async (client) => {
      resetMock([jsonResponse(200, {
        id: "txn-word-only", status: "completed", text: null,
        words: [{ text: "Hello", start: 0, end: 100, confidence: 1 }],
      })]);
      const result = await callTool(client, "get_transcript", { transcript_id: "txn-word-only", include_words }, "k");
      assert("word evidence prevents a no-speech claim with include_words=" + include_words,
        !result.isError && !result.content?.[0]?.text?.includes("No speech was transcribed") &&
        Array.isArray(result.structuredContent?.words) === include_words);
    });
  }

  // 66. structuredContent.style says "custom" whenever custom_prompt replaced the style prompt (issue #217)
  for (const [label, args, expected] of [
    ["only custom_prompt", { custom_prompt: "List every price." }, "custom"],
    ["style=headline with custom_prompt", { style: "headline", custom_prompt: "List every price." }, "custom"],
    ["style=custom with custom_prompt", { style: "custom", custom_prompt: "List every price." }, "custom"],
    ["style=headline with a blank custom_prompt", { style: "headline", custom_prompt: "   " }, "headline"],
    ["no style and no custom_prompt", {}, "bullets"],
  ] as const) {
    await withClientServer(async (client) => {
      resetMock([jsonResponse(200, { choices: [{ message: { content: "- $40" } }] })]);
      const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-ai", ...args }, "k");
      assert(
        `66. ${label} reports style "${expected}"`,
        !result.isError && result.structuredContent?.style === expected,
        JSON.stringify(result.structuredContent)
      );
    });
  }

  // #295. A completed transcript can carry an API error (speech_threshold);
  // text-only clients must see it. Empty completed transcripts without error
  // stay a bare status line (#251).
  const thresholdError =
    "Audio speech threshold 0.12 is below the requested speech threshold value 0.5";
  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-threshold",
        status: "completed",
        text: null,
        error: thresholdError,
        audio_duration: 42,
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-threshold" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "#295 completed transcript with error renders error in text",
      result.isError !== true &&
        text ===
          `status=completed transcript_id=txn-threshold audio_duration=42s error="${thresholdError}"`,
      `payload: ${text}`
    );
    assert(
      "#295 completed transcript with error keeps structuredContent.error",
      result.structuredContent?.status === "completed" &&
        result.structuredContent?.error === thresholdError &&
        result.structuredContent?.text === null,
      JSON.stringify(result.structuredContent)
    );
    assert(
      "#295 completed transcript with error does not invent a text section",
      !text.includes("--- text ---"),
      `payload: ${text}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-ok",
        status: "completed",
        text: "hello world",
        audio_duration: 5,
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-ok" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "#295 completed transcript without error omits error from text",
      result.isError !== true &&
        text === "status=completed transcript_id=txn-ok audio_duration=5s\n\n--- text ---\nhello world" &&
        !("error" in (result.structuredContent ?? {})),
      `payload: ${text}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-empty",
        status: "completed",
        text: "",
        audio_duration: 12,
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-empty" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "empty completed transcript explains there is no speech",
      result.isError !== true &&
        text.startsWith("status=completed transcript_id=txn-empty audio_duration=12s") && text.includes("No speech was transcribed") &&
        result.structuredContent?.text === "" &&
        !("error" in (result.structuredContent ?? {})),
      `payload: ${text}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([]);
    const result = await callTool(client, "submit_transcript", {
      audio_url: "https://example.com/x.mp3", redact_pii: true, redact_pii_audio: false, redact_pii_audio_options: { override_audio_redaction_method: "silence" },
    }, "k");
    assert("redact_pii_audio required for options", result.isError === true && calls.length === 0 &&
      !!result.content?.[0]?.text?.includes("redact_pii_audio: true"));
  });

  for (const emptyError of ["", null] as const) {
    await withClientServer(async (client) => {
      resetMock([
        jsonResponse(200, {
          id: "txn-empty-error",
          status: "completed",
          text: null,
          error: emptyError,
          audio_duration: 8,
        }),
      ]);
      const result = await callTool(client, "get_transcript", { transcript_id: "txn-empty-error" }, "k");
      const text = result.content?.[0]?.text ?? "";
      assert(
        `#295 completed transcript with error=${JSON.stringify(emptyError)} omits error from text`,
        result.isError !== true &&
          text.startsWith("status=completed transcript_id=txn-empty-error audio_duration=8s") && text.includes("No speech was transcribed") &&
          !text.includes("error="),
        `payload: ${text}`
      );
      assert(
        `#295 completed transcript with error=${JSON.stringify(emptyError)} keeps structuredContent`,
        emptyError === null
          ? result.structuredContent?.error === null
          : result.structuredContent?.error === "",
        JSON.stringify(result.structuredContent)
      );
    });
  }

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-threshold-error",
        status: "error",
        text: null,
        error: thresholdError,
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-threshold-error" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "#295 status=error still renders quoted error",
      result.isError !== true &&
        text === `status=error transcript_id=txn-threshold-error error="${thresholdError}"` &&
        result.structuredContent?.error === thresholdError,
      `payload: ${text}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([jsonResponse(200, { id: "txn-error-blank", status: "error" })]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-error-blank" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "#295 status=error without error still renders error=\"\"",
      result.isError !== true && text === 'status=error transcript_id=txn-error-blank error=""',
      `payload: ${text}`
    );
  });

  await withClientServer(async (client) => {
    resetMock([
      jsonResponse(200, {
        id: "txn-threshold-text",
        status: "completed",
        text: " leftover speech",
        error: thresholdError,
        audio_duration: 42,
      }),
    ]);
    const result = await callTool(client, "get_transcript", { transcript_id: "txn-threshold-text" }, "k");
    const text = result.content?.[0]?.text ?? "";
    assert(
      "#295 completed transcript with text and error renders both",
      result.isError !== true &&
        text.includes(`error="${thresholdError}"`) &&
        text.includes("--- text ---") &&
        text.includes(" leftover speech"),
      `payload: ${text}`
    );
  });

  {
    await withClientServer(async (client) => {
      for (const [tool, args] of [
        ["submit_transcript", { audio_url: "https://example.com/a.mp3" }],
        ["delete_transcript", { transcript_id: "txn-429" }],
      ] as const) {
        for (const [delay, expected] of [
          ["0", "Wait 0 seconds"],
          ["Sun, 06 Nov 1994 08:49:37 GMT", "Wait 0 seconds"],
          ["1", "Wait 1 second before"],
          ["42", "Wait 42 seconds"],
          [null, "Wait before"],
          ["wait 10", "Wait before"],
          ["9".repeat(310), "Wait before"],
        ] as const) {
          const headers = new Headers({ "Content-Type": "application/json" });
          if (delay !== null) headers.set("Retry-After", delay);
          resetMock([new Response('{"error":"Too many requests"}', { status: 429, headers })]);
          const result = await callTool(client, tool, args, "k");
          const text = result.content?.[0]?.text ?? "";
          assert(
            `#324 ${tool} handles Retry-After=${delay} without retrying`,
            result.isError === true && text.includes(expected) && calls.length === 1,
            text
          );
        }
      }

      const originalNow = Date.now;
      const originalTZ = process.env.TZ;
      try {
        process.env.TZ = "America/Los_Angeles";
        Date.now = () => Date.UTC(2025, 0, 5, 12, 0, 0);
        for (const date of ["Sunday, 05-Jan-25 12:00:30 GMT", "Sun Jan  5 12:00:30 2025"]) {
          resetMock([new Response("{}", { status: 429, headers: { "Retry-After": date } })]);
          const result = await callTool(client, "delete_transcript", { transcript_id: "txn-429" }, "k");
          const text = result.content?.[0]?.text ?? "";
          assert(
            `#324 interprets ${date} as GMT outside UTC`,
            result.isError === true && text.includes("Wait 30 seconds") && calls.length === 1,
            text
          );
        }
      } finally {
        Date.now = originalNow;
        if (originalTZ === undefined) delete process.env.TZ;
        else process.env.TZ = originalTZ;
      }
    });
  }

  // 66. dropped 4xx error bodies preserve 401/404/429 handling in handleToolError
  {
    const droppedBody = (status: number) =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new TypeError("terminated"));
          },
        }),
        { status }
      );
    await withClientServer(async (client) => {
      resetMock([droppedBody(401)]);
      const auth = await callTool(client, "get_transcript", { transcript_id: "txn-401" }, "k");
      assert(
        "66. dropped 401 body still surfaces REJECTED_KEY_MESSAGE",
        auth.isError === true && (auth.content?.[0]?.text ?? "").includes("rejected the API key (401)"),
        auth.content?.[0]?.text
      );
      resetMock([droppedBody(429)]);
      const rl = await callTool(client, "get_transcript", { transcript_id: "txn-429" }, "k");
      assert(
        "66. dropped 429 body still surfaces 60s rateLimitMessage",
        rl.isError === true && (rl.content?.[0]?.text ?? "").includes("60 seconds"),
        rl.content?.[0]?.text
      );
      resetMock([droppedBody(404)]);
      const del = await callTool(client, "delete_transcript", { transcript_id: "txn-404" }, "k");
      assert(
        "66. dropped 404 body on delete_transcript still surfaces notFoundMessage",
        del.isError === true && (del.content?.[0]?.text ?? "").includes("already deleted or not found"),
        del.content?.[0]?.text
      );
    });
  }

  {
    await withClientServer(async (client) => {
      for (const value of ["wait 10", "retry 5", "9".repeat(310)]) {
        resetMock([new Response("{}", { status: 429, headers: { "Retry-After": value } })]);
        const result = await callTool(client, "get_transcript", { transcript_id: "txn-rl-invalid" }, "k");
        const text = result.content?.[0]?.text ?? "";
        assert("#320 malformed or excessive delay uses fallback", result.isError === true && text.includes("~60 seconds"), text);
      }
      resetMock([
        new Response(JSON.stringify({ error: "rate limited" }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "0" },
        }),
      ]);
      const zero = await callTool(client, "get_transcript", { transcript_id: "txn-rl-0" }, "k");
      const zeroText = zero.content?.[0]?.text ?? "";
      assert(
        "67. Retry-After: 0 does not fall back to ~60 seconds",
        zero.isError === true && !zeroText.includes("60 seconds") && /now|0 second/i.test(zeroText),
        zeroText
      );
      resetMock([
        new Response(JSON.stringify({ error: "rate limited" }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": new Date(Date.now() - 10_000).toUTCString() },
        }),
      ]);
      const past = await callTool(client, "get_transcript", { transcript_id: "txn-rl-past" }, "k");
      const pastText = past.content?.[0]?.text ?? "";
      assert(
        "67. past HTTP-date Retry-After does not fall back to ~60 seconds",
        past.isError === true && !pastText.includes("60 seconds") && /now|0 second/i.test(pastText),
        pastText
      );
    });
  }

  {
    await withClientServer(async (client) => {
      for (const [label, body] of [
        ["null", null],
        ["non-array object", { choices: { 0: { message: { content: "x" } } } }],
        ["string choices", { choices: "error" }],
      ] as const) {
        resetMock([jsonResponse(200, body)]);
        const result = await callTool(client, "summarize_transcript", { transcript_id: "txn-sum-bad" }, "k");
        const text = result.content?.[0]?.text ?? "";
        assert(
          `summarize_transcript rejects ${label} 200 response as invalid gateway response`,
          result.isError === true && /invalid response/i.test(text) && /may still have gone through/i.test(text) &&
            /could run it twice/i.test(text) && !/TypeError/i.test(text) && calls.length === 1,
          text
        );
      }
    });
  }

  {
    await withClientServer(async (client) => {
      for (const [label, body] of [
        ["null", null],
        ["array", []],
        ["string", "ok"],
      ] as const) {
        resetMock([jsonResponse(200, body)]);
        const result = await callTool(
          client,
          "understand_transcript",
          { transcript_id: "txn-und-bad", speech_understanding: { request: { action_items: {} } } },
          "k"
        );
        const text = result.content?.[0]?.text ?? "";
        assert(
          `understand_transcript rejects ${label} 200 response as invalid gateway response`,
          result.isError === true && /invalid response/i.test(text) && /may still have gone through/i.test(text) &&
            /could run it twice/i.test(text) && !/TypeError/i.test(text) && calls.length === 1,
          text
        );
      }
    });
  }

  // #239. 2xx responses that aren't valid records
  await withClientServer(async (client) => {
    resetMock([new Response("<html>proxy</html>", { status: 200 })]);
    const htmlSubmit = await callTool(client, "submit_transcript", { audio_url: "https://example.com/a.mp3" }, "k");
    const htmlText = htmlSubmit.content?.[0]?.text ?? "";
    assert(
      "#239 submit_transcript 200 HTML warns it may have gone through instead of raw SyntaxError",
      htmlSubmit.isError === true &&
        htmlText.includes("may still have gone through") &&
        !htmlText.includes("Unexpected token"),
      htmlText
    );

    resetMock([jsonResponse(200, {})]);
    const emptySubmit = await callTool(client, "submit_transcript", { audio_url: "https://example.com/a.mp3" }, "k");
    const emptySubmitText = emptySubmit.content?.[0]?.text ?? "";
    assert(
      "#239 submit_transcript 200 {} is an error, never transcript_id=undefined",
      emptySubmit.isError === true &&
        emptySubmitText.includes("may still have gone through") &&
        !emptySubmitText.includes("transcript_id=undefined"),
      emptySubmitText
    );

    resetMock([new Response("<html>deleted</html>", { status: 200 })]);
    const nonJsonDelete = await callTool(client, "delete_transcript", { transcript_id: "txn-del" }, "k");
    assert(
      "#239 delete_transcript treats any 2xx non-JSON body as deleted",
      nonJsonDelete.isError !== true && nonJsonDelete.structuredContent?.deleted === true,
      JSON.stringify(nonJsonDelete)
    );

    resetMock([new Response("", { status: 200 })]);
    const emptyGet = await callTool(client, "get_transcript", { transcript_id: "txn-1" }, "k");
    const emptyGetText = emptyGet.content?.[0]?.text ?? "";
    assert(
      "#239 get_transcript 200 empty body returns clean error instead of Unexpected end of JSON input",
      emptyGet.isError === true && !emptyGetText.includes("Unexpected end of JSON input"),
      emptyGetText
    );

    resetMock([jsonResponse(200, null)]);
    const nullGet = await callTool(client, "get_transcript", { transcript_id: "txn-1" }, "k");
    const nullGetText = nullGet.content?.[0]?.text ?? "";
    assert(
      "#239 get_transcript 200 null returns clean error instead of TypeError",
      nullGet.isError === true && !nullGetText.includes("Cannot read properties of null"),
      nullGetText
    );
  });

  globalThis.fetch = originalFetch;

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
