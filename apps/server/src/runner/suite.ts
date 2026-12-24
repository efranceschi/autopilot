/**
 * The project's build and whole test suite, run by Auto Pilot itself: no
 * Claude chooses the command, a time limit or what to leave out. The gate runs
 * it before its auditors, so they start from the result. A result belongs to the
 * exact content of the files, so the same content is not tested twice.
 */
import { randomUUID } from "node:crypto";
import type { OpResult } from "@auto-pilot/protocol";
import type { StepContext } from "./executor.js";
import { git, trustFolder } from "./git.js";
import { readTests, skippedTests, type TestReport } from "./project-commands.js";
import { IDLE_MS, REMIND_MS } from "./remote-tools.js";
import { BUILD_TITLE, SUITE_TITLE } from "./suite-command.js";

export interface CommandRun {
  command: string;
  ok: boolean;
  /** Null when it was stopped for doing nothing. */
  code: number | null;
  /** The end of what it printed. */
  output: string;
  tests: TestReport | null;
  /** The lines that name skipped tests (absent in runs kept from before). */
  skips?: string[];
}

/** Whole test runs remembered by the content they tested (suite-runs.ts). */
export interface SuiteMemory {
  find(tree: string, command: string): Promise<(CommandRun & { at: Date }) | null>;
  save(tree: string, run: CommandRun): Promise<void>;
}

/**
 * The git tree of the folder as it is now, uncommitted and new files included
 * (ignored ones are not). Null when it cannot be known. The folder's own index
 * is not touched.
 */
