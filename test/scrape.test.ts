import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chunkText, runScrape } from "../src/cron";
import { handleScrapeBatch } from "../src/queue";
import { handleWebhook } from "../src/webhook/handler";
import { fakeWorld, json, llm, people, rowId } from "./fakeWorld";

beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => {}));
afterEach(() => vi.unstubAllGlobals());

/** The long Retry-After keeps the client from waiting and asking again within the test. */
const refused = (status: number) =>
  new Response(JSON.stringify({ error: { message: "no" } }), {
    status,
    headers: { "retry-after": "3600" },
  });

describe("when Groq fails", () => {
  it.each([401, 404])("stops on a %i and reads the page once that is fixed", async (status) => {
    let broken = true;
    const w = fakeWorld({
      urls: ["https://a.edu/p", "https://a.edu/q"],
      groq: () => (broken ? refused(status) : people({ contact_name: "Jane" })),
    });
    const first = await runScrape(w.env);
    expect(first).toMatchObject({ urlsProcessed: 0, stoppedEarly: true });
    expect(w.prompts).toHaveLength(1); // no point in asking again for the next page

    broken = false;
    await runScrape(w.env);
    expect(w.names()).toEqual(["Jane"]);
  });

  it("leaves out only the refused part, retries it, and never calls the page done", async () => {
    const w = fakeWorld({
      urls: ["https://a.edu/p"],
      page: () => `<p>${"Ann ".repeat(1700)}</p><p>${"Bad ".repeat(1000)}</p>`,
      groq: (_n, text) => (text.includes("Bad") ? refused(413) : people({ contact_name: "Ann" })),
    });
    for (let run = 0; run < 5; run++) {
      const report = await runScrape(w.env);
      expect(report.urlsProcessed + report.urlsUnchanged).toBe(0);
      expect(report.errors).not.toEqual([]);
    }
    expect(w.names()).toEqual(["Ann"]);
    expect(w.prompts.filter((p) => p.text.includes("Bad"))).toHaveLength(3);
  });

  it("is not held up forever by a part that always causes a server error", async () => {
    const w = fakeWorld({
      urls: ["https://a.edu/1", "https://a.edu/2"],
      groq: (_n, text) => (text.includes("/1") ? refused(500) : people({ contact_name: "Z" })),
    });
    for (let run = 0; run < 4; run++) await runScrape(w.env);
    expect(w.names()).toEqual(["Z"]);
  });

  it("makes the queue retry instead of acknowledging the page", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const w = fakeWorld({ groq: () => refused(401) });
    const msg = { body: { url: "https://a.edu/p" }, ack: vi.fn(), retry: vi.fn() };
    await handleScrapeBatch({ messages: [msg] } as any, w.env);
    expect(msg.retry).toHaveBeenCalled();
    expect(msg.ack).not.toHaveBeenCalled();
  });
});

describe("email hunt", () => {
  const founders = people(
    { contact_name: "F", entity_name: "Acme", profile_url: "https://acme.com" },
    { contact_name: "G", entity_name: "Beta" },
  );
  const world = (hunt: () => Response, page: string) =>
    fakeWorld({
      mode: "startup",
      urls: ["https://vc.com/p"],
      page: () => page,
      groq: (name) => (name === "email_hunt" ? hunt() : founders.clone()),
    });

  it("keeps going when one company page is refused", async () => {
    const w = world(() => refused(413), "<p>Write to jobs@acme.com</p>");
    const report = await runScrape(w.env);
    expect(w.names()).toEqual(["F", "G"]);
    expect(report.urlsProcessed).toBe(1);
  });

  it("does not ask the LLM about pages without any address", async () => {
    const w = world(() => llm({ email: null }), "<p>Nothing here</p>");
    await runScrape(w.env);
    expect(w.names()).toEqual(["F", "G"]);
    expect(w.prompts.map((p) => p.name)).toEqual(["contacts_extraction"]);
  });

  it("sends only the text around the addresses of a long page", async () => {
    const filler = "word ".repeat(20_000);
    const w = world(() => llm({ email: "jobs@acme.com" }), `<p>${filler} jobs@acme.com ${filler}</p>`);
    w.env.MAX_LLM_CALLS_PER_RUN = "50";
    await runScrape(w.env);
    const hunt = w.prompts.find((p) => p.name === "email_hunt")!;
    expect(hunt.text).toContain("jobs@acme.com");
    expect(hunt.text.length).toBeLessThan(1000);
    expect(w.rows[0].properties.Email.email).toBe("jobs@acme.com");
  });
});

