/**
 * Runs one case once: the project in a folder of its own, the real step
 * executors and the real agent, and at the end the checks. What a step gets from
 * the database on the server (conventions, the project's map, kept suite runs)
 * lives in memory here, and nothing is left behind.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import type { Question, WriteArtifactOutput } from "@auto-pilot/protocol";
import { isSubject, SUBJECTS, conventionsPrompt, hasNotes, standardDoc, type ConventionMemory, type Conventions } from "../src/conventions.js";
import { EN, PT } from "../src/convention-standards.js";
import { STEP_LIMITS } from "../src/lifecycle/flow.js";
import { analystPrompt, AnalystOutput, answered as settledBy, judge, requirementsMarkdown, type AnalystInput } from "../src/requirements.js";
import { runClaude } from "../src/runner/claude.js";
import { lifecycleExecutor } from "../src/runner/lifecycle-executors.js";
import { constructionExecutors } from "../src/runner/construction-executors.js";
import { addUsage, pathFor, type StepContext, type StepUsage } from "../src/runner/executor.js";
import { addWorktree, removeWorktree, trustFolder } from "../src/runner/git.js";
import { mapKey, ProjectMap, type MapMemory, type MapRecord } from "../src/runner/project-map.js";
import type { SuiteMemory } from "../src/runner/suite.js";
import { effortForStep, modelForStep, strategyFrom, type Preset } from "../src/tuning.js";
import type { Machine } from "../src/runner/machine.js";
import { localMachine } from "../test/agent.js";
import { DocumentInput, fillInput, pick, type DocumentOutput, RequestInput, type BenchCase, type Check, type RequestOutput } from "./cases.js";

/** What changes from one side of a comparison to the other. */
export interface Variant {
  name: string;
  conventions: boolean;
  /** Auto Pilot's own tools with Bash restricted. */
  tools: boolean;
  /** The code index. */
  explore: boolean;
  /** The analyst asks for what a request lacks before it is built. */
  requirements: boolean;
  /** Commands see only the case's project (isolation.ts). */
  isolate: boolean;
  /** A task asks the person what the documents do not say, instead of taking its own suggestion. */
  ask: boolean;
  strategy: Preset;
}
export const DEFAULT_VARIANT: Variant = { name: "padrao", conventions: true, tools: true, explore: true, requirements: true, isolate: false, ask: true, strategy: "standard" };

