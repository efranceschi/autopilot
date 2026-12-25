/**
 * Auto Pilot's own tools: one per thing Claude wants to do, so a run rarely
 * needs the shell. They are operations of the agent's one binary (or commands
 * of the project it runs), never files put on the machine. What Claude reads
 * about them is in tool-texts.ts.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { isReadOnlyCommand, parseShell, siteOf, type OpArgs, type OpResult } from "@auto-pilot/protocol";
import { z } from "zod";
import { commandKind } from "../step-timing.js";
import type { StepContext } from "./executor.js";
import { trustFolder } from "./git.js";
import { moduleWord, plainText, readTests, shellQuote, SKIP_WORDS, skippedTests } from "./project-commands.js";
import { fill, globRe, kindOf, matches, testCommand, testStarts, type ProjectMap, type TestKind } from "./project-map.js";
import { fail, goesOn, howLong, IDLE_MS, killsItself, PROCESS_SHAPE, REMIND_MS, text, type RunState, BASH_OUTPUT } from "./remote-tools.js";
import { machineAsk, machineState, type MachineAsk } from "./machine-state.js";
import { NO_SLEEP, waitsBySleeping } from "./waits.js";
import { checkCall, runsSuite, runsWholeSuite, suiteCall } from "./suite-command.js";
import { leftOut, plainPattern, searchOf, withoutFiles } from "./search-words.js";
import { ago, remember, treeOf } from "./suite.js";
import { TOOL_TEXT, type OwnTool, type TestScope } from "./tool-texts.js";

export interface OwnToolOptions {
  /** The project's commands, when known. */
  commands?: { setup?: string; build?: string; test?: string; run?: string };
  /** How the project builds and tests, as Claude read it in the project. */
  map?: ProjectMap;
  /** What this run may test; the whole suite only where it is needed. */
  testScopes?: readonly TestScope[];
  /** The commit this run's changes are counted from (default: what is not committed). */
  changedSince?: string;
  /** Told of each install that worked and changed no file git keeps: what a fresh copy needs. */
  installed?: (command: string) => void;
}

export type ToolAnswer = { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean };
type Basic = { handler: (args: never, extra: unknown) => Promise<ToolAnswer> };
export type BasicTools = Record<"explore" | "read" | "glob" | "grep" | "process", Basic>;
type Shell = (command: string, x?: { background?: boolean; cwd?: string; env?: Record<string, string>; max?: number }) => Promise<OpResult<"exec">>;

/** The own tools a run gets for the Claude Code tools its step asked for. */
export function ownToolNames(names: readonly string[]): OwnTool[] {
  const has = (n: string) => names.includes(n);
  return [
    ...(has("Read") ? (["inspect", "git"] as const) : []),
    ...(has("Edit") || has("Write") ? (["edit"] as const) : []),
    ...(has("Bash") ? (["run_tests", "run_check", "start_service", "process", "http_request", "run_script", "bash"] as const) : []),
  ];
}

// ---- shapes -----------------------------------------------------------------------

const Query = z.object({
  symbol: z.string().optional(),
  text: z.string().optional(),
  file: z.string().optional(),
  folder: z.string().optional(),
  lines: z.string().optional().describe('With file: "160-190", "160-" or "160"'),
  literal: z.boolean().optional().describe("With text: look for it exactly as written, not as a regular expression"),
  in: z.union([z.string(), z.array(z.string())]).optional().describe("With text: the file or folder to search, or a list of them"),
  exclude: z.array(z.string()).optional().describe("With text: files, folders or patterns to leave out"),
  files: z.string().optional().describe("With text or folder: a file pattern, such as *.py or **/*.ts"),
  ignore_case: z.boolean().optional(),
  context: z.number().int().min(0).optional().describe("With text: lines to show around each match, up to 20"),
});
const GitOp = z.object({
  op: z.enum(["status", "log", "diff", "show", "blame", "branches", "remotes", "remote_refs", "fetch", "restore"]),
  match: z.array(z.string()).optional().describe('With remote_refs: branch or tag names or patterns ("main", "v1.*"); all without it'),
  ref: z.string().optional().describe("A commit, a branch or a range (main..HEAD)"),
  paths: z.array(z.string()).optional(),
  stat: z.boolean().optional().describe("Only the files and how many lines changed"),
  limit: z.number().int().min(1).max(500).optional().describe("With log: how many commits (default 30)"),
  lines: z.string().optional().describe('With blame: "10-40"'),
  repo: z.string().optional().describe("The folder of another repository on this machine, to read it instead of the project's"),
  except: z.array(z.string()).optional().describe("With restore: files, folders or patterns to leave as they are"),
});
/** What a run may ask of git: it brings from the remote only where it runs commands, and changes files only in a copy of its own. */
const gitOps = (can: { fetch: boolean; restore: boolean }) =>
  GitOp.omit({ ...(can.restore ? {} : { except: true as const }), ...(can.fetch ? {} : { match: true as const }) }).extend({ op: GitOp.shape.op.exclude([...(can.fetch ? [] : (["fetch", "remote_refs"] as const)), ...(can.restore ? [] : (["restore"] as const))]) });
export const EditItem = z.object({
  action: z.enum(["replace", "create", "overwrite", "move", "delete"]),
  path: z.string(),
  old_text: z.string().optional(),
  new_text: z.string().optional(),
  all: z.boolean().optional(),
  until: z.string().optional().describe("With replace: old_text is only where the block starts, and this is where it ends; everything from one to the other, both included, becomes new_text"),
  content: z.string().optional(),
  to: z.string().optional(),
});
const HttpItem = z.object({ method: z.string().optional(), url: z.string(), headers: z.record(z.string(), z.string()).optional(), body: z.string().optional() });
const ScriptShape = {
  purpose: z.string(),
  file: z.string().optional(),
  args: z.array(z.string()).optional(),
  code: z.string().optional(),
  language: z.enum(["python", "node", "sh"]).optional(),
  runner: z.string().optional().describe("The project's own interpreter, when it has one"),
};

const range = (s: string | undefined) => {
  const m = /^\s*(\d+)\s*(?:(-|:|,|\.\.)\s*(\d+)?)?\s*$/.exec(s ?? "");
  if (!m) return null;
  const from = Math.max(1, Number(m[1]));
  return { from, to: m[2] ? (m[3] ? Math.max(from, Number(m[3])) : undefined) : from };
};

/** The tools that take a list, and its name. */
const LISTS: Record<string, string> = { inspect: "queries", git: "operations", edit: "changes", http_request: "requests" };
/**
 * A call whose list came as text, as a single item or with the item's fields
 * loose has one possible meaning: it is put in the list's shape instead of
 * refused, which would cost a turn. Anything else stays as it came.
 */
export function asList(name: string | null, input: Record<string, unknown>): Record<string, unknown> {
  const key = name ? LISTS[name] : undefined;
  if (!key || Array.isArray(input[key])) return input;
  let list = input[key];
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      return input;
    }
  }
  if (list === undefined && Object.keys(input).length) return { [key]: [input] };
  if (!list || typeof list !== "object") return input;
  return { ...input, [key]: Array.isArray(list) ? list : [list] };
}

// ---- the shell command behind a call -----------------------------------------------

const BY_EXT: Record<string, string> = { py: "python3", js: "node", mjs: "node", cjs: "node", ts: "npx tsx", sh: "bash", rb: "ruby", php: "php" };

/** The command a run_script call runs; null when the call does not say one. */
export function scriptCommand(a: Record<string, unknown>): string | null {
  const args = (Array.isArray(a.args) ? a.args : []).map((x) => shellQuote(String(x))).join(" ");
  const runner = typeof a.runner === "string" && a.runner.trim() ? a.runner.trim() : null;
  if (typeof a.file === "string" && a.file) {
    const run = runner ?? BY_EXT[a.file.split(".").pop()!.toLowerCase()];
    const file = shellQuote(/^[./]/.test(a.file) ? a.file : `./${a.file}`);
    return [run, file, args].filter(Boolean).join(" ");
  }
  if (typeof a.code !== "string" || !a.code.trim()) return null;
  if (a.language === "sh") return a.code;
  // The end mark must not be a line of the code.
  let end = "FIM";
  while (new RegExp(`^${end}$`, "m").test(a.code)) end += randomBytes(2).toString("hex");
  return `${runner ?? (a.language === "node" ? "node" : "python3")} - ${args}<<'${end}'\n${a.code.replace(/\n$/, "")}\n${end}`;
}

/** The shell command a call names itself, which is what a person allows; null for calls without one. */
export function commandOf(name: string | null, input: Record<string, unknown>): string | null {
  if (name === "run_script") return scriptCommand(input);
  if (name === "bash" || name === "run_tests" || name === "run_check" || name === "start_service") return typeof input.command === "string" && input.command ? input.command : null;
  return null;
}