describe("resuming", () => {
  it("reaches every URL of a list longer than one run can read", async () => {
    const urls = Array.from({ length: 60 }, (_, i) => `https://a.edu/${i}`);
    const w = fakeWorld({ urls, vars: { MAX_LLM_CALLS_PER_RUN: "100" } });
    const first = await runScrape(w.env);
    expect(first.stoppedEarly).toBe(true);
    let last = first;
    for (let run = 0; run < 5 && last.stoppedEarly; run++) last = await runScrape(w.env);
    expect(last.stoppedEarly).toBe(false);
    for (const url of urls) expect(w.calls).toContain(url);

    // The next pass starts from the top again.
    const before = w.calls.length;
    await runScrape(w.env);
    expect(w.calls.slice(before)).toContain(urls[0]);
  });

  it("finishes a big page whose text changes on every visit", async () => {
    let views = 0;
    const w = fakeWorld({
      urls: ["https://a.edu/big", "https://a.edu/other"],
      page: (url) =>
        url.endsWith("big") ? `<p>${"Jane Doe ".repeat(8000)} views ${++views}</p>` : "<p>other</p>",
      groq: () => people({ contact_name: "Jane" }),
    });
    for (let run = 0; run < 3; run++) await runScrape(w.env);
    expect(w.names()).toEqual(["Jane"]);
    expect(w.calls).toContain("https://a.edu/other");
  });

  it("does not let a page that is new on every visit block the list forever", async () => {
    let visit = 0;
    const w = fakeWorld({
      urls: ["https://a.edu/big", "https://a.edu/other"],
      page: (url) => (url.endsWith("big") ? `<p>${`v${visit++} `.repeat(20_000)}</p>` : "<p>other</p>"),
      groq: () => people({ contact_name: "Jane" }),
    });
    for (let run = 0; run < 11; run++) await runScrape(w.env);
    expect(w.names()).toEqual(["Jane"]);
    expect(w.calls).toContain("https://a.edu/other");
  });
});

describe("when Notion refuses a row", () => {
  it("still adds the other rows and pages, and tries the page again", async () => {
    const w = fakeWorld({
      urls: ["https://a.edu/1", "https://a.edu/2"],
      notionWrite: (_m, body) => (JSON.stringify(body).includes("Bad") ? json({}, 400) : undefined),
      groq: (_n, text) =>
        text.includes("/1")
          ? people({ contact_name: "A" }, { contact_name: "Bad" }, { contact_name: "C" })
          : people({ contact_name: "Z" }),
    });
    const report = await runScrape(w.env);
    expect(w.names()).toEqual(["A", "C", "Z"]);
    expect(report.errors).toHaveLength(1);
    expect((await runScrape(w.env)).urlsUnchanged).toBe(1); // only the page without a refusal
  });

  it("stops after three refusals in a row", async () => {
    let writes = 0;
    const w = fakeWorld({
      urls: ["https://a.edu/1"],
      notionWrite: () => (writes++, json({}, 400)),
      groq: () => people(...["A", "B", "C", "D", "E"].map((contact_name) => ({ contact_name }))),
    });
    expect((await runScrape(w.env)).stoppedEarly).toBe(true);
    expect(writes).toBe(3);
  });

  it("is not held up forever by a page with three bad rows", async () => {
    const w = fakeWorld({
      urls: ["https://a.edu/1", "https://a.edu/2"],
      notionWrite: (_m, body) => (JSON.stringify(body).includes("Bad") ? json({}, 400) : undefined),
      groq: (_n, text) =>
        text.includes("/1")
          ? people({ contact_name: "Bad1" }, { contact_name: "Bad2" }, { contact_name: "Bad3" })
          : people({ contact_name: "Z" }),
    });
    await runScrape(w.env);
    await runScrape(w.env);
    expect(w.names()).toEqual(["Z"]);
  });
});

