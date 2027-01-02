/** Ways a page may write "@", including the spelled-out forms used against spam bots. */
const AT = String.raw`(?:\s*@\s*|\s*[\[({<]\s*(?:at|@)\s*[\])}>]\s*)`;

const ADDRESS = new RegExp(
  String.raw`[\w.%+-]+${AT}[\w-]|[\w.%+-]+\s+at\s+[\w-]+\s+dot\s+\w|[\])}]${AT}[\w-]`,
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
