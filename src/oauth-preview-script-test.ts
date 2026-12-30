/** Runs the sign-in script (oauth-preview-test.ts) as a person would, against local stubs and synthetic credentials. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const API_KEY = "synthetic0api0key0synthetic0api0";
const REFRESH = "synthetic-refresh-token-value";
const CODE = "synthetic-authorization-code";
const BYPASS = "synthetic-bypass-secret";

const bin = mkdtempSync(join(tmpdir(), "oauth-preview-"));
after(() => rmSync(bin, { recursive: true, force: true }));
for (const name of ["open", "xdg-open"]) {
  writeFileSync(join(bin, name), `#!${process.execPath}\nfetch(process.argv[2]).catch(() => {});\n`, { mode: 0o755 });
}

interface Scenario {
  expiresIn?: number;
  tokenSuffix?: string;
  bypass?: string;
  query?: string;
  redirectError?: string;
  tokenError?: string;
  mcp?: (message: { id?: number; method: string }, bearer: string, res: ServerResponse) => boolean;
}

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => probe.once("listening", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function text(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
}

async function runScript(scenario: Scenario) {
  let origin = "";
  let token = "";
  const send = (res: ServerResponse, status: number, body: object, headers: Record<string, string> = {}) =>
    res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
  const stub = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", origin);
    const body = await text(req);
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource":
        return send(res, 200, { resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["aai:api"] });
      case "/.well-known/oauth-authorization-server":
        return send(res, 200, {
          issuer: origin, jwks_uri: `${origin}/jwks.json`, registration_endpoint: `${origin}/register`,
          authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
        });
      case "/jwks.json":
        return send(res, 200, { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] });
      case "/register":
        return send(res, 201, { client_id: "synthetic-client" });
      case "/authorize": {
        const back = new URL(url.searchParams.get("redirect_uri") ?? "");
        back.searchParams.set("state", url.searchParams.get("state") ?? "");
        back.searchParams.set("iss", origin);
        if (scenario.redirectError) back.searchParams.set("error", scenario.redirectError);
        else back.searchParams.set("code", CODE);
        return res.writeHead(302, { Location: back.href }).end();
      }
      case "/token": {
        if (scenario.tokenError) return send(res, 400, { error: scenario.tokenError });
        const now = Math.floor(Date.now() / 1000);
        const signed = `${part({ alg: "RS256", kid: "k1" })}.${part({
          iss: origin, sub: "synthetic", aud: ["project-synthetic"], scope: "aai:api", iat: now - 3600, nbf: now - 3600,
          exp: now + (scenario.expiresIn ?? 3600),
        })}`;
        token = `${signed}.${sign("sha256", Buffer.from(signed), privateKey).toString("base64url")}${scenario.tokenSuffix ?? ""}`;
        return send(res, 200, { access_token: token, refresh_token: REFRESH });
      }
    }
    const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (bearer !== token || !token) {
      const error = bearer ? 'error="invalid_token", ' : "";
      return send(res, 401, {}, { "WWW-Authenticate": `Bearer ${error}resource_metadata="${origin}/.well-known/oauth-protected-resource"` });
    }
    if (req.method !== "POST") return res.writeHead(405).end();
    const message = JSON.parse(body) as { id?: number; method: string };
    if (scenario.mcp?.(message, bearer, res)) return;
    if (message.id === undefined) return res.writeHead(202).end();
    const result = {
      initialize: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "1" } },
      "tools/list": { tools: [{ name: "get_transcript", inputSchema: { type: "object" } }] },
      "tools/call": { isError: true, content: [{ type: "text", text: "transcript id not found" }] },
    }[message.method];
    return send(res, 200, { jsonrpc: "2.0", id: message.id, result });
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => stub.once("listening", resolve));
  origin = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./oauth-preview-test.ts", import.meta.url))], {
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      PORT: String(await freePort()),
      MCP_URL: `${origin}/mcp${scenario.query ?? ""}`,
      VERCEL_PROTECTION_BYPASS: scenario.bypass ?? "",
      ASSEMBLYAI_OAUTH_ISSUER: origin,
    },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const code = await new Promise((resolve) => child.once("close", resolve));
  stub.closeAllConnections();
  stub.close();
  return { output, code, signature: token.split(".")[2]?.slice(0, 40) ?? "" };
}

const PROVEN = "5. this checkout can prove the access token good without an exchange";

function assertNothingLeaked(run: Awaited<ReturnType<typeof runScript>>, name: string) {
  for (const secret of [API_KEY, REFRESH, CODE, BYPASS, run.signature, "eyJ"]) {
    // Not assert.doesNotMatch: its message would print the output.
    if (secret) assert.equal(run.output.includes(secret), false, `${name}: a credential was printed`);
  }
}

test("a good sign-in passes every check", async () => {
  const run = await runScript({ bypass: BYPASS });
  assert.match(run.output, /10 passed, 0 failed/);
  assert.equal(run.code, 0);
  assertNothingLeaked(run, "good sign-in");
});

test("a token that stops working between the two requests is not reported as proven", async () => {
  const run = await runScript({ expiresIn: -58 });
  assert.ok(run.output.includes(`✗ ${PROVEN}`), "the check must fail");
  assert.equal(run.code, 1);
});

test("no failure prints a credential", async () => {
  const scenarios: Record<string, Scenario> = {
    "a token that is not one header value": { tokenSuffix: "\nextra" },
    "a bypass secret that is not a header value": { bypass: `${BYPASS}\nextra` },
    "a bypass secret in the URL": { query: `?x-vercel-protection-bypass=${BYPASS}` },
    "a redirect error that echoes the code": { redirectError: CODE },
    "a token error that echoes the code": { tokenError: `bad code ${CODE}` },
    "a server error that echoes the token": {
      mcp: (_message, bearer, res) => !!res.writeHead(500).end(`failed for ${bearer} ${REFRESH}`),
    },
    "a tool result that echoes the key": {
      mcp: (message, _bearer, res) =>
        message.method === "tools/call" &&
        !!res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0", id: message.id, result: { isError: true, content: [{ type: "text", text: `rejected ${API_KEY}` }] },
        })),
    },
  };
  const names = Object.keys(scenarios);
  const runs = await Promise.all(Object.values(scenarios).map(runScript));
  const leaked = names.filter((name, i) => {
    try {
      assertNothingLeaked(runs[i]!, name);
      return false;
    } catch {
      return true;
    }
  });
  assert.deepEqual(leaked, []);
  for (const [i, name] of names.entries()) if (name !== "a bypass secret in the URL") assert.equal(runs[i]!.code, 1, name);
});
