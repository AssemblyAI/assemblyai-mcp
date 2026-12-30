/** Which requests may skip the OAuth key exchange: only key-free methods, only with a token this server can prove good. */
import assert from "node:assert/strict";
import { createHmac, createPublicKey, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { beforeEach, test } from "node:test";

import { POST as mcpPost } from "../app/mcp/[[...path]]/route";
import { clearExchangeCache, type ExchangeDeps, OAUTH_ISSUER, withOAuthExchange } from "./oauth";

const NOW = Date.parse("2026-10-29T12:00:00Z");
const MINUTE = 60 * 1000;
const API_KEY = "connection-key";
const PROJECT = "project-live-11111111-1111-1111-1111-111111111111";

const issuerKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwkOf = (key: KeyObject, kid: string) => ({ ...key.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" });
const JWKS = { keys: [jwkOf(issuerKeys.publicKey, "k1")] };
const METADATA = { issuer: OAUTH_ISSUER, jwks_uri: `${OAUTH_ISSUER}/.well-known/jwks.json` };

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
let serial = 0;

/** The claims Stytch documents for a Connected App access token. */
function claims(over: Record<string, unknown> = {}, now = NOW) {
  const iat = Math.floor(now / 1000) - 5;
  return {
    iss: OAUTH_ISSUER, sub: "user-live-1", aud: [PROJECT], client_id: "connected-app-live-1",
    exp: iat + 3600, nbf: iat, iat, jti: `jti-${serial++}`, scope: "aai:api offline_access", ...over,
  };
}

function token(over: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key = issuerKeys.privateKey, now = NOW) {
  const body = `${part({ alg: "RS256", kid: "k1", typ: "JWT", ...header })}.${part(claims(over, now))}`;
  return `${body}.${sign("sha256", Buffer.from(body), key).toString("base64url")}`;
}

const rpc = (method: string, id?: number) => ({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method });
const LIST = rpc("tools/list", 1);
const CALL = { ...rpc("tools/call", 2), params: { name: "get_transcript", arguments: {} } };

function request(bearer: string, body: unknown = LIST, ip = "192.0.2.1"): Request {
  return new Request("https://mcp.assemblyai.com/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "x-forwarded-for": ip },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

type IssuerAnswer = (url: string, signal?: AbortSignal | null) => Response | Promise<Response>;
const healthyIssuer: IssuerAnswer = (url) => Response.json(url.endsWith("jwks.json") ? JWKS : METADATA);

function server(opts: { issuer?: IssuerAnswer; exchange?: () => Response | Promise<Response> } = {}) {
  const state = { now: NOW, exchanges: 0, issuerGets: 0, issuer: opts.issuer ?? healthyIssuer };
  const exchange = opts.exchange ?? (() => Response.json({ api_key: API_KEY, api_key_rotates_at: null }));
  const seen: string[] = [];
  const bodies: string[] = [];
  const deps: ExchangeDeps = {
    fetch: async (url, init) => {
      if (!String(url).endsWith("/api/v2/oauth/api-key")) {
        state.issuerGets++;
        return state.issuer(String(url), init?.signal);
      }
      state.exchanges++;
      return exchange();
    },
    serviceToken: async () => "service-token",
    now: () => state.now,
    timeoutMs: 10_000,
  };
  const handle = withOAuthExchange(async (req) => {
    seen.push(req.headers.get("Authorization") ?? "");
    bodies.push(await req.text());
    return new Response("ok");
  }, deps);
  return { state, seen, bodies, handle, settle: () => new Promise((resolve) => setTimeout(resolve, 20)) };
}

/** One ordinary sign-in: it loads the issuer's keys and shows which audience AssemblyAI accepts. */
async function warm(opts?: Parameters<typeof server>[0]) {
  const s = server(opts);
  assert.equal((await s.handle(request(token()))).status, 200);
  await s.settle();
  s.state.exchanges = 0;
  s.state.issuerGets = 0;
  s.seen.length = 0;
  s.bodies.length = 0;
  return s;
}

beforeEach(() => clearExchangeCache());

test("each key-free method skips the exchange, with its body intact and neither credential passed on", async () => {
  const s = await warm();
  for (const method of ["initialize", "notifications/initialized", "ping", "tools/list"]) {
    const bearer = token();
    assert.equal((await s.handle(request(bearer, rpc(method, 1)))).status, 200);
    assert.equal(s.bodies.at(-1), JSON.stringify(rpc(method, 1)));
    assert.ok(!s.seen.at(-1)?.includes(bearer) && !s.seen.at(-1)?.includes(API_KEY));
  }
  assert.equal((await s.handle(request(token(), [LIST, rpc("ping", 2)]))).status, 200);
  assert.equal(s.state.exchanges, 0);
});

test("a session exchanges once, at its first tool call, and the tool gets the real key", async () => {
  const s = await warm();
  const bearer = token();
  for (const message of [rpc("initialize", 1), rpc("notifications/initialized"), LIST]) await s.handle(request(bearer, message));
  assert.equal(s.state.exchanges, 0);
  await s.handle(request(bearer, CALL));
  await s.handle(request(bearer, CALL));
  assert.equal(s.state.exchanges, 1);
  assert.deepEqual(s.seen.slice(-2), [`Bearer ${API_KEY}`, `Bearer ${API_KEY}`]);
});

test("any body that is not wholly key-free exchanges first", async () => {
  const s = await warm();
  const bodies: Record<string, unknown> = {
    "tools/call": CALL,
    "a batch hiding a tools/call": [LIST, CALL],
    "an unlisted method": rpc("resources/list", 1),
    "another letter case": rpc("Tools/List", 1),
    "no method": { jsonrpc: "2.0", id: 1 },
    "a method that is not a string": { jsonrpc: "2.0", id: 1, method: ["tools/list"] },
    "a null in the batch": [LIST, null],
    "an empty batch": [],
    "a bare string": '"tools/list"',
    "invalid JSON": "{",
    "a repeated method key": '{"jsonrpc":"2.0","id":1,"method":"tools/list","method":"tools/call"}',
    "an oversized body": { ...LIST, params: { pad: "x".repeat(17 * 1024) } },
  };
  for (const [name, body] of Object.entries(bodies)) {
    s.state.exchanges = 0;
    await s.handle(request(token(), body));
    assert.equal(s.state.exchanges, 1, name);
    assert.equal(s.seen.at(-1), `Bearer ${API_KEY}`, name);
    assert.equal(s.bodies.at(-1), typeof body === "string" ? body : JSON.stringify(body), name);
  }
});

test("a token with any doubt about it is left to the exchange, whose answer is unchanged", async () => {
  const refuse = () => Response.json({ detail: "Invalid access token" }, { status: 401 });
  let answer: () => Response = () => Response.json({ api_key: API_KEY });
  const s = await warm({ exchange: () => answer() });
  answer = refuse;
  const good = token();
  const [head = "", , signature = ""] = good.split(".");
  const seconds = Math.floor(NOW / 1000);
  const hs256 = `${part({ alg: "HS256", kid: "k1" })}.${part(claims())}`;
  const publicPem = createPublicKey(issuerKeys.privateKey).export({ type: "spki", format: "pem" });
  // The last character of a 256-byte signature carries four unused bits, so this decodes to the same signature.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const alias = `${good.slice(0, -1)}${alphabet[alphabet.indexOf(good.slice(-1)) + 1]}`;
  assert.deepEqual(Buffer.from(alias.split(".")[2] ?? "", "base64url"), Buffer.from(signature, "base64url"));
  const doubtful: Record<string, string> = {
    "signed by another key": token({}, {}, otherKeys.privateKey),
    "changed claims": `${head}.${part(claims({ sub: "someone-else" }))}.${signature}`,
    "another spelling of a good signature": alias,
    "an HMAC keyed with the public key": `${hs256}.${createHmac("sha256", publicPem).update(hs256).digest("base64url")}`,
    "alg PS256": token({}, { alg: "PS256" }),
    "an unknown kid": token({}, { kid: "k2" }),
    "no kid": token({}, { kid: undefined }),
    "a crit header": token({}, { crit: ["x"] }),
    "another issuer": token({ iss: "https://evil.example" }),
    "another audience": token({ aud: ["project-live-2"] }),
    "no audience": token({ aud: undefined }),
    "no scope, as in an ID token": token({ scope: undefined }),
    "a scope without aai:api": token({ scope: "openid aai:api2" }),
    "expired inside the clock-skew allowance": token({ exp: seconds - 30 }),
    "not valid yet": token({ nbf: seconds + 30 }),
  };
  for (const [name, bearer] of Object.entries(doubtful)) {
    s.state.exchanges = 0;
    const res = await s.handle(request(bearer, LIST, `ip-${name}`));
    assert.equal(s.state.exchanges, 1, name);
    assert.equal(res.status, 401, name);
    assert.match(res.headers.get("WWW-Authenticate") ?? "", /^Bearer error="invalid_token", error_description="Invalid access token", resource_metadata=/, name);
  }
  s.state.exchanges = 0;
  const unsigned = `${part({ alg: "none" })}.${part(claims())}.x`;
  for (const bearer of [unsigned, token({ exp: seconds - 3600 })]) assert.equal((await s.handle(request(bearer))).status, 401);
  assert.equal(s.state.exchanges, 0, "unsigned and long-expired tokens are still refused with no exchange");
});

test("a revoked token connects, is refused at its first tool call, and from then on everywhere", async () => {
  let revoked: Response | undefined;
  const s = await warm({ exchange: () => revoked ?? Response.json({ api_key: API_KEY }) });
  revoked = Response.json({ detail: "Connection revoked" }, { status: 401 });
  const bearer = token();
  assert.equal((await s.handle(request(bearer, rpc("initialize", 1)))).status, 200);
  const call = await s.handle(request(bearer, CALL));
  assert.equal(call.status, 401);
  assert.match(call.headers.get("WWW-Authenticate") ?? "", /error="invalid_token"/);
  assert.equal((await s.handle(request(bearer, LIST))).status, 401, "the refused cache still applies");
  assert.equal(s.state.exchanges, 1);

  revoked = Response.json({ detail: "Missing required scope: aai:api" }, { status: 403 });
  const scope = await s.handle(request(token(), CALL));
  assert.equal(scope.status, 403);
  assert.match(scope.headers.get("WWW-Authenticate") ?? "", /error="insufficient_scope"/);
});

test("cold start: the exchange starts at once and never waits for the issuer's keys", async () => {
  const s = server({ issuer: () => new Promise<Response>(() => {}) });
  assert.equal((await s.handle(request(token()))).status, 200);
  assert.equal((await s.handle(request(token()))).status, 200);
  assert.equal(s.state.exchanges, 2);
  assert.equal(s.state.issuerGets, 1, "one load in flight");
});

test("unusable issuer answers leave every request on the exchange", async () => {
  const small = generateKeyPairSync("rsa", { modulusLength: 1024 });
  const jwks = (keys: unknown): IssuerAnswer => (url) => Response.json(url.endsWith("jwks.json") ? { keys } : METADATA);
  const answers: Record<string, IssuerAnswer> = {
    "unreachable": () => Promise.reject(new TypeError("fetch failed")),
    "a 500": () => new Response("{}", { status: 500 }),
    "not JSON": () => new Response("<html>"),
    "no keys": jwks([]),
    "keys that are not a list": jwks("k1"),
    "a key too short": jwks([jwkOf(small.publicKey, "k1")]),
    "an encryption key": jwks([{ ...JWKS.keys[0], use: "enc" }]),
    "a key for another algorithm": jwks([{ ...JWKS.keys[0], alg: "RS512" }]),
    "metadata for another issuer": (url) => Response.json(url.endsWith("jwks.json") ? JWKS : { ...METADATA, issuer: "https://evil.example" }),
    "jwks_uri on another host": (url) => Response.json(url.endsWith("jwks.json") ? JWKS : { ...METADATA, jwks_uri: "https://evil.example/jwks.json" }),
  };
  for (const [name, issuer] of Object.entries(answers)) {
    clearExchangeCache();
    const s = await warm({ issuer });
    const signer = name === "a key too short" ? small.privateKey : issuerKeys.privateKey;
    assert.equal((await s.handle(request(token({}, {}, signer)))).status, 200, name);
    assert.equal(s.state.exchanges, 1, name);
  }
});

test("invented key ids cannot cause extra loads", async () => {
  const s = await warm();
  for (let i = 0; i < 500; i++) await s.handle(request(token({}, { kid: `invented-${i}` }, otherKeys.privateKey), LIST, `ip-${i}`));
  assert.equal(s.state.issuerGets, 0);

  clearExchangeCache();
  const down = server({ issuer: () => new Response("{}", { status: 503 }) });
  for (let i = 0; i < 100; i++) {
    await down.handle(request(token({}, { kid: `invented-${i}` }), LIST, `ip-${i}`));
    if (i === 0) await down.settle();
  }
  assert.equal(down.state.issuerGets, 1, "a failed load is not retried within a minute");
});

test("keys refresh in the background after 10 minutes and are never used after an hour", async () => {
  const s = await warm();
  s.state.now = NOW + 11 * MINUTE;
  await s.handle(request(token({}, {}, undefined, s.state.now)));
  await s.settle();
  assert.deepEqual([s.state.exchanges, s.state.issuerGets], [0, 2]);

  s.state.issuer = () => new Response("{}", { status: 503 });
  s.state.now = NOW + 70 * MINUTE;
  await s.handle(request(token({}, {}, undefined, s.state.now), CALL));
  s.state.exchanges = 0;
  await s.handle(request(token({}, {}, undefined, s.state.now)));
  await s.settle();
  assert.equal(s.state.exchanges, 0, "59 minutes old");
  s.state.now = NOW + 72 * MINUTE;
  await s.handle(request(token({}, {}, undefined, s.state.now)));
  assert.equal(s.state.exchanges, 1, "61 minutes old");
});

test("a withdrawn signing key stops counting at the next refresh", async () => {
  const s = await warm();
  s.state.issuer = (url) => Response.json(url.endsWith("jwks.json") ? { keys: [jwkOf(otherKeys.publicKey, "k2")] } : METADATA);
  s.state.now = NOW + 11 * MINUTE;
  await s.handle(request(token({}, {}, undefined, s.state.now)));
  await s.settle();
  s.state.exchanges = 0;
  await s.handle(request(token({}, {}, undefined, s.state.now)));
  assert.equal(s.state.exchanges, 1);
});

test("a published key set is authoritative even when it holds no usable key; a malformed one is ignored", async () => {
  const publish = (keys: unknown): IssuerAnswer => (url) => Response.json(url.endsWith("jwks.json") ? { keys } : METADATA);
  const sets: Array<[string, unknown, number]> = [
    ["an empty set", [], 1],
    ["only an unsupported key type", [{ kty: "EC", crv: "P-256", kid: "k1", alg: "ES256", use: "sig" }], 1],
    ["only a broken key", [{ ...JWKS.keys[0], n: 5 }], 1],
    ["keys that are not a list", "k1", 0],
  ];
  for (const [name, keys, expected] of sets) {
    clearExchangeCache();
    const s = await warm();
    s.state.issuer = publish(keys);
    s.state.now = NOW + 11 * MINUTE;
    await s.handle(request(token({}, {}, undefined, s.state.now)));
    await s.settle();
    s.state.exchanges = 0;
    await s.handle(request(token({}, {}, undefined, s.state.now)));
    assert.equal(s.state.exchanges, expected, name);
  }
});

test("a key set too large to read whole ends trust in the held keys", async () => {
  const s = await warm();
  s.state.issuer = (url) =>
    Response.json(url.endsWith("jwks.json") ? { keys: [jwkOf(otherKeys.publicKey, "k2")], pad: "x".repeat(16 * 1024) } : METADATA);
  s.state.now = NOW + 11 * MINUTE;
  await s.handle(request(token({}, {}, undefined, s.state.now)));
  await s.settle();
  s.state.exchanges = 0;
  await s.handle(request(token({}, {}, undefined, s.state.now)));
  assert.equal(s.state.exchanges, 1);
});

test("a key whose key_ops leave out verify is not used", async () => {
  for (const [keyOps, expected] of [[["verify"], 0], [["sign"], 1], [[], 1], ["verify", 1]] as const) {
    clearExchangeCache();
    const s = await warm({
      issuer: (url) => Response.json(url.endsWith("jwks.json") ? { keys: [{ ...JWKS.keys[0], key_ops: keyOps }] } : METADATA),
    });
    await s.handle(request(token()));
    assert.equal(s.state.exchanges, expected, JSON.stringify(keyOps));
  }
});

test("an expiry too large to be a time is refused, as before", async () => {
  const s = await warm();
  const res = await s.handle(request(token({ exp: 1e307 })));
  assert.equal(res.status, 401);
  assert.match(res.headers.get("WWW-Authenticate") ?? "", /The access token has no expiry/);
});

test("the body of a failed issuer answer is cancelled", async () => {
  let cancelled = 0;
  const failing = () => new Response(new ReadableStream({ cancel: () => void cancelled++ }), { status: 503 });
  await warm({ issuer: failing });
  assert.equal(cancelled, 1, "metadata");
  clearExchangeCache();
  await warm({ issuer: (url) => (url.endsWith("jwks.json") ? failing() : Response.json(METADATA)) });
  assert.equal(cancelled, 2, "key set");
});

test("an accepted audience lapses unless another exchange succeeds, and a cached key does not renew it", async () => {
  const s = await warm();
  const at = async (minutes: number, bearer?: string, message: unknown = LIST) => {
    s.state.now = NOW + minutes * MINUTE;
    s.state.exchanges = 0;
    const res = await s.handle(request(bearer ?? token({}, {}, undefined, s.state.now), message));
    await s.settle();
    return [res.status, s.state.exchanges];
  };
  const caller = token();
  assert.deepEqual(await at(10, caller, CALL), [200, 1], "a successful exchange renews it");
  assert.deepEqual(await at(14, caller, CALL), [200, 0], "a cached key");
  assert.deepEqual(await at(24), [200, 0], "14 minutes after the last exchange");
  assert.deepEqual(await at(26), [200, 1], "16 minutes after the last exchange");
});

function streamedRequest(bearer: string, source: UnderlyingDefaultSource<Uint8Array>, ip = "192.0.2.1"): Request {
  return new Request("https://mcp.assemblyai.com/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "x-forwarded-for": ip },
    body: new ReadableStream<Uint8Array>(source, { highWaterMark: 0 }),
    duplex: "half",
  } as RequestInit);
}

test("a request refused while its body is still arriving lets go of the body", async (t) => {
  const unhandled = t.mock.fn();
  process.on("unhandledRejection", unhandled);
  t.after(() => process.off("unhandledRejection", unhandled));
  let answer = () => Response.json({ api_key: API_KEY });
  const s = await warm({ exchange: () => answer() });
  const refusals: Array<[number, () => Response]> = [
    [401, () => Response.json({ detail: "Invalid access token" }, { status: 401 })],
    [403, () => Response.json({ detail: "Missing required scope: aai:api" }, { status: 403 })],
    [503, () => new Response("{}", { status: 500 })],
    [429, () => Response.json({ detail: "Invalid access token" }, { status: 401 })],
  ];
  for (const [status, refuse] of refusals) {
    answer = refuse;
    const ip = `refused-${status}`;
    if (status === 429) for (let i = 0; i < 30; i++) await s.handle(request(token(), CALL, ip));
    for (const oversized of [false, true]) {
      let cancelled = false;
      let sent = false;
      const res = await s.handle(streamedRequest(token(), {
        pull(controller) {
          if (sent) return new Promise(() => {});
          sent = true;
          controller.enqueue(Buffer.from(oversized ? " ".repeat(17 * 1024) : "{"));
        },
        cancel: () => void (cancelled = true),
      }, ip));
      await s.settle();
      assert.equal(res.status, status);
      assert.equal(cancelled, true, `${status}, ${oversized ? "oversized" : "stalled"}`);
    }
    const broken = await s.handle(streamedRequest(token(), { pull: (controller) => controller.error(new Error("aborted")) }, ip));
    assert.equal(broken.status, status);
  }
  await s.settle();
  assert.equal(unhandled.mock.callCount(), 0);
});

test("a token that expires or is refused while its body is read is not waved through", async () => {
  let answer = () => Response.json({ api_key: API_KEY });
  const s = await warm({ exchange: () => answer() });
  answer = () => Response.json({ detail: "Invalid access token" }, { status: 401 });
  const during = (event: () => unknown): UnderlyingDefaultSource<Uint8Array> => ({
    async pull(controller) {
      await event();
      controller.enqueue(Buffer.from(JSON.stringify(LIST)));
      controller.close();
    },
  });
  const revoked = token();
  assert.equal((await s.handle(streamedRequest(revoked, during(() => s.handle(request(revoked, CALL)))))).status, 401);

  const expiring = token({ exp: Math.floor(NOW / 1000) + 10 });
  s.state.exchanges = 0;
  assert.equal((await s.handle(streamedRequest(expiring, during(() => (s.state.now += 11_000))))).status, 401);
  assert.equal(s.state.exchanges, 1);
});

test("a body that stalls or breaks falls back to the exchange and still reaches the handler", async () => {
  const s = await warm();
  const streamed = (body: ReadableStream<Uint8Array>) =>
    new Request("https://mcp.assemblyai.com/mcp", {
      method: "POST", headers: { Authorization: `Bearer ${token()}` }, body, duplex: "half",
    } as RequestInit);
  const text = JSON.stringify(LIST);
  let finish = () => {};
  const slow = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from(text));
      finish = () => controller.close();
    },
  });
  const pending = s.handle(streamed(slow));
  while (s.state.exchanges === 0) await s.settle();
  finish();
  assert.equal((await pending).status, 200);
  assert.equal(s.bodies.at(-1), text);

  s.state.exchanges = 0;
  const broken = new ReadableStream<Uint8Array>({ pull: (controller) => controller.error(new Error("aborted")) });
  await assert.rejects(s.handle(streamed(broken)), /aborted/);
  assert.equal(s.state.exchanges, 1);
});

