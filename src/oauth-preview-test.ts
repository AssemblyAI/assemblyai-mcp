import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { looksLikeAccessToken, OAUTH_ISSUER, withOAuthExchange } from "./oauth";

const MCP_URL = process.env.MCP_URL;
const BYPASS = process.env.VERCEL_PROTECTION_BYPASS;
const PORT = Number(process.env.PORT ?? 8977);
const REDIRECT_URI = `http://127.0.0.1:${PORT}/callback`;

/** An error this script wrote itself. Any other error can quote a credential, so its message is never printed. */
class ScriptError extends Error {}

function describeError(error: unknown): string {
  if (error instanceof ScriptError) return error.message;
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: { code?: unknown } };
  const reason = [code, cause?.code].find((c) => typeof c === "number" || (typeof c === "string" && /^E[A-Z_]+$/.test(c)));
  return `Unexpected error after the last check above${reason === undefined ? "" : ` (${reason})`}; its message is hidden because it can contain a credential`;
}

function stop(error: unknown): never {
  console.error(describeError(error));
  process.exit(1);
}
process.on("uncaughtException", stop);
process.on("unhandledRejection", stop);

const OAUTH_ERRORS = new Set([
  "access_denied", "invalid_client", "invalid_grant", "invalid_request", "invalid_scope", "invalid_target",
  "server_error", "temporarily_unavailable", "unauthorized_client", "unsupported_grant_type", "unsupported_response_type",
]);

function oauthError(value: unknown): string {
  return typeof value === "string" && OAUTH_ERRORS.has(value) ? value : "unrecognized error";
}

let passed = 0;
let failed = 0;
function assert(name: string, condition: boolean, detail?: string) {
  if (condition) {
    console.log(`  ✓ ${name}`);
    passed++;
  } else {
    const shown = BYPASS ? detail?.split(BYPASS).join("[redacted]") : detail;
    console.error(`  ✗ ${name}${shown ? ` — ${shown}` : ""}`);
    failed++;
  }
}

function deploymentHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return BYPASS ? { "x-vercel-protection-bypass": BYPASS, ...extra } : extra;
}

function b64url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json().catch(() => ({}))) as Record<string, unknown>;
}

function openBrowser(url: string) {
  const command = process.platform === "darwin" ? "open" : "xdg-open";
  spawn(command, [url], { stdio: "ignore", detached: true }).unref();
}

function catchRedirect(state: string): Promise<{ code: string; iss: string | null }> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", REDIRECT_URI);
      if (url.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" }).end("Signed in. You can close this tab.");
      server.close();
      if (url.searchParams.get("state") !== state) return reject(new ScriptError("state mismatch"));
      const code = url.searchParams.get("code");
      if (!code) return reject(new ScriptError(`no code: ${oauthError(url.searchParams.get("error"))}`));
      resolve({ code, iss: url.searchParams.get("iss") });
    });
    server.listen(PORT, "127.0.0.1");
    setTimeout(() => {
      server.close();
      reject(new ScriptError("no redirect within 5 minutes"));
    }, 5 * 60 * 1000).unref();
  });
}

