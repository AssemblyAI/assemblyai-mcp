const HOST = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?$/;

const PRODUCTION_HOST = "mcp.assemblyai.com";
const PRODUCTION_ORIGIN = `https://${PRODUCTION_HOST}`;
export const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function allowedHostnames(): Set<string> {
  const hosts = new Set([PRODUCTION_HOST]);
  const listed = [
    process.env.VERCEL_URL,
    process.env.VERCEL_BRANCH_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
    ...(process.env.PUBLIC_HOSTS ?? "").split(","),
  ];
  for (const entry of listed) {
    const hostname = entry?.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[:/].*$/, "");
    if (hostname) hosts.add(hostname);
  }
  return hosts;
}

function parseHost(value: string | undefined): URL | undefined {
  if (!value || !HOST.test(value)) return undefined;
  try {
    const parsed = new URL(`https://${value}`);
    return parsed.port === "0" ? undefined : parsed;
  } catch {
    return undefined;
  }
}

export function publicOrigin(forwardedHost: string | null | undefined, host: string | null | undefined): string {
  const direct = parseHost(host?.trim());
  const forwarded = parseHost(forwardedHost?.split(",")[0]?.trim());
  const allowed = allowedHostnames();
  if (forwarded && allowed.has(forwarded.hostname) && !LOCAL_HOSTNAMES.has(forwarded.hostname)) {
    return forwarded.origin;
  }
  if (direct && allowed.has(direct.hostname) && !LOCAL_HOSTNAMES.has(direct.hostname)) {
    return direct.origin;
  }
  // A local reverse proxy can use a single-label backend such as app:3000.
  const localBackend = direct
    ? LOCAL_HOSTNAMES.has(direct.hostname) || /^[a-z0-9-]+$/i.test(direct.hostname)
    : !host;
  const candidate = forwarded ?? direct;
  if (localBackend && candidate && LOCAL_HOSTNAMES.has(candidate.hostname)) return `http://${candidate.host}`;
  return PRODUCTION_ORIGIN;
}
