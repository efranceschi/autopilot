/**
 * Branch housekeeping and new branches: Auto Pilot's own branches go once their
 * work is integrated (a task in its release, a published release in the base),
 * and a person can create a branch, optionally moving the folder to it.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { createBranch, GitError, NEW_BRANCH, pruneOwnBranches, quitOperation, type Remote } from "../src/runner/git.js";
import { agentBuilt, localMachine } from "./agent.js";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const heads = (ws: string) => sh(ws, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean).sort();

function repo() {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "ap-branches-")));
  sh(ws, "init", "-q", "-b", "main");
  sh(ws, "config", "user.email", "dev@example.com");
  sh(ws, "config", "user.name", "Dev");
  const commit = (file: string, msg: string) => {
    writeFileSync(join(ws, file), `${msg}\n`);
    sh(ws, "add", "-A");
    sh(ws, "commit", "-qm", msg);
  };
  commit("a.txt", "início");
  const r: Remote = { machine: localMachine([ws]), path: posix };
  return { ws, r, commit };
}

describe.skipIf(!agentBuilt())("branch housekeeping", () => {
  it("deletes integrated task branches and published release branches, keeps the rest", async () => {
    const { ws, r, commit } = repo();
    // R1: published (merged into main). T-001 merged into it.
    sh(ws, "checkout", "-qb", "release/R1");
    sh(ws, "checkout", "-qb", "task/T-001");
    commit("t1.txt", "T-001");
    sh(ws, "checkout", "-q", "release/R1");
    sh(ws, "merge", "-q", "--no-ff", "-m", "Integra T-001", "task/T-001");
    sh(ws, "checkout", "-q", "main");
    sh(ws, "merge", "-q", "--no-ff", "-m", "Release v0.1.0", "release/R1");
    // R2: open. T-002 merged into it, T-003 waiting on a conflict (not merged), T-004 being built (in a worktree).
    sh(ws, "branch", "release/R2", "main");
    sh(ws, "checkout", "-qb", "task/T-002", "release/R2");
    commit("t2.txt", "T-002");
    sh(ws, "checkout", "-q", "release/R2");
    sh(ws, "merge", "-q", "--no-ff", "-m", "Integra T-002", "task/T-002");
    sh(ws, "checkout", "-qb", "task/T-003", "release/R2");
    commit("t3.txt", "T-003");
    sh(ws, "checkout", "-q", "main");
    sh(ws, "worktree", "add", "-q", "-b", "task/T-004", join(ws, ".autopilot", "wt"), "release/R2");
    // A person's branch, merged: never Auto Pilot's to delete.
    sh(ws, "branch", "feature/x", "main");

    const keepReleases = new Set(["release/R2"]);
    const dry = await pruneOwnBranches(r, ws, { base: "main", keepReleases, dryRun: true });
    expect(dry.sort()).toEqual(["release/R1", "task/T-001", "task/T-002"]);
    expect(heads(ws)).toContain("task/T-001");

    await pruneOwnBranches(r, ws, { base: "main", keepReleases });
    expect(heads(ws)).toEqual(["feature/x", "main", "release/R2", "task/T-003", "task/T-004"]);
  });

  it("leaves release branches alone when it does not know which are open", async () => {
    const { ws, r } = repo();
    sh(ws, "branch", "release/R1", "main");
    sh(ws, "branch", "task/T-001", "main");
    expect(await pruneOwnBranches(r, ws, { base: "main", keepReleases: null })).toEqual(["task/T-001"]);
    expect(heads(ws)).toEqual(["main", "release/R1"]);
  });
});

describe.skipIf(!agentBuilt())("new branch", () => {
  it("creates a branch from another without moving the folder", async () => {
    const { ws, r } = repo();
    await createBranch(r, ws, { name: "feature/login", from: "refs/heads/main", checkout: false });
    expect(heads(ws)).toEqual(["feature/login", "main"]);
    expect(sh(ws, "branch", "--show-current")).toBe("main");
  });

  it("moves the folder to it, carrying uncommitted work", async () => {
    const { ws, r } = repo();
    writeFileSync(join(ws, "a.txt"), "mudou\n");
    await createBranch(r, ws, { name: "fix/a", from: "refs/heads/main", checkout: true });
    expect(sh(ws, "branch", "--show-current")).toBe("fix/a");
    expect(sh(ws, "status", "--porcelain")).toBe("M a.txt");
  });

  it("refuses a name that exists, a bad name or Auto Pilot's own", async () => {
    const { ws, r } = repo();
    await expect(createBranch(r, ws, { name: "main", from: "refs/heads/main", checkout: false })).rejects.toThrow(/Já existe/);
    await expect(createBranch(r, ws, { name: "a..b", from: "refs/heads/main", checkout: false })).rejects.toThrow(GitError);
    await expect(createBranch(r, ws, { name: "x", from: "refs/heads/nada", checkout: false })).rejects.toThrow(/não existe/);
    for (const bad of ["task/T-1", "release/R9", "-x", "a/", "a.lock", "HEAD", "a b", "x@{1}"]) expect(NEW_BRANCH.test(bad), bad).toBe(false);
    for (const good of ["feature/login", "fix-1.2", "dev"]) expect(NEW_BRANCH.test(good), good).toBe(true);
  });

  it("explains a revert left half way and moves once it is ended, keeping the files", async () => {
    const { ws, r, commit } = repo();
    commit("a.txt", "segunda");
    commit("a.txt", "terceira");
    // Reverting the middle commit conflicts with the last one: git stops half way.
    try { sh(ws, "revert", "--no-edit", "HEAD~1"); } catch {}
    await expect(createBranch(r, ws, { name: "fix/b", from: "refs/heads/main", checkout: true })).rejects.toThrow(/revert pela metade/);
    await quitOperation(r, ws, "revert");
    expect(sh(ws, "status", "--porcelain")).toContain("a.txt"); // the conflict stays for the person to settle
    sh(ws, "reset", "-q", "--hard");
    await createBranch(r, ws, { name: "fix/b", from: "refs/heads/main", checkout: true });
    expect(sh(ws, "branch", "--show-current")).toBe("fix/b");
  });
});
