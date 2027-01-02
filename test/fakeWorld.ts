import { vi } from "vitest";
import type { Contact, Env } from "../src/types";

/**
 * Stand-ins for KV, Notion, Groq, Gmail, DNS and the web, kept in memory, so
 * whole runs can be tested without contacting anything.
 */
export interface WorldOptions {
  urls?: string[];
  mode?: string;
  vars?: Partial<Env>;
  rows?: FakeRow[];
  /** HTML (or a full response) for a page on the web. */
  page?: (url: string) => string | Response;
  /** Groq's answer. `name` is the schema being asked for, `text` the user message. */
  groq?: (name: string, text: string) => Response;
  /** Return a response to override Notion's normal behaviour for a write. */
  notionWrite?: (method: string, body: any) => Response | undefined;
  /** Gmail's answer to creating a draft. */
  gmail?: () => Response;
}
export interface FakeRow {
  id: string;
  archived?: boolean;
  properties: Record<string, any>;
}

export const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
export const llm = (answer: unknown) =>
  json({ choices: [{ message: { content: JSON.stringify(answer) } }] });
export const people = (...contacts: Partial<Contact>[]) =>
  llm({
    contacts: contacts.map((c) => ({
      contact_name: null,
      role: null,
      entity_name: null,
      email: null,
      context_summary: null,
      backing_or_affiliation: null,
      profile_url: null,
      ...c,
    })),
  });

export const rowId = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

export function fakeWorld(o: WorldOptions = {}) {
  const kv = new Map<string, string>([
    ["config:source-urls", JSON.stringify(o.urls ?? [])],
    [
      "config:profile",
      JSON.stringify({ mode: o.mode ?? "research", name: "N", background: "b", interests: "i" }),
    ],
  ]);
  const ttl = new Map<string, number | undefined>();
  const rows = o.rows ?? [];
  const calls: string[] = [];
  const prompts: { name: string; text: string }[] = [];
  let gmailDrafts = 0;

  const env = {
    KV: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string, opts?: { expirationTtl?: number }) => {
        kv.set(k, v);
        ttl.set(k, opts?.expirationTtl);
      },
      delete: async (k: string) => void kv.delete(k),
    },
    GROQ_MODEL: "m",
    NOTION_DATABASE_ID: "db",
    WEBHOOK_SECRET: "s",
    LLM_THROTTLE_MS: "0",
    MAX_SUBREQUESTS: "45",
    MAX_LLM_CALLS_PER_RUN: "6",
    ...o.vars,
  } as unknown as Env;

  const store = (properties: Record<string, any>) => {
    const stored = structuredClone(properties);
    for (const p of Object.values(stored)) {
      for (const t of [...(p.title ?? []), ...(p.rich_text ?? [])]) t.plain_text = t.text.content;
    }
    return stored;
  };

  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (!init.signal) throw new Error(`no time limit on ${url}`);
    calls.push(url);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (url.startsWith("https://api.notion.com/v1")) {
      const path = url.slice("https://api.notion.com/v1".length);
      if (path.endsWith("/query")) {
        const start = Number(body.start_cursor ?? 0);
        const live = rows.filter((r) => !r.archived);
        const more = live.length > start + 100;
        return json({
          results: live.slice(start, start + 100),
          has_more: more,
          next_cursor: more ? String(start + 100) : null,
        });
      }
      if (init.method) {
        const override = o.notionWrite?.(init.method, body);
        if (override) return override;
      }
      if (path === "/pages") {
        rows.push({ id: rowId(rows.length + 1), properties: store(body.properties) });
        return json({});
      }
      const row = rows.find((r) => path.endsWith(r.id));
      if (!row) return json({}, 404);
      if (body?.archived) row.archived = true;
      if (body?.properties) Object.assign(row.properties, store(body.properties));
      return json(row);
    }
    if (url.startsWith("https://api.groq.com")) {
      const name = body.response_format.json_schema.name;
      const text = body.messages[1].content;
      prompts.push({ name, text });
      if (o.groq) return o.groq(name, text);
      return name === "email_draft" ? llm({ subject: "S", body: "B" }) : people();
    }
    if (url.includes("oauth2.googleapis.com")) return json({ access_token: "t" });
    if (url.includes("gmail.googleapis.com")) {
      const res = o.gmail?.() ?? json({ id: "d", message: { id: `m${gmailDrafts + 1}` } });
      if (res.ok) gmailDrafts++;
      return res;
    }
    if (url.includes("dns-query")) return json({ Status: 0, Answer: [{ type: 15, data: "10 mx." }] });
    if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
    const page = o.page?.(url) ?? `<p>page ${url}</p>`;
    return page instanceof Response ? page : new Response(page);
  });

  return {
    env,
    kv,
    ttl,
    rows,
    calls,
    prompts,
    gmailDrafts: () => gmailDrafts,
    names: () =>
      rows
        .filter((r) => !r.archived)
        .map((r) => r.properties["Contact Name"].title[0]?.plain_text),
  };
}