it("archives only rows that are certainly the same person", async () => {
  const row = (n: number, name: string, entity: string, status: string) => ({
    id: rowId(n),
    properties: {
      "Contact Name": { title: [{ plain_text: name }] },
      Entity: { rich_text: [{ plain_text: entity }] },
      Status: { select: { name: status } },
    },
  });
  const w = fakeWorld({
    rows: [
      row(1, "", "", "Not Contacted"),
      row(2, "", "", "Not Contacted"),
      row(3, "Ann Lee", "", "Not Contacted"),
      row(4, "Ann Lee", "", "Not Contacted"),
      row(5, "Jane", "MIT", "Not Contacted"),
      row(6, "Jane", "MIT", "Emailed"),
    ],
  });
  await runScrape(w.env);
  expect(w.rows.filter((r) => r.archived).map((r) => r.id)).toEqual([rowId(5)]);
});

describe("removing a contact", () => {
  const remove = async (w: ReturnType<typeof fakeWorld>) => {
    w.rows[0].properties.Remove = { checkbox: true };
    await handleWebhook(
      new Request("https://w.dev/webhook/notion?secret=s", {
        method: "POST",
        body: JSON.stringify({ data: { id: w.rows[0].id } }),
      }),
      w.env,
    );
  };
  const world = (...contacts: Parameters<typeof people>) => {
    let edits = 0;
    return fakeWorld({
      urls: ["https://a.edu/p"],
      page: () => `<p>Updated ${edits++}. jane@a.edu office@a.edu</p>`,
      groq: () => people(...contacts),
    });
  };

  it("keeps them out when the page changes", async () => {
    const w = world({ contact_name: "Jane", entity_name: "Lab", email: "jane@a.edu" });
    await runScrape(w.env);
    await remove(w);
    expect((await runScrape(w.env)).skippedRemoved).toBe(1);
    expect(w.names()).toEqual([]);
  });

  it("does not keep out colleagues who share an office mailbox", async () => {
    const w = world({ contact_name: "Jane", email: "office@a.edu" });
    await runScrape(w.env);
    await remove(w);
    const again = fakeWorld({
      urls: ["https://a.edu/p"],
      page: () => "<p>office@a.edu</p>",
      groq: () => people({ contact_name: "Jane" }, { contact_name: "Bob", email: "office@a.edu" }),
    });
    for (const [k, v] of w.kv) if (k.startsWith("removed:")) again.kv.set(k, v);
    await runScrape(again.env);
    expect(again.names()).toEqual(["Bob"]);
  });
});

it("stays under the free-plan limit of 50 requests", async () => {
  const w = fakeWorld({
    mode: "startup",
    urls: ["https://vc.com/p"],
    page: () => "<p>mail jobs@c.com</p>",
    groq: (name) =>
      name === "email_hunt"
        ? llm({ email: null })
        : people(
            ...Array.from({ length: 60 }, (_, i) => ({
              contact_name: `F${i}`,
              entity_name: `C${i}`,
              profile_url: `https://c${i}.com`,
            })),
          ),
  });
  await runScrape(w.env);
  expect(w.calls.length).toBeLessThanOrEqual(45);
});

describe("chunkText", () => {
  it("does not end with a chunk that only repeats the previous one", () => {
    expect(chunkText("x".repeat(13_400))).toHaveLength(2);
  });
  it("keeps later chunks the same when something near the top grows", () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `Person number ${i}`).join("\n");
    const [firstA, ...a] = chunkText(`views 9\n${lines}`);
    const [firstB, ...b] = chunkText(`views 10\n${lines}`);
    expect(firstA).not.toBe(firstB);
    expect(a).toEqual(b);
  });
});
