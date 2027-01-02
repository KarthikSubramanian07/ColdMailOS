import type { Contact, Env, Mode } from "./types";
import { boolVar, intVar, loadMode, loadSourceUrls } from "./config";
import { HttpError, countRequests, isOutage } from "./http";
import { fetchPage } from "./extract/fetchPage";
import { checkRobots } from "./extract/robots";
import { extractContacts, huntEmail } from "./extract/extractWithLLM";
import { verifyEmail } from "./verify/email";
import { EMAIL_CONFIDENCE } from "./notion/schema";
import {
  countChunkFailure,
  getChunkContacts,
  hashText,
  isChunkGivenUp,
  isUnchanged,
  loadResume,
  saveChunkContacts,
  saveHash,
  saveResume,
  type Resume,
} from "./extract/cache";
import { NotionClient } from "./notion/client";
import { wasRemoved } from "./removed";
import {
  contactKeys,
  contactToProperties,
  dedupeBatch,
  duplicatePageIds,
  loadExistingRows,
} from "./notion/sync";

export interface ScrapeReport {
  mode: Mode;
  urlsConfigured: number;
  urlsProcessed: number;
  urlsUnchanged: number;
  urlsFailed: number;
  created: number;
  skippedDuplicate: number;
  skippedRemoved: number;
  duplicatesArchived: number;
  emailsFoundViaFallback: number;
  robotsBlocked: number;
  stoppedEarly: boolean;
  errors: string[];
}

/** Subrequests reserved as headroom before the free-plan cap of 50. */
const SAFETY_MARGIN = 3;
/**
 * Characters per LLM extraction chunk. Kept modest on purpose: a dense
 * directory chunk yields one JSON object per person, and too many at once
 * overflows the model's output-token limit -> truncated, unparseable JSON ->
 * zero contacts. Smaller chunks keep each response comfortably parseable.
 */
const CHUNK_CHARS = 7_000;
const CHUNK_OVERLAP = 500;

/** Runs in a row one page may hold up the list without adding a row. */
const MAX_PAGE_TRIES = 10;
/** Notion refusing this many rows in a row means the database itself is wrong. */
const MAX_ROW_REFUSALS = 3;
/** Requests one email hunt may need, plus verifying and writing the row. */
const HUNT_BUDGET = 8;

/** Ends the run: whatever comes next would fail for the same reason. */
class StopRun extends Error {}

/**
 * The scrape job. Fetches each page, skips unchanged ones (content hash),
 * extracts contacts per mode - CHUNKING large pages so nobody is truncated
 * away - then incrementally creates Notion rows within the free-plan
 * subrequest budget. Extractions are cached per chunk, so a big page that needs
 * several runs to fully sync is only sent to the LLM once. A page's hash is
 * saved ONLY when all its contacts are written. A run that ends before the last
 * URL is picked up there by the next one. Also archives exact duplicates.
 */
