import type { Env } from "../types";
import { request } from "../http";
import { USER_AGENT } from "./robots";

/** Jina is asked to render for up to 30s, so wait a little longer than that. */
const JINA_TIMEOUT_MS = 35_000;
/** Safety cap on total page text (very large pages are chunked by the caller). */
const MAX_TEXT_CHARS = 250_000;
/** Below this, a page is likely a JS-rendered shell; try a renderer if configured. */
const THIN_SHELL_CHARS = 600;

/**
 * Fetch a URL and return readable plain text (boilerplate stripped).
 *
 * Default path is a plain fetch + readability-style strip (free, no deps). If
 * that yields a thin shell (a JavaScript-rendered SPA returns almost no text to
 * a plain fetch) AND a Jina Reader key is configured, we escalate to Jina,
 * which renders JS server-side and returns clean markdown. The native result is
 * always the fallback, so the tool works fully without any renderer key.
 */
export async function fetchPage(url: string, env?: Env): Promise<string> {
  const native = await fetchNative(url, env);
  if (native.length >= THIN_SHELL_CHARS || !env?.JINA_API_KEY) return native;
  try {
    const rendered = await fetchViaJina(url, env, env.JINA_API_KEY);
    return rendered.length > native.length ? rendered : native;
  } catch {
    return native; // renderer failed/blocked: keep whatever the native path got
  }
}

async function fetchNative(url: string, env?: Env): Promise<string> {
  const res = await request(env, url, {
    headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml" },
    redirect: "follow",
  });
  if (!res.ok) throw new Error(`Fetch failed (${res.status} ${res.statusText}) for ${url}`);
  return htmlToText(await res.text(), res.url || url);
}

/** Render a JS page to clean markdown via Jina Reader (r.jina.ai). */
async function fetchViaJina(url: string, env: Env, apiKey: string): Promise<string> {
  const res = await request(
    env,
    `https://r.jina.ai/${url}`,
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "X-Return-Format": "markdown",
        "X-With-Links-Summary": "true", // append a deduped href/mailto footer
        "X-Timeout": "30",
      },
    },
    JINA_TIMEOUT_MS,
  );
  if (!res.ok) throw new Error(`Jina Reader failed (${res.status})`);
  const text = await res.text();
  return text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text;
}

/**
 * Lightweight readability-style extraction. We deliberately keep this simple
 * (no DOM parser in the Worker runtime) but do two things that matter for
 * this use case:
 *   1. Preserve `mailto:` addresses and anchor targets as inline text, because
 *      emails and profile links usually live in <a href> attributes.
 *      Relative links are resolved against `pageUrl`.
 *   2. Drop nav/header/footer/script/style noise before flattening tags.
 */
export function htmlToText(html: string, pageUrl?: string): string {
  let s = html;

  // Surface useful hrefs BEFORE we destroy the tags. Note: no angle brackets -
  // the tag-stripper below would delete anything that looks like "<...>", which
  // would drop the email we're trying to preserve.
  //   <a href="mailto:x@y.edu">Name</a>  ->  "Name x@y.edu"
  s = s.replace(
    /<a\b[^>]*href\s*=\s*["']mailto:([^"'?]+)[^>]*>([\s\S]*?)<\/a>/gi,
    (_m, email, inner) => `${stripTags(inner)} ${decodeEntities(email).replace(/%40/, "@")}`,
  );
  const baseHref = /<base\b[^>]*href\s*=\s*["']([^"']+)["']/i.exec(s)?.[1];
  const base = (baseHref && resolveLink(decodeEntities(baseHref), pageUrl)) || pageUrl;
  //   <a href="https://.../~jdoe">Jane Doe</a>  ->  "Jane Doe (https://.../~jdoe)"
  s = s.replace(
    /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (m, href, inner) => {
      const target = resolveLink(decodeEntities(href), base);
      return target ? `${stripTags(inner)} (${target})` : m;
    },
  );

  // Remove clearly non-content regions.
  s = s
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<template[\s\S]*?<\/template>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
  // Only the site's own header is noise. One inside an article or a card often
  // holds the person's name.
  const header = s.search(/<header\b/i);
  const content = s.search(/<(?:main|article)\b/i);
  if (header >= 0 && (content < 0 || header < content)) {
    s = s.replace(/<header\b[\s\S]*?<\/header>/i, " ");
  }

  // Turn block boundaries into newlines so people/rows stay separated.
  s = s.replace(/<br\b[^>]*>|<\/(p|div|li|tr|h[1-6]|section|article|br)\s*\/?>/gi, "\n");

  s = stripTags(s);
  s = decodeEntities(s);

  // Collapse whitespace while keeping line structure.
  s = s
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return s.length > MAX_TEXT_CHARS ? s.slice(0, MAX_TEXT_CHARS) : s;
}

/** Absolute form of an http(s) link; null for anything else (#top, tel:, javascript:). */
function resolveLink(href: string, base?: string): string | null {
  const link = href.trim();
  if (/^https?:\/\//i.test(link)) return link;
  if (link.startsWith("#") || !base) return null;
  // The common case, without building a URL for each link of a long directory.
  const origin = /^https?:\/\/[^/?#]+/i.exec(base)?.[0];
  if (origin && /^\/[^/\\]/.test(link)) return origin + link;
  try {
    const url = new URL(link, base);
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, " ");
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (m, n) => codePoint(Number(n)) ?? m)
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => codePoint(parseInt(n, 16)) ?? m);
}

const codePoint = (n: number): string | null => (n <= 0x10ffff ? String.fromCodePoint(n) : null);
