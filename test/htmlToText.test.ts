import { describe, it, expect } from "vitest";
import { htmlToText } from "../src/extract/fetchPage";

describe("htmlToText", () => {
  it("removes script/style/nav/header/footer content", () => {
    const html =
      `<nav>NAVLINKS</nav><header>HEADERBAR</header>` +
      `<script>var secret=1</script><style>.x{color:red}</style>` +
      `<p>Real content here</p><footer>FOOTERSTUFF</footer>`;
    const out = htmlToText(html);
    expect(out).toContain("Real content here");
    expect(out).not.toContain("NAVLINKS");
    expect(out).not.toContain("HEADERBAR");
    expect(out).not.toContain("FOOTERSTUFF");
    expect(out).not.toContain("secret=1");
    expect(out).not.toContain("color:red");
  });

  it("preserves mailto addresses as inline text (survives tag stripping)", () => {
    const out = htmlToText(`<a href="mailto:jane@x.edu">Jane Doe</a>`);
    expect(out).toContain("jane@x.edu");
    expect(out).toContain("Jane Doe");
  });

  it("preserves http hrefs as inline text (profile URLs)", () => {
    const out = htmlToText(`<a href="https://x.edu/~jane">profile</a>`);
    expect(out).toContain("profile (https://x.edu/~jane)");
  });

  it("decodes HTML entities", () => {
    expect(htmlToText("<p>A &amp; B &#64; C &nbsp;D</p>")).toContain("A & B @ C");
  });

  it("collapses excessive whitespace/newlines", () => {
    const out = htmlToText("<p>a</p>\n\n\n\n<p>b</p>");
    expect(out).not.toMatch(/\n{3,}/);
    expect(out).toContain("a");
    expect(out).toContain("b");
  });

  it("strips remaining tags", () => {
    expect(htmlToText("<div><span>hi</span></div>")).not.toContain("<");
  });

  it("makes relative links absolute, so profile pages can be found", () => {
    const at = (html: string) => htmlToText(html, "https://x.edu/people/index.html");
    expect(at('<a href="/~jane">Jane</a>')).toBe("Jane (https://x.edu/~jane)");
    expect(at('<a href="jane.html">Jane</a>')).toBe("Jane (https://x.edu/people/jane.html)");
    expect(at('<base href="/staff/"><a href="jane">Jane</a>')).toBe("Jane (https://x.edu/staff/jane)");
  });

  it("decodes an escaped @ in a mailto link", () => {
    expect(htmlToText('<a href="mailto:jane%40x.edu">Mail</a>')).toBe("Mail jane@x.edu");
  });

  it("adds nothing for links that don't lead to a page", () => {
    for (const href of ["#top", "javascript:void(0)", "tel:+1555", "//["]) {
      expect(htmlToText(`<a href="${href}">Jane</a>`, "https://x.edu/")).toBe("Jane");
    }
  });

  it("starts a new line at <br>", () => {
    expect(htmlToText('Jane Doe<br>John Roe<br/>Ann Poe<br class="x">Bo')).toBe(
      "Jane Doe\nJohn Roe\nAnn Poe\nBo",
    );
  });

  it("leaves impossible character codes alone instead of failing the page", () => {
    expect(htmlToText("<p>Jane &#99999999; &#x110000;</p>")).toBe("Jane &#99999999; &#x110000;");
  });

  it("keeps a name inside an article's header but drops the site header", () => {
    const out = htmlToText(
      "<header>SITE</header><main><article><header><h2>Jane Doe</h2></header><p>Vision</p></article></main>",
    );
    expect(out).toBe("Jane Doe\nVision");
  });
});
