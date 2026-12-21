/**
 * The items written inside the project's documents: architecture decisions
 * (ADR-001), user stories (US-01), acceptance criteria (AC-01) and any other id a
 * document defines (RNF-02, BL-05). They have no table of their own: the document
 * is the source, and this reads from its Markdown where each id is defined and
 * the part that belongs to it.
 */

export type ItemType = "adr" | "story" | "criterion" | "other";

export interface DocItem {
  key: string;
  type: ItemType;
  title: string;
  /** The document that defines it. */
  doc: string;
  /** Only its own part of the document, as Markdown. */
  content: string;
}

/** How the definition is written, the clearest first: a heading, a list item or a bold paragraph, a table row. */
type Rank = 3 | 2 | 1;
type Found = DocItem & { rank: Rank };

const KEY = "[A-Z][A-Z0-9]{0,9}-\\d{1,6}";
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const LIST = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?(.*)$/;
// "ADR 1" and "ADR 001" count in headings too; a section number may come before the id ("5.1 ADR-001").
const HEADING_KEY = new RegExp(`^(?:\\d+(?:\\.\\d+)*[.)]?\\s+)?(?:\\*\\*|__|\`)?(${KEY}|ADR \\d{1,6})\\b(.*)$`);
const START_KEY = new RegExp(`^(\\*\\*|__|\`)?(${KEY})\\b(.*)$`);
/** The id is one of several ("US-01, US-02: …", "AC-01 a AC-04"): a mention, not a definition. */
const ANOTHER = new RegExp(`^[\\s*_\`]*(?:[,/&+–-]|\\b(?:e|a|and|to|or|ou)\\b)[\\s*_\`]*${KEY}\\b`);

/** Which kind of item an id is; tasks and issues have their own records and are never read from a document. */
export function itemType(key: string): ItemType | null {
  if (/^(T|I)-\d{3,}$/.test(key)) return null;
  const prefix = key.split("-")[0];
  if (prefix === "ADR") return "adr";
  if (prefix === "US" || prefix === "HU") return "story";
  if (prefix === "AC" || prefix === "CA") return "criterion";
  return "other";
}

/** The rest of the defining line as a title: without the marks around the id, on one line. */
function titleOf(rest: string) {
  const t = rest
    .replace(/^(\*\*|__|`)/, "")
    .replace(/^\s*(\([^)]*\))?\s*[:.\-–—|]*\s*/, (m) => (/\(/.test(m) ? `${m.replace(/[:.\-–—|\s]+$/, "").trim()} ` : ""))
    .replace(/\*\*|__|`/g, "")
    .trim();
  return t.length > 200 ? `${t.slice(0, 199)}…` : t;
}

const cells = (row: string) =>
  row
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());

/** A paragraph that opens with an id in bold; ADRs also come as plain text ("ADR-001 usar Node."). */
const paragraph = (line: string) => (/^(\*\*|__|ADR-)/.test(line) ? START_KEY.exec(line) : null);

/** Every id a document defines, in the order they appear (an id defined twice appears twice). */
function definitions(doc: string, content: string): Found[] {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const code: boolean[] = [];
  let fence: string | null = null;
  for (const l of lines) {
    const m = /^\s*(```|~~~)/.exec(l);
    code.push(fence !== null || !!m);
    if (m) fence = fence === null ? m[1]! : fence === m[1] ? null : fence;
  }
  const heading = (i: number) => (code[i] ? null : HEADING.exec(lines[i]!));
  const out: Found[] = [];
  const add = (key: string, rest: string, rank: Rank, body: string[], title = titleOf(rest)) => {
    const type = itemType(key);
    if (!type || ANOTHER.test(rest)) return;
    out.push({ key, type, title, doc, content: body.join("\n").trim(), rank });
  };
  let header: string[] | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (code[i]) continue;
    const h = heading(i);
    if (h) {
      header = null;
      const m = HEADING_KEY.exec(h[2]!);
      if (!m) continue;
      let end = i + 1;
      for (; end < lines.length; end++) {
        const next = heading(end);
        if (next && next[1]!.length <= h[1]!.length) break;
      }
      add(m[1]!.replace(" ", "-"), m[2]!, 3, lines.slice(i + 1, end));
      continue;
    }
    if (/^\s*\|/.test(line)) {
      if (/^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? "")) {
        header = cells(line);
        i++;
        continue;
      }
      const row = cells(line);
      const m = header && START_KEY.exec(row[0]!);
      // The row alone would lose its column names: each cell comes with its own.
      if (m && header) {
        const title = titleOf(` ${row[1] ?? ""}`);
        add(m[2]!, m[3]!, 1, row.slice(1).flatMap((c, k) => (c ? [`- **${header![k + 1] || "–"}**: ${c}`] : [])), title);
      }
      continue;
    }
    header = null;
    const li = LIST.exec(line);
    if (li) {
      const m = START_KEY.exec(li[2]!);
      if (!m) continue;
      // The item and what is indented under it.
      const indent = li[1]!.length;
      let end = i + 1;
      for (; end < lines.length; end++) {
        const l = lines[end]!;
        if (!l.trim()) {
          const after = lines.slice(end).find((x) => x.trim());
          if (!after || after.search(/\S/) <= indent) break;
          continue;
        }
        if (l.search(/\S/) <= indent) break;
      }
      const under = lines.slice(i + 1, end);
      const cut = Math.min(...under.filter((l) => l.trim()).map((l) => l.search(/\S/)));
      add(m[2]!, m[3]!, 2, [li[2]!, "", ...under.map((l) => l.slice(Number.isFinite(cut) ? cut : 0))]);
      continue;
    }
    const m = paragraph(line);
    if (m && (i === 0 || !lines[i - 1]!.trim() || heading(i - 1))) {
      // Such a paragraph defines the item up to the next one or the next heading.
      let end = i + 1;
      for (; end < lines.length; end++) {
        if (heading(end)) break;
        if (!code[end] && paragraph(lines[end]!)) break;
      }
      add(m[2]!, m[3]!, 2, lines.slice(i, end));
    }
  }
  return out;
}

/** Where each kind of item is looked for first. */
const HOME: Record<ItemType, string> = { adr: "architecture", story: "prd", criterion: "prd", other: "prd" };
const DOC_ORDER = ["prd", "architecture", "ux", "ui", "brief", "plan"];

/**
 * One entry per id. When several documents write about the same id, the one that
 * owns that kind of item wins, then the clearest form. An id written more than once in the same
 * form and document (AC-01 of two stories) keeps every part.
 */
export function collectItems(docs: { kind: string; content: string }[]): DocItem[] {
  const byKey = new Map<string, Found[]>();
  for (const d of [...docs].sort((a, b) => DOC_ORDER.indexOf(a.kind) - DOC_ORDER.indexOf(b.kind)))
    for (const f of definitions(d.kind, d.content)) byKey.set(f.key, [...(byKey.get(f.key) ?? []), f]);
  const items: DocItem[] = [];
  for (const all of byKey.values()) {
    const home = all.filter((f) => f.doc === HOME[f.type]);
    const pool = home.length ? home : all.filter((f) => f.doc === all[0]!.doc);
    const best = Math.max(...pool.map((f) => f.rank));
    const [first, ...rest] = pool.filter((f) => f.rank === best);
    const { rank: _, ...item } = first!;
    const more = rest.map((f) => f.content).filter((c) => c && c !== item.content);
    items.push(more.length ? { ...item, content: [item.content, ...more].filter(Boolean).join("\n\n---\n\n") } : item);
  }
  return items.sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }));
}
