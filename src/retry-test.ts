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
  // Virtual time: due timers, AbortSignal.timeout included, fire in order without real waiting.
  async function onFakeClock(fn: (elapsed: () => number) => Promise<void>, random = 0.5) {
    const real = { now: Date.now, random: Math.random, setTimeout, clearTimeout, timeout: AbortSignal.timeout };
    const start = Math.ceil(real.now() / 1000) * 1000; // HTTP dates have whole seconds.
    let now = start;
    let running = true;
    let timers: Array<{ at: number; fire: () => void }> = [];
    const schedule = (fire: () => void, ms = 0) => {
      const timer = { at: now + ms, fire };
      timers.push(timer);
      return timer;
    };
    const tick = () => {
      if (!running) return;
      const next = timers.reduce<(typeof timers)[number] | undefined>((a, b) => (a && a.at <= b.at ? a : b), undefined);
      if (next) {
        timers = timers.filter((timer) => timer !== next);
        now = next.at;
        next.fire();
      }
      setImmediate(tick);
    };
    Date.now = () => now;
    Math.random = () => random;
    globalThis.setTimeout = schedule as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((timer: unknown) => {
      timers = timers.filter((other) => other !== timer);
    }) as typeof clearTimeout;
    AbortSignal.timeout = (ms) => {
      const controller = new AbortController();
      schedule(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    };
    setImmediate(tick);
    try {
      await fn(() => Math.round(now - start));
    } finally {
      running = false;
      Date.now = real.now;
      Math.random = real.random;
      globalThis.setTimeout = real.setTimeout;
      globalThis.clearTimeout = real.clearTimeout;
      AbortSignal.timeout = real.timeout;
    }
  }
  const ok = () => new Response(success);
  const drop = () => { throw new TypeError("fetch failed"); };
  const busy = (retryAfter?: string, body: BodyInit | null = '{"error":"busy"}') => () =>
    new Response(body, { status: 503, headers: retryAfter ? { "Retry-After": retryAfter } : {} });
  const cutBusy = (retryAfter: string) => () => busy(retryAfter, failedBody(503).body)();
  /** A 503 whose Retry-After is an HTTP date and whose body ends, or is cut, after `bodyMs`. */
  const busyUntil = (seconds: number, bodyMs = 0, cut = false) => (elapsed: () => number) =>
    busy(new Date(Date.now() - elapsed() + seconds * 1000).toUTCString(), new ReadableStream({
      start: (controller) => void setTimeout(
        () => (cut ? controller.error(new TypeError("body connection reset")) : controller.close()), bodyMs),
    }))();
  for (const [name, steps, sentAt, budgetMs, random] of [
    ["lost connections", [drop, drop, ok], [0, 75, 3000]],
    ["5xx responses", [busy(), busy(), ok], [0, 375, 3000]],
    ["lost connections, least jitter", [drop, drop, ok], [0, 50, 3000], 55_000, 0],
    ["lost connections, most jitter", [drop, drop, ok], [0, 99, 3000], 55_000, 0.98],
    ["5xx responses, least jitter", [busy(), busy(), ok], [0, 250, 3000], 55_000, 0],
    ["5xx responses, most jitter", [busy(), busy(), ok], [0, 495, 3000], 55_000, 0.98],
    ["Retry-After: 0", [busy("0"), busy("0"), ok], [0, 375, 3000]],
    ["Retry-After: 1", [busy("1"), busy("1"), ok], [0, 1000, 3000]],
    ["Retry-After: 7", [busy("7"), busy("7"), ok], [0, 7000, 14_000]],
    ["Retry-After: 3 on the second answer only", [busy(), busy("3"), ok], [0, 375, 3375]],
    ["Retry-After: 7 on the first answer only", [busy("7"), drop, ok], [0, 7000, 9000]],
    ["Retry-After: 1 on a 5xx whose body is cut", [cutBusy("1"), ok], [0, 1000]],
    ["two 5xx with 4.2 s left", [busy(), busy(), ok], [0, 375, 3000], 4200],
    ["Retry-After: 1, then a 5xx, with 4.5 s left", [busy("1"), busy(), ok], [0, 1000, 3000], 4500],
    ["a date 4 s ahead, body takes 2.1 s, 5.5 s left", [busyUntil(4, 2100), ok], [0, 4100], 5500],
    ["the same date, body cut after 2.1 s", [busyUntil(4, 2100, true), ok], [0, 4100], 5500],
    ["a date 3 s ahead, body takes 2 s, 4.5 s left", [busyUntil(3, 2000), ok], [0, 3000], 4500],
    ["a date 4 s ahead on the second answer, 5.5 s left", [busy(), busyUntil(4), ok], [0, 375, 4375], 5500],
  ] as Array<[string, Array<(elapsed: () => number) => Response>, number[], number?, number?]>) {
    await test(`GET attempts start at ${sentAt.join(", ")} ms: ${name}`, () => onFakeClock(async (elapsed) => {
      const times: number[] = [];
      const queue = [...steps];
      globalThis.fetch = (async () => {
        times.push(elapsed());
        return queue.shift()!(elapsed);
      }) as typeof fetch;
      const outcome = await requestWithRetry<{ text: string }>(
        "test-key", "GET", "/v2/transcript/txn-retry", undefined, 3, baseUrl, budgetMs ?? 55_000,
      ).then((record) => record.text, String);
      assert.deepEqual(times, sentAt);
      assert.equal(outcome, "recovered");
    }, random));
  }
  await test("a GET whose headers take 12 s is sent once and succeeds", () => onFakeClock(async (elapsed) => {
    let count = 0;
    globalThis.fetch = ((_input, init) => {
      count++;
      return new Promise<Response>((resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
        setTimeout(() => resolve(ok()), 12_000);
      });
    }) as typeof fetch;
    assert.equal((await get()).text, "recovered");
    assert.equal(count, 1);
    assert.equal(elapsed(), 12_000);
  }));
  for (const [name, call] of writesBeforeResponse) {
    for (const [failure, step] of [["a lost connection", drop], ["a 503 with Retry-After", busy("1")]] as const) {
      await test(`${name} is sent once and waits for nothing after ${failure}`, () => onFakeClock(async (elapsed) => {
        const count = mock([step]);
        await assert.rejects(call);
        assert.equal(count(), 1);
        assert.equal(elapsed(), 0);
      }));
    }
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