export async function treeOf(ctx: StepContext, dir: string): Promise<string | null> {
  const m = ctx.machine;
  const signal = ctx.signal;
  try {
    if (!(await git(ctx, dir, "status", "--porcelain", "--untracked-files=all"))) return await git(ctx, dir, "rev-parse", "HEAD^{tree}");
    const index = ctx.path.join(await git(ctx, dir, "rev-parse", "--absolute-git-dir"), `autopilot-index-${randomUUID()}`);
    const run = async (...args: string[]) => {
      const r = await m.call("exec", { argv: ["git", ...args], cwd: dir, env: { ...trustFolder(dir), GIT_INDEX_FILE: index }, timeoutMs: 120_000 }, { signal });
      if (r.code !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    try {
      await run("read-tree", "HEAD");
      await run("add", "-A");
      return await run("write-tree");
    } finally {
      await m.call("remove", { path: index }, { signal }).catch(() => {});
    }
  } catch (e) {
    if (signal.aborted) throw e;
    return null;
  }
}

/** Remembers a finished run; one stopped or that could not start says nothing about the code. */
export async function remember(ctx: StepContext, tree: string | null, run: CommandRun) {
  if (!tree || run.code === null || run.code >= 126) return;
  await ctx.suites?.save(tree, run).catch(() => {});
}

export const ago = (at: Date) => {
  const min = Math.max(1, Math.round((Date.now() - at.getTime()) / 60_000));
  return min < 90 ? `${min} min` : `${Math.round(min / 60)} h`;
};

/** A command that does nothing for this many minutes in a row is stopped: nobody is here to look at it. */
const IDLE_ROUNDS = 5;
const KEEP = 20_000;
/** How recent the failed run of a correction must be to stand for the gate's. */
const FIX_RUN_MS = 30 * 60_000;

/** Runs a command of the project to its end, live on the step's page. */
export async function runToEnd(ctx: StepContext, dir: string, command: string, label: string): Promise<CommandRun> {
  const m = ctx.machine;
  const signal = ctx.signal;
  ctx.emit("tool_use", `bash[${label}]: ${command}`);
  let out = "";
  const add = (r: { stdout: string; stderr: string }) => (out = `${out}${r.stdout}${r.stderr ? `\n${r.stderr}` : ""}`.slice(-200_000));
  try {
    const first: OpResult<"exec"> = await m.call(
      "exec",
      { command, cwd: dir, env: { ...trustFolder(dir), CI: "1" }, follow: true, idleMs: IDLE_MS, remindMs: REMIND_MS },
      { signal, onOutput: (stream, c) => ctx.emit(stream, c) },
    );
    add(first);
    let code = first.code;
    let jobId = first.left ? undefined : first.jobId;
    let idle = first.state === "idle" ? 1 : 0;
    while (jobId) {
      if (idle >= IDLE_ROUNDS) {
        await m.call("job_kill", { jobId }, { signal });
        code = null;
        break;
      }
      const r = await m.call("job_wait", { jobId, idleMs: IDLE_MS, remindMs: REMIND_MS }, { signal });
      add(r);
      if (!r.running) {
        code = r.code;
        jobId = undefined;
      } else idle = r.state === "idle" ? idle + 1 : 0;
    }
    const ok = code === 0;
    ctx.emit("tool_result", ok ? "ok" : code === null ? "falhou: parou de responder e foi encerrado" : `falhou: (saída ${code})`);
    return { command, ok, code, output: out.slice(-KEEP), tests: readTests(out), skips: skippedTests(out).slice(0, 100) };
  } catch (e) {
    ctx.emit("tool_result", `falhou: ${(e as Error).message.slice(0, 500)}`);
    throw e;
  }
}

export interface SuiteCheck {
  /** Absent when the project has no build command known. */
  build?: CommandRun;
  /** Absent when the build failed. With `at`, a result kept from then for the same content. */
  suite?: CommandRun & { at?: Date };
}

/**
 * The build and the suite in `dir`. Undefined when Auto Pilot cannot run them by
 * itself (an old agent, no command known, a command the machine wants a person
 * to allow): the floor auditor then does it, as before.
 */
export async function checkSuite(ctx: StepContext, dir: string, commands: { build?: string; test?: string }, afterFix = false): Promise<SuiteCheck | undefined> {
  if (!ctx.follow) return;
  try {
    const test = commands.test?.trim();
    if (!test) return;
    const build = commands.build?.trim();
    const built = build ? await runToEnd(ctx, dir, build, BUILD_TITLE) : undefined;
    if (built && !built.ok) return { build: built };
    const tree = ctx.suites ? await treeOf(ctx, dir) : null;
    // Only a pass is taken as it is: a failure may have been this folder's, so it is seen again. Except the one the correction has just had.
    const kept = tree ? await ctx.suites!.find(tree, test).catch(() => null) : null;
    if (kept?.ok) {
      ctx.emit("log", `Suíte não repetida: passou há ${ago(kept.at)} neste mesmo código`);
      return { ...(built ? { build: built } : {}), suite: kept };
    }
    if (afterFix && kept && kept.tests?.failed && Date.now() - kept.at.getTime() < FIX_RUN_MS) {
      ctx.emit("log", `Suíte não repetida: a correção a rodou há ${ago(kept.at)} neste mesmo código, e ela falhou`);
      return { ...(built ? { build: built } : {}), suite: kept };
    }
    const suite = await runToEnd(ctx, dir, test, SUITE_TITLE);
    await remember(ctx, tree, suite);
    return { ...(built ? { build: built } : {}), suite };
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    ctx.emit("log", `build e testes ficam com o auditor: ${(e as Error).message.slice(0, 300)}`);
    return;
  }
}

const counts = (t: TestReport | null) => (t ? ` (${[t.failed ? `${t.failed} failed` : "", `${t.passed} passed`, t.skipped ? `${t.skipped} skipped` : ""].filter(Boolean).join(", ")})` : "");

/** What the floor auditor is told of it. */
export function suiteBlock(c: SuiteCheck): string {
  const runs = [c.build, c.suite].filter((r): r is CommandRun => !!r);
  const bad = runs.find((r) => !r.ok);
  const lines = runs.map((r) => `- \`${r.command.replace(/\s*\n\s*/g, "; ")}\`: ${r.ok ? "passed" : r.code === null ? "stopped, it did nothing for minutes" : `ended with ${r.code}`}${counts(r.tests)}`);
  const skipped = c.suite?.tests?.skipped === 0 ? [] : (c.suite?.skips ?? []);
  const skips = skipped.length ? `Skipped tests:\n${skipped.slice(0, 30).map((l) => `- ${l}`).join("\n")}${skipped.length > 30 ? `\n(and ${skipped.length - 30} more)` : ""}` : "";
  if (!bad) {
    return [
      `## Build and tests (Auto Pilot ran them on this exact code${c.suite?.at ? `; the suite, ${ago(c.suite.at)} ago` : ""})`,
      lines.join("\n"),
      skips,
      c.build
        ? "Do not run the build or the whole suite again: report build_ok and tests_ok from this result, and go on with your other items."
        : "Do not run the whole suite again: report tests_ok from this result. The project's build command is not known yet: find it, run it if there is one, and go on with your other items.",
    ].filter(Boolean).join("\n\n");
  }
  const failures = (bad.tests?.failures ?? []).slice(0, 50).map((f) => `- ${f.name}${f.message ? `: ${f.message.slice(0, 300)}` : ""}`);
  return [
    "## Build and tests (Auto Pilot has just run them on this exact code)",
    lines.join("\n"),
    failures.length ? `Failures:\n${failures.join("\n")}` : "",
    `End of the output:\n\`\`\`\n${bad.output.slice(-8_000)}\n\`\`\``,
    "Find out whether the code or this folder is to blame. The folder is a fresh worktree: missing dependencies or a service that is not running are not defects of the code; put them right and run it again.",
    "If the code is to blame, do not run the whole suite again: report the failure, naming in evidence each failing test and its cause.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
