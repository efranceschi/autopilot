/**
 * The project's build and whole test suite, run by Auto Pilot itself: no
 * Claude chooses the command, a time limit or what to leave out. The gate runs
 * it before its auditors, so they start from the result.
 */
import type { OpResult } from "@auto-pilot/protocol";
import type { StepContext } from "./executor.js";
import { trustFolder } from "./git.js";
import { findTestCommand, readTests, type TestReport } from "./project-commands.js";
import { IDLE_MS, REMIND_MS } from "./remote-tools.js";

export interface CommandRun {
  command: string;
  ok: boolean;
  /** Null when it was stopped for doing nothing. */
  code: number | null;
  /** The end of what it printed. */
  output: string;
  tests: TestReport | null;
}

/** A command that does nothing for this many minutes in a row is stopped: nobody is here to look at it. */
const IDLE_ROUNDS = 5;
const KEEP = 20_000;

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
    return { command, ok, code, output: out.slice(-KEEP), tests: readTests(out) };
  } catch (e) {
    ctx.emit("tool_result", `falhou: ${(e as Error).message.slice(0, 500)}`);
    throw e;
  }
}

export interface SuiteCheck {
  /** Absent when the project has no build command known. */
  build?: CommandRun;
  /** Absent when the build failed. */
  suite?: CommandRun;
}

/**
 * The build and the suite in `dir`. Undefined when Auto Pilot cannot run them by
 * itself (an old agent, no command known, a command the machine wants a person
 * to allow): the floor auditor then does it, as before.
 */
export async function checkSuite(ctx: StepContext, dir: string, commands: { build?: string; test?: string }): Promise<SuiteCheck | undefined> {
  if (!ctx.follow) return;
  const read = async (rel: string) => {
    try {
      return (await ctx.machine.call("read_file", { path: ctx.path.join(dir, rel), maxBytes: 5_000_000 }, { signal: ctx.signal })).content;
    } catch {
      return null;
    }
  };
  try {
    const test = commands.test?.trim() || (await findTestCommand(read));
    if (!test) return;
    const build = commands.build?.trim();
    const built = build ? await runToEnd(ctx, dir, build, "Roda o build") : undefined;
    if (built && !built.ok) return { build: built };
    return { ...(built ? { build: built } : {}), suite: await runToEnd(ctx, dir, test, "Roda a suíte de testes") };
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
  if (!bad) {
    return [
      "## Build and tests (Auto Pilot has just run them on this exact code)",
      lines.join("\n"),
      c.build
        ? "Do not run the build or the whole suite again: report build_ok and tests_ok from this result, and go on with your other items."
        : "Do not run the whole suite again: report tests_ok from this result. The project's build command is not known yet: find it, run it if there is one, and go on with your other items.",
    ].join("\n\n");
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
