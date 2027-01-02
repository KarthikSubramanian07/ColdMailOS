import { describe, it, expect } from "vitest";
import { toTrackedHtml, newTrackId } from "../src/tracking";

describe("toTrackedHtml", () => {
  const body = "Hi,\nSee https://acme.com/work & say hi.\nBest";

  it("rewrites links through /c when click tracking is on", () => {
    const html = toTrackedHtml("https://w.example", "abc", body, { clicks: true, opens: false });
    expect(html).toContain('href="https://w.example/c/abc?u=https%3A%2F%2Facme.com%2Fwork"');
    expect(html).not.toContain("/o/abc"); // no pixel
  });

  it.each([
    ["see https://x.com/?a=1&b=2.", "https://x.com/?a=1&b=2"],
    ["(see https://x.com/a)", "https://x.com/a"],
    ["see https://x.com/Foo_(bar).", "https://x.com/Foo_(bar)"],
    ['"https://x.com/a"', "https://x.com/a"],
  ])("tracks the exact address in %j", (text, url) => {
    const html = toTrackedHtml("https://w.example", "abc", text, { clicks: true, opens: false });
    const href = /href="([^"]+)"/.exec(html)![1];
    expect(new URL(href).searchParams.get("u")).toBe(url);
  });

  it("shows the same text as the plain email", () => {
    const text = "see https://x.com/?a=1&b=2, <ok>.";
    const html = toTrackedHtml("https://w.example", "abc", text, { clicks: true, opens: false });
    expect(html.replace(/<[^>]+>/g, "")).toBe("see https://x.com/?a=1&amp;b=2, &lt;ok&gt;.");
  });

  it("leaves links direct when click tracking is off", () => {
    const html = toTrackedHtml("https://w.example", "abc", body, { clicks: false, opens: false });
    expect(html).toContain('href="https://acme.com/work"');
  });

  it("adds the open pixel only when open tracking is on", () => {
    const on = toTrackedHtml("https://w.example", "abc", body, { clicks: false, opens: true });
    expect(on).toContain('<img src="https://w.example/o/abc"');
  });

  it("escapes HTML special characters and keeps newlines as <br>", () => {
    const html = toTrackedHtml("https://w.example", "abc", body, { clicks: false, opens: false });
    expect(html).toContain("&amp;");
    expect(html).toContain("<br>");
  });
});

describe("newTrackId", () => {
  it("is a hex id with no dashes and is unique", () => {
    const a = newTrackId();
    const b = newTrackId();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });
});
