import type { Contact, Env } from "../types";
import { KV_KEYS } from "../config";

/** SHA-256 hex digest of a string (used as a page content fingerprint). */
export async function hashText(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** True if the page content is byte-identical to the last FULLY-SYNCED run. */
export async function isUnchanged(env: Env, url: string, hash: string): Promise<boolean> {
  const previous = await env.KV.get(KV_KEYS.hash(url));
  return previous === hash;
}

/** Record the content hash so a fully-synced page is skipped next run. */
export async function saveHash(env: Env, url: string, hash: string): Promise<void> {
  await env.KV.put(KV_KEYS.hash(url), hash);
}

/**
 * Extraction results, keyed by the hash of each chunk. A big page is extracted a
 * few chunks per run; the finished ones are read back from here, even if another
 * part of the page (a view counter, a date) has changed since. 30-day TTL.
 */
export async function getChunkContacts(env: Env, hash: string): Promise<Contact[] | null> {
  const raw = await env.KV.get(KV_KEYS.chunk(hash));
  return raw ? (JSON.parse(raw) as Contact[]) : null;
}

export async function saveChunkContacts(
  env: Env,
  hash: string,
  contacts: Contact[],
): Promise<void> {
  await env.KV.put(KV_KEYS.chunk(hash), JSON.stringify(contacts), {
    expirationTtl: 60 * 60 * 24 * 30,
  });
}

/** After this many refusals in a day, a chunk is left out until the next day. */
const MAX_CHUNK_FAILURES = 3;

/** Keyed by model too, so switching to a working model retries straight away. */
const failureKey = (env: Env, hash: string) => KV_KEYS.chunkFailures(env.GROQ_MODEL, hash);

export async function isChunkGivenUp(env: Env, hash: string): Promise<boolean> {
  return Number(await env.KV.get(failureKey(env, hash))) >= MAX_CHUNK_FAILURES;
}

export async function countChunkFailure(env: Env, hash: string): Promise<void> {
  const failures = Number(await env.KV.get(failureKey(env, hash))) + 1;
  await env.KV.put(failureKey(env, hash), String(failures), { expirationTtl: 60 * 60 * 24 });
}

/** Where an unfinished pass over the URL list should pick up again. */
export interface Resume {
  url: string;
  /** Runs in a row that ended on this page without adding a row. */
  tries: number;
}

export async function loadResume(env: Env): Promise<Resume | null> {
  const raw = await env.KV.get(KV_KEYS.resume);
  return raw ? (JSON.parse(raw) as Resume | null) : null;
}

export async function saveResume(env: Env, resume: Resume | null): Promise<void> {
  await env.KV.put(KV_KEYS.resume, JSON.stringify(resume));
}
