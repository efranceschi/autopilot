/**
 * What a grep or rg command asks, as an inspect query. A suggestion that is not
 * the same search would send Claude back to the shell, so an option that is not
 * known here gives no query at all.
 */

export interface TextQuery {
  text: string;
  literal?: true;
  in?: string | string[];
  files?: string;
  exclude?: string[];
  ignore_case?: true;
  context?: number;
}

/** Text as a regular expression that matches it and nothing else. */
export const plainPattern = (s: string) => s.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");

/**
 * grep's pattern as ripgrep reads it. In a basic one ( ) { } + ? | are plain
 * unless escaped; in both, a brace that repeats nothing is plain. Null: it
 * refers back to a group, which ripgrep cannot do.
 */
export function asRegex(pattern: string, basic: boolean): string | null {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "\\") {
      const next = pattern[++i];
      if (next === undefined || /[1-9]/.test(next)) return null;
      out += basic && "(){}+?|".includes(next) ? next : c + next;
    } else if (c === "[") {
      // A set goes as it is; a ] that comes first in it does not end it.
      let j = i + 1;
      if (pattern[j] === "^") j++;
      if (pattern[j] === "]") j++;
      while (j < pattern.length && pattern[j] !== "]") j = pattern.startsWith("[:", j) && pattern.indexOf(":]", j) > 0 ? pattern.indexOf(":]", j) + 2 : j + 1;
      if (j >= pattern.length) return null;
      const set = pattern.slice(i + 1, j);
      out += `[${set.replace(/\[(?!:)/g, "\\[").replace(/^(\^?)\]/, "$1\\]")}]`;
      i = j;
    } else if (basic && "(){}+?|".includes(c)) out += `\\${c}`;
    else if (c === "{" && !/^\{\d*,?\d*\}/.test(pattern.slice(i))) out += "\\{";
    else out += c;
  }
  return out;
}

const VALUE = /^(?:-[ABCm]|--(?:after-context|before-context|context|max-count|color|colour|max-columns))$/;
const NOTHING = /^--(?:recursive|line-number|with-filename|no-filename|no-messages|text|color|colour|no-heading|heading|hidden|no-ignore|count|files-with-matches|only-matching|sort)$/;

export interface Search {
  query: TextQuery;
  paths: string[];
  recursive: boolean;
}

