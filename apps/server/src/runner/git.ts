/**
 * Git in the project workspace, on the machine. Layout: the workspace folder is
 * the person's repository; each release has a branch release/R<n> made from
 * the base branch (the project's default: main, master, develop...);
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

/**
 * Git refuses a repository whose folder belongs to another user than the one
 * running it ("dubious ownership"; reads then fail with "not in a git
 * directory"). The project's folder is the one its administrator chose for
 * this agent, so every git call there trusts that folder, and only it:
 * a command-line setting, the person's git config stays untouched.
 */
export const trustFolder = (dir: string) => ({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: dir });

export async function git(r: Remote, cwd: string, ...args: string[]) {
  const res = await r.machine.call(
    "exec",
    { argv: ["git", ...args], cwd, env: trustFolder(cwd), timeoutMs: 10 * 60 * 1000, maxOutput: 5_000_000 },
    { signal: r.signal },
  );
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

/**
 * Makes the workspace a repository with at least one commit, without touching
 * the person's files: only a brand-new repository gets a first commit and a
 * .gitignore; an existing one only learns to ignore .autopilot/ (in
 * .git/info/exclude, which is never committed). Returns the base branch.
 */
export async function ensureRepo(r: Remote, ws: string, base?: string) {
  try {
    await prepareRepo(r, ws, base);
  } catch (e) {
    throw new GitError(explainRepoError((e as Error).message));
  }
  return resolveBase(r, ws, base);
}

/** Why the project's folder could not become a repository, in words a person can act on. */
export function explainRepoError(msg: string) {
  if (/permission denied|read-only file system|operation not permitted|could not lock|unable to create/i.test(msg)) {
    return "O agente não tem permissão para gravar na pasta do projeto. Dê permissão de escrita ao usuário do agente ou escolha outra pasta.";
  }
  if (/not found|no such file or directory.*git|executable file|exit 127/i.test(msg)) return "O git não está instalado na máquina do agente.";
  if (/dubious ownership|not in a git directory/i.test(msg)) {
    return "O git recusou a pasta do projeto porque ela pertence a outro usuário. Dê a pasta ao usuário do agente.";
  }
  return `Não foi possível preparar o repositório git da pasta do projeto: ${msg}`;
}

async function prepareRepo(r: Remote, ws: string, base?: string) {
  const fresh = !(await exists(r, r.path.join(ws, ".git")));
  if (fresh) await git(r, ws, "init", "-q", "-b", base ?? "main");
  if (!(await tryGit(r, ws, "config", "user.email"))) {
    await git(r, ws, "config", "user.email", "autopilot@localhost");
    await git(r, ws, "config", "user.name", "Auto Pilot");
  }
  if (!(await tryGit(r, ws, "rev-parse", "--verify", "-q", "HEAD"))) {
    const ignore = r.path.join(ws, ".gitignore");
    if (!(await exists(r, ignore))) await r.machine.call("write_file", { path: ignore, content: ".autopilot/\nnode_modules/\n" });
    await git(r, ws, "add", "-A");
    await git(r, ws, "commit", "-q", "--allow-empty", "-m", "Início do projeto (Auto Pilot)");
  }
  await ignoreOwnFolder(r, ws);
}

/** .autopilot/ (worktrees) never shows in `git status`: a line in .git/info/exclude. */
async function ignoreOwnFolder(r: Remote, ws: string) {
  if ((await tryGit(r, ws, "check-ignore", "-q", ".autopilot/x")) !== null) return;
  const rel = await tryGit(r, ws, "rev-parse", "--git-path", "info/exclude");
  if (!rel) return;
  const file = r.path.isAbsolute(rel) ? rel : r.path.join(ws, rel);
  await r.machine.call("mkdir", { path: r.path.dirname(file) });
  const cur = (await exists(r, file)) ? (await r.machine.call("read_file", { path: file })).content : "";
  await r.machine.call("write_file", { path: file, content: `${cur}${cur && !cur.endsWith("\n") ? "\n" : ""}.autopilot/\n` });
}

/** The branch releases come from: the remote's default, else the branch checked out, else main. */
export async function detectBase(r: Remote, ws: string) {
  const remote = await tryGit(r, ws, "symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD");
  if (remote?.startsWith("origin/")) return remote.slice("origin/".length);
  return (await tryGit(r, ws, "symbolic-ref", "--short", "-q", "HEAD")) || "main";
}

/** The base branch, checked to exist (created from origin when only the remote has it). */
export async function resolveBase(r: Remote, ws: string, base?: string) {
  const b = base || (await detectBase(r, ws));
  if ((await tryGit(r, ws, "rev-parse", "--verify", "-q", `refs/heads/${b}`)) !== null) return b;
  if ((await tryGit(r, ws, "rev-parse", "--verify", "-q", `refs/remotes/origin/${b}`)) !== null) {
    await git(r, ws, "branch", b, `origin/${b}`);
    return b;
  }
  throw new GitError(`a branch ${b} não existe no repositório do projeto`);
}

/** The branch checked out in the workspace, or null (detached). */
export const currentBranch = (r: Remote, ws: string) => tryGit(r, ws, "symbolic-ref", "--short", "-q", "HEAD");

/** Files the lifecycle exports to the workspace. Nothing else in the person's checkout is ever committed. */
export const OWN_DOCS = ["brief", "codebase", "prd", "architecture", "ux", "ui", "plan"].map((d) => `docs/${d}.md`);

/**
 * Commits the exported documents, and only them, when the workspace is on the
 * base branch: the person's other changes (staged or not) stay as they are.
 */
export async function commitDocs(r: Remote, ws: string, base: string, message: string) {
  if ((await currentBranch(r, ws)) !== base) return false;
  const paths: string[] = [];
  for (const p of OWN_DOCS) if (await exists(r, r.path.join(ws, p))) paths.push(p);
  if (!paths.length) return false;
  await git(r, ws, "add", "--", ...paths);
  if ((await tryGit(r, ws, "diff", "--cached", "--quiet", "--", ...paths)) !== null) return false;
  await git(r, ws, "commit", "-q", "-m", message, "--", ...paths);
  return true;
}

/** Commits everything in one of Auto Pilot's own worktrees (never the person's checkout). */
export async function commitWorktree(r: Remote, dir: string, message: string) {
  await git(r, dir, "add", "-A");
  if (await git(r, dir, "status", "--porcelain")) await git(r, dir, "commit", "-q", "-m", message);
}

/** Tracked files changed in the checkout (untracked ones do not count). */
export async function dirtyFiles(r: Remote, ws: string) {
  const out = await git(r, ws, "diff", "--name-only", "HEAD");
  return out ? out.split("\n") : [];
}

export async function ensureBranch(r: Remote, ws: string, branch: string, from: string) {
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

/** A unified diff, cut at `max` characters with a note. */
export async function diff(r: Remote, cwd: string, range: string, max: number) {
  const out = await git(r, cwd, "diff", "--no-color", "--no-ext-diff", "-M", range);
  return out.length > max ? `${out.slice(0, max)}\n\n[… diff cortado: ${out.length - max} caracteres a mais]` : out;
}
