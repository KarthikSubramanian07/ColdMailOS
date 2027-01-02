import type { Env } from "./types";

/** Default wait for any outside service, covering the response body as well. */
const TIMEOUT_MS = 15_000;

/** An outside service answered with an error status. */
export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * `fetch` with a time limit. Every outgoing request goes through here, so a run
 * that carries a counter (see `countRequests`) knows what it has really used,
 * retries included.
 */
export async function request(
  env: Env | undefined,
  url: string,
  init: RequestInit = {},
  timeoutMs = TIMEOUT_MS,
): Promise<Response> {
  const counter = env?.requests;
  if (counter) counter.used++;
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  // Cloudflare counts each redirect hop; we can only see that there was at least one.
  if (counter && res.redirected) counter.used++;
  return res;
}

/** A copy of `env` that counts its requests, and how many of `max` are left. */
export function countRequests(env: Env, max: number): { env: Env; left: () => number } {
  const requests = { used: 0 };
  return { env: { ...env, requests }, left: () => max - requests.used };
}

/**
 * True when the service itself is the problem (no answer, bad key, rate limit,
 * outage), so trying the next item would fail the same way. False when only
 * this one request was refused.
 */
export function isOutage(err: unknown): boolean {
  if (!(err instanceof HttpError)) return true;
  return [401, 403, 404, 408, 429].includes(err.status) || err.status >= 500;
}
