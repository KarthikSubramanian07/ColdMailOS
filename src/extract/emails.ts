/** Ways a page may write "@", including the spelled-out forms used against spam bots. */
const AT = String.raw`(?:\s*@\s*|\s*[\[({<]\s*(?:at|@)\s*[\])}>]\s*)`;
const DOT = String.raw`(?:\s*\.\s*|\s*[\[({<]\s*(?:dot|\.)\s*[\])}>]\s*|\s+dot\s+)`;

// The length limit keeps this fast on pages with very long unbroken strings.
const ADDRESS = new RegExp(
  String.raw`[\w.%+-]{1,64}${AT}[\w-]|[\w.%+-]{1,64}\s+at\s+[\w-]+\s+dot\s+\w|[\])}]${AT}[\w-]`,
  "gi",
);
const AROUND = 300;
const MAX_EXCERPT_CHARS = 12_000;

/** The parts of a page around anything that looks like an address; "" when there are none. */
export function emailExcerpts(text: string): string {
  const parts: { from: number; to: number }[] = [];
  for (const m of text.matchAll(ADDRESS)) {
    const from = Math.max(0, m.index - AROUND);
    const to = m.index + m[0].length + AROUND;
    const last = parts.at(-1);
    if (last && from <= last.to) last.to = to;
    else parts.push({ from, to });
  }
  return parts
    .map(({ from, to }) => text.slice(from, to))
    .join("\n")
    .slice(0, MAX_EXCERPT_CHARS);
}

/** Spaces and hyphens a page can carry without showing them. */
const INVISIBLE = /[\u00ad\u200b-\u200d\u2060\ufeff]/g;

/**
 * Whether the page really shows this address, possibly spelled out
 * ("jane [at] x [dot] edu") or as part of a group ("{jane, john}@x.edu").
 */
export function emailIsOnPage(email: string, pageText: string): boolean {
  const text = pageText
    .replace(INVISIBLE, "")
    .replace(/\\_/g, "_") // Markdown from the page renderer escapes underscores
    .toLowerCase();
  const [local, domain] = email.toLowerCase().split("@");
  const spelled = (s: string) =>
    s
      .split(".")
      .map((part) => part.replace(/[^a-z0-9]/g, "\\$&"))
      .join(DOT);
  const end = String.raw`(?![a-z0-9_-]|\.[a-z0-9])`;

  const alone = new RegExp(
    String.raw`(?<![a-z0-9._%+-])${spelled(local)}(?:${AT}|\s+at\s+)${spelled(domain)}${end}`,
  );
  if (alone.test(text)) return true;

  const group = new RegExp(String.raw`[\[({]([^\[\](){}]+)[\])}]${AT}${spelled(domain)}${end}`, "g");
  return [...text.matchAll(group)].some((m) => m[1].split(/[\s,;|/]+/).includes(local));
}