/** Runs the real token through this checkout's own check against the live issuer keys. Only the key exchange is a stub. */
async function connectsWithoutExchange(accessToken: string): Promise<boolean> {
  let exchanges = 0;
  const handle = withOAuthExchange(async () => new Response("ok"), {
    fetch: async (url, init) => {
      if (!String(url).endsWith("/api/v2/oauth/api-key")) return fetch(url, init);
      exchanges++;
      // Already rotated, so the key isn't cached and the second request has to prove the token.
      return Response.json({ api_key: "stub", api_key_rotates_at: "2000-01-01T00:00:00Z" });
    },
    serviceToken: async () => "stub",
    now: () => Date.now(),
    timeoutMs: 10_000,
  });
  const list = () =>
    handle(new Request("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }));
  const first = await list();
  await new Promise((resolve) => setTimeout(resolve, 3_500));
  const second = await list();
  return first.ok && second.ok && exchanges === 1;
}

async function run() {
  if (!MCP_URL) throw new ScriptError("Set MCP_URL to the deployment's /mcp endpoint");
  if (BYPASS && !/^[\x21-\x7E]+$/.test(BYPASS)) throw new ScriptError("VERCEL_PROTECTION_BYPASS is not a valid header value");
  if (!URL.canParse(MCP_URL)) throw new ScriptError("MCP_URL is not a URL");
  const { origin, pathname } = new URL(MCP_URL);
  console.log(`oauth preview test against ${origin}${pathname}`);

  const unauthenticated = await fetch(MCP_URL, {
    method: "POST",
    headers: deploymentHeaders({ "Content-Type": "application/json", Accept: "application/json, text/event-stream" }),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const challenge = unauthenticated.headers.get("WWW-Authenticate") ?? "";
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
  assert("1. no token is a 401 naming the resource metadata", unauthenticated.status === 401 && !!metadataUrl, `${unauthenticated.status} ${challenge}`);
  if (!metadataUrl) throw new ScriptError("no resource_metadata in the challenge (protection bypass missing?)");

  const resourceMetadata = await json(await fetch(metadataUrl, { headers: deploymentHeaders() }));
  const issuer = (resourceMetadata.authorization_servers as string[] | undefined)?.[0];
  const resource = resourceMetadata.resource as string | undefined;
  const scopes = ((resourceMetadata.scopes_supported as string[] | undefined) ?? []).join(" ");
  assert("2. the metadata names an authorization server and scopes", !!issuer && scopes.includes("aai:api"), JSON.stringify(resourceMetadata));
  if (!issuer || !resource) throw new ScriptError("no authorization server advertised");
  console.log(`    authorization server: ${issuer}`);

  const asMetadata = await json(await fetch(`${issuer}/.well-known/oauth-authorization-server`));
  const registrationEndpoint = asMetadata.registration_endpoint as string | undefined;
  const authorizationEndpoint = asMetadata.authorization_endpoint as string | undefined;
  const tokenEndpoint = asMetadata.token_endpoint as string | undefined;
  assert("3. the authorization server supports registration", !!registrationEndpoint && !!authorizationEndpoint && !!tokenEndpoint);
  if (!registrationEndpoint || !authorizationEndpoint || !tokenEndpoint) throw new ScriptError("incomplete authorization server metadata");

  const registration = await fetch(registrationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "assemblyai-mcp oauth preview test",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const clientId = (await json(registration)).client_id as string | undefined;
  assert("4. the client registers", registration.ok && !!clientId, String(registration.status));
  if (!clientId) throw new ScriptError("registration failed");

  const verifier = b64url(randomBytes(32));
  const state = b64url(randomBytes(16));
  const authorize = new URL(authorizationEndpoint);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: scopes,
    state,
    code_challenge: b64url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
    resource,
  }).toString();
  const redirect = catchRedirect(state);
  console.log("    opening the consent page; click Allow");
  openBrowser(authorize.toString());
  const { code, iss } = await redirect;
  // RFC 9207: clients that check `iss` refuse a code from any other issuer.
  assert("5. the redirect names the advertised issuer", iss === issuer, iss ? "it names another issuer" : "no iss");

  const tokenResponse = await fetch(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      resource,
    }),
  });
  const tokens = await json(tokenResponse);
  const accessToken = tokens.access_token as string | undefined;
  assert(
    "5. sign-in returns an access token and a refresh token",
    tokenResponse.ok && !!accessToken && typeof tokens.refresh_token === "string",
    `${tokenResponse.status}${tokens.error === undefined ? "" : ` ${oauthError(tokens.error)}`}`
  );
  if (!accessToken) throw new ScriptError("no access token");
  if (!looksLikeAccessToken(accessToken)) throw new ScriptError("the access token is not a JWT");
  assert(
    "5. this checkout can prove the access token good without an exchange",
    await connectsWithoutExchange(accessToken),
    issuer === OAUTH_ISSUER ? "it would exchange on every connect" : `set ASSEMBLYAI_OAUTH_ISSUER=${issuer}`
  );

  // AssemblyAI answers a made-up transcript id with 400 "transcript id not found" only for a key it accepted.
  const client = new Client({ name: "oauth-preview-test", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers: deploymentHeaders({ Authorization: `Bearer ${accessToken}` }) },
  });
  await client.connect(transport);
  const tools = await client.listTools();
  assert("6. tools/list works with the access token", tools.tools.length > 0, `${tools.tools.length} tools`);
  const probe = (await client.callTool({
    name: "get_transcript",
    arguments: { transcript_id: "00000000-0000-0000-0000-000000000000" },
  })) as { isError?: boolean; content?: Array<{ text?: string }> };
  const probeText = probe.content?.map((c) => c.text ?? "").join(" ") ?? "";
  assert(
    "6. the exchanged key is accepted by the AssemblyAI API",
    probe.isError === true && /transcript id not found/i.test(probeText),
    `isError=${probe.isError === true}, ${probeText.length} characters of another answer`
  );
  await client.close();

  const tampered = `${accessToken.slice(0, -4)}AAAA`;
  const refused = await fetch(MCP_URL, {
    method: "POST",
    headers: deploymentHeaders({
      Authorization: `Bearer ${tampered}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    }),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert(
    "7. a tampered token is a 401 with a challenge",
    refused.status === 401 && (refused.headers.get("WWW-Authenticate") ?? "").includes("invalid_token"),
    String(refused.status)
  );

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

run().catch(stop);
