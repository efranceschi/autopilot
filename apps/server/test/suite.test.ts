/** The build and the suite as Auto Pilot runs them itself, on a real agent. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import type { StepContext } from "../src/runner/executor.js";
import { remoteTools, RunState } from "../src/runner/remote-tools.js";
import { asksForSuite } from "../src/runner/suite-command.js";
import { checkSuite, runToEnd, suiteBlock, treeOf, type CommandRun, type SuiteMemory } from "../src/runner/suite.js";
import { timingOf } from "../src/step-timing.js";
import { agentBuilt, localMachine } from "./agent.js";

function setup(files: Record<string, string> = {}, over: Partial<StepContext> = {}) {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "ap-suite-")));
  for (const [f, t] of Object.entries(files)) writeFileSync(join(ws, f), t);
  const log: { kind: string; text: string; at: Date }[] = [];
  const ctx = {
    step: { stepId: "s", attempt: 1, projectId: "p", type: "qa_gate", input: {}, limits: {} },
    machine: localMachine([ws]), path: posix, cwd: ws, signal: new AbortController().signal, follow: true,
    emit: (kind: string, text: string) => log.push({ kind, text, at: new Date() }), ...over,
  } as unknown as StepContext;
  return { ws, ctx, log };
}

describe.skipIf(!agentBuilt())("the suite run by Auto Pilot", () => {
  it("runs the build and then the tests, and counts as test time", async () => {
    const { ws, ctx, log } = setup();
    const r = await checkSuite(ctx, ws, { build: "echo pronto", test: "sleep 0.2; echo '=== 4 passed, 1 skipped in 0.20s ===' # pytest" });
    expect(r?.build).toMatchObject({ ok: true, code: 0 });
    expect(r?.suite).toMatchObject({ ok: true, tests: { passed: 4, failed: 0, skipped: 1 } });
    expect(suiteBlock(r!)).toContain("passed (4 passed, 1 skipped)");
    expect(suiteBlock(r!)).toContain("Do not run the build or the whole suite again");
    expect(log.filter((l) => l.kind === "tool_use").map((l) => l.text.split(":")[0])).toEqual(["bash[Roda o build]", "bash[Roda a suíte de testes]"]);
    const t = timingOf({ createdAt: log[0]!.at, finishedAt: new Date() }, log, []);
    expect(t.testsMs).toBeGreaterThanOrEqual(150);
    // Auto Pilot ran them, not Claude: they are no use of bash.
    expect([t.tools.bash, t.tools.autopilot?.n]).toEqual([undefined, 2]);
  });

  it("does not test what does not build, and reports each failing test", async () => {
    const { ws, ctx } = setup();
    const broken = await checkSuite(ctx, ws, { build: "echo erro de sintaxe >&2; exit 2", test: "echo não devia rodar" });
    expect(broken?.suite).toBeUndefined();
    expect(broken?.build).toMatchObject({ ok: false, code: 2 });
    expect(suiteBlock(broken!)).toContain("erro de sintaxe");
    const failed = await checkSuite(ctx, ws, { test: "echo 'FAILED test_a.py::test_soma - assert 3 == 4'; echo '=== 1 failed, 2 passed in 0.1s ==='; exit 1" });
    expect(suiteBlock(failed!)).toContain("- test_a.py::test_soma: assert 3 == 4");
    expect(suiteBlock(failed!)).toContain("ended with 1 (1 failed, 2 passed)");
  });

  it("leaves it to the auditor when it cannot run it", async () => {
    const none = setup();
    expect(await checkSuite(none.ctx, none.ws, {})).toBeUndefined();
    expect(await checkSuite({ ...none.ctx, follow: false }, none.ws, { test: "true" })).toBeUndefined();
    // A command the machine wants a person to allow is not run here.
    expect(await checkSuite(none.ctx, none.ws, { test: "sudo pytest" })).toBeUndefined();
    expect(none.log.some((l) => l.text.startsWith("build e testes ficam com o auditor"))).toBe(true);
  });

  it("waits for a long command, and stops one that does nothing", async () => {
    const calls: string[] = [];
    let end = false;
    const machine = {
      call: async (op: string) => {
        calls.push(op);
        if (op === "exec") return { code: null, stdout: "a", stderr: "", jobId: "j1", state: "working" };
        if (op === "job_kill") return { killed: true };
        return end ? { running: false, code: 0, stdout: "b", stderr: "" } : { running: true, code: null, stdout: "", stderr: "", state: "idle" };
      },
    };
    const { ctx, ws } = setup({}, { machine: machine as never });
    expect(await runToEnd(ctx, ws, "pytest", "Roda")).toMatchObject({ ok: false, code: null });
    expect(calls).toEqual(["exec", "job_wait", "job_wait", "job_wait", "job_wait", "job_wait", "job_kill"]);
    end = true;
    expect(await runToEnd(ctx, ws, "pytest", "Roda")).toMatchObject({ ok: true, output: "ab" });
  });

  const git = (ws: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", ...args], { cwd: ws, encoding: "utf8" }).trim();
  const repo = (ws: string) => (git(ws, "init", "-q"), writeFileSync(join(ws, ".gitignore"), ".autopilot/\nnode_modules/\n"), git(ws, "add", "-A"), git(ws, "commit", "-qm", "um"));
  function memory() {
    const kept = new Map<string, CommandRun & { at: Date }>();
    const suites: SuiteMemory = {
      find: async (tree, command) => kept.get(`${tree} ${command}`) ?? null,
      save: async (tree, run) => void kept.set(`${tree} ${run.command}`, { ...run, at: new Date() }),
    };
    return { kept, suites };
  }
  /** A suite that counts how many times it ran, outside what git sees. */
  const COUNTING = "mkdir -p node_modules; echo x >> node_modules/vezes; grep -q bom a.txt && echo '=== 2 passed in 0.1s ==='";
  const times = (ws: string) => (existsSync(join(ws, "node_modules/vezes")) ? readFileSync(join(ws, "node_modules/vezes"), "utf8").trim().split("\n").length : 0);

  it("knows the exact content of the files, without touching the index", async () => {
    const { ws, ctx } = setup({ "a.txt": "um\n" });
    repo(ws);
    const clean = await treeOf(ctx, ws);
    expect(clean).toBe(git(ws, "rev-parse", "HEAD^{tree}"));
    writeFileSync(join(ws, "a.txt"), "dois\n");
    writeFileSync(join(ws, "novo.txt"), "n\n");
    mkdirSync(join(ws, "node_modules"));
    writeFileSync(join(ws, "node_modules", "x"), "ignorado");
    const dirty = await treeOf(ctx, ws);
    expect(dirty).toMatch(/^[0-9a-f]{40}$/);
    expect(dirty).not.toBe(clean);
    expect(git(ws, "status", "--short")).toBe("M a.txt\n?? novo.txt");
    expect(readdirSync(join(ws, ".git")).filter((f) => f.startsWith("autopilot"))).toEqual([]);
    // The same content committed is the same state.
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "dois");
    expect(await treeOf(ctx, ws)).toBe(dirty);
    expect(await treeOf(ctx, tmpdir())).toBeNull();
  });

  it("does not repeat a suite that passed on the same content, and repeats one that failed", async () => {
    const { suites } = memory();
    const { ws, ctx, log } = setup({ "a.txt": "ruim\n" }, { suites });
    repo(ws);
    const check = () => checkSuite(ctx, ws, { test: COUNTING });
    expect((await check())?.suite?.ok).toBe(false);
    expect((await check())?.suite?.ok).toBe(false);
    expect(times(ws)).toBe(2);
    writeFileSync(join(ws, "a.txt"), "bom\n");
    expect((await check())?.suite).toMatchObject({ ok: true });
    const again = await check();
    expect(times(ws)).toBe(3);
    expect(again?.suite).toMatchObject({ ok: true, tests: { passed: 2 } });
    expect(suiteBlock(again!)).toMatch(/the suite, 1 min ago/);
    expect(log.some((l) => l.text.startsWith("Suíte não repetida: passou há 1 min"))).toBe(true);
  });

  it("takes the failure a correction has just had on the same content, and tests again once the content changes", async () => {
    const { suites } = memory();
    const { ws, ctx, log } = setup({ "a.txt": "ruim\n" }, { suites });
    repo(ws);
    const check = () => checkSuite(ctx, ws, { test: `${COUNTING} || { echo '=== 1 failed, 1 passed in 0.1s ==='; exit 1; }` }, true);
    expect((await check())?.suite?.ok).toBe(false);
    const again = await check();
    expect(times(ws)).toBe(1);
    expect(again?.suite).toMatchObject({ ok: false, tests: { failed: 1 } });
    expect(log.some((l) => l.text.startsWith("Suíte não repetida: a correção a rodou"))).toBe(true);
    writeFileSync(join(ws, "a.txt"), "bom\n");
    expect((await check())?.suite?.ok).toBe(true);
    expect(times(ws)).toBe(2);
  });

  it("run_tests answers from memory, runs again when asked, and a changed file runs it", async () => {
    const { suites } = memory();
    const { ws, ctx } = setup({ "a.txt": "bom\n" }, { suites, ownTools: "guide" });
    repo(ws);
    const { own } = remoteTools(ctx, new RunState(ws), ["Read", "Bash"], { commands: { test: COUNTING }, testScopes: ["all"] });
    const run = async (args = {}) => ((await (own!.run_tests as any).handler({ scope: "all", ...args }, {})).content[0].text as string);
    expect(await run()).toMatch(/^Passed: 2 passed\. /);
    expect(await run()).toContain("Not run again");
    expect(times(ws)).toBe(1);
    expect(await run({ again: true })).not.toContain("Not run again");
    expect(times(ws)).toBe(2);
    writeFileSync(join(ws, "a.txt"), "bom de novo\n");
    await run();
    expect(times(ws)).toBe(3);
  });
});

describe("a task that asks for the whole suite", () => {
  it("is one that says so or names the suite's script, not one that wants tests to pass", () => {
    const script = "bash scripts/test-all.sh";
    for (const t of ["Run the full test suite and record it", "Record the result of the pipeline in status.md", "Rodar a suíte inteira", "Registrar o resultado da suíte", "A suite completa passa", "Run test-all.sh and keep its end"])
      expect(asksForSuite(t, script), t).toBe(true);
    for (const t of ["All tests pass", "Todos os testes passam", "Add tests to the suite", "Fix the pipeline of deploys", "npm test passes"])
      expect(asksForSuite(t, script), t).toBe(false);
    expect(asksForSuite("npm test passes", "npm test")).toBe(false);
  });
});