export async function runScrape(baseEnv: Env, onlyUrl?: string): Promise<ScrapeReport> {
  const { env, left } = countRequests(baseEnv, intVar(baseEnv.MAX_SUBREQUESTS, 45));
  // Queue consumers pass a single URL (one message = one fresh-budget invocation);
  // the cron/manual path processes the whole configured list.
  const urls = onlyUrl ? [onlyUrl] : [...new Set(await loadSourceUrls(env))];
  const mode = await loadMode(env);
  const maxPages = intVar(env.MAX_PAGES_PER_RUN, 200);
  const throttleMs = intVar(env.LLM_THROTTLE_MS, 2200);
  const enrichEnabled = mode === "startup" || boolVar(env.ENABLE_PROFILE_SECOND_PASS);
  const maxLlmPerRun = intVar(env.MAX_LLM_CALLS_PER_RUN, 6);

  const notion = new NotionClient(env);
  const report: ScrapeReport = {
    mode,
    urlsConfigured: urls.length,
    urlsProcessed: 0,
    urlsUnchanged: 0,
    urlsFailed: 0,
    created: 0,
    skippedDuplicate: 0,
    skippedRemoved: 0,
    duplicatesArchived: 0,
    emailsFoundViaFallback: 0,
    robotsBlocked: 0,
    stoppedEarly: false,
    errors: [],
  };

  let llmCalls = 0;
  const throttle = async () => {
    if (llmCalls > 0) await sleep(throttleMs);
    llmCalls++;
  };

  // 1) Index existing rows, archive exact duplicates, build the "seen" set.
  const existing = await loadExistingRows(notion, env.NOTION_DATABASE_ID);
  const seen = new Set(existing.flatMap((r) => r.keys));
  for (const pageId of duplicatePageIds(existing)) {
    if (left() <= SAFETY_MARGIN) break;
    try {
      await notion.archivePage(pageId);
      report.duplicatesArchived++;
    } catch (err) {
      report.errors.push(`archive dup ${pageId}: ${errText(err)}`);
    }
  }

  // 2) Process each source page.
  let maxEnrich = 10; // cap costly fallback LLM calls per run
  let rowRefusals = 0;
  const resume = onlyUrl ? null : await loadResume(env);
  let next: Resume | null = null;
  try {
    const start = Math.max(0, urls.indexOf(resume?.url ?? ""));
    for (let i = start; i < urls.length; i++) {
      const url = urls[i];
      const tries = resume?.url === url ? resume.tries : 0;
      next = { url, tries };
      if (i - start >= maxPages || left() <= SAFETY_MARGIN) {
        report.stoppedEarly = true;
        break;
      }
      const createdBefore = report.created;
      if (!(await processPage(url, tries + 1 >= MAX_PAGE_TRIES))) {
        report.stoppedEarly = true;
        next.tries = report.created > createdBefore ? 0 : tries + 1;
        break;
      }
      next = null;
      if (rowRefusals >= MAX_ROW_REFUSALS) {
        // Go on with the next page then, in case it was only these rows after all.
        if (i + 1 < urls.length) next = { url: urls[i + 1], tries: 0 };
        report.stoppedEarly = true;
        break;
      }
    }
  } catch (err) {
    if (!(err instanceof StopRun) || onlyUrl) throw err; // a queue retries the message later
    report.stoppedEarly = true;
    report.errors.push(err.message);
    if (next) next.tries++;
  } finally {
    if (!onlyUrl && (resume || next)) await saveResume(env, next);
  }

  console.log("[scrape]", JSON.stringify(report));
  return report;

  /**
   * Handle one page. False when this run's budget ran out first, so the next run
   * has to come back to it; on the last try the page keeps what it got instead.
   */
  async function processPage(url: string, lastTry: boolean): Promise<boolean> {
    // Respect robots.txt before touching the page (cached per origin in KV).
    const gate = await checkRobots(env, url);
    if (!gate.allowed) {
      report.robotsBlocked++;
      report.errors.push(`robots.txt disallows ${url}`);
      return true;
    }
    if (gate.crawlDelayMs) await sleep(Math.min(gate.crawlDelayMs, 10_000));

    let text: string;
    try {
      text = await fetchPage(url, env);
    } catch (err) {
      report.urlsFailed++;
      report.errors.push(`${url}: ${errText(err)}`);
      return true;
    }

    const hash = await hashText(text);
    if (await isUnchanged(env, url, hash)) {
      report.urlsUnchanged++;
      return true;
    }

    // Extract a bounded number of chunks per run. This keeps a single /scrape fast
    // enough to never time out, even on a huge directory page that needs several
    // runs to fully extract.
    const extracted: Contact[] = [];
    let complete = true;
    for (const chunk of chunkText(text)) {
      const chunkHash = await hashText(chunk);
      const cached = await getChunkContacts(env, chunkHash);
      if (cached) {
        extracted.push(...cached.map((c) => ({ ...c, source_url: url })));
        continue;
      }
      if (await isChunkGivenUp(env, chunkHash)) {
        report.errors.push(`extract ${url}: part of the page keeps failing and was left out`);
        complete = false;
        continue;
      }
      if (llmCalls >= maxLlmPerRun || left() <= SAFETY_MARGIN) {
        if (!lastTry) return false;
        report.errors.push(`${url}: still not read in full after ${MAX_PAGE_TRIES} runs, moving on`);
        complete = false;
        break;
      }
      try {
        await throttle();
        const contacts = await extractContacts(env, chunk, url, mode);
        await saveChunkContacts(env, chunkHash, contacts);
        extracted.push(...contacts);
      } catch (err) {
        const message = `extract ${url}: ${errText(err)}`;
        const status = err instanceof HttpError ? err.status : 0;
        // A server error can also be caused by this chunk, so it may not stop every run.
        if (!isOutage(err) || status === 0 || status >= 500) await countChunkFailure(env, chunkHash);
        if (isOutage(err)) throw new StopRun(message);
        report.errors.push(message);
        complete = false;
      }
    }

    // Create rows incrementally; only hash the page once fully synced.
    for (const contact of dedupeBatch(extracted)) {
      if (contactKeys(contact).some((k) => seen.has(k))) {
        report.skippedDuplicate++;
        continue;
      }
      if (await wasRemoved(env, contact)) {
        report.skippedRemoved++;
        continue;
      }
      if (left() <= SAFETY_MARGIN + 1) return lastTry;

      // Optional email fallback on a linked page (always on in startup mode).
      if (!contact.email && contact.profile_url && enrichEnabled && maxEnrich > 0 && left() > HUNT_BUDGET) {
        maxEnrich--;
        const found = await tryFindEmail(contact.profile_url, lastTry);
        if (found) {
          contact.email = found;
          report.emailsFoundViaFallback++;
          if (contactKeys(contact).some((k) => seen.has(k))) {
            report.skippedDuplicate++;
            continue;
          }
          if (await wasRemoved(env, contact)) {
            report.skippedRemoved++;
            continue;
          }
        }
      }

      // Grade any email we have (syntax + role/disposable + MX-via-DoH) so the
      // board shows confidence and drafting only pre-fills a "Safe" recipient.
      if (contact.email && left() > SAFETY_MARGIN) {
        const verdict = await verifyEmail(env, contact.email);
        contact.email_confidence = EMAIL_CONFIDENCE[verdict.grade];
      }

      // Reserve all of this contact's keys (name+entity and email) so later
      // pages/runs don't create an email/no-email duplicate of the same person.
      for (const k of contactKeys(contact)) seen.add(k);
      try {
        await notion.createPage(env.NOTION_DATABASE_ID, contactToProperties(contact));
        report.created++;
        rowRefusals = 0;
      } catch (err) {
        const message = `create ${contact.contact_name}: ${errText(err)}`;
        // A 400 is about this row, unless every row gets one (a missing column).
        const rowOnly = err instanceof HttpError && err.status === 400;
        if (!rowOnly) throw new StopRun(message);
        report.errors.push(message);
        complete = false;
        if (++rowRefusals >= MAX_ROW_REFUSALS) {
          if (onlyUrl) throw new StopRun(message);
          return true;
        }
      }
    }

    if (complete) {
      await saveHash(env, url, hash);
      report.urlsProcessed++;
    }
    return true;
  }

  /** Try a few common paths on a company/profile site for a visible email. */
  async function tryFindEmail(baseUrl: string, lastTry: boolean): Promise<string | null> {
    for (const candidate of candidatePages(baseUrl, mode)) {
      if (left() <= HUNT_BUDGET) return null;
      const gate = await checkRobots(env, candidate);
      if (!gate.allowed) continue; // honor robots.txt on fallback fetches too
      let text: string;
      try {
        text = await fetchPage(candidate, env);
      } catch {
        continue;
      }
      try {
        const email = await huntEmail(env, text, throttle);
        if (email) return email;
      } catch (err) {
        if (isOutage(err) && !lastTry) throw new StopRun(`find email on ${candidate}: ${errText(err)}`);
        report.errors.push(`find email on ${candidate}: ${errText(err)}`);
      }
    }
    return null;
  }
}

/**
 * Split large page text into overlapping chunks so no one gets truncated away.
 * Chunks end at line breaks where possible, so a small edit near the top of a
 * page leaves the later chunks as they were.
 */
export function chunkText(text: string): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start + CHUNK_CHARS < text.length) {
    let end = start + CHUNK_CHARS;
    const lastBreak = text.lastIndexOf("\n", end);
    if (lastBreak > start + CHUNK_CHARS / 2) end = lastBreak;
    chunks.push(text.slice(start, end));
    const overlap = end - CHUNK_OVERLAP;
    const firstBreak = text.indexOf("\n", overlap);
    start = firstBreak >= 0 && firstBreak < end ? firstBreak + 1 : overlap;
  }
  chunks.push(text.slice(start));
  return chunks;
}

export function candidatePages(url: string, mode: Mode): string[] {
  if (mode !== "startup") return [url];
  try {
    const origin = new URL(url).origin;
    return [...new Set([url, `${origin}/contact`, `${origin}/careers`])];
  } catch {
    return [url];
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