/** The requests of a call that leave this machine. A read is shown with its query, which is what can carry data away. */
export function outsideRequests(input: Record<string, unknown>) {
  const list = Array.isArray(input.requests) ? (input.requests as { method?: unknown; url?: unknown }[]) : [];
  return list
    .map((r) => ({ method: String(r?.method ?? "GET").toUpperCase(), url: String(r?.url ?? "") }))
    .map((r) => ({ ...r, writes: !["GET", "HEAD", "OPTIONS"].includes(r.method) }))
    .map((r) => ({ text: `${r.method} ${r.writes ? r.url.split("?")[0] : r.url}`, site: siteOf(r.url), writes: r.writes }))
    .filter((r) => r.site !== "");
}
/** How an allowed http_request is remembered. */
export const httpKey = (input: Record<string, unknown>) => `http ${JSON.stringify(input.requests ?? [])}`;

// ---- what bash is asked that a tool covers -------------------------------------------

const LOOK = new Set("cat head tail nl sed grep egrep fgrep rg ls find tree wc cd pwd echo printf true".split(" "));
const GIT_READS = new Set(["status", "log", "diff", "show", "blame", "branch", "remote"]);
const SEARCH = /^([ef]?grep|rg)$/;
/** Flags of git that change only how the answer looks. */
const GIT_LOOKS = /^(--oneline|--stat|--name-only|--name-status|--short|-s|-sb|-b|--branch|--porcelain|--decorate|--no-color|--no-pager|--graph|-v|-vv|-a|--all|--show-current|--no-decorate|--)$/;

