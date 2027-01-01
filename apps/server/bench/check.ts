/**
 * Whether a case can tell good from bad, without calling a model: a run that
 * does nothing must fail, and the case's known solution must pass.
 */
import { cpSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { runClaude } from "../src/runner/claude.js";
import type { BenchCase } from "./cases.js";
import { DEFAULT_VARIANT, runCase, type RunResult } from "./run.js";

/** Stands for the model: writes what the solution has for each step and gives its answer; without a solution, does nothing. */
export function scripted(c: BenchCase, solved: boolean): typeof runClaude {
  const outputs = solved ? (JSON.parse(readFileSync(join(c.dir, "solution", "outputs.json"), "utf8")) as unknown[]) : [];
  const nothing: Record<string, object> = {
    interview: { points: [] },
    write_artifact: { rules: [] },
    diagnose_gate: { cause: "-", options: [{ label: "-", description: "", action: "fix", guidance: "-" }] },
    implement_task: { summary: "-", tests: "", setup_command: "" },
    qa_gate: { applicable: true, findings: [], summary: "", hard_floor: { build_ok: true, tests_ok: true, secrets_found: false, evidence: "" }, exit_check: { passed: true, evidence: "" }, commands: {} },
  };
  let last = "";
  let step = -1;
  return (async (ctx: { step: { type: string; input: unknown } }, _prompt: string, _schema: unknown, o: { cwd?: string }) => {
    // A gate calls the model once per auditor: one step all the same.
    const now = `${ctx.step.type} ${JSON.stringify(ctx.step.input)}`;
    if (now !== last) (step++, (last = now));
    const files = join(c.dir, "solution", "files", String(step));
    if (solved && existsSync(files)) cpSync(files, o.cwd!, { recursive: true });
    return { output: outputs[step] ?? nothing[ctx.step.type]!, usage: { turns: 1 } };
  }) as unknown as typeof runClaude;
}

export interface CaseCheck {
  id: string;
  /** What is wrong with the case; empty when it is good. */
  problems: string[];
  /** No solution to try: only the run that does nothing was checked. */
  half: boolean;
}
const said = (r: RunResult) => [r.error, ...r.checks.filter((x) => !x.ok).map((x) => `${x.name}: ${x.detail ?? ""}`)].filter(Boolean).join("\n");

export async function checkCase(c: BenchCase, log?: (line: string) => void): Promise<CaseCheck> {
  const problems: string[] = [];
  const idle = await runCase(c, DEFAULT_VARIANT, 1, { claude: scripted(c, false), log });
  if (idle.state === "passed") problems.push("passa sem ninguém fazer nada");
  if (idle.error) problems.push(`não roda: ${idle.error}`);
  const half = !existsSync(join(c.dir, "solution", "outputs.json"));
  if (!half) {
    const solved = await runCase(c, DEFAULT_VARIANT, 1, { claude: scripted(c, true), log });
    if (solved.state !== "passed") problems.push(`a solução conhecida não passa: ${said(solved)}`);
  }
  return { id: c.id, problems, half };
}
