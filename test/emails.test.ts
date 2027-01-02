import { afterEach, describe, expect, it, vi } from "vitest";
import { emailExcerpts, emailIsOnPage } from "../src/extract/emails";
import { extractContacts, huntEmail } from "../src/extract/extractWithLLM";
import { fakeWorld, llm, people } from "./fakeWorld";

afterEach(() => vi.unstubAllGlobals());

describe("addresses the model returns", () => {
  const page = "Jane Doe, Professor. Office: room@x.edu";

  it("are dropped from contacts when the page doesn't show them", async () => {
    const w = fakeWorld({
      groq: () =>
        people({ contact_name: "Jane", email: "jane.doe@x.edu" }, { contact_name: "R", email: "Room@x.edu" }),
    });
    const contacts = await extractContacts(w.env, page, "u", "research");
    expect(contacts.map((c) => c.email)).toEqual([null, "room@x.edu"]);
  });

  it("are dropped from the email hunt when the page doesn't show them", async () => {
    const w = fakeWorld({ groq: () => llm({ email: "jane.doe@x.edu" }) });
    expect(await huntEmail(w.env, page)).toBe(null);
  });
});

describe("emailIsOnPage", () => {
  it.each([
    "jane.doe@x.edu",
    "Jane.Doe@X.edu.",
    "mail: <jane.doe@x.edu>",
    "jane.doe @ x.edu",
    "jane.doe [at] x [dot] edu",
    "jane.doe(at)x(dot)edu",
    "jane [dot] doe {at} x . edu",
    "jane.doe at x dot edu",
    "jane dot doe at x dot edu",
    "jane.doe@\u200bx.edu",
    "{john, jane.doe}@x.edu",
    "(john|jane.doe)@x.edu",
  ])("finds it in %j", (text) => expect(emailIsOnPage("jane.doe@x.edu", text)).toBe(true));

  it.each([
    "Jane Doe works at x.edu",
    "mary.jane.doe@x.edu",
    "jane.doe@x.edu.au",
    "jane.doe@x.education",
    "jane.doe@cs.x.edu",
    "{john, jane}@x.edu",
  ])("does not find it in %j", (text) => expect(emailIsOnPage("jane.doe@x.edu", text)).toBe(false));
});

it("finds an address whose underscore is escaped as Markdown", () => {
  expect(emailIsOnPage("jane_doe@x.edu", "jane\\_doe@x.edu")).toBe(true);
});

describe("emailExcerpts", () => {
  it("is empty when nothing looks like an address", () => {
    expect(emailExcerpts("She works at Acme. Contact us.")).toBe("");
  });
  it.each(["a@b.co", "a [at] b [dot] co", "a at b dot co", "{a, b}@c.co"])("keeps %j", (text) =>
    expect(emailExcerpts(text)).toBe(text),
  );
  it("stays fast on a long unbroken string", () => {
    const start = performance.now();
    expect(emailExcerpts("x".repeat(250_000))).toBe("");
    expect(performance.now() - start).toBeLessThan(2000);
  });
  it("does not cut an address that follows closely after another", () => {
    const text = `a@b.co${" ".repeat(290)}someone.else@example.com`;
    expect(emailExcerpts(text)).toBe(text);
  });
});
