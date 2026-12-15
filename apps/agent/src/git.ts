/**
 * Git in the project workspace. Layout: the workspace folder is a repository
 * checked out on main; each release has a branch release/R<n>; each task is
 * built in its own worktree (.autopilot/worktrees/<key>) on task/<key> and
 * merged into the release branch without checking it out (merge-tree), so
 * tasks can run side by side. Needs git 2.38 or newer.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export class GitError extends Error {}

export async function git(cwd: string, ...args: string[]) {
  try {
    const { stdout } = await run("git", args, { cwd, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    return stdout.trim();
  } catch (e) {
    const err = e as { stderr?: string; stdout?: string; message: string };
    throw new GitError(`git ${args[0]}: ${(err.stderr || err.stdout || err.message).trim().slice(0, 2000)}`);
  }
}

async function tryGit(cwd: string, ...args: string[]) {
  try {
    return await git(cwd, ...args);
  } catch {
    return null;
  }
}

/** One git writer per workspace at a time (refs, worktrees, merges). */
const locks = new Map<string, Promise<unknown>>();
export async function withLock<T>(ws: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(ws) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  locks.set(ws, prev.then(() => mine));
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Makes the workspace a repository on main with at least one commit. */
export async function ensureRepo(ws: string) {
  if (!existsSync(join(ws, ".git"))) await git(ws, "init", "-q", "-b", "main");
  if (!(await tryGit(ws, "config", "user.email"))) {
    await git(ws, "config", "user.email", "autopilot@localhost");
    await git(ws, "config", "user.name", "Auto Pilot");
  }
  const ignore = join(ws, ".gitignore");
  if (!existsSync(ignore)) await writeFile(ignore, ".autopilot/\nnode_modules/\n");
  if (!(await tryGit(ws, "rev-parse", "--verify", "-q", "HEAD"))) {
    await git(ws, "add", "-A");
    await git(ws, "commit", "-q", "--allow-empty", "-m", "Início do projeto (Auto Pilot)");
  }
}

/** Commits what the lifecycle exported to the workspace (docs/) so main is clean. */
export async function commitPending(cwd: string, message: string) {
  await git(cwd, "add", "-A");
  if (await git(cwd, "status", "--porcelain")) await git(cwd, "commit", "-q", "-m", message);
}

export async function ensureBranch(ws: string, branch: string, from = "main") {
  if (!(await tryGit(ws, "rev-parse", "--verify", "-q", `refs/heads/${branch}`))) await git(ws, "branch", branch, from);
}

export async function head(cwd: string, ref = "HEAD") {
  return git(cwd, "rev-parse", ref);
}

/** A fresh worktree. `branch` set: on that branch, reset to `from`; otherwise detached at `from`. */
export async function addWorktree(ws: string, name: string, from: string, branch?: string) {
  const dir = join(ws, ".autopilot", "worktrees", name);
  await removeWorktree(ws, dir);
  await mkdir(join(ws, ".autopilot", "worktrees"), { recursive: true });
  if (branch) await git(ws, "worktree", "add", "-q", "-B", branch, dir, from);
  else await git(ws, "worktree", "add", "-q", "--detach", dir, from);
  return dir;
}

export async function removeWorktree(ws: string, dir: string) {
  if (existsSync(dir)) await tryGit(ws, "worktree", "remove", "--force", dir);
  await tryGit(ws, "worktree", "prune");
}

/**
 * Merges `source` into `target` without a checkout. Fast-forwards when it can;
 * throws GitError on conflict (nothing changes then).
 */
export async function mergeInto(ws: string, target: string, source: string, message: string) {
  const t = await head(ws, `refs/heads/${target}`);
  const s = await head(ws, `refs/heads/${source}`);
  if (t === s || (await tryGit(ws, "merge-base", "--is-ancestor", s, t)) !== null) return t; // nothing new
  if ((await tryGit(ws, "merge-base", "--is-ancestor", t, s)) !== null) {
    await git(ws, "update-ref", `refs/heads/${target}`, s, t);
    return s;
  }
  let tree: string;
  try {
    tree = (await git(ws, "merge-tree", "--write-tree", t, s)).split("\n")[0]!;
  } catch (e) {
    throw new GitError(`conflito ao integrar ${source} em ${target}: ${(e as Error).message.slice(0, 500)}`);
  }
  const commit = await git(ws, "commit-tree", tree, "-p", t, "-p", s, "-m", message);
  await git(ws, "update-ref", `refs/heads/${target}`, commit, t);
  return commit;
}

export async function changedFiles(cwd: string, from: string, to = "HEAD") {
  const out = await git(cwd, "diff", "--name-only", `${from}..${to}`);
  return out ? out.split("\n") : [];
}
