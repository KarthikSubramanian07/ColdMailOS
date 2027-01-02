import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runFollowUps } from "../src/followups";
import { handleWebhook } from "../src/webhook/handler";
import { fakeWorld, json, rowId, type FakeRow, type WorldOptions } from "./fakeWorld";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

const title = (text: string) => ({ title: [{ plain_text: text }] });
const noAnswer = () => {
  throw new Error("timed out");
};

describe("follow-ups", () => {
  const now = Date.parse("2027-01-20");
  const emailed = (n = 1, last: string | null = "2027-01-01"): FakeRow => ({
    id: rowId(n),
    properties: {
      "Contact Name": title("Jane"),
      Status: { select: { name: "Emailed" } },
      Email: { email: "jane@x.edu" },
      "Follow-ups": { number: 0 },
      "Last Emailed": { date: last ? { start: last } : null },
    },
  });
  const run = (w: ReturnType<typeof fakeWorld>) => runFollowUps(w.env, "https://w.dev", now);
  const state = (w: ReturnType<typeof fakeWorld>) => [
    w.rows[0].properties["Follow-ups"].number,
    w.rows[0].properties["Last Emailed"].date.start,
  ];

  it("drafts once and saves the link", async () => {
    const w = fakeWorld({ rows: [emailed()] });
    expect((await run(w)).drafted).toBe(1);
    expect((await run(w)).drafted).toBe(0);
    expect(w.gmailDrafts()).toBe(1);
    expect(state(w)).toEqual([1, "2027-01-20"]);
    expect(w.rows[0].properties["Gmail Draft"].url).toContain("#drafts/m1");
  });

  it("makes no Gmail draft while Notion can't record it", async () => {
    const w = fakeWorld({ rows: [emailed()], notionWrite: () => json({}, 400) });
    for (let i = 0; i < 3; i++) await run(w);
    expect(w.gmailDrafts()).toBe(0);
  });

  it("does not repeat a draft whose link could not be saved", async () => {
    const w = fakeWorld({
      rows: [emailed()],
      notionWrite: (_m, body) => (body.properties["Gmail Draft"] ? json({}, 400) : undefined),
    });
    for (let i = 0; i < 3; i++) await run(w);
    expect(w.gmailDrafts()).toBe(1);
  });

  it("puts the row back when Gmail refuses, so the next run tries again", async () => {
    let refuse = true;
    const w = fakeWorld({
      rows: [emailed()],
      gmail: () => (refuse ? json({}, 403) : json({ message: { id: "m1" } })),
    });
    await run(w);
    expect(state(w)).toEqual([0, "2027-01-01"]);
    refuse = false;
    expect((await run(w)).drafted).toBe(1);
  });

  it("counts the follow-up when Gmail never answers, since the draft may exist", async () => {
    const w = fakeWorld({ rows: [emailed()], gmail: noAnswer });
    const report = await run(w);
    expect(report.errors[0]).toContain("check your Drafts folder");
    expect(state(w)).toEqual([1, "2027-01-20"]);
  });

  it("drafts once when two runs overlap", async () => {
    const w = fakeWorld({ rows: [emailed()] });
    await Promise.all([run(w), run(w)]);
    expect(w.gmailDrafts()).toBe(1);
  });

  it("stays within the request budget when recording many first dates", async () => {
    const w = fakeWorld({ rows: Array.from({ length: 80 }, (_, i) => emailed(i + 1, null)) });
    const first = await run(w);
    expect(first.stoppedEarly).toBe(true);
    expect(w.calls.length).toBeLessThanOrEqual(45);
    expect(first.baselined + (await run(w)).baselined).toBe(80);
  });
});

describe("the Draft Email webhook", () => {
  const ticked = (o: WorldOptions = {}) =>
    fakeWorld({
      rows: [{ id: rowId(1), properties: { "Contact Name": title("Jane"), "Draft Email": { checkbox: true } } }],
      ...o,
    });
  const fire = async (w: ReturnType<typeof fakeWorld>) => {
    const res = await handleWebhook(
      new Request("https://w.dev/webhook/notion?secret=s", {
        method: "POST",
        body: JSON.stringify({ data: { id: rowId(1) } }),
      }),
      w.env,
    );
    return res.status;
  };

  it("drafts once when it fires twice at the same moment", async () => {
    const w = ticked();
    expect(await Promise.all([fire(w), fire(w)])).toEqual([200, 200]);
    await fire(w);
    expect(w.gmailDrafts()).toBe(1);
  });

  it("saves the missing link on the next try instead of drafting again", async () => {
    let refuse = true;
    const w = ticked({
      notionWrite: (_m, body) =>
        refuse && body.properties["Gmail Draft"] ? json({}, 400) : undefined,
    });
    expect(await fire(w)).toBe(500);
    refuse = false;
    expect(await fire(w)).toBe(200);
    expect(w.gmailDrafts()).toBe(1);
    expect(w.rows[0].properties["Gmail Draft"].url).toContain("#drafts/m1");
  });

  it("can be tried again straight away when Gmail refuses", async () => {
    let refuse = true;
    const w = ticked({ gmail: () => (refuse ? json({}, 403) : json({ message: { id: "m1" } })) });
    expect(await fire(w)).toBe(500);
    refuse = false;
    expect(await fire(w)).toBe(200);
    expect(w.gmailDrafts()).toBe(1);
  });

  it("does not draft again right after Gmail failed to answer", async () => {
    let attempts = 0;
    const w = ticked({ gmail: () => (attempts++, noAnswer()) });
    await fire(w);
    await fire(w);
    expect(attempts).toBe(1);
  });
});
