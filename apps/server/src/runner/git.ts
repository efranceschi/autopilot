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
import { MAX_DIFF } from "@auto-pilot/protocol";
import { DIAGRAM_STEMS } from "../diagrams/drawio.js";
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
  return gitInput(r, cwd, undefined, ...args);
}

/**
 * git with text on its standard input. Long free text (a tag message with the
 * release notes) goes here rather than in an argument: older agents read an
 * argv as shell text, and a `sudo` in backticks there made the command look risky.
 */
export async function gitInput(r: Remote, cwd: string, stdin: string | undefined, ...args: string[]) {
  const run = () =>
    r.machine.call(
      "exec",
      { argv: ["git", ...args], cwd, env: trustFolder(cwd), timeoutMs: 10 * 60 * 1000, maxOutput: 5_000_000, ...(stdin !== undefined ? { stdin } : {}) },
      { signal: r.signal },
    );
  let res = await run();
  // A git that died mid-command (killed, machine restarted) leaves its .lock file behind, and every
  // later command fails on it. An old one is cleared and the command tried once more.
  if (res.code !== 0 && (await clearStaleLock(r, cwd, res.stderr || res.stdout || ""))) res = await run();
  if (res.code !== 0) throw new GitError(`git ${args[0]}: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 2000)}`);
  return res.stdout.trim();
}

/** A lock younger than this may belong to a git still running (the person's or ours). */
export const STALE_LOCK_MS = 2 * 60 * 1000;

/**
 * Removes the lock file named in git's "Unable to create '<path>.lock': File exists" when it is
 * inside a .git folder and was last touched more than STALE_LOCK_MS ago. True when it removed one.
 */
export async function clearStaleLock(r: Remote, cwd: string, output: string, now = Date.now()) {
  const m = /Unable to create '([^'\n]+\.lock)': File exists/.exec(output);
  if (!m) return false;
  const file = r.path.isAbsolute(m[1]!) ? m[1]! : r.path.join(cwd, m[1]!);
  if (!/[\\/]\.git([\\/]|$)/.test(file)) return false;
  try {
    const st = await r.machine.call("stat", { path: file });
    if (!st.exists || st.type !== "file" || st.mtimeMs === undefined || now - st.mtimeMs < STALE_LOCK_MS) return false;
    await r.machine.call("remove", { path: file });
    return true;
  } catch {
    return false;
  }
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
  // Before the first commit: what a person sent with an answer may be there already.
  await ignoreOwnFolder(r, ws);
  if (!(await tryGit(r, ws, "rev-parse", "--verify", "-q", "HEAD"))) {
    const ignore = r.path.join(ws, ".gitignore");
    if (!(await exists(r, ignore))) await r.machine.call("write_file", { path: ignore, content: ".autopilot/\nnode_modules/\n" });
    await git(r, ws, "add", "-A");
    await git(r, ws, "commit", "-q", "--allow-empty", "-m", "Início do projeto (Auto Pilot)");
  }
  await unionChangelog(r, ws);
}

/** Changelog files every task appends to: git keeps the lines of both sides instead of stopping on a conflict. */
export const UNION_FILES = ["CHANGELOG*", "CHANGES*"];

/**
 * Tasks run side by side and each adds its line under the changelog's "Unreleased"
 * heading, at the same spot: a plain merge always conflicts there, though keeping
 * both lines is the whole answer. A line in .git/info/attributes (never committed,
 * shared by the worktrees) gives those files git's built-in union merge. A merge
 * driver the project's own .gitattributes already sets for them is kept.
 */
