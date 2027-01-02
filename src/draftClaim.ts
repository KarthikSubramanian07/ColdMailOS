import type { Env } from "./types";

/**
 * One draft at a time per row, so two webhooks for the same tick (or two
 * follow-up runs) don't both create one. KV has no atomic "set if absent", so
 * `inFlight` covers requests that land in the same Worker instance.
 */
const inFlight = new Set<string>();
const CLAIM_TTL = 10 * 60;
const key = (pageId: string) => `drafting:${pageId}`;

export async function claimDraft(env: Env, pageId: string): Promise<boolean> {
  if (inFlight.has(pageId)) return false;
  inFlight.add(pageId);
  try {
    if ((await env.KV.get(key(pageId))) === null) {
      await env.KV.put(key(pageId), "1", { expirationTtl: CLAIM_TTL });
      return true;
    }
  } catch (err) {
    inFlight.delete(pageId);
    throw err;
  }
  inFlight.delete(pageId);
  return false;
}

/** `keep` leaves the row blocked until the claim runs out by itself. */
export async function releaseDraft(env: Env, pageId: string, keep = false): Promise<void> {
  inFlight.delete(pageId);
  if (!keep) await env.KV.delete(key(pageId));
}
