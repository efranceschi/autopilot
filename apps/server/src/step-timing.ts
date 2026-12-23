/**
 * Where a step's time went, read from its log: running tests, other tools, the
 * AI thinking and writing, and waiting for a person or a provider. Counted once
 * when the step ends (its log is shortened later) and kept in steps.timing;
 * steps from before are counted the first time someone opens the report.
 */
import { parseShell, programs } from "@auto-pilot/protocol";
import type { Client } from "./db/db.js";
import { OAUTH_EXPIRED } from "./databricks-oauth.js";
import { OWN_TITLES, runsSuite, SUITE_TITLE } from "./runner/suite-command.js";
import { waitsBySleeping } from "./runner/waits.js";

/** Changes when the way of counting does: older counts are made again. */
export const TIMING_VERSION = 4;

export interface StepTiming {
  v: number;
  /** In line before it started. */
  queueMs: number;
  /** From its start to its end; the four parts below add up to it. */
  totalMs: number;
  testsMs: number;
  toolsMs: number;
  aiMs: number;
  waitMs: number;
  tools: Record<string, { n: number; ms: number; errors: number }>;
  /** What the shell commands were for. */
  commands: Partial<Record<CommandKind, { n: number; ms: number }>>;
  /** Failed tool calls by cause; a test that fails is a result, not an error. */
  errors: Partial<Record<ErrorCause, number>>;
  /** Commands cut by a time limit, and the time they took. */
  cut: { n: number; ms: number };
}

export type CommandKind = "tests" | "checks" | "deps" | "git" | "files" | "script" | "wait" | "other";
export type ErrorCause = "cut" | "refused" | "output" | "edit" | "missing" | "command" | "other";

type LogLine = { kind: string; text: string; at: Date };
type Wait = { from: Date; to: Date | null };

const TESTS = /\b(pytest|vitest|jest|mocha|playwright test|tox|nox|rspec|phpunit|go test|cargo test|dotnet test|(npm|pnpm|yarn|bun)( run)? test\S*|(gradle|gradlew|mvn)\b.* test|make (test|check)\S*)\b/;
const CHECKS = /\b(ruff|mypy|pyright|flake8|pylint|black|isort|eslint|prettier|biome|tsc|gofmt|go (vet|build)|cargo (build|check|clippy|fmt)|vite build|webpack|docker( compose)? build|(npm|pnpm|yarn|bun) run (build|lint|typecheck|check|format)\S*|make\b|python3? -m (compileall|py_compile))\b/;
const DEPS = /\b((npm|pnpm|yarn|bun) (install|i|ci|add|remove)|pip3? install|uv (sync|add|lock|pip install)|poetry (install|add)|bundle install|go mod|cargo (add|fetch)|composer install|apt(-get)? install|brew install)\b/;
const FILES = new Set("cat head tail sed awk grep egrep rg ls find tree wc cd pwd stat file diff sort uniq cut tr echo printf explore cp mv rm mkdir touch chmod test [ xargs jq which du".split(" "));

/** They only look, move files or set variables: a runner's name in their arguments does not run it. */
const NO_RUN = new Set([...FILES, "git", "export", "unset", "set"].filter((n) => n !== "xargs"));