test("the real route: connecting makes no exchange and answers exactly as with an API key", async (t) => {
  let exchanges = 0;
  const upstreamKeys: Array<string | null> = [];
  process.env.VERCEL_OIDC_TOKEN = `${part({ alg: "none" })}.${part({ exp: Math.floor(Date.now() / 1000) + 3600 })}.x`;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(OAUTH_ISSUER)) return healthyIssuer(url);
    if (url.endsWith("/api/v2/oauth/api-key")) {
      exchanges++;
      return Response.json({ api_key: API_KEY });
    }
    upstreamKeys.push(new Headers(init?.headers).get("Authorization"));
    return Response.json({ id: "00000000-0000-0000-0000-000000000000", status: "queued" });
  });
  const post = async (bearer: string, message: object) => {
    const res = await mcpPost(new Request("https://mcp.assemblyai.com/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(message),
    }));
    return { status: res.status, headers: [...res.headers], body: await res.text() };
  };
  const real = () => token({}, {}, undefined, Date.now());
  const initialize = { ...rpc("initialize", 1), params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
  await post(real(), LIST);
  await new Promise((resolve) => setTimeout(resolve, 20));
  exchanges = 0;

  const bearer = real();
  for (const message of [initialize, rpc("notifications/initialized"), rpc("ping", 3), LIST]) {
    assert.deepEqual(await post(bearer, message), await post("0123456789abcdef0123456789abcdef", message), message.method);
  }
  assert.equal(exchanges, 0);
  const call = { ...rpc("tools/call", 4), params: { name: "submit_transcript", arguments: { audio_url: "https://example.com/a.mp3" } } };
  assert.equal((await post(bearer, call)).status, 200);
  assert.equal(exchanges, 1);
  assert.deepEqual(upstreamKeys, [API_KEY]);
});
