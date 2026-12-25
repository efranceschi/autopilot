/**
 * How this project installs, builds, checks and tests, as Claude read it in the
 * project itself: its instructions, README, manifests, task files and CI.
 * Auto Pilot knows no language or framework of its own: everything it runs for
 * a project comes from here, or from what a person set in the settings, which
 * always wins. The answer is kept, and asked again only when the files it came
 * from change or a task finds out that a command is another.
 */
import { createHash } from "node:crypto";
import { commandLines } from "@auto-pilot/protocol";
import { z } from "zod";
import { BALANCED_STRATEGY } from "../tuning.js";
import type { ClaudeRunOptions, runClaude } from "./claude.js";
import type { StepContext, StepUsage } from "./executor.js";
import { git, withLock } from "./git.js";

const Cmd = z.string().max(1000).default("");
const Globs = z.array(z.string().min(1).max(300)).max(40).default([]);
const TestKind = z.object({
  files: Globs.describe("Patterns, from the project's top folder, of the test files this command runs"),
  slow: z.boolean().default(false).describe("They need the app running, a browser, a database or other services"),
  folder: z.string().max(300).default("").describe("The folder the command runs in; empty for the top one"),
  command: Cmd.describe("Runs only the tests given in {files} (or {dirs}, their folders)"),
  by_name: Cmd.describe("The same, only the tests whose name matches {name}; {files} may come empty"),
  related: Cmd.describe("Runs the tests that cover the source files given in {files}, only when the tool itself can find them"),
});
export type TestKind = z.infer<typeof TestKind>;
export const ProjectMap = z.object({
  install: Cmd.describe("Makes a fresh copy of the repository ready, exactly as locked"),
  build: Cmd,
  lint: Cmd,
  types: Cmd.describe("Checks types, when that is a check of its own"),
  test: Cmd.describe("Runs the whole suite"),
  run: Cmd.describe("Starts the app for development"),
  tests: z.array(TestKind).max(12).default([]),
  code: Globs.describe("Patterns of the files that are source code, tests included"),
  dependencies: Globs.describe("Patterns of the files that say which dependencies the project uses, and their lock files"),
  sources: z.array(z.string().min(1).max(300)).max(40).default([]).describe("The files you took this from"),
});
export type ProjectMap = z.infer<typeof ProjectMap>;
export const NO_MAP: ProjectMap = ProjectMap.parse({});

export interface MapRecord {
  map: ProjectMap;
  /** The files it came from, as they were. Empty: ask again. */
  key: string;
  /** What tasks found out since: commands that worked where the map's did not. */
  notes: string[];
}
/** Where the project's map is kept (src/project-map-store.ts). */
export interface MapMemory {
  load(): Promise<MapRecord | null>;
  save(r: MapRecord): Promise<void>;
  /** Keeps a note and has the map asked again by the next step. */
  learn(note: string): Promise<void>;
}

type Commands = { setup?: string; build?: string; test?: string; run?: string };

/** What a person set wins over what was found. */
export function withFound(set: Commands, map: ProjectMap): Commands {
  const pick = (a: string | undefined, b: string) => a?.trim() || b.trim() || undefined;
  const all = { setup: pick(set.setup, map.install), build: pick(set.build, map.build), test: pick(set.test, map.test), run: pick(set.run, map.run) };
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v));
}

// ---- patterns and commands ----------------------------------------------------------

const cache = new Map<string, RegExp>();
/** A file pattern (*, **, ?, {a,b}) as a regular expression over a path from the top folder. */
export function globRe(glob: string): RegExp {
  const known = cache.get(glob);
  if (known) return known;
  let re = "";
  let depth = 0;
  const g = glob.replace(/^\.?\//, "");
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === "*" && g[i + 1] === "*") {
      i++;
      if (g[i + 1] === "/") (i++, (re += "(?:.*/)?"));
      else re += ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "{" && g.indexOf("}", i) > 0) (depth++, (re += "(?:"));
    else if (c === "}" && depth) (depth--, (re += ")"));
    else if (c === "," && depth) re += "|";
    else re += c.replace(/[\\^$.|+()[\]{}]/g, "\\$&");
  }
  // A pattern left open means nothing.
  const made = depth ? /(?!)/ : new RegExp(`^${re}$`);
  if (cache.size > 2000) cache.clear();
  cache.set(glob, made);
  return made;
}
export const matches = (globs: readonly string[], file: string) => globs.some((g) => globRe(g).test(file) || (!g.includes("/") && globRe(g).test(file.split("/").pop()!)));

const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
const folderOf = (k: TestKind) => k.folder.trim().replace(/^\.?\/+|\/+$/g, "").replace(/^\.$/, "");