/** What a shell command is for, by the first of these it does. `suite`: the project's own test command. */
export function commandKind(cmd: string, suite?: string): CommandKind {
  // What a heredoc writes or a quoted text says is not what runs.
  const text = cmd.replace(/<<-?\s*['"]?(\w+)['"]?[\s\S]*?\n\1(?=\n|$)/g, " ");
  const line = parseShell(text)?.flat().filter((w) => !NO_RUN.has(w[0]!.split("/").pop()!)).map((w) => w.map((x) => (/\s/.test(x) ? '""' : x)).join(" ")).join("\n") ?? text.replace(/'[^']*'|"[^"]*"/g, '""');
  if (runsSuite(text, suite)) return "tests";
  if (DEPS.test(line)) return "deps";
  if (TESTS.test(line)) return "tests";
  if (CHECKS.test(line)) return "checks";
  if (waitsBySleeping(cmd)) return "wait";
  const names = programs(text) ?? line.split(/[\n;&|]+/).map((s) => s.trim().split(/\s+/)[0]!.split("/").pop()!);
  if (names.some((n) => /^(python3?|node|ruby|perl|php|deno|bash|sh)$/.test(n))) return "script";
  if (names.includes("git") && names.every((n) => n === "git" || FILES.has(n))) return "git";
  if (names.length && names.every((n) => FILES.has(n))) return "files";
  return "other";
}

/** ls, stat, which and test end with 1 or 2 when something is not there: an answer, not a failure. */
export const lookedInVain = (command: string, code: number | null) => (code === 1 || code === 2) && /^(ls|stat|which|test|\[)$/.test(programs(command)?.at(-1) ?? "");

/** Why a tool call failed; null when what it says is a result (a failing test, a search with no match). */
export function errorCause(tool: string, kind: CommandKind | null, command: string, text: string): ErrorCause | null {
  if (/tempo esgotado|interrompido após|no answer from the machine/i.test(text)) return "cut";
  // Sent to the tool that does it: nothing went wrong.
  if (/Não executado:/.test(text)) return null;
  if (/Recusado pela política|Denied by the project owner|Not run: /i.test(text)) return "refused";
  if (tool === "StructuredOutput") return "output";
  if (tool === "bash" || tool === "run_script") {
    if (kind === "tests") return null;
    if (/\(saída 1\)/.test(text) && /^([ef]?grep|rg|diff|test|\[)$/.test(programs(command)?.at(-1) ?? "")) return null;
    if (lookedInVain(command, Number(/\(saída (\d+)\)/.exec(text)?.[1]))) return null;
    return "command";
  }
  if (tool === "edit" || tool === "write") return "edit";
  if (tool === "start_service") return "command";
  if (/no such file|not exist|not found|não existe|is a directory/i.test(text)) return "missing";
  return "other";
}

/** Length of the union of intervals, and of the part of it outside `minus`. */
function covered(list: [number, number][]) {
  const out: [number, number][] = [];
  for (const [a, b] of list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}
const lengthOf = (list: [number, number][]) => covered(list).reduce((n, [a, b]) => n + b - a, 0);

/** The log says the step waits for a provider from this line to the next one. */
const holds = (l: LogLine) => l.kind === "status" && (/^Limite do plano Claude atingido/.test(l.text) || l.text === OAUTH_EXPIRED || /^Pausado: o provedor/.test(l.text));

export function timingOf(step: { createdAt: Date; finishedAt: Date }, log: LogLine[], asks: Wait[], suite?: string): StepTiming {
  const start = (log[0]?.at ?? step.finishedAt).getTime();
  const end = Math.max(step.finishedAt.getTime(), start);
  const t: StepTiming = {
    v: TIMING_VERSION,
    queueMs: Math.max(0, start - step.createdAt.getTime()),
    totalMs: end - start,
    testsMs: 0,
    toolsMs: 0,
    aiMs: 0,
    waitMs: 0,
    tools: {},
    commands: {},
    errors: {},
    cut: { n: 0, ms: 0 },
  };
  const clip = (a: number, b: number): [number, number] => [Math.max(a, start), Math.min(b, end)];
  const wait = asks.map((a) => clip(a.from.getTime(), a.to?.getTime() ?? end));
  const tests: [number, number][] = [];
  const tools: [number, number][] = [];
  /** Background commands that run tests. */
  const testing = new Set<string>();
  /** Calls without an answer yet, per agent (a subagent's lines are tagged "#id "): answers come in order. */
  const open = new Map<string, { tool: string; title?: string; arg: string; at: number }[]>();
  const close = (c: { tool: string; title?: string; arg: string; at: number }, at: number, text: string) => {
    const span = clip(c.at, at);
    // Time a person took to allow it is waiting, not the tool's.
    const ms = Math.max(0, lengthOf([span]) - lengthOf(wait.map(([a, b]) => [Math.max(a, span[0]), Math.min(b, span[1])])));
    // What Auto Pilot itself runs as the suite is the suite, whatever the command.
    const kind = c.tool !== "bash" ? null : c.title === SUITE_TITLE ? "tests" : commandKind(c.arg, suite);
    const x = (t.tools[c.tool === "bash" && OWN_TITLES.has(c.title ?? "") ? "autopilot" : c.tool] ??= { n: 0, ms: 0, errors: 0 });
    x.n++;
    x.ms += ms;
    if (kind) {
      const k = (t.commands[kind] ??= { n: 0, ms: 0 });
      k.n++;
      k.ms += ms;
    }
    // Tests that went on in the background are still tests while Claude waits for them.
    const on = /comando continua como (\w+)/.exec(text)?.[1];
    const test = kind === "tests" || c.tool === "run_tests" || (c.tool === "process" && /^wait /.test(c.arg) && testing.has(c.arg.slice(5)));
    if (test && on) testing.add(on);
    (test ? tests : tools).push(span);
    if (!/^falhou/.test(text)) return;
    const cause = errorCause(c.tool, kind, c.arg, text);
    if (!cause) return;
    x.errors++;
    t.errors[cause] = (t.errors[cause] ?? 0) + 1;
    if (cause === "cut") {
      t.cut.n++;
      t.cut.ms += ms;
    }
  };
  log.forEach((l, i) => {
    const at = l.at.getTime();
    if (holds(l)) wait.push(clip(at, log[i + 1]?.at.getTime() ?? end));
    if (l.kind !== "tool_use" && l.kind !== "tool_result") return;
    const m = /^#([A-Za-z0-9]{1,8}) /.exec(l.text);
    const lane = m?.[1] ?? "";
    const text = m ? l.text.slice(m[0].length) : l.text;
    // A subagent as a whole: what it does is counted by its own calls.
    if (/^agent#/.test(text)) return;
    let q = open.get(lane);
    if (!q) open.set(lane, (q = []));
    if (l.kind === "tool_use") {
      const u = /^([^\s:[]+)(?:\[([^\]]*)\])?(?:: ([\s\S]*))?$/.exec(text);
      q.push({ tool: u?.[1] ?? text.slice(0, 40), title: u?.[2], arg: u?.[3] ?? "", at });
    } else {
      const c = q.shift();
      if (c) close(c, at, text);
    }
  });
  // Cut with the step.
  for (const q of open.values()) for (const c of q) close(c, end, "");
  t.waitMs = lengthOf(wait);
  t.testsMs = lengthOf([...wait, ...tests]) - t.waitMs;
  t.toolsMs = lengthOf([...wait, ...tests, ...tools]) - t.waitMs - t.testsMs;
  t.aiMs = t.totalMs - t.waitMs - t.testsMs - t.toolsMs;
  return t;
}

/** Counts a finished step's time from its stored log and keeps it. Inside the step's project. */
export async function storeTiming(c: Pick<Client, "query">, stepId: string) {
  const s = (await c.query("SELECT s.created_at, s.finished_at, p.settings->'commands'->>'test' AS suite FROM steps s JOIN projects p ON p.id = s.project_id WHERE s.id = $1", [stepId])).rows[0];
  if (!s?.finished_at) return null;
  const log = (await c.query("SELECT kind, text, at FROM step_events WHERE step_id = $1 AND kind NOT IN ('stdout', 'stderr', 'change') ORDER BY seq", [stepId])).rows as LogLine[];
  // The question about a long step does not stop it: the work goes on meanwhile.
  const asks = (
    await c.query(`SELECT created_at AS "from", answered_at AS "to" FROM step_asks WHERE step_id = $1 AND coalesce(payload->'questions'->0->>'header', '') <> 'Passo longo'`, [stepId])
  ).rows as Wait[];
  const t = timingOf({ createdAt: s.created_at, finishedAt: s.finished_at }, log, asks, s.suite ?? undefined);
  await c.query("UPDATE steps SET timing = $2 WHERE id = $1", [stepId, JSON.stringify(t)]);
  return t;
}