const isPattern = (f: string) => /[*?[]/.test(f);

/** A command that another tool does. `loose`: the call answers the same question but is not the same look, so it is only a suggestion. */
export interface Equivalent {
  tool: OwnTool;
  call: string;
  loose?: true;
}

/** What only cuts or orders the lines a command prints; the tools' answers do without it. */
function onlyTrims(words: readonly string[], first: string): boolean {
  const name = words[0]!.split("/").pop()!;
  const flags = words.slice(1).filter((x) => x.startsWith("-"));
  if (name === "cut") return /^-[cb]/.test(words[1] ?? "");
  const list = SEARCH.test(first) || /^(ls|find)$/.test(first);
  if (name === "sort") return list && words.length - 1 === flags.length && flags.every((f) => /^-[urfV]+$/.test(f));
  return name === "uniq" && list && words.length === 1;
}

/**
 * The tool that does the whole of a shell command, with the call to make.
 * Undefined when bash does something the tools do not. `cwd`: the folder the
 * shell is in, when it is not the root.
 */
export function equivalent(command: string, root: string, o: { suite?: string; own?: readonly (string | undefined)[]; scopes?: readonly TestScope[]; cwd?: string } = {}): Equivalent | undefined {
  const whole = suiteCall(command, o.suite, root);
  if (whole) return { tool: "run_tests", call: JSON.stringify(!o.scopes || o.scopes.includes("all") ? whole : { scope: "changed" }) };
  if (/\$\(|`|<<|\bfor\b|\bwhile\b/.test(command.replace(/'[^']*'|"(?:[^"\\$`]|\\.|\$(?!\())*"/g, "''"))) return;
  const kind = commandKind(command, o.own);
  const parsed = parseShell(command);
  if (!parsed?.length) return;
  if (kind === "tests") {
    // The suite alone, or cut short by head, tail or grep.
    const main = parsed.filter((p) => p[0]?.[0] !== "cd" && p[0]?.[0] !== "echo");
    if (main.length !== 1 || !main[0]!.slice(1).every((w) => /^(head|tail|grep|egrep|tee|cat)$/.test(w[0] ?? ""))) return;
    return { tool: "run_tests", call: '{"scope": "paths", "paths": ["..."]}' };
  }
  const check = checkCall(command, root);
  if (check) return { tool: "run_check", call: JSON.stringify(check) };
  const machine: MachineAsk = {};
  // Bringing the remote up to date changes no file, and neither does a look at the machine.
  const rest = command.replace(/\bgit (--no-pager |-C \S+ )*(?:fetch|ls-remote)\b[^;&|<>\n]*/g, "true ").replace(/(^|[;&|(\n]\s*)(?:(?:lsof|ps)\b[^;&|()<>\n]*|[\w.+-]+ (?:--version|-v|-V)(?=\s*(?:$|[;&|)\n])))/g, "$1true ");
  if (!isReadOnlyCommand(rest)) return;
  const queries: unknown[] = [];
  const operations: unknown[] = [];
  const counts: unknown[] = [];
  const plain = (w: string[]) => w.slice(1).filter((x) => !x.startsWith("-"));
  let loose = false;
  /** The folder the shell is in, from the root; null when it is outside. */
  let dir = !o.cwd || o.cwd === root ? "" : o.cwd.startsWith(`${root}/`) ? o.cwd.slice(root.length + 1) : null;
  const here = (f: string) => (f.startsWith("/") || !dir ? f : f === "." ? dir : `${dir}/${f.replace(/^\.\//, "")}`);
  for (const pipeline of parsed) {
    const first = pipeline[0]![0]!.split("/").pop()!;
    if (first === "cd") {
      const to = pipeline[0]![1];
      if (pipeline.length > 1 || !to || /^[~-]|\$|^\.\./.test(to)) return;
      if (to.startsWith("/")) {
        if (to !== root && !to.startsWith(`${root}/`)) return;
        dir = to.slice(root.length + 1).replace(/\/$/, "");
      } else if (dir === null) return;
      else dir = here(to).replace(/\/$/, "").replace(/^\.$/, "");
      continue;
    }
    if (dir === null && first !== "git" && !/^(echo|printf|true|pwd)$/.test(first)) return;
    // cat file | grep x is a search in the file.
    const search = SEARCH.test(first) ? pipeline[0]! : first === "cat" && pipeline[1] && SEARCH.test(pipeline[1][0]!) && !pipeline[1].some((w) => /^-[a-zA-Z]*v/.test(w)) ? [...pipeline[1], ...plain(pipeline[0]!)] : undefined;
    if (search) {
      const q = searchOf(search);
      if (!q || (!q.paths.length && !q.recursive)) return;
      const { query } = q;
      if (q.paths.some((f) => /[${}]/.test(f) || (f.startsWith("/") && f !== root && !f.startsWith(`${root}/`)) || /^(~|\.\.)/.test(f))) return;
      // $name may be the shell's or the pattern's own.
      if (/\$[A-Za-z_{]/.test(query.text)) loose = true;
      const globs = q.paths.filter(isPattern);
      if (globs.length) {
        if (q.paths.length > 1 || query.files) return;
        const f = globs[0]!;
        const at = f.lastIndexOf("/");
        if (isPattern(f.slice(0, Math.max(0, at)))) return;
        q.paths = at < 0 ? [] : [f.slice(0, at)];
        query.files = f.slice(at + 1);
      }
      const exclude = [...(query.exclude ?? [])];
      for (const words of pipeline.slice(search === pipeline[0] ? 1 : 2)) {
        const out = leftOut(words);
        if (out) exclude.push(here(out));
        else if (!onlyTrims(words, "grep") && !LOOK.has(words[0]!.split("/").pop()!)) return;
      }
      const places = [...new Set(q.paths.map((f) => here(f.replace(/(.)\/$/, "$1"))))];
      if (!places.length && dir) places.push(dir);
      const { text, literal, files, ignore_case, context } = query;
      queries.push({
        text, ...(literal ? { literal } : {}), ...(places.length && !places.includes(".") ? { in: places.length > 1 ? places : places[0] } : {}), ...(files ? { files } : {}),
        ...(exclude.length ? { exclude } : {}), ...(ignore_case ? { ignore_case } : {}), ...(context ? { context } : {}),
      });
      continue;
    }
    for (const [i, words] of pipeline.entries()) {
      const name = words[0]!.split("/").pop()!;
      if (i === 0 && /^(lsof|ps)$/.test(name) || /^(--version|-v|-V)$/.test(words[1] ?? "") && words.length === 2) {
        if (i > 0 || !machineAsk(machine, pipeline)) return;
        break;
      }
      const at = name === "git" ? words.indexOf("-C") : -1;
      const other = at > 0 && words[at + 1] !== root && !words[at + 1]!.startsWith(`${root}/`) && words[at + 1] !== "." ? words[at + 1] : undefined;
      if (other?.includes("$")) return;
      const files = plain(other ? words.filter((_, k) => k !== at && k !== at + 1) : words);
      // Outside the project the tools do not look.
      if (i === 0 && !/^(echo|printf|sed)$/.test(name) && files.some((f) => /[${}]/.test(f))) return;
      if (files.some((f) => (f.startsWith("/") && f !== "/dev/null" && f !== root && !f.startsWith(`${root}/`)) || f.startsWith("~") || f.startsWith(".."))) return;
      if (name === "git") {
        const args = words.slice(1);
        while (args[0] === "--no-pager" || args[0] === "-C") args.splice(0, args[0] === "-C" ? 2 : 1);
        const op = args[0] ?? "";
        const repo = other ? { repo: other } : {};
        // Which commit a name is.
        if (op === "rev-parse") {
          const refs = args.slice(1).filter((x) => x !== "--short");
          if (!refs.length || refs.some((x) => x.startsWith("-"))) return;
          operations.push(...refs.map((ref) => ({ op: "log", ref, limit: 1, ...repo })));
          continue;
        }
        if (op === "fetch") {
          const more = args.slice(1).filter((x) => !/^(-q|-p|-t|--quiet|--tags|--prune)$/.test(x));
          if (more.length > 1 || /^-|[:/]/.test(more[0] ?? "")) return;
          operations.push({ op, ...(more[0] ? { ref: more[0] } : {}), ...repo });
          continue;
        }
        if (op === "ls-remote") {
          const more = args.slice(1).filter((x) => !/^(-h|-t|--heads|--tags|--refs|-q|--quiet)$/.test(x));
          const [remote, ...match] = more;
          if (more.some((x) => x.startsWith("-")) || /[:/]/.test(remote ?? "")) return;
          operations.push({ op: "remote_refs", ...(remote ? { ref: remote } : {}), ...(match.length ? { match } : {}), ...repo });
          continue;
        }
        if (!GIT_READS.has(op)) return;
        const many = op === "log" ? args.findIndex((x) => /^(-\d+|-n\d*|--max-count=\d+)$/.test(x)) : -1;
        const limit = many < 0 ? 0 : Number((args[many] === "-n" ? args[many + 1] : args[many]!.replace(/^\D+/, "")) ?? 0);
        if (many >= 0) args.splice(many, args[many] === "-n" ? 2 : 1);
        const cut = args.indexOf("--");
        const refs = args.slice(1, cut < 0 ? undefined : cut).filter((x) => !x.startsWith("-"));
        const ref = refs[0];
        const paths = cut < 0 ? [] : args.slice(cut + 1).filter((x) => x !== "." || dir).map((x) => (other ? x : here(x)));
        // Another way to look (-p, --cached, --since...), two commits, or what may be a file.
        if (refs.length > 1 || (ref && !/^(log|diff|show)$/.test(op)) || /[^.]\.[a-z]\w*$|:/i.test(ref ?? "") || args.slice(1, cut < 0 ? undefined : cut).some((x) => x.startsWith("-") && !GIT_LOOKS.test(x) && !/^--(stat|format|pretty|abbrev|date)\b/.test(x))) loose = true;
        operations.push({ op: op === "branch" ? "branches" : op === "remote" ? "remotes" : op, ...(ref && /^(log|diff|show)$/.test(op) ? { ref } : {}), ...(paths.length ? { paths } : {}), ...(args.some((x) => /^--(stat|name-only|name-status)\b/.test(x)) ? { stat: true } : {}), ...(limit ? { limit: Math.min(500, limit) } : {}), ...repo });
      } else if (i > 0 && onlyTrims(words, first)) continue;
      else if (!LOOK.has(name)) return;
      else if (i > 0) continue; // what cuts or filters the first command's output
      else if (/^(cat|head|tail|nl|wc)$/.test(name) && files.some(isPattern)) return;
      else if (/^(cat|head|tail|nl)$/.test(name)) {
        // The first lines are asked for as such; the last ones cannot be, without knowing how many there are.
        const n = name === "head" ? Number(/^-n?(\d+)$/.exec(words[1] ?? "")?.[1] ?? (words[1] === "-n" ? words[2] : NaN)) : NaN;
        const from = name === "tail" ? /^-n\s?\+(\d+)$/.exec(words.slice(1, 3).join(" ").replace(/^(-n\+\d+) .*/, "$1"))?.[1] : undefined;
        if ((name === "tail" && !from) || words.some((w) => /^-c/.test(w))) loose = true;
        const lines = n > 0 ? `1-${n}` : name === "head" ? "1-10" : from ? `${from}-` : undefined;
        queries.push(...files.filter((f) => !/^\+?\d+$/.test(f)).map((f) => ({ file: here(f), ...(lines ? { lines } : {}) })));
      } else if (name === "sed") {
        const lines = /^(\d+)(?:,(\d+|\$))?p$/.exec(files[0] ?? "");
        if (!lines) loose = true;
        queries.push(...files.slice(1).map((f) => ({ file: here(f), ...(lines ? { lines: !lines[2] ? lines[1] : lines[2] === "$" ? `${lines[1]}-` : `${lines[1]}-${lines[2]}` } : {}) })));
      } else if (/^(ls|tree|find)$/.test(name)) {
        const byName = name === "find" ? words[words.findIndex((w) => /^-i?name$/.test(w)) + 1] : undefined;
        // Dates, sizes, depth, other conditions: the folder is the same, what is told about it is not.
        if (name === "tree" || (name === "ls" && words.some((w) => /^-[a-zA-Z]*[ltRSd]/.test(w))) || (name === "find" && (!byName || words.filter((w) => w.startsWith("-")).some((w) => !/^-(i?name|type)$/.test(w)) || words.filter((w) => /^-i?name$/.test(w)).length > 1))) loose = true;
        if (name === "find" && words.some((w) => /^-i?name$/.test(w))) queries.push({ folder: files[0] === byName ? here(".") : here(files[0]!), files: `**/${byName}` });
        else if (name === "find") queries.push({ folder: here(files[0] ?? ".") });
        else for (const f of files.length ? files : ["."]) {
          const at = f.lastIndexOf("/");
          queries.push(isPattern(f) ? { folder: here(at < 0 ? "." : f.slice(0, at)), files: f.slice(at + 1) } : { folder: here(f) });
        }
      }
      // One line of a file comes with how many it has.
      else if (name === "wc" && files.length) {
        if (words.some((w) => /^-[a-z]*[cwmL]/.test(w))) loose = true;
        counts.push(...files.map((f) => ({ file: here(f), lines: "1-1" })));
      }
    }
  }
  // Next to other questions, the size of a file was only a help to cut the answer.
  if (!queries.length && !operations.length) queries.push(...counts);
  const inspect = queries.length ? JSON.stringify({ queries: queries.slice(0, 20) }) : "";
  const git = operations.length ? JSON.stringify({ operations: operations.slice(0, 20) }) : "";
  const state = Object.keys(machine).length ? JSON.stringify({ action: "machine", ...machine }) : "";
  const calls = ([["inspect", inspect], ["git", git], ["process", state]] as [OwnTool, string][]).filter(([, call]) => call);
  if (!calls.length) return;
  const [[tool, call], ...more] = calls as [[OwnTool, string], ...[OwnTool, string][]];
  if (queries.length > 20 || operations.length > 20) loose = true;
  return { tool, call: [call, ...more.map(([t, c]) => `${t}: ${c}`)].join(" and "), ...(loose ? { loose } : {}) };
}

/** As `equivalent`, and also the tool to prefer when the code does more than one call says: then without the call. */
function covers(command: string, o: { suite?: string; own?: readonly (string | undefined)[]; scopes?: readonly TestScope[]; cwd?: string }, root: string): { tool: OwnTool; call?: string; loose?: true } | undefined {
  const same = equivalent(command, root, o);
  if (same) return same;
  // What a loop repeats is what counts.
  const kind = commandKind(command.replace(/\bfor \w+ in [^;\n]*[;\n]\s*do\b|\bwhile [^;\n]*[;\n]\s*do\b|\bdone\b/g, "\n"), o.own ?? o.suite);
  const tool = ({ tests: "run_tests", files: "inspect", git: "git" } as Partial<Record<typeof kind, OwnTool>>)[kind];
  return tool && { tool };
}

// ---- the tools --------------------------------------------------------------------

/** The most text one answer brings. */
const ANSWER_CHARS = 90_000;
const tailOf = (s: string, n: number) => (s.length > n ? `…\n${s.slice(-n)}` : s);

export function ownTools(
  t: {
    ctx: StepContext;
    state: RunState;
    basic: BasicTools;
    shell: Shell;
    answer: (command: string, r: OpResult<"exec">, background?: boolean) => ToolAnswer;
    abs: (p: string | undefined) => string;
    guard: (fn: () => Promise<ToolAnswer>) => Promise<ToolAnswer>;
  },
  names: readonly OwnTool[],
  o: OwnToolOptions,
) {
  const { ctx, state, shell, answer, abs, guard } = t;
  const basic = (name: keyof BasicTools, args: object) => t.basic[name].handler(args as never, {});
  const m = ctx.machine;
  const signal = ctx.signal;
  const root = state.root;
  const strict = ctx.ownTools === "strict";
  const scopes: readonly TestScope[] = o.testScopes ?? ["changed", "paths", "all"];
  /** Test runs that went on in the background: what each printed so far, and how its end is told. */
  const testing = new Map<string, { out: string; log?: string; end: (code: number | null, out: string, log?: string, late?: boolean) => Promise<ToolAnswer> }>();

  const map = o.map;
  /** The project's own test commands, to know them inside a shell command. */
  const mine = [o.commands?.test, ...testStarts(map)];
  const gitList = async (...args: string[]) => {
    const r = await m.call("exec", { argv: ["git", ...args], cwd: root, env: trustFolder(root), maxOutput: 5_000_000 } as OpArgs<"exec">, { signal });
    return r.code === 0 ? r.stdout.split("\0").filter(Boolean) : [];
  };
  const projectFiles = () => gitList("ls-files", "-z", "--cached", "--others", "--exclude-standard");
  const said = (a: ToolAnswer) => a.content.map((c) => c.text ?? "").join("");

  /** Several answers in one, each under its question; one that fails does not take the others with it. */
  async function each<T>(list: readonly T[], title: (x: T) => string, run: (x: T) => Promise<ToolAnswer>): Promise<ToolAnswer> {
    const all = await Promise.all(list.map((x) => guard(() => run(x))));
    if (all.length === 1) return all[0]!;
    const share = Math.max(8_000, Math.floor(ANSWER_CHARS / all.length));
    const content = all.flatMap((a, i) => [
      { type: "text", text: `${i ? "\n\n" : ""}## ${title(list[i]!)}\n` },
      ...a.content.map((c) => (c.text !== undefined && c.text.length > share ? { ...c, text: `${c.text.slice(0, share)}\n(cut: ask for this one alone to see the rest)` } : c)),
    ]);
    return { content, isError: all.every((a) => a.isError) };
  }

  /** A search in one or many places; null when nothing was found. */
  const searchText = async (q: z.infer<typeof Query> & { text: string }): Promise<ToolAnswer | null> => {
    const LINES = 300;
    const sep = ctx.path.sep;
    const rel = (p: string) => (ctx.path.isAbsolute(p) ? ctx.path.relative(root, abs(p)) : ctx.path.normalize(p)).split(sep).join("/").replace(/(.)\/$/, "$1");
    const out = (q.exclude ?? []).map((x) => rel(x));
    const excluded = (path: string) => {
      const p = rel(path);
      return out.some((x) => p === x || p.startsWith(`${x}/`) || globRe(x).test(p) || (!x.includes("/") && p.split("/").some((part) => globRe(x).test(part))));
    };
    const asked = [...new Set([q.in ?? []].flat().filter(Boolean))];
    // A folder inside another one of the list would come twice.
    const places = asked.filter((p) => !asked.some((other) => other !== p && (abs(p).startsWith(abs(other) + sep) || (abs(p) === abs(other) && asked.indexOf(other) < asked.indexOf(p)))));
    const find = async (pattern: string, place: string | undefined) => {
      const r = await m.call(
        "grep",
        // What is left out is taken from the answer, so more is asked for.
        { pattern, path: abs(place), glob: q.files, mode: "content", ignoreCase: q.ignore_case ?? false, context: Math.min(20, q.context ?? 0), limit: out.length ? 10_000 : LINES, ...(out.length ? { maxBytes: 5_000_000 } : {}) },
        { signal },
      );
      let lines = r.output ? r.output.split("\n") : [];
      // One file alone comes without its name.
      if (place && places.length > 1 && lines.length && !lines.some((l) => l.startsWith(abs(place)))) lines = lines.map((l) => (l === "--" ? l : `${abs(place)}${/^\d+-/.test(l) ? "-" : ":"}${l}`));
      return { lines: out.length ? withoutFiles(lines, excluded) : lines, cut: r.truncated };
    };
    const all = async (pattern: string) => {
      const list = places.length ? places.filter((p) => !excluded(p)) : [undefined];
      return Promise.all(
        list.map((p) =>
          find(pattern, p).catch((e: Error) => {
            // One place that is not there does not take the others with it.
            if (list.length === 1 || !/no such file|not found|cannot find/i.test(e.message)) throw e;
            return { lines: [`There is no ${p}.`], cut: false };
          }),
        ),
      );
    };
    let note = "";
    const found = await all(q.literal ? plainPattern(q.text) : q.text).catch((e: Error) => {
      if (q.literal || !/regex parse error|invalid pattern|error parsing regexp/i.test(e.message)) throw e;
      note = "(not a valid regular expression: searched exactly as written)\n";
      return all(plainPattern(q.text));
    });
    const lines = found.flatMap((f) => f.lines);
    if (!lines.length) return found.some((f) => f.cut) ? text("Too many matches in what is left out: narrow it with in.") : null;
    const cut = lines.length > LINES || found.some((f) => f.cut);
    return text(`${note}${lines.slice(0, LINES).join("\n")}${cut ? "\n(resultado cortado)" : ""}`);
  };

  const inspectOne = async (q: z.infer<typeof Query>): Promise<ToolAnswer> => {
    const kinds = [q.symbol, q.text, q.file, q.folder].filter((x) => x !== undefined && x !== "");
    if (kinds.length !== 1) return fail("Each query has exactly one of symbol, text, file or folder.");
    if (q.symbol) {
      if (ctx.codeSearch) return basic("explore", { queries: [q.symbol] });
      const word = q.symbol.split(".").pop()!.replace(/[^\w$]/g, "");
      if (!word) return fail(`Not a name: ${q.symbol}`);
      const r = await basic("grep", { pattern: `\\b${word.replace(/\$/g, "\\$")}\\b`, output_mode: "content", head_limit: 200 });
      return said(r) === "Nada encontrado." ? text(`Nothing found for ${q.symbol}.`) : r;
    }
    if (q.text) {
      const r = await searchText(q as typeof q & { text: string });
      const where = [q.in ?? []].flat().join(", ");
      return r ?? text(`Nothing found for "${q.text}"${where ? ` in ${where}` : ""}${q.files ? ` (${q.files})` : ""}.`);
    }
    if (q.file) {
      if (!q.lines) return basic("read", { file_path: q.file });
      const l = range(q.lines);
      if (!l) return fail(`lines must be like "160-190": ${q.lines}`);
      return basic("read", { file_path: q.file, offset: l.from, ...(l.to ? { limit: l.to - l.from + 1 } : {}) });
    }
    if (q.files) {
      const r = await basic("glob", { pattern: q.files, path: q.folder });
      return !r.isError && said(r) === "Nenhum arquivo encontrado." ? text(`No file matches ${q.files} in ${q.folder}.`) : r;
    }
    const r = await m.call("list_dir", { path: abs(q.folder) }, { signal }).catch((e: Error) => {
      // Asking whether something is there is a question like the others.
      if (/not a folder/.test(e.message)) return `${q.folder} is a file.`;
      if (/no such file|cannot find/i.test(e.message)) return `There is no ${q.folder}.`;
      throw e;
    });
    if (typeof r === "string") return text(r);
    if (!r.entries.length) return text("Empty folder.");
    return text(r.entries.map((e) => (e.type === "dir" ? `${e.name}/` : e.size !== undefined ? `${e.name}  ${e.size}` : e.name)).join("\n") + (r.truncated ? "\n(list cut: use files with a pattern)" : ""));
  };

  const can = { fetch: names.includes("bash"), restore: names.includes("edit") && !!state.checkout && state.checkout !== root };

  const runGit = (args: string[], timeoutMs?: number, dir = root) =>
    m.call("exec", { argv: ["git", "--no-pager", ...args], cwd: dir, env: { ...trustFolder(dir), GIT_TERMINAL_PROMPT: "0", ...(dir === root ? {} : { GIT_OPTIONAL_LOCKS: "0" }) }, maxOutput: 60_000, ...(timeoutMs ? { timeoutMs } : {}) } as OpArgs<"exec">, { signal });
  /** An address may carry a password. */
  const noPassword = (s: string) => s.replace(/(\/\/)[^/@\s]+@/g, "$1");

  /** Only a remote the repository already has: an address here could run a program. */
  const knownRemote = async (name: string | undefined, dir: string): Promise<{ remote: string } | { problem: string }> => {
    const remotes = (await runGit(["remote"], undefined, dir)).stdout.split("\n").filter(Boolean);
    const remote = name ?? (remotes.includes("origin") ? "origin" : remotes[0]);
    if (!remote) return { problem: "This repository has no remote." };
    if (!remotes.includes(remote)) return { problem: `Not a remote of this repository: ${remote}. It has: ${remotes.join(", ") || "none"}.` };
    return { remote };
  };

  const remoteRefs = async (name: string | undefined, match: string[], dir: string): Promise<ToolAnswer> => {
    const known = await knownRemote(name, dir);
    if ("problem" in known) return fail(known.problem);
    const bad = match.find((m) => !/^[\w*?[\]][\w./*?[\]@{}+-]*$/.test(m));
    if (bad !== undefined) return fail(`Not a branch or tag pattern: ${bad}`);
    const r = await runGit(["ls-remote", "--heads", "--tags", known.remote, ...match], 2 * 60_000, dir);
    if (r.code !== 0) return fail(noPassword(r.stderr.trim()) || `git ended with ${r.code}`);
    const lines = r.stdout.trim().split("\n").filter(Boolean);
    if (!lines.length) return text(`Nothing in ${known.remote} matches.`);
    return text(lines.slice(-200).join("\n") + (lines.length > 200 ? `\n(the last 200 of ${lines.length}: give match)` : ""));
  };

  const fetchRemote = async (name: string | undefined, dir: string): Promise<ToolAnswer> => {
    const known = await knownRemote(name, dir);
    if ("problem" in known) return fail(known.problem);
    const { remote } = known;
    const r = await runGit(["fetch", "--tags", "--no-recurse-submodules", remote], 10 * 60_000, dir);
    const said = noPassword(r.stderr.trim());
    return r.code === 0 ? text(said || `Nothing new in ${remote}.`) : fail(said || `git ended with ${r.code}`);
  };

  const restore = async (ref: string, paths: string[], except: string[]): Promise<ToolAnswer> => {
    if (ref.includes("..")) return fail("restore takes one commit or branch, not a range.");
    if (!paths.length) return fail('restore needs paths ("." for all).');
    const spec = ["--", ...paths.map((p) => `:(literal)${p}`), ...except.map((p) => `:(exclude)${ctx.path.isAbsolute(p) ? ctx.path.relative(root, abs(p)) : p.replace(/^\.\//, "")}`)];
    const before = await runGit(["diff", "--name-status", "--no-renames", "--no-ext-diff", "-z", ref, ...spec]);
    if (before.code !== 0) return fail(before.stderr.trim() || `git ended with ${before.code}`);
    if (before.truncated) return fail("Too many files at once: give the folders one by one.");
    const list = before.stdout.split("\0").filter(Boolean);
    const files = list.flatMap((x, i) => (i % 2 ? [] : [{ how: x, path: list[i + 1]! }]));
    if (!files.length) return text(`Nothing to do: these files are already as in ${ref}.`);
    const r = await runGit(["restore", `--source=${ref}`, "--worktree", ...spec]);
    if (r.code !== 0) return fail(r.stderr.trim() || `git ended with ${r.code}`);
    // What was known of them is gone.
    for (const f of files) state.hashes.delete(ctx.path.join(root, f.path));
    const say = { A: `Deleted (not in ${ref})`, D: "Brought back" } as Record<string, string>;
    return text(files.slice(0, 200).map((f) => `${say[f.how] ?? `As in ${ref}`}: ${f.path}`).join("\n") + (files.length > 200 ? `\n(and ${files.length - 200} more)` : ""));
  };

  let home: Promise<string> | undefined;
  /** The folder of another repository; the machine keeps it inside the folders it allows. */
  const repoFolder = async (p: string) => {
    if (p === "~" || p.startsWith("~/")) {
      home ??= look('printf %s "$HOME"').then((r) => r.stdout.trim());
      return ctx.path.join(await home, p.slice(1));
    }
    // A neighbour is next to the person's checkout, not to this run's copy of it.
    return ctx.path.isAbsolute(p) ? abs(p) : p.startsWith("..") ? ctx.path.join(state.checkout ?? root, p) : abs(p);
  };

  const gitOne = async (g: z.infer<typeof GitOp>): Promise<ToolAnswer> => {
    const ref = g.ref?.trim();
    if (ref && !/^[A-Za-z0-9@][\w./@^~{}:+-]*$/.test(ref)) return fail(`Not a commit, branch or range: ${ref}`);
    const dir = g.repo?.trim() ? await repoFolder(g.repo.trim()) : root;
    if (dir !== root && g.op === "restore") return fail("The files of another repository are only read here: restore works on the project's.");
    const paths = (g.paths ?? []).map((p) => ctx.path.relative(dir, dir === root ? abs(p) : ctx.path.resolve(dir, p)) || ".");
    if (paths.some((p) => p.startsWith(".."))) return fail(`The paths must be inside ${dir === root ? "the project" : "that repository"}.`);
    const files = paths.length ? ["--", ...paths] : [];
    const refs = ref ? [ref] : [];
    if (g.op === "fetch") return fetchRemote(ref, dir);
    if (g.op === "remote_refs") return remoteRefs(ref, g.match ?? [], dir);
    if (g.op === "restore") return restore(ref ?? "HEAD", paths, g.except ?? []);
    let args: string[];
    if (g.op === "status") args = ["status", "--short", "--branch", ...files];
    else if (g.op === "log") args = ["log", "--no-color", "--date=short", g.stat ? "--stat" : `--pretty=format:%${g.limit === 1 ? "H" : "h"} %ad %an: %s`, "-n", String(g.limit ?? 30), ...refs, ...files];
    else if (g.op === "diff") args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", ...(g.stat ? ["--stat=200"] : []), ...(ref ? refs : ["HEAD"]), ...files];
    else if (g.op === "show") {
      // With one path and no stat: the file as it was there.
      args = paths.length === 1 && !g.stat ? ["show", "--no-color", `${ref ?? "HEAD"}:${paths[0]!.split(ctx.path.sep).join("/")}`] : ["show", "--no-color", "--no-ext-diff", "--no-textconv", ...(g.stat ? ["--stat=200"] : []), ref ?? "HEAD", ...files];
    } else if (g.op === "blame") {
      if (paths.length !== 1) return fail("blame takes one path.");
      const l = range(g.lines);
      args = ["blame", "--date=short", ...(l ? ["-L", `${l.from},${l.to ?? ""}`] : []), ...refs, ...files];
    } else if (g.op === "branches") args = ["branch", "--no-color", "-a", "-vv"];
    else args = ["remote", "-v"];
    const r = await runGit(args, undefined, dir);
    if (r.code !== 0) return fail(r.stderr.trim() || `git ended with ${r.code}`);
    const out = g.op === "remotes" ? noPassword(r.stdout) : r.stdout;
    const empty = { status: "Nothing to commit.", diff: "No differences.", log: "No commits." }[g.op as string] ?? "Nothing.";
    return text((out.trimEnd() || empty) + (r.truncated ? "\n(cut in the middle: ask for stat, or for fewer paths)" : ""));
  };

  /** A command of the project: followed to its end, live on the step's page. */
  const project = (command: string) => shell(command, { cwd: root });
  const output = (r: OpResult<"exec"> | { stdout: string; stderr: string }) => [r.stdout, r.stderr].filter(Boolean).join("\n");

  /** A command with its variables set, or cleared with null; a text when that cannot be done. */
  const withEnv = (command: string, env: Record<string, string | null> | undefined): { command: string } | { problem: string } => {
    const names = Object.entries(env ?? {});
    if (!names.length) return { command };
    if (ctx.path.sep === "\\") return { problem: "env does not work on Windows yet." };
    const bad = names.find(([k]) => !/^[A-Za-z_]\w*$/.test(k));
    if (bad) return { problem: `Not a variable name: ${bad[0]}` };
    const set = names.map(([k, v]) => (v === null ? `unset ${k}` : `export ${k}=${/^(~|\$HOME|\$\{HOME\})\//.test(v) ? `"$HOME"/${shellQuote(v.slice(v.indexOf("/") + 1))}` : shellQuote(v)}`));
    const whole = [...set, command].join("\n");
    // A person's yes to the command holds with its variables.
    if (state.approved.has(command)) state.approved.add(whole);
    return { command: whole };
  };

  /** A file of this step in the folder for saved outputs, which the agent empties by itself. */
  const saved = (ext: string) => ctx.path.join(root, ".autopilot", "saidas", `${randomUUID()}.${ext}`);

  /** The whole output of a test run as a file: the one the agent kept when it had to cut the answer, or one written now. */
  const keepLog = async (out: string, cut?: string) => {
    if (cut || !out.trim()) return cut;
    const path = saved("log");
    return m.call("write_file", { path, content: plainText(out) }, { signal }).then(() => path, () => undefined);
  };

  /** A look at the machine that is no part of what Claude ran: not shown on the step's page. */
  const look = (command: string) => m.call("exec", { command, cwd: root, timeoutMs: 60_000 }, { signal });

  /** The skipped tests of a run; from the whole log when the answer was cut. */
  const skipsOf = async (out: string, cut?: string) => {
    if (!cut || ctx.path.sep === "\\") return skippedTests(out);
    const r = await look(`grep -aiE ${shellQuote(SKIP_WORDS)} ${shellQuote(cut)} | head -n 1000`).catch(() => null);
    return skippedTests(r?.stdout || out);
  };

  /** What a run wrote in the file it was said to write; what was there before does not count. */
  const resultFile = async (name: string) => {
    const file = shellQuote(ctx.path.isAbsolute(name) ? abs(name) : ctx.path.join(root, name));
    const path = saved("mark");
    await m.call("write_file", { path, content: "" }, { signal });
    const mark = shellQuote(path);
    return async () => {
      const r = await look(`if [ ${file} -nt ${mark} ]; then head -c 8000 ${file}; else rm -f ${mark}; exit 9; fi; rm -f ${mark}`);
      return r.code === 9 ? `${name}: this run did not write it.` : `${name}:\n${output(r).trimEnd() || "(empty)"}`;
    };
  };

  const testAnswer = (out: string, code: number | null, command: string, note = "", skips: string[] = skippedTests(out)) => {
    const r = readTests(out);
    const skipped = r && !r.skipped ? "" : skips.length
      ? `Skipped:\n${skips.slice(0, 40).map((l) => `- ${l}`).join("\n")}${skips.length > 40 ? `\n(and ${skips.length - 40} more in the log)` : ""}`
      : r?.skipped ? "Skipped: this output does not name them." : "";
    const counts = r ? [r.failed ? `${r.failed} failed` : "", r.passed ? `${r.passed} passed` : "", r.skipped ? `${r.skipped} skipped` : ""].filter(Boolean).join(", ") : "";
    const head = `${code === 0 ? "Passed" : "Failed"}${counts ? `: ${counts}` : code === 0 ? "" : ": the output does not say how many, but the command ended with an error"}. Command: ${command}${note}`;
    if (code === 0) return text([head, skipped, r ? "" : tailOf(out, 2_000)].filter(Boolean).join("\n\n"));
    const failures = (r?.failures ?? []).slice(0, 50).map((f) => `- ${f.name}${f.message ? `: ${f.message.slice(0, 500)}` : ""}`);
    return text([head, failures.join("\n"), skipped, `End of the output:\n${tailOf(out, 14_000)}`].filter(Boolean).join("\n\n"));
  };

  /** The files changed in this run, the tests that cover them, and the command that runs those. */
  const changedTests = async (known: ProjectMap) => {
    const changed = [...new Set([...(await gitList("diff", "--name-only", "-z", "--no-renames", "--diff-filter=d", "--relative", o.changedSince ?? "HEAD")), ...(await gitList("ls-files", "-z", "--others", "--exclude-standard"))])];
    const files = changed.filter((f) => kindOf(known, f) || (known.code.length ? matches(known.code, f) : !/\.(md|txt)$/i.test(f)));
    const tests = files.filter((f) => kindOf(known, f));
    let source = files.filter((f) => !kindOf(known, f));
    const commands: string[] = [];
    // The tool that finds by itself the tests of a file is asked for them.
    for (const k of known.tests.filter((k): k is TestKind => !k.slow && !!k.related.trim())) {
      const its = source.filter((f) => fill(k, k.related, [f]) !== null);
      const c = its.length ? fill(k, k.related, its) : null;
      if (c) (commands.push(c), (source = source.filter((f) => !its.includes(f))));
    }
    // For the others, the tests that name a changed file.
    if (source.length) {
      const all = await projectFiles();
      const words = [...new Set(source.map((f) => moduleWord(f, all)).filter((w) => w.length > 2))].slice(0, 60);
      if (words.length) {
        const r = await m.call("grep", { pattern: `\\b(${words.map((w) => w.replace(/[^\w-]/g, ".")).join("|")})\\b`, path: root, mode: "files", limit: 2000 }, { signal });
        for (const line of r.output.split("\n")) {
          const f = (ctx.path.isAbsolute(line) ? ctx.path.relative(root, line) : line.replace(/^\.\//, "")).split(ctx.path.sep).join("/");
          const kind = f && !f.startsWith("..") && !f.startsWith(".autopilot") ? kindOf(known, f) : undefined;
          if (kind && !kind.slow && !tests.includes(f)) tests.push(f);
        }
      }
    }
    const direct = tests.length ? testCommand(known, tests, undefined, []) : null;
    if (direct) commands.push(direct);
    return { files, tests, command: tests.length && !direct ? null : commands.map((c) => (commands.length > 1 && c.startsWith("cd ") ? `(${c})` : c)).join(" && ") || null };
  };

  const CHECKS: readonly ["install", "build", "types", "lint"] = ["install", "build", "types", "lint"];

  /** The tools this run was already pointed to, each with the whole call. */
  const told = new Set<OwnTool>();
  /** The tool to prefer, with the whole call only the first time. */
  const nextTime = (tool: OwnTool, call?: string) => {
    const whole = call && !told.has(tool);
    if (whole) told.add(tool);
    return `(next time: ${tool}${whole ? ` with ${call}` : ""})`;
  };
  /**
   * With restricted bash, tests always go to run_tests, which picks them. A
   * look runs the first time, with the call to make instead; from then on it
   * is refused, when the call is the same look. A check always runs.
   */
  const refused = (e: { tool: OwnTool; call?: string; loose?: true }) =>
    strict && e.call && (e.tool === "run_tests" || (/^(inspect|git)$/.test(e.tool) && !e.loose && told.has(e.tool))) ? fail(`Não executado: ${e.tool} covers this. Call ${e.tool} with: ${e.call}`) : undefined;

  /** How much each file git keeps differs from the last commit. */
  const changedNow = async () => new Set(names.includes("edit") ? await gitList("diff", "--numstat", "--no-renames", "-z", "HEAD").catch(() => []) : []);
  /** Runs code written for the moment, and says when it did what edit is for. */
  const noticingEdits = async (from: "bash" | "run_script", run: () => Promise<ToolAnswer>): Promise<ToolAnswer> => {
    const before = await changedNow();
    const r = await run();
    if (said(r).startsWith("Rodando em")) return r;
    const files = [...(await changedNow())].filter((x) => !before.has(x)).map((x) => x.split("\t").slice(2).join("\t"));
    if (!files.length) return r;
    ctx.emit("log", `${from} editou arquivos: ${files.slice(0, 10).join(", ")}`);
    const note = `(this changed ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}. Next time use edit; to change a whole block, replace with until, without repeating the old text)`;
    return { ...r, content: [{ type: "text", text: `${note}\n${said(r)}` }] };
  };
  /** Code typed in the command, or a program that rewrites files: what may be an edit. */
  const mayEdit = (command: string) => {
    const kind = commandKind(command, mine);
    return kind === "script" ? /<<|\s-\w*[ce]\b/.test(command) : kind === "files" && !isReadOnlyCommand(command);
  };

  /**
   * The whole old text of the changes that only say where it starts and ends,
   * by their place in the list, or what is wrong. The machine then replaces
   * it as any other text: only if the file still has it.
   */
  const blockTexts = async (changes: readonly z.infer<typeof EditItem>[]): Promise<Map<number, string> | string> => {
    const blocks = new Map<number, string>();
    if (!changes.some((c) => c.action === "replace" && c.until)) return blocks;
    /** The files as the changes before leave them. */
    const now = new Map<string, string>();
    const load = async (path: string) => {
      if (!now.has(path)) now.set(path, (await m.call("read_file", { path } as OpArgs<"read_file">, { signal })).content.replace(/\r\n/g, "\n"));
      return now.get(path)!;
    };
    const ends = new Set(changes.filter((c) => c.action === "replace" && c.until).map((c) => abs(c.path)));
    for (const [i, c] of changes.entries()) {
      const path = abs(c.path);
      const which = `Change ${i + 1} (replace ${c.path})`;
      if (c.action === "move" || c.action === "delete") {
        const touched = [path, ...(c.to ? [abs(c.to)] : [])];
        if ([...ends].some((e) => touched.some((t) => e === t || e.startsWith(t + ctx.path.sep)))) return `Change ${i + 1} (${c.action} ${c.path}) touches a file that another change edits with until: send them in separate calls.`;
        continue;
      }
      if (!ends.has(path)) continue;
      if (c.action !== "replace") {
        now.set(path, c.content!.replace(/\r\n/g, "\n"));
        continue;
      }
      const old = c.old_text!.replace(/\r\n/g, "\n");
      const file = await load(path);
      const at = file.indexOf(old);
      if (!c.until) {
        // One that does not match is told by the machine, with the closest text.
        if (at >= 0) now.set(path, c.all ? file.split(old).join(c.new_text!) : file.slice(0, at) + c.new_text! + file.slice(at + old.length));
        continue;
      }
      if (c.all) return `${which} has both until and all: a block is changed one at a time.`;
      if (at < 0) return `${which}: old_text, where the block starts, is not in the file.`;
      if (file.indexOf(old, at + 1) >= 0) return `${which}: old_text, where the block starts, appears more than once. Include a neighbouring line to make it unique.`;
      const until = c.until.replace(/\r\n/g, "\n");
      const end = file.indexOf(until, at + old.length);
      if (end < 0) return `${which}: until is not in the file after old_text.`;
      const block = file.slice(at, end + until.length);
      blocks.set(i, block);
      now.set(path, file.slice(0, at) + c.new_text! + file.slice(at + block.length));
    }
    return blocks;
  };

  const all = {
    inspect: tool("inspect", TOOL_TEXT.inspect, { queries: z.array(Query).min(1).max(20) }, async (a) =>
      each(a.queries, (q) => (q.symbol ? `symbol ${q.symbol}` : q.text ? `text "${q.text}"${q.in ? ` in ${[q.in].flat().join(", ")}` : ""}` : q.file ? `file ${q.file}${q.lines ? ` ${q.lines}` : ""}` : `folder ${q.folder ?? ""}`), inspectOne) as never,
    ),
    git: tool("git", TOOL_TEXT.git(can), { operations: z.array(gitOps(can)).min(1).max(20) }, async (a) =>
      each(a.operations as z.infer<typeof GitOp>[], (g) => [g.op, g.ref, ...(g.paths ?? [])].filter(Boolean).join(" "), gitOne) as never,
    ),
    edit: tool("edit", TOOL_TEXT.edit, { changes: z.array(EditItem).min(1).max(200) }, async (a) =>
      guard(async () => {
        const missing = a.changes.findIndex(
          (c) => (c.action === "replace" && (!c.old_text || c.new_text === undefined)) || ((c.action === "create" || c.action === "overwrite") && c.content === undefined) || (c.action === "move" && !c.to),
        );
        if (missing >= 0) {
          const c = a.changes[missing]!;
          return fail(`Change ${missing + 1} (${c.action} ${c.path}) lacks ${c.action === "replace" ? "old_text or new_text" : c.action === "move" ? "to" : "content"}. Nothing was changed.`);
        }
        const unseen = a.changes.find((c) => c.action === "overwrite" && !state.hashes.has(abs(c.path)));
        if (unseen) return fail(`You have not seen ${unseen.path} in this run: look at it whole with inspect before overwriting it, or use replace. Nothing was changed.`);
        const blocks = await blockTexts(a.changes);
        if (typeof blocks === "string") return fail(`${blocks} Nothing was changed.`);
        const r = await m.call(
          "edit_files",
          {
            changes: a.changes.map((c, i) => ({
              kind: c.action, path: abs(c.path),
              ...(c.action === "replace" ? { old: blocks.get(i) ?? c.old_text, new: c.new_text, all: c.all ?? false } : {}),
              ...(c.action === "create" || c.action === "overwrite" ? { content: c.content } : {}),
              ...(c.action === "overwrite" ? { expectedSha256: state.hashes.get(abs(c.path)) } : {}),
              ...(c.action === "move" ? { to: abs(c.to) } : {}),
            })),
          },
          { signal },
        );
        const lines = r.changes.map((x, i) => {
          const c = a.changes[i]!;
          const path = abs(c.path);
          if (c.action === "move" || c.action === "delete") {
            // What was known of the old names, folders included, is gone.
            for (const k of [...state.hashes.keys()]) if (k === path || k.startsWith(path + ctx.path.sep)) state.hashes.delete(k);
            return c.action === "move" ? `Moved ${c.path} to ${c.to}` : `Deleted ${c.path}`;
          }
          // Written whole here, or seen whole before: it may be overwritten later.
          if (x.sha256 && (c.action !== "replace" || state.hashes.has(path))) state.hashes.set(path, x.sha256);
          if (c.action !== "replace") return `${c.action === "create" ? "Created" : "Overwrote"} ${c.path}`;
          const shown = (x.excerpts ?? []).map((e) => e.text.split("\n").map((l, j) => `${String(e.line + j).padStart(6)}\t${l.slice(0, 500)}`).join("\n"));
          const block = blocks.get(i);
          return `Edited ${c.path}${block !== undefined ? ` (a block of ${block.replace(/\n$/, "").split("\n").length} lines)` : (x.replacements ?? 1) > 1 ? ` (${x.replacements} times)` : ""}\n${shown.join("\n   ...\n")}`;
        });
        return text(lines.join("\n"));
      }) as never,
    ),
    run_tests: tool(
      "run_tests",
      TOOL_TEXT.run_tests(scopes),
      {
        scope: z.enum(scopes as [TestScope, ...TestScope[]]),
        paths: z.array(z.string()).optional(),
        name: z.string().optional().describe("Only the tests whose name matches"),
        command: z.string().optional(),
        env: z.record(z.string(), z.string().nullable()).optional().describe('Variables for this run: {"PORT": "8917", "DEBUG": null}; null clears one that is set'),
        result_file: z.string().optional().describe("A file the suite writes at the end (a verdict, a report): its content comes in the answer"),
        ...(ctx.suites && scopes.includes("all") ? { again: z.boolean().optional().describe("With all: run it even when its result for these files is known") } : {}),
      },
      async (a) =>
        guard(async () => {
          let command = a.command?.trim();
          let note = "";
          const files = (a.paths ?? []).map((p) => {
            const [file, ...test] = p.split("::");
            return [ctx.path.relative(root, abs(file)) || ".", ...test].join("::");
          });
          if (!command) {
            const suite = o.commands?.test?.trim();
            const byHand = `Find it in the project (its instructions, README, task files, CI) and call again with command.${suite ? ` The whole suite is: ${suite}` : ""}`;
            if (a.scope === "all" && !a.name) {
              if (!suite) return fail(`How this project runs its tests is not known yet. ${byHand}`);
              command = suite;
            } else if (a.scope === "paths" || a.name) {
              if (!files.length && !a.name) return fail("scope paths needs paths or name.");
              command = (map && testCommand(map, files, a.name, await projectFiles())) ?? undefined;
              if (!command) return fail(`How this project runs ${files.length ? "these tests" : "tests by name"} is not known yet. ${byHand}`);
            } else {
              if (!map?.tests.length) return fail(`How this project runs some of its tests is not known yet. ${byHand}`);
              const c = await changedTests(map);
              if (!c.files.length) return text("No code changed in this step: there is nothing to test.");
              if (!c.command && !c.tests.length) return text(`No test names the files changed (${c.files.slice(0, 20).join(", ")}). Write one, or give the ones you know with scope paths.`);
              command = c.command ?? undefined;
              if (!command) return fail(`How this project runs these tests is not known yet: ${c.tests.slice(0, 40).join(", ")}. ${byHand}`);
            }
          } else if (!scopes.includes("all") && runsWholeSuite(command, o.commands?.test)) {
            return fail("Não executado: that is the whole suite, which the milestone's gate runs. Give the tests of what you changed. If a criterion asks for the suite's result, say in your summary that the gate runs it.");
          }
          if (a.result_file && ctx.path.sep === "\\") return fail("result_file does not work on Windows yet.");
          const set = withEnv(command, a.env);
          if ("problem" in set) return fail(set.problem);
          command = set.command;
          const suite = command;
          // The whole suite on content already tested: its result is the answer.
          const tree = ctx.suites && a.scope === "all" && !a.name ? await treeOf(ctx, root) : null;
          const kept = tree && !(a as { again?: boolean }).again && !a.result_file ? await ctx.suites!.find(tree, command).catch(() => null) : null;
          if (kept) {
            return testAnswer(kept.output, kept.code, suite, `\nNot run again: this is the result of ${ago(kept.at)} ago, with these same files. Use again: true if you suspect an unstable test or changed something outside the files.`);
          }
          const written = a.result_file ? await resultFile(a.result_file) : undefined;
          const started = Date.now();
          const end = async (code: number | null, out: string, cut?: string, late = false) => {
            const now = new Date();
            const skips = await skipsOf(out, cut);
            await remember(ctx, tree, { command: suite, ok: code === 0, code, output: out.slice(-20_000), tests: readTests(out), skips: skips.slice(0, 100) });
            const log = await keepLog(out, cut);
            if (code === 5 && /no tests ran|collected 0 items|deselected/.test(out)) note = "\nNo test matched.";
            const byMap = !a.command?.trim();
            const ran = !!readTests(out);
            if (code !== 0 && byMap && files.length && !ran) note += "\nIf the project runs these tests another way (its scripts, README or CI say how), call again with that command.";
            // The map did not know these tests, or was wrong: the next steps start from what worked.
            if (code === 0 && !byMap && files.length && ctx.projectMap && files.some((f) => !map || !kindOf(map, f) || state.wrongMap.has(f)))
              await ctx.projectMap.learn(`These tests ran and passed with this command: ${files.slice(0, 5).join(", ")}: ${command}`.slice(0, 1500)).catch(() => {});
            if (code !== 0 && byMap && !ran) for (const f of files) state.wrongMap.add(f);
            for (const [file, f] of state.failing) {
              const covered = files.some((x) => x === "." || file === x || file.startsWith(`${x}/`) || file.startsWith(`${x}::`));
              // A run by the project's command says nothing about tests that command was never seen to run.
              if (code === 0 && (covered || (!files.length && byMap && !a.name && f.own))) state.failing.delete(file);
            }
            if (code !== 0) for (const file of files) state.failing.set(file, { own: byMap && ran });
            else if (state.failing.size) note += `\nStill not passing in this step: ${[...state.failing.keys()].slice(0, 20).join(", ")}. This run does not show that they pass.`;
            const facts = `\nExit code ${code ?? "none"}, ${late ? "up to " : ""}${howLong(now.getTime() - started)}, finished ${now.toISOString().slice(0, 19)}Z.${log ? ` Whole output: ${log} (search it with inspect).` : ""}`;
            return testAnswer(out, code, suite, `${note}${facts}${written ? `\n${await written()}` : ""}`, skips);
          };
          const r = await project(command);
          if (r.jobId && !r.left) {
            testing.set(r.jobId, { out: output(r), log: r.fullOutput, end });
            return text(`${tailOf(output(r), 2_000)}\n${goesOn(r.jobId, r.state)}`);
          }
          return end(r.code, output(r), r.fullOutput);
        }) as never,
    ),
    run_check: tool("run_check", TOOL_TEXT.run_check, {
      checks: z.array(z.enum(CHECKS)).optional(),
      command: z.string().optional().describe("Alone: a check of the project's own. With one of checks: how to run that one"),
      env: z.record(z.string(), z.string().nullable()).optional().describe('Variables for this run: {"SOURCE_DIR": "~/x", "DEBUG": null}; null clears one that is set'),
    }, async (a) =>
      guard(async () => {
        const checks = a.checks ?? [];
        const own = a.command?.trim();
        if (own && checks.length > 1) return fail("command goes alone or with a single check.");
        if (!own && !checks.length) return fail("Give checks, or the command of a check of the project's own.");
        const out: string[] = [];
        if (own && !checks.length) {
          if (commandKind(own, mine) === "tests" && (runsSuite(own, o.commands?.test) || !checkCall(own, root))) return fail("That runs tests: use run_tests, with this command and these variables.");
          const set = withEnv(own, a.env);
          if ("problem" in set) return fail(set.problem);
          const r = await project(set.command);
          if (r.jobId && !r.left) return text(`still running (${own})\n${goesOn(r.jobId, r.state)}`);
          return text(`${r.code === 0 ? "passed" : `failed with ${r.code ?? r.signal}`} (${own})\n${tailOf(output(r).trimEnd(), r.code === 0 ? 4_000 : 10_000)}`.trimEnd());
        }
        // Dependencies first, then what needs them.
        for (const check of CHECKS.filter((c) => checks.includes(c))) {
          const command = own || (check === "install" && o.commands?.setup?.trim()) || (check === "build" ? o.commands?.build?.trim() : check === "install" ? map?.install : map?.[check]);
          if (!command) {
            out.push(`${check}: how this project does it is not known. If it has one, call again with only this check and its command.`);
            continue;
          }
          const before = check === "install" && o.installed ? await treeOf(ctx, root) : null;
          const set = withEnv(command, a.env);
          if ("problem" in set) return fail(set.problem);
          const r = await project(set.command);
          if (before && !a.env && r.code === 0 && (await treeOf(ctx, root)) === before) o.installed!(command);
          if (r.jobId && !r.left) {
            out.push(`${check}: still running (${command})\n${goesOn(r.jobId, r.state)}`);
            break;
          }
          out.push(r.code === 0 ? `${check}: passed (${command})` : `${check}: failed with ${r.code ?? r.signal} (${command})\n${tailOf(output(r), 10_000)}`);
          if (r.code !== 0 && check === "install") break;
        }
        return text(out.join("\n\n"));
      }) as never,
    ),
    start_service: tool(
      "start_service",
      TOOL_TEXT.start_service,
      { command: z.string().optional().describe("Default: the project's own command to run the app"), port: z.number().int().min(1).max(65535).optional(), env: z.record(z.string(), z.string()).optional() },
      async (a) =>
        guard(async () => {
          const given = a.command?.trim() || o.commands?.run?.trim();
          if (!given) return fail("The command that runs the app is not known yet: find it (README, manifests) and give it in command.");
          const p = await m.call("port", { port: a.port ?? 0 }, { signal });
          if (!p.free) return fail(`Port ${p.port} is in use already. See with process (list) whether you started it; if not, leave port out to get a free one.`);
          const command = given.replaceAll("{port}", String(p.port));
          // What was approved is the call's command, before the port went in.
          if (state.approved.has(given)) state.approved.add(command);
          const r = await shell(command, { background: true, cwd: root, env: { ...a.env, PORT: String(p.port) } });
          if (!r.jobId) return answer(command, r);
          const w = await m.call("port_wait", { jobId: r.jobId, port: p.port, idleMs: IDLE_MS, remindMs: REMIND_MS }, { signal });
          const out = tailOf(output(w), 4_000);
          if (w.ready) return text(`Rodando em segundo plano: ${r.jobId}. Ready at http://127.0.0.1:${p.port}\n${out}`);
          if (!w.running) return { ...fail(`It ended with ${w.code} before accepting connections on port ${p.port}.\n${out}`) };
          return text(`Rodando em segundo plano: ${r.jobId}. It is ${w.state === "idle" ? "alive but doing nothing" : "still working"}, and does not accept connections on port ${p.port}. If it listens on another port, stop it and use $PORT or {port} in the command.\n${out}`);
        }) as never,
    ),
    process: tool("process", TOOL_TEXT.process, {
      ...PROCESS_SHAPE,
      action: z.enum([...PROCESS_SHAPE.action.options, "machine"]),
      ports: z.array(z.number().int().min(1).max(65535)).max(20).optional().describe("With machine: who listens on each"),
      names: z.array(z.string().min(2)).max(20).optional().describe("With machine: the processes whose command has one of these texts"),
      programs: z.array(z.string()).max(20).optional().describe("With machine: where each program is and its version"),
    }, async (a) => {
      if (a.action === "machine") return guard(async () => machineState(ctx, root, a)) as never;
      const asked = Date.now();
      const r = await basic("process", a);
      const run = a.job_id && (a.action === "wait" || a.action === "output") ? testing.get(a.job_id) : undefined;
      if (!run || r.isError) return r as never;
      // Each answer brings only what is new: the run is read from all of it.
      run.log ??= /\(saída longa cortada no meio; completa na máquina em (.+?): use grep/.exec(said(r))?.[1];
      const [head, ...rest] = said(r).split("\n");
      run.out += `\n${rest.filter((l) => l !== "(sem saída nova)").join("\n")}`;
      const code = /^terminou \(saída (-?\d+|null)\)$/.exec(head!)?.[1];
      if (code === undefined) return r as never;
      testing.delete(a.job_id!);
      const answered = await guard(() => run.end(code === "null" ? null : Number(code), run.out, run.log, Date.now() - asked < 1000));
      // The first line stays: the step's page reads the end of a background command from it.
      return text(`${head}\n${said(answered)}`) as never;
    }),
    http_request: tool("http_request", TOOL_TEXT.http_request, { requests: z.array(HttpItem).min(1).max(50) }, async (a) =>
      guard(async () => {
        const { answers } = await m.call("http", { requests: a.requests, approved: state.approved.has(httpKey(a)), maxBody: Math.max(4_000, Math.floor(60_000 / a.requests.length)) }, { signal });
        const say = (x: (typeof answers)[number]) =>
          x.error && !x.status
            ? `${x.method} ${x.url}\n${x.error}`
            : [
                `${x.method} ${x.url}\n${x.status} (${x.ms} ms)`,
                Object.entries(x.headers).filter(([k]) => !/^(date|connection|keep-alive|content-length)$/i.test(k)).map(([k, v]) => `${k}: ${v}`).join("\n"),
                x.body ? `\n${x.body}${x.truncated ? "\n(cut)" : ""}` : x.bytes ? `\n(${x.bytes} bytes, not text)` : "",
              ].filter(Boolean).join("\n");
        return { ...text(answers.map(say).join("\n\n")), isError: answers.every((x) => !x.status) };
      }) as never,
    ),
    run_script: tool("run_script", TOOL_TEXT.run_script, ScriptShape, async (a) =>
      guard(async () => {
        if (a.file && a.code) return fail("Give file or code, not both.");
        const command = scriptCommand(a);
        if (ctx.follow && a.code && command && a.language === "sh" && waitsBySleeping(a.code)) return fail(NO_SLEEP);
        if (!command) return fail("Give the project's script in file, or the code in code.");
        if (a.code && ctx.path.sep === "\\") return fail("This machine runs Windows: write the code to a file with edit and give it in file.");
        // Shell code and scripts of the project may be what another tool does.
        const same = a.code && a.language !== "sh" ? undefined : covers(command, { suite: o.commands?.test?.trim(), own: mine, scopes, cwd: root }, root);
        const other = same && names.includes(same.tool) ? same : undefined;
        if (other) ctx.emit("log", `run_script com equivalente: ${other.tool}`);
        const no = other && refused(other);
        if (no) return no;
        const run = async () => answer(command, await project(command));
        const r = a.code && !other ? await noticingEdits("run_script", run) : await run();
        return other ? { ...r, content: [{ type: "text", text: `${nextTime(other.tool, other.call)}\n${said(r)}` }] } : r;
      }) as never,
    ),
    bash: tool(
      "bash",
      TOOL_TEXT.bash(strict),
      { command: z.string(), reason: z.string(), description: z.string().optional(), run_in_background: z.boolean().optional() },
      async (a) =>
        guard(async () => {
          if (killsItself(a.command)) return fail("Não executado: pkill -f also ends the command that calls it. To stop what you started, use process: list, then stop.");
          if (ctx.follow && waitsBySleeping(a.command)) return fail(NO_SLEEP);
          const same = equivalent(a.command, root, { suite: o.commands?.test?.trim(), own: mine, scopes, cwd: state.shellCwd });
          if (same && names.includes(same.tool)) {
            ctx.emit("log", `bash com equivalente: ${same.tool}`);
            const no = refused(same);
            if (no) return no;
          }
          const run = async () => answer(a.command, await shell(a.command, { background: a.run_in_background, max: BASH_OUTPUT }), a.run_in_background);
          const r = !a.run_in_background && mayEdit(a.command) ? await noticingEdits("bash", run) : await run();
          if (!same || !names.includes(same.tool)) return r;
          // Before the last line: how the command ended is read from it.
          return { ...r, content: [{ type: "text", text: said(r).startsWith("Rodando em") ? said(r) : `${nextTime(same.tool, same.call)}\n${said(r)}` }] };
        }) as never,
    ),
  };
  return Object.fromEntries(names.map((n) => [n, all[n]])) as unknown as Record<OwnTool, SdkMcpToolDefinition>;
}