async function unionChangelog(r: Remote, ws: string) {
  const set = await tryGit(r, ws, "check-attr", "merge", "--", "CHANGELOG.md");
  if (set === null || !/: merge: unspecified$/.test(set)) return;
  const rel = await tryGit(r, ws, "rev-parse", "--git-path", "info/attributes");
  if (!rel) return;
  const file = r.path.isAbsolute(rel) ? rel : r.path.join(ws, rel);
  await r.machine.call("mkdir", { path: r.path.dirname(file) });
  const cur = (await exists(r, file)) ? (await r.machine.call("read_file", { path: file })).content : "";
  const lines = UNION_FILES.map((f) => `${f} merge=union`).join("\n");
  await r.machine.call("write_file", { path: file, content: `${cur}${cur && !cur.endsWith("\n") ? "\n" : ""}${lines}\n` });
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
export const OWN_DOCS = [
  ...["brief", "codebase", "prd", "architecture", "ux", "ui", "plan"].map((d) => `docs/${d}.md`),
  ...Object.values(DIAGRAM_STEMS).map((d) => `docs/diagrams/${d}.drawio`),
];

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

/** The person's checkout as it is now: branch, tracked files changed (with how) and their diff. */
export async function checkoutChanges(r: Remote, ws: string, max: number) {
  const branch = await currentBranch(r, ws);
  const out = await git(r, ws, "diff", "--name-status", "--no-renames", "HEAD");
  const files = out
    ? out.split("\n").map((l) => {
        const [st, ...rest] = l.split("\t");
        return { path: rest.at(-1)!, status: st!.startsWith("A") ? "added" : st!.startsWith("D") ? "deleted" : "modified" };
      })
    : [];
  return { branch, files, diff: files.length ? await diff(r, ws, "HEAD", max) : "" };
}

export type CheckoutAction = "commit" | "stash" | "discard";

/**
 * What a person chose for the uncommitted changes of their checkout, done by
 * the agent: a commit of the changed tracked files, a stash (git stash list
 * keeps it) or putting them back as they are in HEAD. `files` is what the
 * person saw; nothing happens if the checkout changed since.
 */
export async function settleCheckout(r: Remote, ws: string, o: { action: CheckoutAction; files: string[]; message: string }) {
  const now = await dirtyFiles(r, ws);
  const same = now.length === o.files.length && [...now].sort().every((f, i) => f === [...o.files].sort()[i]);
  if (!same) throw new GitError("as alterações da pasta mudaram desde que você as abriu");
  if (!now.length) return;
  if (o.action === "commit") {
    await git(r, ws, "add", "-u", "--", ...now);
    await git(r, ws, "commit", "-q", "-m", o.message, "--", ...now);
  } else if (o.action === "stash") {
    await git(r, ws, "stash", "push", "-q", "-m", o.message, "--", ...now);
  } else {
    await git(r, ws, "restore", "--source=HEAD", "--staged", "--worktree", "--", ...now);
  }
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

/**
 * The worktree of a task that may have been interrupted: what an earlier attempt
 * left (uncommitted in a worktree that is still there, or committed on the task's
 * branch) stays, and `kept` says so. Without any, a fresh one, reset to `from`.
 */
export async function resumeWorktree(r: Remote, ws: string, name: string, from: string, branch: string) {
  const dir = worktreeDir(r, ws, name);
  if (await exists(r, dir)) await keepWork(r, dir, branch, `${name}: trabalho em andamento`).catch((e) => {
      if (!(e instanceof GitError)) throw e;
    });
  const ahead = Number((await tryGit(r, ws, "rev-list", "--count", `${from}..refs/heads/${branch}`)) ?? 0);
  if (!ahead) return { dir: await addWorktree(r, ws, name, from, branch), kept: false };
  await removeWorktree(r, ws, dir);
  await r.machine.call("mkdir", { path: r.path.join(ws, ".autopilot", "worktrees") });
  await git(r, ws, "worktree", "add", "-q", dir, branch);
  return { dir, kept: true };
}

/** Commits what an interrupted task left in its worktree, so the next attempt goes on from it. False when there is nothing. */
export async function keepWork(r: Remote, dir: string, branch: string, message: string) {
  // Only its own worktree on its own branch: in a broken one, git would answer for the person's checkout.
  // (A machine that does not answer is not a "no": it throws, and the folder stays.)
  const on = await git(r, dir, "symbolic-ref", "--short", "-q", "HEAD").catch((e) => {
    if (e instanceof GitError) return null;
    throw e;
  });
  if (on !== branch) return false;
  // Half a merge is not work to keep: the next attempt does it again.
  if ((await tryGit(r, dir, "rev-parse", "-q", "--verify", "MERGE_HEAD")) !== null) await abortWorktreeMerge(r, dir);
  await git(r, dir, "add", "-A");
  if (!(await git(r, dir, "status", "--porcelain"))) return false;
  await git(r, dir, "commit", "-q", "--no-verify", "-m", message);
  return true;
}

export async function removeWorktree(r: Remote, ws: string, dir: string) {
  if (await exists(r, dir)) await tryGit(r, ws, "worktree", "remove", "--force", dir);
  await tryGit(r, ws, "worktree", "prune");
}

/** Deletes local branches; one that cannot go (checked out somewhere, gone already) is left as it is. */
export async function deleteBranches(r: Remote, ws: string, names: string[]) {
  for (let i = 0; i < names.length; i += 100) {
    const chunk = names.slice(i, i + 100);
    // One command for many: git deletes what it can and complains about the rest.
    if ((await tryGit(r, ws, "branch", "-D", "--", ...chunk)) === null && chunk.length > 1) {
      for (const n of chunk) await tryGit(r, ws, "branch", "-D", "--", n);
    }
  }
}

/** The branches checked out in the project's folder or in any worktree: git will not delete those. */
async function checkedOut(r: Remote, ws: string) {
  const out = (await tryGit(r, ws, "worktree", "list", "--porcelain")) ?? "";
  return new Set(out.split("\n").filter((l) => l.startsWith("branch refs/heads/")).map((l) => l.slice(18)));
}

const listHeads = async (r: Remote, ws: string, ...args: string[]) =>
  ((await tryGit(r, ws, "for-each-ref", "--format=%(refname:short)", ...args)) ?? "").split("\n").filter(Boolean);

/**
 * Auto Pilot's own branches that have nothing left to give: task/<key> already
 * merged into its release or into the base, and release/R<n> already merged into
 * the base and published (`keepReleases`: the ones still open, whose branch may
 * not have a commit yet; null leaves every release branch alone). A branch
 * checked out anywhere stays. `dryRun`: only says which.
 */
export async function pruneOwnBranches(r: Remote, ws: string, o: { base: string; keepReleases: Set<string> | null; dryRun?: boolean }) {
  const [tasks, releases, busy] = await Promise.all([listHeads(r, ws, "refs/heads/task/"), listHeads(r, ws, "refs/heads/release/"), checkedOut(r, ws)]);
  if (!tasks.length && !releases.length) return [];
  const baseRef = `refs/heads/${o.base}`;
  if (!(await tryGit(r, ws, "rev-parse", "--verify", "-q", baseRef))) return [];
  const gone: string[] = [];
  if (tasks.length) {
    const merged = new Set<string>();
    for (const into of [baseRef, ...releases.map((b) => `refs/heads/${b}`)]) {
      for (const b of await listHeads(r, ws, `--merged=${into}`, "refs/heads/task/")) merged.add(b);
    }
    gone.push(...tasks.filter((b) => merged.has(b) && !busy.has(b)));
  }
  if (releases.length && o.keepReleases) {
    const merged = new Set(await listHeads(r, ws, `--merged=${baseRef}`, "refs/heads/release/"));
    gone.push(...releases.filter((b) => merged.has(b) && !busy.has(b) && !o.keepReleases!.has(b)));
  }
  if (!o.dryRun && gone.length) await deleteBranches(r, ws, gone);
  return gone;
}

/** Why the folder cannot change branch: an operation git stopped half way. */
const HALF_DONE: Record<string, string> = {
  merging: "A pasta tem um merge pela metade. Encerre-o antes de mudar de branch.",
  rebasing: "A pasta tem um rebase pela metade. Encerre-o antes de mudar de branch.",
  reverting: "A pasta tem um revert pela metade. Encerre-o antes de mudar de branch.",
  "cherry-picking": "A pasta tem um cherry-pick pela metade. Encerre-o antes de mudar de branch.",
};

/**
 * Ends a merge, rebase, cherry-pick or revert git stopped half way in the folder, without undoing
 * anything: git forgets the operation (`--quit`) and the files stay as they are, to keep or discard.
 */
export async function quitOperation(r: Remote, ws: string, op: "merge" | "rebase" | "cherry-pick" | "revert") {
  await git(r, ws, op, "--quit");
}

/** A name a person may give a new branch: git's rules, and none of the names Auto Pilot keeps for itself. */
export const NEW_BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!\/)(?!.*[/.]$)(?!.*\.lock(\/|$))(?!(release|task)\/)(?!HEAD$)[\w.@+/-]{1,200}$/;

/**
 * Creates a branch from `from` (a branch, remote branch or tag); `checkout`:
 * the project's folder moves to it, carrying its uncommitted changes (git
 * refuses, and nothing changes, if they would be overwritten).
 */
export async function createBranch(r: Remote, ws: string, o: { name: string; from: string; checkout: boolean }) {
  if (!NEW_BRANCH.test(o.name)) throw new GitError("Nome de branch inválido.");
  await git(r, ws, "check-ref-format", "--branch", o.name).catch(() => {
    throw new GitError("Nome de branch inválido.");
  });
  if ((await tryGit(r, ws, "rev-parse", "--verify", "-q", `refs/heads/${o.name}`)) !== null) throw new GitError("Já existe uma branch com esse nome.");
  const start = await tryGit(r, ws, "rev-parse", "--verify", "-q", `${o.from}^{commit}`);
  if (!start) throw new GitError("A branch de origem não existe mais.");
  if (!o.checkout) {
    await git(r, ws, "branch", "--no-track", o.name, start);
    return;
  }
  await git(r, ws, "switch", "-q", "--no-track", "-c", o.name, start).catch((e: Error) => {
    const op = /cannot switch branch while (merging|rebasing|reverting|cherry-picking)/i.exec(e.message);
    if (op) throw new GitError(HALF_DONE[op[1]!.toLowerCase()]!);
    if (/would be overwritten|commit your changes|stash them/i.test(e.message)) {
      throw new GitError("A branch não foi criada: há alterações não salvas na pasta que seriam perdidas. Salve-as num commit ou guarde-as antes.");
    }
    throw e;
  });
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

/**
 * Brings `source` (the release branch, which moved since the task started) into
 * one of Auto Pilot's own worktrees with a real merge. Returns the files left in
 * conflict, with the markers written in them; none: the merge is committed.
 */
export async function mergeIntoWorktree(r: Remote, dir: string, source: string, message: string) {
  const res = await gitRaw(r, dir, "-c", "merge.conflictStyle=diff3", "merge", "--no-ff", "--no-edit", "-q", "-m", message, source);
  const listed = await git(r, dir, "diff", "--name-only", "-z", "--diff-filter=U");
  const files = listed ? listed.split("\0").filter(Boolean) : [];
  if (res.code !== 0 && !files.length) throw new GitError(`git merge: ${(res.stderr || res.stdout).trim().slice(0, 500)}`);
  return files;
}

/** The files among `files` that still hold conflict markers. */
export async function filesWithMarkers(r: Remote, dir: string, files: string[]) {
  if (!files.length) return [];
  const res = await gitRaw(r, dir, "grep", "-l", "--no-index", "-E", "-e", "^(<<<<<<<|>>>>>>>) ", "--", ...files);
  return res.stdout.split("\n").filter(Boolean);
}

/**
 * Commits a merge whose conflicts were resolved in the worktree. When whoever
 * resolved it already committed (no merge in progress anymore), only what is
 * still uncommitted gets a commit of its own, and a clean worktree needs nothing.
 */
export async function finishWorktreeMerge(r: Remote, dir: string, message = "Resolve o conflito") {
  await git(r, dir, "add", "-A");
  if ((await tryGit(r, dir, "rev-parse", "-q", "--verify", "MERGE_HEAD")) !== null) {
    await git(r, dir, "commit", "-q", "--no-verify", "--no-edit");
    return;
  }
  if (await git(r, dir, "diff", "--cached", "--name-only")) await git(r, dir, "commit", "-q", "--no-verify", "-m", message);
}

/** Gives up a merge in progress: the worktree goes back to the task's own commit. */
export async function abortWorktreeMerge(r: Remote, dir: string) {
  await tryGit(r, dir, "merge", "--abort");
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

// ── Conflicts a person resolves in the web UI ──

/** One side of a conflicting stretch, as lines. `base` is the code both sides started from (null when unknown). */
export type ConflictSegment = { same: string[] } | { ours: string[]; base: string[] | null; theirs: string[] };

/**
 * A file in conflict. "content": both sides changed the same lines of a text
 * file (segments to choose from); "file": the choice is the whole file (one
 * side deleted it, it is binary or too big to show).
 */
export interface ConflictFile {
  path: string;
  kind: "content" | "file";
  ours: boolean;
  theirs: boolean;
  segments?: ConflictSegment[];
}

export interface Conflict {
  target: string;
  source: string;
  files: ConflictFile[];
}

/** A choice for one file: its final text, or one side as it is (that side may have deleted it). */
export type ConflictChoice = { path: string; content: string } | { path: string; take: "ours" | "theirs" };

/** A branch name, or a full ref (refs/remotes/origin/main) as it is. */
const refOf = (name: string) => (name.startsWith("refs/") ? name : `refs/heads/${name}`);

const MAX_CONFLICT_FILE = 300_000;
const MAX_CONFLICT_FILES = 40;

async function gitRaw(r: Remote, cwd: string, ...args: string[]) {
  return r.machine.call(
    "exec",
    { argv: ["git", ...args], cwd, env: trustFolder(cwd), timeoutMs: 5 * 60 * 1000, maxOutput: 10_000_000 },
    { signal: r.signal },
  );
}

/** Splits text with diff3 conflict markers into what both sides share and what they disagree on. */
export function parseConflictMarkers(text: string): ConflictSegment[] | null {
  const out: ConflictSegment[] = [];
  let same: string[] = [];
  let cur: { ours: string[]; base: string[] | null; theirs: string[] } | null = null;
  let part: "ours" | "base" | "theirs" = "ours";
  for (const line of text.split("\n")) {
    if (!cur && line.startsWith("<<<<<<< ")) {
      if (same.length) out.push({ same });
      same = [];
      cur = { ours: [], base: null, theirs: [] };
      part = "ours";
    } else if (cur && part === "ours" && line.startsWith("||||||| ")) {
      cur.base = [];
      part = "base";
    } else if (cur && part !== "theirs" && line === "=======") {
      part = "theirs";
    } else if (cur && part === "theirs" && line.startsWith(">>>>>>> ")) {
      out.push(cur);
      cur = null;
    } else if (cur) {
      (part === "base" ? cur.base! : cur[part]).push(line);
    } else same.push(line);
  }
  if (cur) return null; // unbalanced markers: not something to choose from line by line
  if (same.length) out.push({ same });
  return out.some((s) => !("same" in s)) ? out : null;
}

/**
 * What conflicts when `source` is merged into `target`, read without touching
 * any checkout. No files: the merge has no conflict (anymore).
 */
export async function readConflict(r: Remote, ws: string, target: string, source: string): Promise<Conflict> {
  const t = await head(r, ws, refOf(target));
  const s = await head(r, ws, refOf(source));
  const res = await gitRaw(r, ws, "-c", "merge.conflictStyle=diff3", "merge-tree", "--write-tree", "-z", t, s);
  if (res.code === 0) return { target: t, source: s, files: [] };
  if (res.code !== 1) throw new GitError(`git merge-tree: ${(res.stderr || res.stdout).trim().slice(0, 500)}`);
  const parts = res.stdout.split("\0");
  const tree = parts[0]!;
  const stages = new Map<string, Set<number>>();
  for (const entry of parts.slice(1)) {
    if (!entry) break; // the file list ends with an empty entry; messages follow
    const m = entry.match(/^\d{6} [0-9a-f]+ ([123])\t([\s\S]+)$/);
    if (!m) continue;
    if (!stages.has(m[2]!)) stages.set(m[2]!, new Set());
    stages.get(m[2]!)!.add(Number(m[1]));
  }
  const files: ConflictFile[] = [];
  for (const [path, st] of [...stages].slice(0, MAX_CONFLICT_FILES)) {
    const f: ConflictFile = { path, kind: "file", ours: st.has(2), theirs: st.has(3) };
    if (f.ours && f.theirs) {
      const blob = await gitRaw(r, ws, "cat-file", "-p", `${tree}:${path}`);
      const text = blob.code === 0 ? blob.stdout : "";
      if (text && text.length <= MAX_CONFLICT_FILE && !text.includes("\0")) {
        const segments = parseConflictMarkers(text);
        if (segments) Object.assign(f, { kind: "content", segments });
      }
    }
    files.push(f);
  }
  return { target: t, source: s, files };
}

/**
 * Merges `source` into `target` with a person's choices for the files in
 * conflict, in a worktree of Auto Pilot's own (the person's checkout is never
 * touched). Refuses when either branch moved since the conflict was read.
 * Returns the merge commit and what the source branch itself changed.
 */
export async function resolveConflict(
  r: Remote,
  ws: string,
  o: {
    target: string;
    source: string;
    expect: { target: string; source: string };
    choices: ConflictChoice[];
    message: string;
    name: string;
    /** Moves the target to the merge (default: update-ref, for a branch no checkout has). */
    advance?: (to: string, from: string) => Promise<void>;
  },
) {
  return withLock(r, ws, async () => {
    const t = await head(r, ws, refOf(o.target));
    const s = await head(r, ws, refOf(o.source));
    if (t !== o.expect.target || s !== o.expect.source) throw new GitError("o código mudou desde que o conflito foi aberto");
    const dir = await addWorktree(r, ws, o.name, t);
    try {
      await gitRaw(r, dir, "merge", "--no-ff", "--no-commit", "-q", s);
      const listed = await git(r, dir, "diff", "--name-only", "-z", "--diff-filter=U");
      const unmerged = new Set(listed ? listed.split("\0").filter(Boolean) : []);
      const chosen = new Map(o.choices.map((c) => [c.path, c]));
      const missing = [...unmerged].filter((p) => !chosen.has(p));
      if (missing.length) throw new GitError(`faltou escolher o que fica em ${missing.slice(0, 3).join(", ")}`);
      for (const [path, c] of chosen) {
        if (!unmerged.has(path)) throw new GitError(`${path} não está em conflito`);
        if ("content" in c) {
          await r.machine.call("write_file", { path: r.path.join(dir, path), content: c.content });
          await git(r, dir, "add", "--", path);
          continue;
        }
        const st = await git(r, dir, "ls-files", "-u", "--", path);
        const has = st.split("\n").some((l) => l.split("\t")[0]!.endsWith(c.take === "ours" ? " 2" : " 3"));
        if (has) {
          await git(r, dir, "checkout", `--${c.take}`, "--", path);
          await git(r, dir, "add", "--", path);
        } else await git(r, dir, "rm", "-q", "--", path);
      }
      await git(r, dir, "commit", "-q", "--no-verify", "-m", o.message);
      const merged = await head(r, dir);
      if (o.advance) await o.advance(merged, t);
      else await git(r, ws, "update-ref", `refs/heads/${o.target}`, merged, t);
      const names = await git(r, ws, "diff", "--name-only", `${t}...${s}`);
      return { commit: merged, files: names ? names.split("\n") : [], patch: await diff(r, ws, `${t}...${s}`, MAX_DIFF) };
    } finally {
      await removeWorktree(r, ws, r.path.join(ws, ".autopilot", "worktrees", o.name));
    }
  });
}

// ── What changed in a folder or between commits, file by file ──

/** One changed file: A added, M modified, D deleted, R renamed (from `from`), with its lines added and removed. */
export interface FileChange {
  path: string;
  status: "A" | "M" | "D" | "R";
  from?: string;
  add: number;
  del: number;
  binary?: boolean;
  /** The machine does not let this file be read (named like a secret). */
  denied?: boolean;
}

/** Untracked files read whole to show them as new: at most this many, and this many bytes each. */
const UNTRACKED_MAX = 200;
const UNTRACKED_BYTES = 256 * 1024;

/**
 * Files changed from `base` (a commit, or a range like "a...b" when `live` is false) and their
 * diff, cut at `max`. `live`: the folder as it is on disk now, uncommitted work and new files
 * included (git's index stays as it is). `only`: just that file.
 */
export async function folderChanges(r: Remote, dir: string, base: string, o: { live: boolean; max: number; only?: string }) {
  const tail = o.only ? ["--", o.only] : [];
  const status = await git(r, dir, "diff", "--name-status", "-z", "-M", base, ...tail);
  const counts = await git(r, dir, "diff", "--numstat", "-z", "-M", base, ...tail);
  const files = mergeStatus(status, counts);
  let patch = files.length ? await git(r, dir, "diff", "--no-color", "--no-ext-diff", "-M", base, ...tail) : "";
  if (o.live) {
    const listed = await git(r, dir, "ls-files", "-z", "--others", "--exclude-standard", ...tail);
    const fresh = listed ? listed.split("\0").filter(Boolean) : [];
    for (const path of fresh.slice(0, UNTRACKED_MAX)) {
      const f: FileChange = { path, status: "A", add: 0, del: 0 };
      files.push(f);
      if (patch.length > o.max) continue;
      try {
        const res = await r.machine.call("read_file", { path: r.path.join(dir, ...path.split("/")), maxBytes: UNTRACKED_BYTES }, { signal: r.signal });
        const lines = res.content ? res.content.replace(/\n$/, "").split("\n") : [];
        f.add = lines.length;
        patch += `${patch && !patch.endsWith("\n") ? "\n" : ""}diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n`;
        if (lines.length) patch += `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n`;
      } catch (e) {
        // Protected (a secret), binary or too large on the machine: listed, without content.
        if ((e as { denied?: boolean }).denied) f.denied = true;
        else f.binary = true;
        patch += `${patch && !patch.endsWith("\n") ? "\n" : ""}diff --git a/${path} b/${path}\nnew file mode 100644\nBinary files /dev/null and b/${path} differ\n`;
      }
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  patch = patch.replace(/\n+$/, "");
  const diff = patch.length > o.max ? `${patch.slice(0, o.max)}\n\n[… diff cortado: ${patch.length - o.max} caracteres a mais]` : patch;
  return { files, diff };
}

/** `git diff --name-status -z` and `--numstat -z` of the same diff, joined by file. */
export function mergeStatus(status: string, counts: string): FileChange[] {
  const files: FileChange[] = [];
  const st = status.split("\0");
  for (let i = 0; i < st.length; ) {
    const code = st[i++];
    if (!code) continue;
    const k = code[0];
    if (k === "R" || k === "C") {
      const from = st[i++]!, to = st[i++]!;
      files.push(k === "R" ? { path: to, from, status: "R", add: 0, del: 0 } : { path: to, status: "A", add: 0, del: 0 });
    } else {
      const path = st[i++]!;
      files.push({ path, status: k === "A" ? "A" : k === "D" ? "D" : "M", add: 0, del: 0 });
    }
  }
  const byPath = new Map(files.map((f) => [f.path, f]));
  const nc = counts.split("\0");
  for (let i = 0; i < nc.length; ) {
    const head = nc[i++];
    if (!head) continue;
    const [a, d, name] = head.split("\t");
    // A rename: the names follow in their own fields.
    const path = name ? name : (i++, nc[i++]!);
    const f = byPath.get(path);
    if (!f) continue;
    if (a === "-") f.binary = true;
    else {
      f.add = Number(a) || 0;
      f.del = Number(d) || 0;
    }
  }
  return files;
}

/** Where a task's own changes start in its worktree: where it meets its release (the task's commit and later catch-ups do not count). */
export async function taskStart(r: Remote, dir: string, releaseSeq: number | null | undefined) {
  if (releaseSeq) {
    const at = await tryGit(r, dir, "merge-base", "HEAD", `refs/heads/release/R${releaseSeq}`);
    if (at) return at;
  }
  return (await tryGit(r, dir, "rev-parse", "--verify", "-q", "HEAD")) ?? EMPTY_TREE;
}

/** Git's empty tree: what a folder without commits is compared with. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
