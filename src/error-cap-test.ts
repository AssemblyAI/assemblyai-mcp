/**
 * Error-body cap tests: error paths must not buffer an unbounded response body.
 *
 * Run with: npx tsx src/error-cap-test.ts
 *
 *   1. readErrorText truncates a 5MB error body to the cap
 *   2. readErrorText stops reading early instead of buffering the whole body
 *   3. readErrorText preserves small bodies exactly
 *   4. createSpeech keeps the `HTTP <status>: <first 500 chars>` format on a huge body
 */
import { AssemblyAIError, MAX_ERROR_BODY_BYTES, readErrorText, requestWithRetry, uploadFile } from "./assemblyai";
import { handleToolError } from "./tool-errors";
import { createSpeech, createTtsToken, TtsError } from "./tts";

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

const FIVE_MB = 5 * 1024 * 1024;
const CHUNK = 64 * 1024;

function countingBody(totalBytes: number, onBytes: (n: number) => void): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const n = Math.min(CHUNK, totalBytes - sent);
      sent += n;
      onBytes(n);
      controller.enqueue(new Uint8Array(n).fill(97));
    },
  });
}

const originalFetch = globalThis.fetch;

async function run() {
  console.log("Running error body cap tests…\n");

  const big = new Response(countingBody(FIVE_MB, () => {}), { status: 400 });
  const text = await readErrorText(big);
  assert(
    "5MB error body is truncated to the cap",
    Buffer.byteLength(text, "utf8") <= MAX_ERROR_BODY_BYTES,
    `got ${Buffer.byteLength(text, "utf8")} bytes`
  );
  assert("truncated body keeps the `a` prefix", text.startsWith("a".repeat(100)));

  let streamed = 0;
  const counted = new Response(countingBody(FIVE_MB, (n) => (streamed += n)), { status: 500 });
  await readErrorText(counted);
  assert(
    "reader cancels early instead of buffering the whole body",
    streamed <= MAX_ERROR_BODY_BYTES + CHUNK,
    `streamed ${streamed} bytes`
  );

  const original = new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(MAX_ERROR_BODY_BYTES + 1).fill(97)); },
  }), { status: 500 });
  const clone = original.clone();
  const cancelledRead = readErrorText(clone);
  const capped = await Promise.race([
    cancelledRead,
    new Promise<undefined>(r => setTimeout(() => r(undefined), 100)),
  ]);
  assert("an oversized cloned response returns without waiting for its unread sibling", capped?.length === MAX_ERROR_BODY_BYTES);
  void original.body?.cancel();
  await cancelledRead;

  for (const declared of [true, false]) {
    const src = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(declared ? 64 : 2048));
      },
    });
    const [b1, b2] = src.tee();
    globalThis.fetch = (async () =>
      new Response(b1, { status: 200, headers: declared ? { "content-length": String(FIVE_MB) } : {} })) as typeof fetch;
    const outcome = await Promise.race([
      createSpeech("test-key", { text: "hi", format: "mp3" }, { maxBytes: 1024 }).then(
        () => "unexpected-ok",
        (err: unknown) => (err instanceof Error ? err.name : String(err))
      ),
      new Promise<string>((r) => setTimeout(() => r("HUNG"), 500)),
    ]);
    assert(
      `createSpeech rejects oversized ${declared ? "declared" : "streamed"} audio without waiting on cancel()`,
      outcome === "AudioTooLargeError",
      outcome
    );
    void b2.cancel().catch(() => {});
  }

  for (const operation of ["uploadFile", "createSpeech"] as const) {
    const body = new ReadableStream<Uint8Array>({
      pull() { throw new Error("interrupted"); },
    });
    let cancelled = false;
    body.cancel = () => {
      cancelled = true;
      return new Promise<void>(() => {});
    };
    const status = operation === "uploadFile" ? 401 : 429;
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response(body, { status, headers: { "Retry-After": "12" } });
    };
    const request = operation === "uploadFile"
      ? uploadFile("test-key", new ArrayBuffer(1))
      : createSpeech("test-key", { text: "hi", format: "mp3" });
    const outcome = await Promise.race([
      request.catch((err: unknown) => err),
      new Promise<string>((resolve) => setTimeout(() => resolve("HUNG"), 500)),
    ]);
    assert(
      `${operation} preserves ${status} without waiting on failed body cancellation`,
      cancelled && calls === 1 && outcome instanceof AssemblyAIError && outcome.status === status &&
        (operation === "uploadFile" || (outcome instanceof TtsError && outcome.retryAfterSeconds === 12)),
      String(outcome)
    );
  }

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: "e".repeat(2000) }), { status: 400 })) as typeof fetch;
  try {
    await createTtsToken("test-key", 300, 5000);
    assert("oversized token JSON error throws", false);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    assert("createTtsToken caps JSON error message to 500 chars", msg === `HTTP 400: ${"e".repeat(500)}`, `len=${msg.length}`);
  }
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: "   ", message: "real token error" }), { status: 400 })) as typeof fetch;
  try {
    await createTtsToken("test-key", 300, 5000);
    assert("blank token JSON error throws", false);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    assert("createTtsToken skips blank error field and falls through to message", msg === "HTTP 400: real token error", msg);
  }

  let assemblyBytes = 0;
  globalThis.fetch = (async () => new Response(countingBody(FIVE_MB, n => { assemblyBytes += n; }), { status: 400 })) as typeof fetch;
  try {
    await requestWithRetry("test-key", "GET", "/v2/transcript/test", undefined, 1);
    assert("AssemblyAI error path throws", false);
  } catch (error) {
    assert("the active AssemblyAI retry path caps upstream error bodies", assemblyBytes <= MAX_ERROR_BODY_BYTES + 2 * CHUNK,
      `streamed ${assemblyBytes} bytes`);
  }

  const smallBody = JSON.stringify({ error: "bad voice" });
  assert(
    "small bodies are preserved exactly",
    (await readErrorText(new Response(smallBody, { status: 400 }))) === smallBody
  );

  for (const [body, checkMsg, checkDetail] of [
    [{ error: [] }, '{"error":[]}', undefined],
    [{ error: {} }, '{"error":{}}', undefined],
    [{ error: "   " }, '{"error":"   "}', undefined],
    [{ error: false, message: "Real error" }, "Real error", undefined],
  ] as const) {
    globalThis.fetch = async () => new Response(JSON.stringify(body), { status: 400 });
    let err: unknown;
    try {
      await requestWithRetry("test-key", "GET", "/v2/transcript/x", undefined, 1);
    } catch (e) {
      err = e;
    }
    assert(
      `errorFromText preserves useful text for ${JSON.stringify(body)}`,
      err instanceof AssemblyAIError && err.message === `HTTP 400: ${checkMsg}` && err.detail === checkDetail,
      String(err) + ` detail=${(err as AssemblyAIError)?.detail}`
    );
  }

  const huge = "x".repeat(FIVE_MB);
  globalThis.fetch = (async () => new Response(huge, { status: 400 })) as typeof fetch;
  try {
    await createSpeech(process.env.ASSEMBLYAI_API_KEY ?? "test-key", { text: "hi", format: "mp3" });
    assert("huge TTS error body throws", false);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    assert(
      "TTS error keeps `HTTP <status>: <first 500 chars>` format",
      message === `HTTP 400: ${"x".repeat(500)}`,
      `got ${message.length} chars`
    );
  }

  for (const [body, expected, message = "API error"] of [
    [{ message: "validation failed", detail: [{ loc: ["body", "audio_url"], msg: "required" }] },
      "body.audio_url: required", "validation failed"],
    [{ error: { reason: "unsupported model" } }, "unsupported model"],
    [{ detail: [{ code: "invalid", field: "audio_url" }] }, "audio_url: invalid"],
    [{ error: { unknown: "x".repeat(600) } }, JSON.stringify({ unknown: "x".repeat(600) }).slice(0, 500)],
    [{ error: {}, message: "useful message" }, "useful message"],
    [{ error: { custom: "invalid", input: "private", api_key: "secret" } }, '{"custom":"invalid"}'],
    [{ error: true }, "true"],
    [{ error: true, message: "invalid field" }, "true; invalid field"],
    [{ detail: false }, "false"],
    [{ message: 98765 }, "98765"],
    [{ detail: 98766 }, "98766"],
    [{ error: "plain string" }, undefined, "plain string"],
    [{ detail: [{ loc: ["body", "speech_models", 0], msg: "Invalid model" }] }, "body.speech_models.0: Invalid model"],
    [{ error: { code: "bad_request", message: "Invalid audio_url scheme" } }, "Invalid audio_url scheme"],
    [{ error: { code: "bad_param", field: "audio_url" } }, "audio_url: bad_param"],
    [{ error: { code: "invalid" }, message: "Invalid field" }, "Invalid field"],
    [{ code: "invalid_request" }, "invalid_request"],
    [{ code: "invalid_request", errors: [{ field: "audio_url", message: "Invalid URL" }] },
      "invalid_request; audio_url: Invalid URL"],
    [{ code: "invalid_request", errors: ["audio_url required"] }, "invalid_request; audio_url required"],
    [{ code: "invalid_request", title: "Bad", reason: "unsupported model" },
      "invalid_request; Bad; unsupported model"],
    [{ code: "invalid_request", errors: { message: "required", audio_url: "Invalid URL", token: "private-input-marker" } },
      'invalid_request; {"message":"required","audio_url":"Invalid URL"}'],
    [{ code: "invalid_request", errors: { audio_url: "required", input: "private-input-marker" } },
      'invalid_request; {"audio_url":"required"}'],
    [{ code: "invalid_request", reason: "x".repeat(600) }, ("invalid_request; " + "x".repeat(600)).slice(0, 500)],
    [{ error: {}, metadata: { errors: ["private reason"] } }, "private reason"],
  ] as const) {
    globalThis.fetch = async () => new Response(JSON.stringify(body), {
      status: 422, headers: { "Retry-After": "12" },
    });
    try {
      await requestWithRetry("test-key", "POST", "/v2/transcript", {}, 1);
      assert("validation error throws", false);
    } catch (err) {
      assert(`readable error with status and retry delay: ${expected}`,
        err instanceof AssemblyAIError && err.message === `HTTP 422: ${message}` && err.detail === expected &&
          (!expected || (!err.message.includes(expected) && !err.stack?.includes(expected))) &&
          err.status === 422 && err.retryAfterSeconds === 12, String(err));
      if (expected === "body.audio_url: required" || "code" in body) {
        const logs: string[] = [];
        const originalLog = console.log;
        let callerError: unknown;
        console.log = (line) => logs.push(String(line));
        try {
          handleToolError(err, {
            tool: "submit_transcript", apiKey: "test-key", start: Date.now(), errorEvent: "submit_error",
          });
        } catch (error) {
          callerError = error;
        } finally {
          console.log = originalLog;
        }
        assert("caller receives validation detail and the original retry delay",
          callerError instanceof AssemblyAIError && callerError.status === 422 &&
            callerError.message === `HTTP 422: ${message} (${expected})` && callerError.retryAfterSeconds === 12,
          String(callerError));
        assert("validation details stay out of the error log",
          logs.length === 1 && !/invalid_request|audio_url|Invalid URL|Bad|unsupported model|private-input-marker|xxx/.test(logs.join("")));
      }
    }
  }

  const marker = "synthetic-marker";
  const cutOff = JSON.stringify({ errors: [marker, "x".repeat(MAX_ERROR_BODY_BYTES)] });
  for (const [name, body, detail] of [
    ["errors array", JSON.stringify({ errors: [marker] }), `{"errors":["${marker}"]}`],
    ["errors map", JSON.stringify({ errors: { audio_url: marker, token: "private" } }), `{"errors":{"audio_url":"${marker}"}}`],
    ["title only", JSON.stringify({ title: marker }), `{"title":"${marker}"}`],
    ["top-level array", JSON.stringify([{ msg: marker }]), `[{"msg":"${marker}"}]`],
    ["JSON string", JSON.stringify(marker), `"${marker}"`],
    ["JSON number", "1234567890", "1234567890"],
    ["JSON cut off at the body cap", cutOff, cutOff.slice(0, 500)],
    ...[null, true, false, -1.5].map((first) => {
      const text = JSON.stringify([first, marker, "x".repeat(MAX_ERROR_BODY_BYTES)]);
      return [`array starting with ${first} cut off at the body cap`, text, text.slice(0, 500)] as const;
    }),
    ["number cut off at the body cap", `${"1".repeat(MAX_ERROR_BODY_BYTES - 1)}e2`, "1".repeat(500)],
    ["array cut off before its first comma", `[1234567890${" ".repeat(MAX_ERROR_BODY_BYTES)},"${marker}"]`,
      `[1234567890${" ".repeat(489)}`],
    ["empty object", "{}", undefined],
  ] as const) {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response(body, { status: 422, headers: { "Retry-After": "12" } });
    };
    const logs: string[] = [];
    const originalLog = console.log;
    let callerError: unknown;
    try {
      await requestWithRetry("test-key", "POST", "/v2/transcript", {});
    } catch (err) {
      console.log = (line) => logs.push(String(line));
      try {
        handleToolError(err, {
          tool: "submit_transcript", apiKey: "test-key", start: Date.now(), errorEvent: "submit_error",
        });
      } catch (error) {
        callerError = error;
      } finally {
        console.log = originalLog;
      }
    }
    const logged = logs.join("");
    assert(`${name}: the log has only a generic status message`,
      logs.length === 1 && !logged.includes(marker) && JSON.parse(logged).error.message === "HTTP 422: API error",
      logged);
    assert(`${name}: the caller keeps the detail, status and retry delay after one call`,
      calls === 1 && callerError instanceof AssemblyAIError && callerError.status === 422 &&
        callerError.retryAfterSeconds === 12 &&
        callerError.message === (detail ? `HTTP 422: API error (${detail})` : "HTTP 422: API error"),
      String(callerError));
  }

  for (const text of ["upstream connect error", "[proxy] upstream connect error", "[2026-12-25 08:00:00] upstream connect error"]) {
    globalThis.fetch = async () => new Response(text, { status: 422 });
    const plain = await requestWithRetry("test-key", "GET", "/v2/transcript/test", undefined, 1).catch((err: unknown) => err);
    assert(`a plain-text error body stays in the message: ${text}`,
      plain instanceof AssemblyAIError && plain.message === `HTTP 422: ${text}` && plain.detail === undefined,
      String(plain));
  }

  const echoed = `private words\nsecond line ${marker}`;
  for (const [name, body, message, detail] of [
    ["message", JSON.stringify({ message: echoed }), echoed, undefined],
    ["error", JSON.stringify({ error: echoed }), echoed, undefined],
    ["detail", JSON.stringify({ detail: echoed }), echoed, undefined],
    ["message with a structured detail", JSON.stringify({ message: echoed, detail: [{ msg: "required" }] }), echoed, "required"],
    ["plain text", echoed, echoed, undefined],
    ["plain text with replacement patterns", `$& $' ${echoed}`, `$& $' ${echoed}`, undefined],
  ] as const) {
    for (const status of [400, 401, 404, 429, 500]) {
      globalThis.fetch = async () => new Response(body, { status });
      const upstream = await requestWithRetry("test-key", "POST", "/v1/chat/completions", {}, 1).catch((err: unknown) => err);
      const logs: string[] = [];
      const originalLog = console.log;
      let callerError: unknown;
      console.log = (line) => logs.push(String(line));
      try {
        handleToolError(upstream, {
          tool: "summarize_transcript", apiKey: "test-key", start: Date.now(), errorEvent: "llm_gateway_error",
        });
      } catch (error) {
        callerError = error;
      } finally {
        console.log = originalLog;
      }
      const logged = logs.join("");
      const { error } = JSON.parse(logged) as { error: { name: string; message: string; stack: string } };
      assert(`${status} ${name}: the log has the status and stack frames, not the upstream text`,
        logs.length === 1 && !/private words|second line|synthetic-marker/.test(logged) &&
          error.name === "AssemblyAIError" && error.message === `HTTP ${status}: API error` &&
          error.stack.includes(`HTTP ${status}: API error\n    at `),
        logged);
      if (status !== 401) {
        assert(`${status} ${name}: the caller still gets the upstream text`,
          callerError instanceof AssemblyAIError && callerError.status === status &&
            callerError.message === `HTTP ${status}: ${message}${detail ? ` (${detail})` : ""}`,
          String(callerError));
      }
    }
  }

  globalThis.fetch = originalFetch;
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
