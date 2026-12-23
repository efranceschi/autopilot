/**
 * The project's documents on demand. Small ones go whole in the prompt, as
 * before. Big ones (PRD, architecture, UX, UI) would be paid for again in every
 * task and every auditor, so they are written under .autopilot/docs/ of the
 * step's folder (never in git), and the prompt carries only their index and the
 * items (US-03, AC-07, ADR-002) the work names.
 */
import type { SourceDoc } from "@auto-pilot/protocol";
import { collectItems } from "../doc-items.js";
import type { StepContext } from "./executor.js";
import { docsBlock } from "./lifecycle-executors.js";

/** All the documents together up to this many characters go whole in the prompt. */
export const INLINE_DOCS = 20_000;
/** The most of the named items that goes in a prompt. */
const CITED_CHARS = 12_000;
/** The most headings listed per document. */
const HEADINGS = 80;
const KEY = /\b[A-Z][A-Z0-9]{0,9}-\d{1,6}\b/g;

/** "line  ## Heading" per section, down to the deepest level that still fits. */
export function outline(content: string, max = HEADINGS) {
  const headings: { line: number; level: number; text: string }[] = [];
  let fence = false;
  content.split("\n").forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    const m = !fence && /^(#{1,6})\s+(.*)$/.exec(l);
    if (m) headings.push({ line: i + 1, level: m[1]!.length, text: m[2]!.trim().slice(0, 120) });
  });
  let depth = 6;
  while (depth > 1 && headings.filter((h) => h.level <= depth).length > max) depth--;
  return headings
    .filter((h) => h.level <= depth)
    .slice(0, max)
    .map((h) => `${h.line}: ${"#".repeat(h.level)} ${h.text}`)
    .join("\n");
}

/** The items the text names, as the documents define them. */
export function cited(sources: readonly SourceDoc[], text: string) {
  const named = new Set(text.match(KEY) ?? []);
  if (!named.size) return "";
  let left = CITED_CHARS;
  const out: string[] = [];
  for (const item of collectItems([...sources])) {
    if (!named.has(item.key)) continue;
    let part = `### ${item.key} ${item.title} (${item.doc})\n${item.content}`.trim();
    // A long one is cut: its start says what it is, and the file has the rest.
    if (part.length > left) part = left > 500 ? `${part.slice(0, left)}\n… (cut: read it in the ${item.doc} document)` : "";
    if (!part) break;
    left -= part.length;
    out.push(part);
  }
  return out.length ? `## Items this work names\n${out.join("\n\n")}` : "";
}

/**
 * The documents for a run that works in `dir`: the files, and their index for
 * the prompt (by relative paths, so every folder gets the same text). The items
 * the work names go with it, apart (see cited).
 */
export async function documentsBlock(ctx: StepContext, dir: string, title: string, sources: readonly SourceDoc[]): Promise<string> {
  if (!onDemand(sources)) return docsBlock(title, sources);
  const folder = ctx.path.join(dir, ".autopilot", "docs");
  try {
    await ctx.machine.call("mkdir", { path: folder }, { signal: ctx.signal });
    for (const d of sources) await ctx.machine.call("write_file", { path: ctx.path.join(folder, `${d.kind}.md`), content: d.content }, { signal: ctx.signal });
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    ctx.emit("log", `documentos vão inteiros no pedido: ${(e as Error).message.slice(0, 300)}`);
    return docsBlock(title, sources);
  }
  return [
    `## ${title}`,
    "They are not copied here: each is a file in your folder, listed below with its sections and the line each starts at. Before you decide anything they cover, read the sections that matter to your work (that range of lines), not the whole file.",
    ...sources.map((d) => `### .autopilot/docs/${d.kind}.md (${d.kind}, version ${d.version})\n${outline(d.content) || "(no sections)"}`),
  ].join("\n\n");
}

/** Whether these documents are too big to be in a prompt. */
export const onDemand = (sources: readonly SourceDoc[]) => sources.reduce((n, d) => n + d.content.length, 0) > INLINE_DOCS;