export interface RunResult {
  case: string;
  caseHash: string;
  variant: string;
  /** From 1. */
  n: number;
  /** invalid: the model never answered (no credential, a refusing provider), so it says nothing about the harness. */
  state: "passed" | "failed" | "invalid";
  checks: { name: string; ok: boolean; detail?: string }[];
  error?: string;
  costUsd: number;
  tokens: number;
  turns: number;
  /** Time working: waits for the plan's limit are left out. */
  seconds: number;
  /** Calls per tool. */
  tools: Record<string, number>;
  /** Conventions the run opened and noted. */
  conventionsRead: string[];
  notes: string[];
  /** Questions and permissions a person would have had to answer. */
  asked: number;
  models: string[];
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** The case's project in `ws`, as a person would have it: on the base branch, with the release branch beside it. */
export function buildRepo(c: BenchCase, ws: string) {
  const own = () => {
    git(ws, "config", "user.name", "Bancada");
    git(ws, "config", "user.email", "bancada@localhost");
    git(ws, "config", "commit.gpgsign", "false");
  };
  const bundle = join(c.dir, "repo.bundle");
  if (existsSync(bundle)) {
    git(ws, "init", "-q", "-b", "autopilot-bench");
    own();
    git(ws, "fetch", "-q", bundle, `refs/heads/${c.base}:refs/heads/${c.base}`, `refs/heads/${c.release}:refs/heads/${c.release}`);
    git(ws, "checkout", "-q", c.base);
    return;
  }
  git(ws, "init", "-q", "-b", c.base);
  own();
  cpSync(join(c.dir, "repo"), ws, { recursive: true });
  git(ws, "add", "-A");
  git(ws, "commit", "-q", "-m", "Projeto");
  git(ws, "checkout", "-q", "-b", c.release);
  if (existsSync(join(c.dir, "release"))) {
    cpSync(join(c.dir, "release"), ws, { recursive: true });
    git(ws, "add", "-A");
    git(ws, "commit", "-q", "-m", "Trabalho da release até aqui");
  }
  git(ws, "checkout", "-q", c.base);
}

/** The case's conventions as a step sees them; notes are only recorded. */
function memoryOf(c: BenchCase, stepType: string, language: string, result: RunResult): ConventionMemory {
  const titles = language.startsWith("pt") ? PT : EN;
  const k: Conventions = {
    enabled: true,
    language,
    docs: SUBJECTS.map((subject) => {
      const content = c.conventions[subject] ?? standardDoc(subject, language);
      return { subject, title: titles[subject].title, about: titles[subject].about, version: c.conventions[subject] ? 1 : 0, content, empty: !hasNotes(content), updatedAt: null, by: null };
    }),
  };
  const notes = stepType === "implement_task";
  return {
    prompt: async () => conventionsPrompt(k, notes),
    read: async (subjects) => {
      result.conventionsRead.push(...subjects.filter((s) => isSubject(s) && !result.conventionsRead.includes(s)));
      return k.docs.filter((d) => subjects.includes(d.subject)).map((d) => d.content.trim()).join("\n\n---\n\n");
    },
    ...(notes ? { note: async (n) => (result.notes.push(`${n.subject}: ${n.title}`), { kept: true, answer: "Noted." }) } : {}),
  };
}

function suitesInMemory(): SuiteMemory {
  const kept = new Map<string, any>();
  return {
    find: async (tree, command) => kept.get(`${tree} ${command}`) ?? null,
    save: async (tree, run) => void kept.set(`${tree} ${run.command}`, { ...run, at: new Date() }),
  };
}

async function runCheck(check: Check, c: BenchCase, ctx: StepContext, dir: string, outputs: readonly unknown[]): Promise<RunResult["checks"][number]> {
  const { name } = check;
  if ("command" in check) {
    const r = await ctx.machine.call("exec", { command: check.command, cwd: dir, env: { ...trustFolder(dir), CI: "1" }, timeoutMs: 600_000 }, { signal: ctx.signal });
    return r.code === 0 ? { name, ok: true } : { name, ok: false, detail: `saída ${r.code}\n${`${r.stdout}\n${r.stderr}`.trim().slice(-3000)}` };
  }
  const v = pick(outputs[check.step], check.path);
  if (v === undefined) return { name, ok: false, detail: `o passo ${check.step} não respondeu "${check.path}"` };
  const size = Array.isArray(v) ? v.length : 1;
  if (check.max !== undefined && size > check.max) return { name, ok: false, detail: `${size}, mais que ${check.max}: ${JSON.stringify(v).slice(0, 1000)}` };
  if (check.min && size < check.min) return { name, ok: false, detail: `${size} de ${check.min}` };
  const text = typeof v === "string" ? v : JSON.stringify(v);
  const missing = check.says.filter((p) => !new RegExp(p, "iu").test(text));
  return missing.length ? { name, ok: false, detail: `não diz ${missing.join(", ")}: ${text.slice(0, 1000)}` } : { name, ok: true };
}

/** The person of the case, answering a question: what they want about it, or the suggested option. Only the question counts: they do not volunteer what an option happens to mention. */
export function personSays(c: Pick<BenchCase, "person">, q: Question) {
  const text = `${q.header}\n${q.question}`;
  return c.person.filter((p) => new RegExp(p.about, "iu").test(text)).map((p) => p.answer).join("\n") || q.options[0]!.label;
}

/** The analyst as it runs before a project's brief goes on (lifecycle-executors.ts), over one request. */
async function requirementsStep(claude: typeof runClaude, ctx: StepContext, given: unknown, on: boolean) {
  const { request, project, language, short } = RequestInput.parse(given);
  if (!on) return { output: { asks: [], questions: [], request } satisfies RequestOutput, usage: undefined };
  const i: AnalystInput = { language, said: [request], project, short };
  const r = await claude(ctx, analystPrompt(i), AnalystOutput, { tools: ["Read", "Glob", "Grep"], autoAnswer: true });
  const { settled, missing } = judge(i, r.output as AnalystOutput);
  const { answers } = missing.length ? await ctx.askQuestions(missing) : { answers: {} as Record<string, string> };
  const said = requirementsMarkdown([...settled, ...settledBy(missing, answers, language)!], language);
  ctx.emit("log", `perguntas: ${JSON.stringify(missing.map((q) => ({ area: q.area, question: q.question, options: q.options.map((x) => x.label), answer: answers[q.question] })))}`);
  return { output: { asks: missing.map((q) => q.area), questions: missing.map((q) => q.question), request: [request, said].filter(Boolean).join("\n\n") } satisfies RequestOutput, usage: r.usage };
}

/** The check of a document right after it was written (lifecycle-executors.ts): only the writing itself is given. */
async function assumptionsStep(claude: typeof runClaude, ctx: StepContext, given: unknown, on: boolean) {
  const { language, said, brief, document } = DocumentInput.parse(given);
  const questions: string[] = [];
  let written = false;
  const author = (async (...a: Parameters<typeof runClaude>) => {
    if (written) return claude(...a);
    written = true;
    return { output: { title: "Requisitos", content_markdown: document, summary: "" }, usage: { costUsd: 0, durationMs: 0, turns: 0, tokens: 0 } };
  }) as typeof runClaude;
  const r = await lifecycleExecutor("write_artifact", author)({
    ...ctx,
    step: { ...ctx.step, input: { kind: "prd", language, sources: [{ kind: "brief", version: 1, content: brief }], ...(on ? { check: { said } } : {}) } },
    askQuestions: async (qs) => {
      const a = await ctx.askQuestions(qs);
      questions.push(...qs.map((q) => `${q.question}\n${q.options.map((x) => `- ${x.label}`).join("\n")}`));
      ctx.emit("log", `perguntas: ${JSON.stringify(qs.map((q) => ({ question: q.question, options: q.options.map((x) => x.label), answer: a.answers[q.question] })))}`);
      return a;
    },
  });
  const o = r.output as WriteArtifactOutput;
  return { output: { questions, decided: o.assumptions?.decided.map((d) => d.text) ?? [], document: o.content_markdown } satisfies DocumentOutput, usage: r.usage };
}

export interface RunOptions {
  claude?: typeof runClaude;
  /** Every event of the steps, as the step's page shows them. */
  log?: (line: string) => void;
  signal?: AbortSignal;
}

export async function runCase(c: BenchCase, v: Variant, n: number, o: RunOptions = {}): Promise<RunResult> {
  const result: RunResult = { case: c.id, caseHash: c.hash, variant: v.name, n, state: "failed", checks: [], costUsd: 0, tokens: 0, turns: 0, seconds: 0, tools: {}, conventionsRead: [], notes: [], asked: 0, models: [] };
  const top = realpathSync(mkdtempSync(join(tmpdir(), "ap-bench-")));
  const ws = join(top, "projeto");
  mkdirSync(ws);
  const machine = localMachine([top]);
  const abort = new AbortController();
  const stop = () => abort.abort();
  o.signal?.addEventListener("abort", stop, { once: true });
  if (o.signal?.aborted) stop();
  /** Works against the clock, except while it waits for the plan's limit. */
  let left = c.timeoutMin * 60_000;
  let since = Date.now();
  let worked = 0;
  let timedOut = false;
  const start = () => ((since = Date.now()), setTimeout(() => ((timedOut = true), stop()), left));
  const pause = () => {
    clearTimeout(clock);
    left -= Date.now() - since;
    worked += Date.now() - since;
  };
  let clock = start();
  let usage: StepUsage | undefined;
  const outputs: unknown[] = [];
  const strategy = strategyFrom(undefined, v.strategy);
  const own: Machine = v.isolate ? { id: machine.id, call: (op, args, opts) => machine.call(op, args, { ...opts, isolate: { root: ws } }) } : machine;
  const at = { machine: own, path: process.platform === "win32" ? pathFor("win32") : posix, cwd: ws, signal: abort.signal };
  let map: MapRecord | null = null;
  const maps: MapMemory = {
    load: async () => map,
    save: async (r) => void (map = r),
    learn: async (note) => void (map &&= { ...map, key: "", notes: [...map.notes, note] }),
  };
  const suites = suitesInMemory();
  const context = (caseStep: BenchCase["steps"][number]["type"], input: Record<string, unknown>, attempt = 1): StepContext => {
    // The analyst works as part of the interview: the same model and limits.
    const type = caseStep === "requirements" ? ("interview" as const) : caseStep === "assumptions" ? ("write_artifact" as const) : caseStep;
    const step = { stepId: `bench-${n}`, attempt, projectId: "bancada", type, input, limits: STEP_LIMITS[type]! };
    return {
      ...at,
      step,
      follow: true,
      isolated: v.isolate,
      codeSearch: v.explore,
      ownTools: v.tools ? "strict" : undefined,
      suites,
      projectMap: maps,
      conventions: v.conventions ? memoryOf(c, type, String(input.language ?? "pt-BR"), result) : undefined,
      emit: (kind, text) => {
        o.log?.(`${kind}\t${text}`);
        if (kind === "assistant_text") lastSaid = text.split("\n")[0]!.slice(0, 200);
        const tool = kind === "tool_use" ? /^(?:#\S+ )?([\w-]+)/.exec(text)?.[1] : undefined;
        if (tool) result.tools[tool] = (result.tools[tool] ?? 0) + 1;
      },
      // The case's person answers; nobody is here to give a permission.
      askQuestions: async (questions) => {
        result.asked += questions.length;
        return { answers: Object.fromEntries(questions.map((q) => [q.question, personSays(c, q)])) };
      },
      askPermission: async (tool, detail) => {
        result.asked++;
        o.log?.(`log\tpermissão recusada: ${tool} ${detail}`);
        return false;
      },
      idle: async (ms) => {
        pause();
        try {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, ms);
            abort.signal.addEventListener("abort", () => (clearTimeout(t), reject(new Error("interrompido"))), { once: true });
          });
        } finally {
          clock = start();
        }
      },
      claudeModel: () => modelForStep({ type, attempt, input }, strategy),
      modelStrategy: strategy,
      claudeEffort: () => effortForStep(strategy, { type, attempt, input }),
    };
  };
  let answered = false;
  let lastSaid = "";
  try {
    buildRepo(c, ws);
    if (c.map) {
      const known = ProjectMap.parse(c.map);
      git(ws, "checkout", "-q", c.release);
      map = { map: known, key: await mapKey(context(c.steps[0]!.type, {}), ws, known), notes: [] };
      git(ws, "checkout", "-q", c.base);
    }
    const executors = constructionExecutors(o.claude);
    for (const s of c.steps) {
      const input = fillInput(s.input, outputs) as Record<string, unknown>;
      o.log?.(`status\t== ${s.type}`);
      const r = s.type === "requirements"
        ? await requirementsStep(o.claude ?? runClaude, context(s.type, input), input, v.requirements)
        : s.type === "assumptions"
        ? await assumptionsStep(o.claude ?? runClaude, context(s.type, input), input, v.requirements)
        : await executors[s.type](context(s.type, { ...input, autoAnswer: !v.ask, baseBranch: c.base, releaseBranch: c.release, preset: v.strategy }));
      if ((s.type !== "requirements" && s.type !== "assumptions") || v.requirements) answered = true;
      outputs.push(r.output);
      o.log?.(`log\tresposta: ${JSON.stringify({ ...(r.output as object), diff: undefined })}`);
      usage = addUsage(usage, r.usage);
    }
  } catch (e) {
    result.error = timedOut ? `passou de ${c.timeoutMin} min` : (e as Error).message;
    const spent = (e as { usage?: StepUsage }).usage;
    usage = addUsage(usage, spent);
    // Claude Code without a login "answers" that it has none, in one turn and no tokens.
    answered ||= timedOut || !!spent?.tokens;
    if (!answered && lastSaid) result.error = lastSaid;
  }
  pause();
  try {
    if (!result.error) {
      const ctx = { ...context(c.steps[0]!.type, {}), signal: o.signal ?? new AbortController().signal };
      const dir = await addWorktree(ctx, ws, "conferencia", c.release);
      if (existsSync(join(c.dir, "hidden"))) cpSync(join(c.dir, "hidden"), dir, { recursive: true });
      for (const check of c.checks) result.checks.push(await runCheck(check, c, ctx, dir, outputs));
      await removeWorktree(ctx, ws, dir);
    }
  } catch (e) {
    result.error = `conferência: ${(e as Error).message}`;
  } finally {
    machine.close();
    rmSync(top, { recursive: true, force: true, maxRetries: 3 });
  }
  if (o.signal?.aborted) answered = false;
  result.state = !answered ? "invalid" : !result.error && result.checks.every((x) => x.ok) ? "passed" : "failed";
  result.costUsd = usage?.costUsd ?? 0;
  result.tokens = usage?.tokens ?? 0;
  result.turns = usage?.turns ?? 0;
  result.models = usage?.models ?? [];
  result.seconds = Math.round(worked / 1000);
  return result;
}
