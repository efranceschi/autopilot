/**
 * Finds the project's own test suite inside a shell command, whatever its
 * language: by the command the project's settings give, not by the name of a
 * runner. Around it there may be variables, a log file and a clock, which
 * run_tests does by itself.
 */
import { parseShell } from "@auto-pilot/protocol";

/** How the runs of the suite made by Auto Pilot itself are called in the step's log. */
export const SUITE_TITLE = "Roda a suíte de testes";

const base = (p: string) => p.split("/").pop()!;
const ASSIGNS = /^([A-Za-z_]\w*)=([\s\S]*)$/;
const RUNS_ANOTHER = /^(env|time|nice|nohup|exec|command|bash|sh|zsh|do|then|else|if|while|until|!|\{)$/;
/** Commands that prepare or report, and are not the suite. */
const AROUND = new Set("cd export unset set echo printf mkdir rm touch date tee cat head tail nl sed grep egrep rg cut tr sort wc ls pwd true false exit test [ :".split(" "));

/** The words of a command without what only sets it up: VAR=x, time, bash -e, ./ */
function core(words: string[], root?: string): string[] {
  let i = 0;
  while (i < words.length) {
    if (ASSIGNS.test(words[i]!)) i++;
    else if (RUNS_ANOTHER.test(base(words[i]!))) {
      i++;
      while (words[i]?.startsWith("-") && words[i] !== "-c") i++;
    } else break;
  }
  const [first, ...rest] = words.slice(i);
  if (first === undefined) return [];
  const local = root && first.startsWith(`${root}/`) ? first.slice(root.length + 1) : first;
  return [local.replace(/^\.\//, ""), ...rest];
}

/** What is read is the commands; $(( )) is arithmetic. */
const commands = (text: string) => parseShell(text.replace(/\$\(\([^()]*\)\)/g, "0"))?.flat() ?? null;

/** The command that is the suite itself: the last one that is not preparation. */
function suiteCore(suite: string) {
  return (commands(suite) ?? []).map((w) => core(w)).filter((w) => w.length && !AROUND.has(base(w[0]!))).at(-1);
}

const startsWith = (words: string[], with_: string[]) => with_.every((w, i) => words[i] === w);

/** The command runs the project's suite. */
export function runsSuite(command: string, suite: string | undefined): boolean {
  const c = suite?.trim() ? suiteCore(suite) : undefined;
  // The script may be given by its whole path.
  return !!c && (commands(command) ?? []).map((w) => core(w)).some((w) => startsWith(w, c) || (!!w[0]?.startsWith("/") && c[0]!.includes("/") && w[0].endsWith(`/${c[0]}`) && startsWith(w.slice(1), c.slice(1))));
}

export interface SuiteCall {
  scope: "all";
  command?: string;
  env?: Record<string, string | null>;
  result_file?: string;
}

/** The run_tests call that does the whole of a command, when it is the suite with only preparation and reports around it. */
export function suiteCall(command: string, suite: string | undefined, root: string): SuiteCall | undefined {
  const c = suite?.trim() ? suiteCore(suite) : undefined;
  const all = c && commands(command);
  if (!c || !all) return;
  const hits = all.filter((w) => startsWith(core(w, root), c));
  if (hits.length !== 1) return;
  const vars = new Map<string, string>();
  const env: Record<string, string | null> = {};
  const value = (v: string) => v.replace(/\$(?:\{(\w+)\}|(\w+))/g, (m, a, b) => vars.get(a ?? b) ?? m);
  /** A value known here and not one the suite's own command sets; the rest depends on the shell. */
  const set = (k: string, v: string) => {
    if (!new RegExp(`\\b${k}=`).test(suite!) && !v.includes("$") && !v.includes("`")) env[k] = v;
  };
  const read: string[] = [];
  let done = false;
  for (const words of all) {
    const pairs = words.map((w) => ASSIGNS.exec(w));
    const name = words[0]!;
    if (words === hits[0]) {
      for (const p of pairs.slice(0, Math.max(0, pairs.findIndex((x) => !x)))) set(p![1]!, value(p![2]!));
      done = true;
    } else if (pairs.every(Boolean)) for (const p of pairs) vars.set(p![1]!, value(p![2]!));
    else if (!AROUND.has(base(name))) return;
    else if (name === "export" && !done) {
      for (const p of pairs) if (p) (vars.set(p[1]!, value(p[2]!)), set(p[1]!, value(p[2]!)));
    } else if (name === "unset" && !done) for (const k of words.slice(1)) if (/^\w+$/.test(k)) env[k] = null;
    if (/^(cat|head|tail|grep)$/.test(base(name))) read.push(...words.slice(1).map(value));
  }
  const file = Object.values(env).find((v) => v && read.includes(v));
  const words = core(hits[0]!, root);
  // With arguments of its own it is not the suite as the project runs it.
  const own = words.length > c.length ? hits[0]!.slice(hits[0]!.findIndex((w) => !ASSIGNS.test(w))).map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)).join(" ") : undefined;
  return { scope: "all", ...(own ? { command: own } : {}), ...(Object.keys(env).length ? { env } : {}), ...(file ? { result_file: file } : {}) };
}
