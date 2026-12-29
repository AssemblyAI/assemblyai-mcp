import { AsyncLocalStorage } from "node:async_hooks";

/** Not the platform limit: the route exports no maxDuration, so Vercel applies the project default (300 s with Fluid compute). */
export const ROUTE_BUDGET_MS = 60_000;

/** Kept free at the end of the request to encode and send the result. */
export const RETURN_RESERVE_MS = 5_000;

const current = new AsyncLocalStorage<{ startedAt: number; signal: AbortSignal | undefined }>();

export function withRequestClock<Req, Res>(handler: (req: Req) => Promise<Res>): (req: Req) => Promise<Res> {
  return (req) =>
    current.run({ startedAt: Date.now(), signal: (req as { signal?: AbortSignal } | undefined)?.signal }, () => handler(req));
}

export function currentRequest(): { startedAt: number; signal: AbortSignal | undefined } | undefined {
  return current.getStore();
}

export function remainingMs(now: number = Date.now()): number {
  return ROUTE_BUDGET_MS - (now - (current.getStore()?.startedAt ?? now));
}
