/**
 * Offline transport regressions, including real HTTP bodies cut off after
 * headers. No API key or external service is used.
 */
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { test } from "node:test";

interface Reply {
  status: number;
  body: string;
  drop?: boolean;
}

const originalFetch = globalThis.fetch;
let replies: Reply[] = [];
let requests: Array<{ method: string; url: string }> = [];
let interruptedResponse: ServerResponse | undefined;
const server = createServer((req, res) => {
  requests.push({ method: req.method!, url: req.url! });
  const reply = replies.shift();
  if (!reply) {
    res.writeHead(500).end("Unexpected request");
    return;
  }
  res.writeHead(reply.status, { "Content-Type": "application/json" });
  if (reply.drop) {
    interruptedResponse = res;
    res.write(reply.body);
  } else {
    res.end(reply.body);
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert(address && typeof address !== "string");
const baseUrl = `http://127.0.0.1:${address.port}`;
// Set before importing so the real public helper uses the loopback server.
const previousBaseUrl = process.env.ASSEMBLYAI_BASE_URL;
process.env.ASSEMBLYAI_BASE_URL = baseUrl;
const {
  AssemblyAIError, getTranscript, getRedactedAudio, deleteTranscript,
  submitTranscript, uploadFile, requestWithRetry, withRequestKeyProbes,
} = await import("./assemblyai");
if (previousBaseUrl === undefined) delete process.env.ASSEMBLYAI_BASE_URL;
else process.env.ASSEMBLYAI_BASE_URL = previousBaseUrl;
const { summarizeViaLlmGateway, understandTranscript } = await import("./llm-gateway");

const success = '{"id":"txn-retry","status":"completed","text":"recovered"}';
const get = () => getTranscript("test-key", "txn-retry");
const isTransportError = (err: unknown) =>
  err instanceof AssemblyAIError && err.status === 502;

function failedBody(status: number): Response {
  let partialSent = false;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!partialSent) {
        partialSent = true;
        controller.enqueue(new TextEncoder().encode('{"partial":'));
      } else {
        controller.error(new TypeError("body connection reset"));
      }
    },
  }), { status });
}

function mock(responses: Array<() => Response>) {
  let count = 0;
  globalThis.fetch = (async () => {
    count++;
    assert(responses.length > 0, "unexpected retry");
    return responses.shift()!();
  }) as typeof fetch;
  return () => count;
}

function realHttp(responses: Reply[]) {
  replies = [...responses];
  requests = [];
  interruptedResponse = undefined;
  globalThis.fetch = (async (input, init) => {
    const response = await originalFetch(input, init);
    // Synchronize on real fetch resolving the headers, not a timing guess:
    // the next body read sees an actual socket drop, never a fetch rejection.
    const interrupted = interruptedResponse;
    interruptedResponse = undefined;
    interrupted?.destroy();
    return response;
  }) as typeof fetch;
}