/** A command of the map with its blanks filled; null when the files are not under its folder. */
export function fill(k: TestKind, template: string, files: readonly string[], name = ""): string | null {
  if (!template.trim()) return null;
  const folder = folderOf(k);
  const here = files.map((f) => (!folder ? f : f === folder ? "." : f.startsWith(`${folder}/`) ? f.slice(folder.length + 1) : null));
  if (here.some((f) => f === null || f.startsWith("-") || f.startsWith(".."))) return null;
  const list = here as string[];
  const dirs = [...new Set(list.map((f) => f.split("::")[0]!).map((f) => (f.includes("/") ? `./${f.slice(0, f.lastIndexOf("/"))}` : ".")))];
  const blanks: Record<string, string> = { files: list.map(quote).join(" "), dirs: dirs.map(quote).join(" "), name: quote(name) };
  // The blanks may come quoted: their values already are.
  const command = template.replace(/(["']?)\{(files|dirs|name)\}\1/g, (_m, _q, b: string) => blanks[b]!).trim();
  return folder ? `cd ${quote(folder)} && ${command}` : command;
}

export const kindOf = (map: ProjectMap, file: string) => map.tests.find((k) => matches(k.files, file.split("::")[0]!));

/**
 * The command for some test files or folders (`all`: the project's files, to
 * see what is in a folder), or for a name; null when the map does not say it for
 * every one of them.
 */
export function testCommand(map: ProjectMap, paths: readonly string[], name: string | undefined, all: readonly string[]): string | null {
  const groups = new Map<TestKind, string[]>();
  const add = (k: TestKind, f: string) => groups.set(k, [...(groups.get(k) ?? []), f]);
  for (const p of paths) {
    const kind = kindOf(map, p);
    if (kind) {
      add(kind, p);
      continue;
    }
    const inside = all.filter((f) => p === "." || f.startsWith(`${p}/`));
    const kinds = new Map<TestKind, string[]>();
    for (const f of inside) {
      const k = kindOf(map, f);
      if (k) kinds.set(k, [...(kinds.get(k) ?? []), f]);
    }
    if (!kinds.size) return null;
    for (const [k, files] of kinds) for (const f of files) add(k, f);
  }
  if (!paths.length) for (const k of map.tests) if (!k.slow && k.by_name.trim()) groups.set(k, []);
  const commands = [...groups].map(([k, files]) => fill(k, name ? k.by_name : k.command, [...new Set(files)], name));
  return commands.length && commands.every((c): c is string => !!c) ? commands.map((c) => (commands.length > 1 && c.startsWith("cd ") ? `(${c})` : c)).join(" && ") : null;
}

/** What the map's test commands start with, to know them inside a shell command. */
export const testStarts = (map: ProjectMap | undefined | null) =>
  [...new Set((map?.tests ?? []).flatMap((k) => [k.command, k.by_name, k.related]).map((c) => (c ?? "").split(/\s*["']?\{(?:files|dirs|name)\}/)[0]!.trim()).filter((c) => /\s|\//.test(c)))];

// ---- asking for it ------------------------------------------------------------------

/** Documents alone are no project to build yet. */
const isDocument = (f: string) => /^docs\//.test(f) || /\.(md|txt)$/i.test(f) || /^(\.git[^/]*|LICENSE.*)$/.test(f);

async function listed(ctx: StepContext, dir: string) {
  const out = await git(ctx, dir, "ls-files", "--cached", "--others", "--exclude-standard");
  return out.split("\n").filter(Boolean);
}

/** Changes when a file the map came from does, or when something appears at the top of the project. */
async function keyOf(ctx: StepContext, dir: string, files: readonly string[], sources: readonly string[]) {
  const hash = createHash("sha256");
  hash.update([...new Set(files.filter((f) => !isDocument(f)).map((f) => f.split("/")[0]!))].sort().join("\n"));
  for (const s of [...new Set(sources)].sort()) {
    if (s.startsWith("/") || s.split("/").includes("..")) continue;
    const r = await ctx.machine.call("read_file", { path: ctx.path.join(dir, s), maxBytes: 5_000_000 }, { signal: ctx.signal }).catch(() => null);
    if (ctx.signal.aborted) throw new Error("aborted");
    hash.update(`\n--- ${s}\n${r?.content ?? ""}`);
  }
  return hash.digest("hex");
}

/** The key a map has while the files in `dir` are as they are now, for a map that did not come from asking. */
export const mapKey = async (ctx: StepContext, dir: string, map: ProjectMap) => keyOf(ctx, dir, await listed(ctx, dir), map.sources);

export function mapPrompt(set: Commands, before: MapRecord | null) {
  const lines = commandLines({ build: set.build, test: set.test });
  return [
    "Find out how this project is installed, built, checked, tested and started. Auto Pilot will run your commands by itself, from the project's top folder, in fresh copies of the repository.",
    "Read what the project says about itself: its instructions (CLAUDE.md, AGENTS.md), README and contributing guide, manifests, task files, scripts, the configuration of its tools and its CI. Prefer the commands the project defines over the ones you would guess. You cannot run anything: only read.",
    [
      "Rules:",
      "- Leave empty what the project does not have or you are not sure of. A wrong command costs more than a missing one.",
      "- Each command is one line and ends by itself (except run). It must not ask anything, watch files, publish, deploy or change files that git keeps.",
      "- install only writes inside the project's folder. If the only way is to install for the whole machine, leave it empty.",
      "- tests: one item for each way of running tests. When some tests run by another command or need another configuration (another tool, a build first, the app running), they are another item, and files tells them apart. The first item that matches a file is the one used, so put the narrower patterns first.",
      "- Write {files}, {dirs} and {name} without quotes: Auto Pilot fills and quotes them. Paths come relative to folder.",
      "- Give related only when the test tool has an option for it. Without it, Auto Pilot looks for the tests that name the changed files.",
      "- sources: every file whose change could make this answer wrong.",
    ].join("\n"),
    lines.length ? `The person set these commands, and they win over yours. Keep what they prepare (variables, folders) in the commands of tests that need it:\n${lines.join("\n")}` : "",
    before?.map.sources.length ? `The answer from before some of these files changed. Check it and correct what changed:\n\`\`\`json\n${JSON.stringify(before.map)}\n\`\`\`` : "",
    before?.notes.length ? `Found out while working since then:\n${before.notes.map((n) => `- ${n}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Only relative paths inside the project; commands of a single line. */
function clean(map: ProjectMap): ProjectMap {
  const one = (c: string) => (/[\n\r]/.test(c.trim()) ? "" : c.trim());
  return {
    ...map,
    install: one(map.install), build: one(map.build), lint: one(map.lint), types: one(map.types), test: one(map.test), run: one(map.run),
    tests: map.tests
      .map((k) => ({ ...k, command: one(k.command), by_name: one(k.by_name), related: one(k.related) }))
      .filter((k) => k.files.length && k.command && !/^\/|(^|\/)\.\.(\/|$)|^~/.test(k.folder.trim())),
    sources: [...new Set(map.sources.map((s) => s.replace(/^\.\//, "")))],
  };
}

const LANE = "comandos";

/**
 * The project's map for the copy in `dir`: the one kept, while the files it came
 * from are the same; else Claude reads the project once, and the other steps
 * waiting for it use the same answer. Never stops the step: without it, Claude
 * finds the commands along the way.
 */
export async function projectMap(ctx: StepContext, claude: typeof runClaude, dir: string, set: Commands): Promise<{ map: ProjectMap; commands: Commands; usage?: StepUsage }> {
  const memory = ctx.projectMap;
  const none = { map: NO_MAP, commands: set };
  if (!memory) return none;
  return withLock(ctx, `map ${ctx.cwd}`, async () => {
    let before: MapRecord | null = null;
    try {
      const files = await listed(ctx, dir);
      if (files.every(isDocument)) return none;
      before = await memory.load();
      if (before?.key && before.key === (await keyOf(ctx, dir, files, before.map.sources))) return { map: before.map, commands: withFound(set, before.map) };
      ctx.emit("tool_use", `agent#${LANE}: Analisa como o projeto é construído e testado`);
      const tagged = new Set(["tool_use", "tool_result", "assistant_text"]);
      const own: StepContext = {
        ...ctx,
        step: { ...ctx.step, limits: { ...ctx.step.limits, maxTurns: Math.min(30, ctx.step.limits.maxTurns ?? 30) } },
        claudeEffort: () => "low",
        progress: undefined,
        conventions: undefined,
        emit: (kind, text) => ctx.emit(kind, tagged.has(kind) ? `#${LANE} ${text}` : text),
      };
      const opts: ClaudeRunOptions = { tools: ["Read", "Glob", "Grep"], autoAnswer: true, neverAsk: true, cwd: dir, model: (ctx.modelStrategy ?? BALANCED_STRATEGY).models.review };
      const r = await claude(own, mapPrompt(set, before), ProjectMap, opts);
      const map = clean(ProjectMap.parse(r.output));
      await memory.save({ map, key: await keyOf(ctx, dir, files, map.sources), notes: (before?.notes ?? []).slice(-5) });
      ctx.emit("tool_result", `agent#${LANE} ok`);
      return { map, commands: withFound(set, map), usage: r.usage };
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      ctx.emit("tool_result", `agent#${LANE} falhou: ${(e as Error).message.slice(0, 300)}`);
      const map = before?.map ?? NO_MAP;
      return { map, commands: withFound(set, map) };
    }
  });
}
