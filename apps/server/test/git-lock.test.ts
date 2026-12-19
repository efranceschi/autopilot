/** A .lock left by a git that died is cleared and the command goes on; a fresh one is left alone. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { git, GitError, type Remote } from "../src/runner/git.js";
import { agentBuilt, localMachine } from "./agent.js";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function repo() {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "ap-lock-")));
  sh(ws, "init", "-q", "-b", "main");
  sh(ws, "config", "user.email", "dev@example.com");
  sh(ws, "config", "user.name", "Dev");
  writeFileSync(join(ws, "a.txt"), "a\n");
  const r: Remote = { machine: localMachine([ws]), path: posix };
  return { ws, r, lock: join(ws, ".git", "index.lock") };
}

describe.skipIf(!agentBuilt())("git lock files", () => {
  it("clears a lock older than two minutes and runs the command", async () => {
    const { ws, r, lock } = repo();
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(lock, old, old);
    await git(r, ws, "add", "-A");
    expect(existsSync(lock)).toBe(false);
    expect(sh(ws, "diff", "--cached", "--name-only")).toBe("a.txt");
  });

  it("leaves a fresh lock alone (a git may still be running)", async () => {
    const { ws, r, lock } = repo();
    writeFileSync(lock, "");
    await expect(git(r, ws, "add", "-A")).rejects.toThrow(GitError);
    expect(existsSync(lock)).toBe(true);
  });
});
