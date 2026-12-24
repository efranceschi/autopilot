/**
 * A file change a run made, as one line of its log ("change"): the file, what the edit replaced
 * and with what, and how many lines that added and removed. The run's story shows it as a small
 * diff under "Edited X"; totals of these lines are the step's "N files changed +a −d".
 */
import type { posix } from "node:path";

/** Tools whose successful call changes a file (Claude Code's names and ours). */
export const CHANGE_TOOLS = new Set(["edit", "write", "Edit", "Write"]);
/** Text kept of each side of an edit: the log line stays well under the relay's 16 000 characters. */
const SIDE_MAX = 6000;

export interface ChangeLine {
  /** The file, relative to the run's folder when inside it. */
  p: string;
  /** edit: `o` became `n` (`x` times); new: a file created with `n`; write: an existing file rewritten. */
  k: "edit" | "new" | "write";
  o?: string;
  n?: string;
  x?: number;
  /** Lines added and removed. */
  a: number;
  d: number;
  /** A side was cut to fit. */
  cut?: true;
}

export function changeEvent(tool: string, input: unknown, result: string, root: string, path: typeof posix): ChangeLine | null {
  if (!input || typeof input !== "object") return null;
  const o = input as Record<string, unknown>;
  const file = typeof o.file_path === "string" ? o.file_path : null;
  if (!file) return null;
  const rel = path.isAbsolute(file) && (file + path.sep).startsWith(root + path.sep) ? path.relative(root, file) || file : file;
  const p = rel.split(path.sep).join("/");
  const cutOf = (t: string) => (t.length > SIDE_MAX ? t.slice(0, SIDE_MAX) : t);
  if (/^write$/i.test(tool)) {
    const content = typeof o.content === "string" ? o.content : "";
    const lines = countLines(content);
    if (/^Criado /.test(result.trim())) return { p, k: "new", n: cutOf(content), a: lines, d: 0, ...(content.length > SIDE_MAX ? { cut: true as const } : {}) };
    return { p, k: "write", a: 0, d: 0 };
  }
  if (/^edit$/i.test(tool)) {
    const before = typeof o.old_string === "string" ? o.old_string : "";
    const after = typeof o.new_string === "string" ? o.new_string : "";
    const times = Number(/\((\d+) substitui/.exec(result)?.[1] ?? 1) || 1;
    const { add, del } = lineCounts(before, after);
    const cut = before.length > SIDE_MAX || after.length > SIDE_MAX;
    return { p, k: "edit", o: cutOf(before), n: cutOf(after), ...(times > 1 ? { x: times } : {}), a: add * times, d: del * times, ...(cut ? { cut: true as const } : {}) };
  }
  return null;
}

/** One line per file change of a call: several for a list of changes (moves and deletes have no text to show). */
export function changeEvents(tool: string, input: unknown, result: string, root: string, path: typeof posix): ChangeLine[] {
  const list = (input as { changes?: unknown } | null)?.changes;
  if (!Array.isArray(list)) {
    const one = changeEvent(tool, input, result, root, path);
    return one ? [one] : [];
  }
  // The answer has one line per change that starts with what was done, in the order they were asked for.
  const said = result.split("\n").filter((l) => /^(Edited|Created|Overwrote|Moved|Deleted) /.test(l));
  const files = new Map<string, ChangeLine>();
  list.forEach((c: any, i) => {
    const times = / \((\d+) times\)$/.exec(said[i] ?? "")?.[1];
    const block = Number(/ \(a block of (\d+) lines\)$/.exec(said[i] ?? "")?.[1] ?? 0);
    const one =
      c?.action === "replace" && c.until
        ? blockChange(changeEvent("edit", { file_path: c.path, old_string: `${c.old_text}${SPLIT}${c.until}`, new_string: c.new_text }, "", root, path), String(c.new_text ?? ""), block)
        : c?.action === "replace"
        ? changeEvent("edit", { file_path: c.path, old_string: c.old_text, new_string: c.new_text }, times ? `(${times} substitui` : "", root, path)
        : c?.action === "create" || c?.action === "overwrite"
          ? changeEvent("write", { file_path: c.path, content: c.content }, c.action === "create" ? "Criado x" : "", root, path)
          : null;
    if (!one) return;
    const had = files.get(one.p);
    if (!had) return void files.set(one.p, one);
    // Several changes of one file are one line of the story, with each piece apart.
    had.a += one.a;
    had.d += one.d;
    if (had.k !== "edit" || one.k !== "edit") return;
    const join = (x = "", y = "") => (x + SPLIT + y).slice(0, SIDE_MAX);
    if (had.o!.length + one.o!.length + SPLIT.length > SIDE_MAX || had.n!.length + one.n!.length + SPLIT.length > SIDE_MAX || one.cut) had.cut = true;
    had.o = join(had.o, one.o);
    had.n = join(had.n, one.n);
    delete had.x;
  });
  return [...files.values()];
}

/** A block told by its two ends: the answer says how many lines it had. */
const blockChange = (one: ChangeLine | null, after: string, lines: number) => one && { ...one, a: countLines(after), d: lines };

/** Between two pieces of one file in a change line. */
const SPLIT = "\n⋯\n";

const countLines = (t: string) => (t ? t.replace(/\n$/, "").split("\n").length : 0);

/** Lines added and removed going from `a` to `b`: what is not in their longest common run of lines. */
export function lineCounts(a: string, b: string) {
  const x = a ? a.split("\n") : [], y = b ? b.split("\n") : [];
  // Lines both sides start and end with are kept as they are.
  let s = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) s++;
  let e = 0;
  while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) e++;
  const xs = x.slice(s, x.length - e), ys = y.slice(s, y.length - e);
  if (!xs.length || !ys.length) return { add: ys.length, del: xs.length };
  // Too big to compare line by line: everything in between counts as replaced.
  if (xs.length * ys.length > 250_000) return { add: ys.length, del: xs.length };
  let prev = new Array<number>(ys.length + 1).fill(0);
  for (let i = 1; i <= xs.length; i++) {
    const cur = new Array<number>(ys.length + 1).fill(0);
    for (let j = 1; j <= ys.length; j++) cur[j] = xs[i - 1] === ys[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    prev = cur;
  }
  const common = prev[ys.length]!;
  return { add: ys.length - common, del: xs.length - common };
}
