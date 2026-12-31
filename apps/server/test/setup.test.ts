/** A fresh copy of the project is made ready by the project's own command, in any language. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import type { StepContext } from "../src/runner/executor.js";
import { implementExecutor } from "../src/runner/construction-executors.js";
import { ProjectMap } from "../src/runner/project-map.js";
import { prepareFolder } from "../src/runner/setup.js";
import { agentBuilt, localMachine } from "./agent.js";

function copy() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ap-setup-")));
  writeFileSync(join(dir, ".gitignore"), "deps/\n");
  writeFileSync(join(dir, "lock"), "1\n");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", ...a], { cwd: dir, encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "x");
  const log: string[] = [];
  const ctx = { step: {}, machine: localMachine([dir]), path: posix, cwd: dir, signal: new AbortController().signal, follow: true, emit: (k: string, t: string) => log.push(`${k} ${t}`) } as unknown as StepContext;
  return { dir, ctx, log, git };
}

describe.skipIf(!agentBuilt())("making a copy ready", () => {
  it("runs the project's command, a script included", async () => {
    const { dir, ctx, log } = copy();
    expect(await prepareFolder(ctx, dir, "mkdir -p deps\ncp lock deps/lock")).toBe(true);
    expect(existsSync(join(dir, "deps/lock"))).toBe(true);
    expect(log[0]).toMatch(/^tool_use bash\[Prepara o ambiente\]: mkdir/);
  });

  it("undoes what it changed in files git keeps, and leaves the rest", async () => {
    const { dir, ctx, git } = copy();
    expect(await prepareFolder(ctx, dir, "mkdir deps && touch deps/a novo && echo 2 > lock")).toBe(true);
    expect(git("status", "--porcelain")).toBe("");
    expect([readFileSync(join(dir, "lock"), "utf8"), existsSync(join(dir, "novo")), existsSync(join(dir, "deps/a"))]).toEqual(["1\n", false, true]);
    // Work already there is never thrown away.
    writeFileSync(join(dir, "meu"), "x");
    await prepareFolder(ctx, dir, "echo 3 > lock");
    expect(existsSync(join(dir, "meu"))).toBe(true);
  });

  it("stops nothing when there is no command, it fails or the machine refuses it", async () => {
    const { dir, ctx, log } = copy();
    expect(await prepareFolder(ctx, dir, " ")).toBe(false);
    expect(await prepareFolder({ ...ctx, follow: false }, dir, "true")).toBe(false);
    expect(log).toEqual([]);
    expect(await prepareFolder(ctx, dir, "exit 3")).toBe(false);
    expect(await prepareFolder(ctx, dir, "sudo true")).toBe(false);
  });

  it("finds the command by itself, and learns what the first task needed besides", async () => {
    for (const k of ["AUTHOR", "COMMITTER"]) for (const [v, x] of [["NAME", "t"], ["EMAIL", "t@t"]]) process.env[`GIT_${k}_${v}`] ??= x;
    const run = async (files: Record<string, string>, setup: string | undefined, claude: (o: any) => string | undefined) => {
      const { dir, ctx, git, log } = copy();
      for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, f), t);
      git("add", "-A");
      git("commit", "-qm", "y", "--allow-empty");
      let prompt = "";
      const step = { projectId: `p-${dir}`, type: "implement_task", limits: { maxTurns: 5 }, input: { task: { key: "T-001", title: "x", description: "", acceptance: [], kind: "feature" }, milestone: { label: "M1", title: "m", goal: "" }, release: { seq: 1, title: "r" }, releaseBranch: "release/R1", baseBranch: git("branch", "--show-current").trim(), language: "pt-BR", commands: { ...(setup ? { setup } : {}) }, sources: [] } };
      const r = await implementExecutor((async (_c: unknown, p: string, schema: unknown, o: any) => {
        if (schema === ProjectMap) return { output: { install: "package.json" in files ? "mkdir -p deps && cp lock deps/" : "" } };
        prompt = p;
        return { output: { summary: "ok", tests: "", setup_command: claude(o) ?? "" } };
      }) as any)({ ...ctx, step, projectMap: { load: async () => null, save: async () => {}, learn: async () => {} } } as unknown as StepContext);
      return { learned: (r.output as any).setup_command, prompt, ran: log.filter((l) => l.includes("Prepara o ambiente")).join() };
    };
    const node = { "package.json": '{"name":"x","version":"1.0.0"}', "package-lock.json": '{"name":"x","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"x","version":"1.0.0"}}}' };
    let tools: string[] = [];
    const alone = await run(node, undefined, (o) => void (tools = o.tools));
    // The task can stop for a product decision, and is told when.
    expect(tools).toContain("AskUserQuestion");
    expect(alone.prompt).toMatch(/## Product decisions[\s\S]*Never ask about technical matters/);
    expect(alone.ran).toContain("cp lock deps/");
    expect(alone.prompt).toMatch(/already ran this here[\s\S]*cp lock deps/);
    expect(alone.learned).toBe("mkdir -p deps && cp lock deps/");
    // Any language: what run_check saw work, or what the task reports.
    expect((await run(node, undefined, (o) => void o.installed("make deps"))).learned).toBe("mkdir -p deps && cp lock deps/\nmake deps");
    expect((await run({}, undefined, () => "mix deps.get")).learned).toBe("mix deps.get");
    const set = await run(node, "true", (o) => void o.installed("make deps"));
    expect([set.learned, set.ran.includes("cp lock"), set.prompt.includes("setup_command")]).toEqual(["", false, false]);
  });
});
