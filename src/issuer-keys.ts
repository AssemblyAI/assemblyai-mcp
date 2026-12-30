/** The OAuth issuer's published signing keys. Callers get what is in memory and never wait for a load. */

import { createPublicKey, type JsonWebKey, type KeyObject, verify } from "node:crypto";

import { MAX_ERROR_BODY_BYTES, readErrorText } from "./assemblyai";
import { log, scrubForLog } from "./log";

const KEYS_REFRESH_MS = 10 * 60 * 1000;
const KEYS_MAX_AGE_MS = 60 * 60 * 1000;
/** Longer than a load can take, so loads never overlap. An unknown key id never causes one of its own. */
const KEYS_RETRY_MS = 60 * 1000;
const LOAD_TIMEOUT_MS = 3_000;
const MIN_RSA_BITS = 2048;

let keys = new Map<string, KeyObject>();
let loadedAt = -Infinity;
let attemptedAt = -Infinity;

export function clearIssuerKeys(): void {
  keys = new Map();
  loadedAt = -Infinity;
  attemptedAt = -Infinity;
}

class AnswerTooLarge extends Error {}

async function getJson(fetcher: typeof fetch, url: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetcher(url, { headers: { Accept: "application/json" }, redirect: "error", signal });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status}`);
  }
  const text = await readErrorText(response, MAX_ERROR_BODY_BYTES + 1);
  if (Buffer.byteLength(text) > MAX_ERROR_BODY_BYTES) throw new AnswerTooLarge("the answer is too large");
  const body: unknown = JSON.parse(text);
  if (!body || typeof body !== "object") throw new Error("not a JSON object");
  return body as Record<string, unknown>;
}

function usableKey(jwk: JsonWebKey | null): KeyObject | undefined {
  if (jwk?.kty !== "RSA" || jwk.alg !== "RS256" || jwk.use !== "sig") return undefined;
  if (jwk.key_ops !== undefined && !(Array.isArray(jwk.key_ops) && jwk.key_ops.includes("verify"))) return undefined;
  try {
    const key = createPublicKey({ key: { kty: "RSA", n: jwk.n, e: jwk.e }, format: "jwk" });
    return (key.asymmetricKeyDetails?.modulusLength ?? 0) >= MIN_RSA_BITS ? key : undefined;
  } catch {
    return undefined;
  }
}

/** Throws only when there is no answer to trust. A published set with no usable key is an answer: every key was withdrawn. */
async function fetchKeys(issuer: string, fetcher: typeof fetch): Promise<Map<string, KeyObject>> {
  const signal = AbortSignal.timeout(LOAD_TIMEOUT_MS);
  const metadata = await getJson(fetcher, `${issuer}/.well-known/oauth-authorization-server`, signal);
  const { jwks_uri } = metadata;
  if (metadata.issuer !== issuer) throw new Error("the metadata names another issuer");
  if (typeof jwks_uri !== "string" || new URL(jwks_uri).origin !== new URL(issuer).origin) {
    throw new Error("jwks_uri is not on the issuer's origin");
  }
  const { keys: published } = await getJson(fetcher, jwks_uri, signal);
  if (!Array.isArray(published)) throw new Error("the key set has no list of keys");
  const usable = new Map<string, KeyObject>();
  for (const jwk of published as Array<JsonWebKey | null>) {
    const key = usableKey(jwk);
    if (key && typeof jwk?.kid === "string") usable.set(jwk.kid, key);
  }
  return usable;
}

function issuerKey(kid: string, issuer: string, now: number, fetcher: typeof fetch): KeyObject | undefined {
  if (now - loadedAt >= KEYS_REFRESH_MS && now - attemptedAt >= KEYS_RETRY_MS) {
    attemptedAt = now;
    void fetchKeys(issuer, fetcher)
      .then((loaded) => {
        keys = loaded;
        loadedAt = now;
      })
      .catch((error) => {
        // It may be a valid set that withdraws a held key, and this server can't read it.
        if (error instanceof AnswerTooLarge) keys = new Map();
        log({
          event: "oauth_issuer_keys_unavailable",
          level: "warn",
          detail: scrubForLog(error instanceof Error ? error.message : String(error)),
        });
      });
  }
  return now - loadedAt < KEYS_MAX_AGE_MS ? keys.get(kid) : undefined;
}

/** RS256 only, the one algorithm the issuer signs access tokens with. False also means "can't tell yet". */
export function signedByIssuer(
  token: string,
  header: Record<string, unknown>,
  issuer: string,
  now: number,
  fetcher: typeof fetch
): boolean {
  if (header.alg !== "RS256" || typeof header.kid !== "string" || "crit" in header) return false;
  const key = issuerKey(header.kid, issuer, now, fetcher);
  if (!key) return false;
  const dot = token.lastIndexOf(".");
  const signature = Buffer.from(token.slice(dot + 1), "base64url");
  // Several base64url spellings decode to one signature; accept only the canonical one, so a refused token has no aliases.
  if (signature.toString("base64url") !== token.slice(dot + 1)) return false;
  return verify("sha256", Buffer.from(token.slice(0, dot)), key, signature);
}
