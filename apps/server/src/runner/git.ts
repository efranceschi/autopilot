/**
 * Git in the project workspace, on the machine. Layout: the workspace folder is
 * a repository checked out on main; each release has a branch release/R<n>;
 * each task is built in its own worktree (.autopilot/worktrees/<key>) on
 * task/<key> and merged into the release branch without checking it out
 * (merge-tree), so tasks can run side by side. Needs git 2.38 or newer there.
 *
 * The server decides every git command; none of them pushes or rewrites history.
 */
import type { posix } from "node:path";
import type { Machine } from "./machine.js";

export class GitError extends Error {}

/** Where git runs: a machine and the path functions of its platform. */
export interface Remote {
  machine: Machine;
  path: typeof posix;
  signal?: AbortSignal;
}

export async function git(r: Remote, cwd: string, ...args: string[]) {
  const res = await r.machine.call("exec", { argv: ["git", ...args], cwd, timeoutMs: 10 * 60 * 1000, maxOutput: 5_000_000 }, { signal: r.signal });
  if (res.code !== 0) throw new GitError(`git ${args[0]}: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 2000)}`);
  return res.stdout.trim();
}

async function tryGit(r: Remote, cwd: string, ...args: string[]) {
  try {
    return await git(r, cwd, ...args);
  } catch {
    return null;
  }
}

const exists = async (r: Remote, p: string) => (await r.machine.call("stat", { path: p })).exists;

/** One git writer per workspace at a time (refs, worktrees, merges). */
const locks = new Map<string, Promise<unknown>>();
export async function withLock<T>(r: Remote, ws: string, fn: () => Promise<T>): Promise<T> {
  const key = `${r.machine.id}:${ws}`;
  const prev = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((res) => (release = res));
  locks.set(key, prev.then(() => mine));
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Makes the workspace a repository on main with at least one commit. */
export async function ensureRepo(r: Remote, ws: string) {
  if (!(await exists(r, r.path.join(ws, ".git")))) await git(r, ws, "init", "-q", "-b", "main");
  if (!(await tryGit(r, ws, "config", "user.email"))) {
    await git(r, ws, "config", "user.email", "autopilot@localhost");
    await git(r, ws, "config", "user.name", "Auto Pilot");
  }
  const ignore = r.path.join(ws, ".gitignore");
  if (!(await exists(r, ignore))) await r.machine.call("write_file", { path: ignore, content: ".autopilot/\nnode_modules/\n" });
  if (!(await tryGit(r, ws, "rev-parse", "--verify", "-q", "HEAD"))) {
    await git(r, ws, "add", "-A");
    await git(r, ws, "commit", "-q", "--allow-empty", "-m", "Início do projeto (Auto Pilot)");
  }
}

/** Commits what the lifecycle exported to the workspace (docs/) so main is clean. */
export async function commitPending(r: Remote, cwd: string, message: string) {
  await git(r, cwd, "add", "-A");
  if (await git(r, cwd, "status", "--porcelain")) await git(r, cwd, "commit", "-q", "-m", message);
}

export async function ensureBranch(r: Remote, ws: string, branch: string, from = "main") {
  if (!(await tryGit(r, ws, "rev-parse", "--verify", "-q", `refs/heads/${branch}`))) await git(r, ws, "branch", branch, from);
}

export async function head(r: Remote, cwd: string, ref = "HEAD") {
  return git(r, cwd, "rev-parse", ref);
}

export const worktreeDir = (r: Remote, ws: string, name: string) => r.path.join(ws, ".autopilot", "worktrees", name);

/** A fresh worktree. `branch` set: on that branch, reset to `from`; otherwise detached at `from`. */
export async function addWorktree(r: Remote, ws: string, name: string, from: string, branch?: string) {
  const dir = worktreeDir(r, ws, name);
  await removeWorktree(r, ws, dir);
  await r.machine.call("mkdir", { path: r.path.join(ws, ".autopilot", "worktrees") });
  if (branch) await git(r, ws, "worktree", "add", "-q", "-B", branch, dir, from);
  else await git(r, ws, "worktree", "add", "-q", "--detach", dir, from);
  return dir;
}

export async function removeWorktree(r: Remote, ws: string, dir: string) {
  if (await exists(r, dir)) await tryGit(r, ws, "worktree", "remove", "--force", dir);
  await tryGit(r, ws, "worktree", "prune");
}

/**
 * Merges `source` into `target` without a checkout. Fast-forwards when it can;
 * throws GitError on conflict (nothing changes then).
 */
export async function mergeInto(r: Remote, ws: string, target: string, source: string, message: string) {
  const t = await head(r, ws, `refs/heads/${target}`);
  const s = await head(r, ws, `refs/heads/${source}`);
  if (t === s || (await tryGit(r, ws, "merge-base", "--is-ancestor", s, t)) !== null) return t; // nothing new
  if ((await tryGit(r, ws, "merge-base", "--is-ancestor", t, s)) !== null) {
    await git(r, ws, "update-ref", `refs/heads/${target}`, s, t);
    return s;
  }
  let tree: string;
  try {
    tree = (await git(r, ws, "merge-tree", "--write-tree", t, s)).split("\n")[0]!;
  } catch (e) {
    throw new GitError(`conflito ao integrar ${source} em ${target}: ${(e as Error).message.slice(0, 500)}`);
  }
  const commit = await git(r, ws, "commit-tree", tree, "-p", t, "-p", s, "-m", message);
  await git(r, ws, "update-ref", `refs/heads/${target}`, commit, t);
  return commit;
}

export async function changedFiles(r: Remote, cwd: string, from: string, to = "HEAD") {
  const out = await git(r, cwd, "diff", "--name-only", `${from}..${to}`);
  return out ? out.split("\n") : [];
}