try {
  for (const status of [200, 503]) {
    await test(`body-stream ${status}: GET retries and recovers`, async () => {
      const count = mock([
        () => failedBody(status),
        () => new Response(success),
      ]);
      assert.equal((await get()).text, "recovered");
      assert.equal(count(), 2);
    });
    await test(`body-stream ${status}: GET exhausts three attempts as 502`, async () => {
      const count = mock(Array.from({ length: 3 }, () => () => failedBody(status)));
      await assert.rejects(get, isTransportError);
      assert.equal(count(), 3);
    });
  }

  for (const status of [401, 404, 429]) {
    await test(`body-stream ${status}: known 4xx never retries and preserves status`, async () => {
      const count = mock([() => failedBody(status)]);
      await assert.rejects(get, (err: unknown) => err instanceof AssemblyAIError && err.status === status);
      assert.equal(count(), 1);
    });
  }

  // #157. A write that fails before any response may still have gone through.
  const connectionReset = () => {
    throw Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
    });
  };
  const warnsNoResponse = (err: unknown) =>
    isTransportError(err) && /No response arrived/.test((err as Error).message) &&
    /may still have gone through/.test((err as Error).message) && /could run it twice/.test((err as Error).message);
  const warnsNothing = (err: unknown) =>
    err instanceof AssemblyAIError && !/gone through/.test(err.message);
  const writesBeforeResponse = [
    ["submit", () => submitTranscript("test-key", { audio_url: "https://example.com/a.mp3" })],
    ["summary", () => summarizeViaLlmGateway("test-key", { transcript_id: "txn-retry", prompt: "Summarize" })],
    ["understanding", () => understandTranscript("test-key", { transcript_id: "txn-retry", speech_understanding: { request: {} } })],
    ["delete", () => deleteTranscript("test-key", "txn-retry")],
  ] as const;
  for (const [name, call] of writesBeforeResponse) {
    await test(`#157 connection fails before any response: ${name} says it may have gone through`, async () => {
      const count = mock([connectionReset]);
      await assert.rejects(call, warnsNoResponse);
      assert.equal(count(), 1);
    });
    await test(`#157 same, inside a request's key probes (the /mcp route): ${name}`, async () => {
      const count = mock([connectionReset]);
      await assert.rejects(withRequestKeyProbes(async (_: void) => call())(undefined), warnsNoResponse);
      assert.equal(count(), 1);
    });
  }
  await test("#157 a GET that fails before any response retries and claims nothing", async () => {
    const count = mock([connectionReset, connectionReset, connectionReset]);
    await assert.rejects(get, (err: unknown) => isTransportError(err) && warnsNothing(err));
    assert.equal(count(), 3);
  });
  await test("#157 a write refused for lack of time sent nothing, and says so", async () => {
    const count = mock([]);
    await assert.rejects(
      () => requestWithRetry("test-key", "POST", "/v2/transcript", { audio_url: "x" }, 1, undefined, 500),
      (err: unknown) => err instanceof AssemblyAIError && err.status === 504 && /nothing was sent/.test(err.message) && warnsNothing(err),
    );
    assert.equal(count(), 0);
  });
  await test("#157 a write that got a 5xx before its body dropped claims nothing", async () => {
    mock([() => failedBody(503)]);
    await assert.rejects(() => submitTranscript("test-key", { audio_url: "https://example.com/a.mp3" }),
      (err: unknown) => isTransportError(err) && warnsNothing(err));
  });

  const singleAttemptCalls = [
    ["submit", () => submitTranscript("test-key", { audio_url: "https://example.com/a.mp3" })],
    ["summary", () => summarizeViaLlmGateway("test-key", { transcript_id: "txn-retry", prompt: "Summarize" })],
    ["understanding", () => understandTranscript("test-key", { transcript_id: "txn-retry", speech_understanding: { request: {} } })],
    ["delete", () => deleteTranscript("test-key", "txn-retry")],
    ["redacted audio", () => getRedactedAudio("test-key", "txn-retry")],
  ] as const;
  for (const [name, call] of singleAttemptCalls) {
    for (const status of [200, 503]) {
      await test(`body-stream ${status}: ${name} remains single-attempt`, async () => {
        const count = mock([() => failedBody(status)]);
        await assert.rejects(call, isTransportError);
        assert.equal(count(), 1);
      });
    }
  }

  const mayHaveGoneThrough = (err: unknown) =>
    isTransportError(err) && /may still have gone through/.test((err as Error).message) &&
    /could run it twice/.test((err as Error).message);
  const claimsNothing = (err: unknown) =>
    isTransportError(err) && !/gone through/.test((err as Error).message);
  for (const [name, call] of singleAttemptCalls) {
    if (name === "redacted audio") continue;
    await test(`#149 body-stream 200: ${name} says the accepted request may have gone through`, async () => {
      const count = mock([() => failedBody(200)]);
      await assert.rejects(call, mayHaveGoneThrough);
      assert.equal(count(), 1);
    });
    await test(`#149 body-stream 503: ${name} does not claim the request went through`, async () => {
      mock([() => failedBody(503)]);
      await assert.rejects(call, claimsNothing);
    });
  }
  await test("#149 body-stream 200: a GET that exhausts its attempts does not claim anything went through", async () => {
    mock(Array.from({ length: 3 }, () => () => failedBody(200)));
    await assert.rejects(get, claimsNothing);
  });
  await test("#149 body-stream 200: single-attempt redacted-audio GET does not claim anything went through", async () => {
    mock([() => failedBody(200)]);
    await assert.rejects(() => getRedactedAudio("test-key", "txn-retry"), claimsNothing);
  });

  await test("complete malformed success JSON is not retried", async () => {
    const count = mock([() => new Response('{"incomplete":')]);
    await assert.rejects(get, claimsNothing);
    assert.equal(count(), 1);
  });
  await test("complete 4xx retains HTTP status, message and gateway details", async () => {
    const count = mock([() => new Response(JSON.stringify({
      message: "invalid request body", metadata: { errors: ["specific reason"] },
    }), { status: 400 })]);
    await assert.rejects(get, (err: unknown) =>
      err instanceof AssemblyAIError && err.status === 400 &&
      err.message === "HTTP 400: invalid request body" && err.detail === "specific reason");
    assert.equal(count(), 1);
  });
  await test("complete 503 exhaustion retains HTTP error details", async () => {
    const count = mock(Array.from({ length: 3 }, () => () => new Response(
      '{"error":"unavailable","metadata":{"errors":["try later"]}}', { status: 503 },
    )));
    await assert.rejects(get, (err: unknown) =>
      err instanceof AssemblyAIError && err.status === 503 &&
      err.message === "HTTP 503: unavailable" && err.detail === "try later");
    assert.equal(count(), 3);
  });

  for (const status of [200, 503]) {
    await test(`real HTTP ${status} socket drop: getTranscript recovers`, async () => {
      realHttp([{ status, body: '{"partial":', drop: true }, { status: 200, body: success }]);
      assert.equal((await get()).text, "recovered");
      assert.deepEqual(requests, Array.from({ length: 2 }, () =>
        ({ method: "GET", url: "/v2/transcript/txn-retry" })));
      assert.equal(replies.length, 0);
    });
    await test(`real HTTP ${status} socket drops: getTranscript exhausts as 502`, async () => {
      realHttp(Array.from({ length: 3 }, () => ({ status, body: '{"partial":', drop: true })));
      await assert.rejects(get, isTransportError);
      assert.equal(requests.length, 3);
      assert.equal(replies.length, 0);
    });
  }
  await test("real HTTP complete success: one request", async () => {
    realHttp([{ status: 200, body: success }]);
    assert.equal((await get()).text, "recovered");
    assert.equal(requests.length, 1);
  });
  await test("real HTTP complete malformed JSON: no replay", async () => {
    realHttp([{ status: 200, body: '{"partial":' }]);
    await assert.rejects(get, claimsNothing);
    assert.equal(requests.length, 1);
  });
  await test("#239 invalid 2xx bodies: POST warns may-have-gone-through, GET rejects 502, DELETE succeeds", async () => {
    mock([() => new Response("<html>proxy</html>", { status: 200 })]);
    await assert.rejects(
      () => submitTranscript("test-key", { audio_url: "https://example.com/a.mp3" }),
      mayHaveGoneThrough,
    );
    mock([() => new Response("{}", { status: 200 })]);
    await assert.rejects(
      () => submitTranscript("test-key", { audio_url: "https://example.com/a.mp3" }),
      mayHaveGoneThrough,
    );
    mock([() => new Response("", { status: 200 })]);
    await assert.rejects(get, claimsNothing);
    mock([() => new Response("null", { status: 200 })]);
    await assert.rejects(get, claimsNothing);
    mock([() => new Response("deleted", { status: 200 })]);
    await deleteTranscript("test-key", "txn-retry");
  });
  for (const body of ['{"status":"completed"}', '{"id":"","status":"completed"}', '{"id":"txn-retry"}']) {
    await test(`#239 getTranscript rejects an incomplete record: ${body}`, async () => {
      const count = mock([() => new Response(body, { status: 200 })]);
      await assert.rejects(get, claimsNothing);
      assert.equal(count(), 1);
    });
  }
  await test("#239 a 304 is not reported as a successful delete", async () => {
    const count = mock([() => new Response(null, { status: 304 })]);
    await assert.rejects(() => deleteTranscript("test-key", "txn-retry"), claimsNothing);
    assert.equal(count(), 1);
  });
  for (const [name, call] of singleAttemptCalls) {
    if (name === "delete" || name === "redacted audio") continue;
    await test(`#239 non-JSON 200: ${name} warns once and is not retried`, async () => {
      const count = mock([() => new Response("<html>proxy</html>", { status: 200 })]);
      await assert.rejects(call, (err: unknown) =>
        mayHaveGoneThrough(err) && !/No response arrived/.test((err as Error).message));
      assert.equal(count(), 1);
    });
  }
  await test("real HTTP 404 socket drop: no replay and preserves 404 status", async () => {
    realHttp([{ status: 404, body: '{"error":', drop: true }]);
    await assert.rejects(get, (err: unknown) => err instanceof AssemblyAIError && err.status === 404);
    assert.equal(requests.length, 1);
  });
  await test("real HTTP POST socket drop: no replay", async () => {
    realHttp([{ status: 200, body: '{"id":', drop: true }]);
    await assert.rejects(
      () => submitTranscript("test-key", { audio_url: "https://example.com/a.mp3" }),
      mayHaveGoneThrough,
    );
    assert.deepEqual(requests, [{ method: "POST", url: "/v2/transcript" }]);
  });
  await test("503 Retry-After exceeding remaining budget stops retrying immediately", async () => {
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts++;
      return new Response("busy", { status: 503, headers: { "Retry-After": "30" } });
    }) as typeof fetch;
    await assert.rejects(
      () => requestWithRetry("test-key", "GET", "/v2/transcript/txn-retry", undefined, 3, baseUrl, 5000),
      (err: unknown) => err instanceof AssemblyAIError && err.status === 503 && err.retryAfterSeconds === 30,
    );
    assert.equal(attempts, 1);
  });
  // Timers fire at once and move Date.now by their delay. `waits` lists every delay scheduled, including timers cleared later.
  async function onFakeClock(fn: (waits: number[]) => Promise<void>) {
    const realNow = Date.now;
    const realSetTimeout = globalThis.setTimeout;
    const realRandom = Math.random;
    let now = realNow();
    const waits: number[] = [];
    Date.now = () => now;
    Math.random = () => 0.5;
    globalThis.setTimeout = ((cb: () => void, ms = 0) => {
      waits.push(ms);
      return realSetTimeout(() => {
        now += ms;
        cb();
      }, 0);
    }) as typeof setTimeout;
    try {
      await fn(waits);
    } finally {
      Date.now = realNow;
      Math.random = realRandom;
      globalThis.setTimeout = realSetTimeout;
    }
  }
  const hang = (signal: AbortSignal) => new Promise<Response>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  /** Each step answers one request; `hang` never sends headers. */
  function script(steps: Array<"hang" | (() => Response)>) {
    const signals: AbortSignal[] = [];
    globalThis.fetch = (async (_input, init) => {
      signals.push(init!.signal!);
      const step = steps.shift();
      assert(step, "unexpected request");
      return step === "hang" ? hang(init!.signal!) : step();
    }) as typeof fetch;
    return signals;
  }
  const ok = () => new Response(success);
  const read = (retries = 3, timeoutMs = 55_000) =>
    requestWithRetry<{ text: string }>("test-key", "GET", "/v2/transcript/txn-retry", undefined, retries, baseUrl, timeoutMs);

  await test("a GET with no response headers is abandoned after 10 s and sent again", () =>
    onFakeClock(async (waits) => {
      const signals = script(["hang", ok]);
      assert.equal((await read()).text, "recovered");
      assert.equal(signals.length, 2);
      assert.equal(signals[0]!.aborted, true);
      assert.deepEqual(waits, [10_000, 375, 10_000]);
    }));
  await test("the third GET attempt has no header limit and keeps the remaining budget", () =>
    onFakeClock(async (waits) => {
      const signals = script(["hang", "hang", ok]);
      assert.equal((await read()).text, "recovered");
      assert.deepEqual(signals.map((signal) => signal.aborted), [true, true, false]);
      assert.deepEqual(waits, [10_000, 375, 10_000, 3000]);
    }));
  for (const [name, retries, timeoutMs] of [
    ["a single-attempt GET", 1, 55_000],
    ["a GET whose retry would get less time than the attempt it replaces", 3, 19_999],
  ] as const) {
    await test(`${name} is never abandoned`, () => onFakeClock(async (waits) => {
      const signals = script([ok]);
      await read(retries, timeoutMs);
      assert.equal(signals.length, 1);
      assert.deepEqual(waits, []);
    }));
  }
  await test("a GET body still arriving after the header limit is not cut off", async () => {
    const realSetTimeout = globalThis.setTimeout;
    const scheduled: Array<() => void> = [];
    globalThis.setTimeout = ((cb: () => void, ms?: number) => {
      const timer = realSetTimeout(() => {}, 0);
      if (ms === 10_000) scheduled.push(() => { if (!cleared.has(timer)) cb(); });
      return timer;
    }) as typeof setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const cleared = new Set<unknown>();
    globalThis.clearTimeout = ((timer: unknown) => {
      cleared.add(timer);
      realClearTimeout(timer as NodeJS.Timeout);
    }) as typeof clearTimeout;
    try {
      const signals = script([() => new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          for (const fire of scheduled) fire();
          controller.enqueue(new TextEncoder().encode(success));
          controller.close();
        },
      }, { highWaterMark: 0 }))]);
      assert.equal((await read()).text, "recovered");
      assert.equal(signals.length, 1);
      assert.equal(signals[0]!.aborted, false);
      assert.equal(scheduled.length, 1);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  });
  const drop = () => { throw new TypeError("fetch failed"); };
  const busy = (retryAfter?: string) => () =>
    new Response('{"error":"busy"}', { status: 503, headers: retryAfter ? { "Retry-After": retryAfter } : {} });
  for (const [name, step, expected] of [
    ["dropped connections", drop, [75, 3000]],
    ["5xx responses", busy(), [375, 3000]],
    ["Retry-After: 7", busy("7"), [7000, 7000]],
    ["Retry-After: 0", busy("0"), [375, 3000]],
  ] as const) {
    await test(`GET waits after ${name}: ${expected.join(" ms, then ")} ms`, () => onFakeClock(async (waits) => {
      const signals = script([step, step, ok]);
      assert.equal((await read()).text, "recovered");
      assert.equal(signals.length, 3);
      assert.deepEqual(waits, [10_000, expected[0], 10_000, expected[1]]);
    }));
  }
  for (const method of ["POST", "DELETE"] as const) {
    await test(`${method} is never abandoned and keeps the 1 s and 2 s waits if a caller allows retries`, () =>
      onFakeClock(async (waits) => {
        const signals = script([busy(), busy(), ok]);
        await requestWithRetry("test-key", method, "/x", undefined, 3, baseUrl, 55_000);
        assert.equal(signals.length, 3);
        assert.deepEqual(waits, [1000, 2000]);
      }));
  }
  await test("outbound POST and upload requests pass redirect: error to fetch", async () => {
    const seen: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
    globalThis.fetch = (async (input, init) => {
      seen.push({ url: String(input), redirect: init?.redirect });
      return new Response(null, { status: 307, headers: { Location: "/redirected" } });
    }) as typeof fetch;
    await assert.rejects(() => submitTranscript("test-key", { audio_url: "https://example.com/a.mp3" }));
    assert.equal(seen[0]?.redirect, "error");
    assert.equal(seen.length, 1);
    await assert.rejects(() => uploadFile("test-key", new Uint8Array([1, 2, 3]).buffer));
    assert.equal(seen[1]?.redirect, "error");
    assert.equal(seen.length, 2);
  });
} finally {
  globalThis.fetch = originalFetch;
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
}
