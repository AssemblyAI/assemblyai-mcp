import { OAUTH_ISSUER, OAUTH_SCOPES } from "../../../src/oauth";

const HOST_HEADER = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?$/;

function validOrigin(proto: string, host: string): string | undefined {
  if ((proto !== "http" && proto !== "https") || !HOST_HEADER.test(host)) return undefined;
  try {
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return undefined;
  }
}

function publicRequestOrigin(req: Request): string {
  const fallback = new URL(req.url).origin;
  const forwardedHost = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const forwardedProto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (forwardedHost) return validOrigin(forwardedProto || "https", forwardedHost) ?? fallback;

  const forwarded = req.headers.get("forwarded")?.split(",")[0];
  if (forwarded) {
    let host: string | undefined;
    let proto: string | undefined;
    for (const part of forwarded.split(";")) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      const key = part.slice(0, eq).trim().toLowerCase();
      const value = part.slice(eq + 1).trim().replace(/^"|"$/g, "");
      if (key === "host" && value) host = value;
      else if (key === "proto" && value) proto = value.toLowerCase();
    }
    if (host) return validOrigin(proto || "https", host) ?? fallback;
  }

  return fallback;
}

/** https://datatracker.ietf.org/doc/html/rfc9728 */
export function GET(req: Request) {
  const resource = `${publicRequestOrigin(req)}/mcp`;
  return Response.json(
    {
      resource,
      authorization_servers: [OAUTH_ISSUER],
      scopes_supported: OAUTH_SCOPES,
      bearer_methods_supported: ["header"],
      resource_documentation: "https://www.assemblyai.com/docs/mcp-server",
    },
    {
      headers: {
        "Cache-Control": "public, max-age=3600",
        Vary: "X-Forwarded-Host, X-Forwarded-Proto, Forwarded",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
      },
    }
  );
}

export function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
    },
  });
}
