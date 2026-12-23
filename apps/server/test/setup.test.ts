/** A fresh copy of the project is made ready by the project's own command, in any language. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import type { StepContext } from "../src/runner/executor.js";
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
});