/** The search of a grep, egrep, fgrep or rg command (its words, unquoted); undefined when it is not one inspect can do. */
export function searchOf(words: readonly string[]): Search | undefined {
  const name = words[0]!.split("/").pop()!;
  const rg = name === "rg";
  let mode: "basic" | "extended" | "literal" = name === "fgrep" ? "literal" : name === "egrep" || rg ? "extended" : "basic";
  let recursive = rg;
  let context = 0;
  let ignore = false;
  let whole = "";
  const patterns: string[] = [];
  const files: string[] = [];
  const exclude: string[] = [];
  const rest: string[] = [];
  const args = words.slice(1);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      rest.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      rest.push(a);
      continue;
    }
    if (a.startsWith("--")) {
      const cut = a.indexOf("=");
      const flag = cut < 0 ? a : a.slice(0, cut);
      const value = () => (cut < 0 ? args[++i] : a.slice(cut + 1)) ?? "";
      if (flag === "--include") files.push(value());
      else if (flag === "--exclude" || flag === "--exclude-dir") exclude.push(value());
      else if (flag === "--glob") {
        const v = value();
        if (v.startsWith("!")) exclude.push(v.slice(1));
        else files.push(v);
      } else if (flag === "--regexp") patterns.push(value());
      else if (flag === "--ignore-case") ignore = true;
      else if (flag === "--fixed-strings") mode = "literal";
      else if (flag === "--extended-regexp") mode = "extended";
      else if (/^--(after-|before-)?context$/.test(flag)) context = Math.max(context, Number(value()));
      else if (VALUE.test(flag) && cut < 0 && !/colou?r/.test(flag)) i++;
      else if (!NOTHING.test(flag) && !VALUE.test(flag)) return;
      if (flag === "--recursive") recursive = true;
      continue;
    }
    if (/^-\d+$/.test(a)) {
      context = Math.max(context, Number(a.slice(1)));
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const f = a[j]!;
      const value = () => {
        const v = a.slice(j + 1) || args[++i] || "";
        j = a.length;
        return v;
      };
      if (f === "e") patterns.push(value());
      else if ("ABC".includes(f)) context = Math.max(context, Number(value()));
      else if (f === "m") value();
      else if (f === "g" && rg) {
        const v = value();
        if (v.startsWith("!")) exclude.push(v.slice(1));
        else files.push(v);
      } else if (f === "i") ignore = true;
      else if (f === "w" || f === "x") whole = f;
      else if (f === "F") mode = "literal";
      else if (f === "E" && !rg) mode = "extended";
      else if (f === "G" && !rg) mode = "basic";
      else if (f === "P") mode = "extended";
      else if ((f === "r" || f === "R") && !rg) recursive = true;
      else if (!"nHhsIaqolc".includes(f)) return;
    }
  }
  if (!patterns.length) {
    if (!rest.length) return;
    patterns.push(...rest.shift()!.split("\n"));
  }
  if (!patterns.every(Boolean) || Number.isNaN(context)) return;
  const literal = mode === "literal" && patterns.length === 1 && !whole;
  // Looking around is for grep -P: ripgrep does not.
  const regexes = patterns.map((p) => (mode === "literal" ? plainPattern(p) : /\(\?[=!<]/.test(p) && mode === "extended" ? null : asRegex(p, mode === "basic")));
  if (regexes.some((r) => r === null)) return;
  const any = regexes.join("|");
  const text = literal ? patterns[0]! : whole === "w" ? `\\b(?:${any})\\b` : whole === "x" ? `^(?:${any})$` : any;
  return {
    query: {
      text,
      ...(literal && plainPattern(text) !== text ? { literal: true as const } : {}),
      ...(files.length ? { files: files.length > 1 ? `{${files.join(",")}}` : files[0]! } : {}),
      ...(exclude.length ? { exclude } : {}),
      ...(ignore ? { ignore_case: true as const } : {}),
      ...(context ? { context: Math.min(20, context) } : {}),
    },
    paths: rest,
    recursive,
  };
}

/** The path a `grep -v` after a search leaves out ("^src/a.js:", "/vendor/"); undefined when it filters by something else. */
export function leftOut(words: readonly string[]): string | undefined {
  if (!/^[ef]?grep$/.test(words[0]!.split("/").pop()!) || words.length !== 3 || !/^-[EF]*v[EF]*$/.test(words[1]!)) return;
  const p = words[2]!;
  const path = p.replace(/^\^/, "").replace(/^\.\//, "").replace(/:$/, "").replace(/\\\./g, ".");
  return /^[\w@.+/-]+$/.test(path) && (p.startsWith("^") || path.includes("/")) ? path.replace(/^\/|\/$/g, "") || undefined : undefined;
}

/**
 * The lines of a search (ripgrep's, `path:12:text`, and `path-11-text` around
 * a match) without those of the files `out` says. With context, `--` stands
 * between groups of lines, each of one file.
 */
export function withoutFiles(lines: readonly string[], out: (path: string) => boolean): string[] {
  const groups: string[][] = [[]];
  const context = lines.includes("--");
  for (const l of lines) {
    if (l === "--") groups.push([]);
    else groups.at(-1)!.push(l);
  }
  const pathOf = (group: readonly string[]) => {
    for (const l of group)
      for (const m of l.matchAll(/:\d+:/g)) {
        const p = l.slice(0, m.index);
        if (p && group.every((x) => x.startsWith(p) && /^[:-]\d+[:-]/.test(x.slice(p.length)))) return p;
      }
    return;
  };
  const kept: string[][] = [];
  for (const g of groups) {
    const one = g.length ? pathOf(g) : undefined;
    if (one !== undefined) {
      if (!out(one)) kept.push(g);
      continue;
    }
    // Lines of several files, without context.
    const some = g.filter((l) => {
      const p = /^(.+?):\d+:/.exec(l)?.[1];
      return p === undefined || !out(p);
    });
    if (some.length) kept.push(some);
  }
  return kept.flatMap((g, i) => (i && context ? ["--", ...g] : g));
}
