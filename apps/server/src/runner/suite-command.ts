/**
 * Finds the project's own test suite inside a shell command, whatever its
 * language: by the command the project's settings give, not by the name of a
 * runner. Around it there may be variables, a log file and a clock, which
 * run_tests does by itself. The same for a check of the project's own.
 */
import { parseShell } from "@auto-pilot/protocol";

/** What Auto Pilot itself runs in a step, as the step's log calls it: not commands Claude chose. */
export const SUITE_TITLE = "Roda a suíte de testes";
export const BUILD_TITLE = "Roda o build";
export const SETUP_TITLE = "Prepara o ambiente";
export const OWN_TITLES: ReadonlySet<string> = new Set([SUITE_TITLE, BUILD_TITLE, SETUP_TITLE]);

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

// Said of the suite as a whole, in the words the plans are written in.
const WHOLE = "(?:full|whole|entire|complete|complet[ao]|inteir[ao]|tod[ao])";
const SUITE = "(?:test[- ]suite|su[ií]te(?: de testes)?|pipeline)";
const ASKS_WHOLE = new RegExp(`(?:^|[^\\p{L}])(?:${WHOLE}\\s+(?:(?:the|a|o)\\s+)?(?:test\\s+)?${SUITE}|${SUITE}\\s+${WHOLE}|(?:result|resultado|verdict|veredito)\\s+(?:of|d[ao])\\s+(?:the\\s+)?${SUITE})(?![\\p{L}])`, "iu");

/**
 * The task's own text asks for the whole suite or its result: it says so, or it
 * names the suite's script. "All tests pass" is not that: nearly every task says it.
 */
export function asksForSuite(text: string, suite: string | undefined): boolean {
  if (ASKS_WHOLE.test(text)) return true;
  const script = suite?.trim() ? suiteCore(suite)?.[0] : undefined;
  // A runner such as `npm test` is named in passing; a script of the project is not.
  return !!script && /\/|\.(sh|py|rb|ps1|mjs|js|ts)$/.test(script) && text.includes(base(script));
}

/** An argument that picks some of the tests. */
const PICKS = /^-(k|t|m|g)$|^--?[\w-]*(grep|name|filter|only|changed|related|failed|project|shard|run)\b/i;

/** The command runs the whole suite: with nothing after it that picks files or tests. */
export function runsWholeSuite(command: string, suite: string | undefined): boolean {
  const c = suite?.trim() ? suiteCore(suite) : undefined;
  return !!c && (commands(command) ?? []).map((w) => core(w)).some((w) => startsWith(w, c) && w.slice(c.length).every((x) => x.startsWith("-") && !PICKS.test(x)));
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
  const w = c && wrapped(command, root, (words) => startsWith(words, c), suite!);
  if (!c || !w) return;
  // With arguments of its own it is not the suite as the project runs it.
  return { scope: "all", ...(w.words.length > c.length ? { command: w.command } : {}), ...w.around };
}

/** Programs that only look, and those with a tool of their own. */
const NOT_CHECK = new Set([...AROUND, "git", "find", "awk", "xargs", "curl", "which", "man", "python", "python3", "node"]);
const CHECK_NAME = /(^|[:._/-])(checks?|verify|validate|lint|typecheck|audit)([:._/-]|$)/;

/** The run_check call that does the whole of a command, when it is one check the project names as such: a task or a script of its own. */
export function checkCall(command: string, root: string): { command: string; env?: Record<string, string | null> } | undefined {
  const w = wrapped(command, root, ([name, ...args]) => {
    // A program asked for its task of that name, whatever the program.
    if (name && !name.includes("/") && !NOT_CHECK.has(name)) {
      // Flags of the runner may come before the task's name.
      const [task = "", next = ""] = args.slice(0, args.includes("--") ? args.indexOf("--") : undefined).filter((a) => !a.startsWith("-"));
      return CHECK_NAME.test(/^run(-script)?$/.test(task) ? next : task) && task !== "audit";
    }
    return !!name && name.includes("/") && !/^(\/|~|\.\.)/.test(name) && !name.includes("node_modules/") && CHECK_NAME.test(name);
  });
  if (!w || w.around.result_file) return;
  return { command: w.command, ...w.around };
}

/** One command that `isIt`, with only preparation and reports around it: itself, and the variables and the result file it runs with. */
function wrapped(command: string, root: string, isIt: (words: string[]) => boolean, suite = "") {
  const all = commands(command);
  if (!all) return;
  const hits = all.filter((w) => isIt(core(w, root)));
  if (hits.length !== 1) return;
  const vars = new Map<string, string>();
  const env: Record<string, string | null> = {};
  const value = (v: string) => v.replace(/^\$(HOME|\{HOME\})(?=\/)/, "~").replace(/\$(?:\{(\w+)\}|(\w+))/g, (m, a, b) => vars.get(a ?? b) ?? m);
  /** A value known here and not one the suite's own command sets; the rest depends on the shell. */
  const set = (k: string, v: string) => {
    if (!new RegExp(`\\b${k}=`).test(suite) && !v.includes("$") && !v.includes("`")) env[k] = v;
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
  const own = hits[0]!.slice(hits[0]!.findIndex((w) => !ASSIGNS.test(w))).map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)).join(" ");
  return { words, command: own, around: { ...(Object.keys(env).length ? { env } : {}), ...(file ? { result_file: file } : {}) } };
}
