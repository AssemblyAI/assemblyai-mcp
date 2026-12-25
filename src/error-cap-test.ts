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
import { MAX_ERROR_BODY_BYTES, readErrorText, requestWithRetry } from "./assemblyai";
import { createSpeech, TtsError } from "./tts";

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
    const { AssemblyAIError, uploadFile } = await import("./assemblyai");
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

  globalThis.fetch = originalFetch;
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
