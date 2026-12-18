/**
 * The project's base branch against its remote (origin), on the machine:
 * where they stand, and what a person can do about it from the app: bring
 * the remote's commits in (fast-forward only), join both sides when they
 * diverged (a merge, never a rebase), and send the base and its release tags
 * (a push, never forced). Before a release starts, the base also catches up
 * with the remote by itself, when that is a fast-forward.
 *
 * Fetches read only the base branch, without tags (a tag Auto Pilot made
 * locally never clashes with the remote's), and run outside the workspace
 * lock, so tasks keep integrating meanwhile. Moving the base is a
 * compare-and-swap inside the lock, and never touches the person's files
 * unless their checkout is on the base and clean.
 */
import { currentBranch, detectBase, dirtyFiles, git, GitError, head, readConflict, resolveConflict, type Remote, trustFolder, withLock } from "./git.js";

/** Where the base branch stands against the remote. */
export interface RepoStatus {
  /** The folder is a git repository with a commit. */
  repo: boolean;
  /** It has a remote called origin. */
  remote: boolean;
  base: string;
  /** The branch checked out in the project's folder (null: detached). */
  branch: string | null;
  /** The remote has the base branch (false: it was never sent). */
  remoteBranch: boolean;
  /** Commits only on the local base, and only on the remote's. */
  ahead: number;
  behind: number;
  /** Release tags (v*) on the local base that the remote does not have yet. */
  releases: number;
  /** The checkout is on the base and has uncommitted changes to tracked files. */
  dirty: boolean;
  /** When the remote was last read, and why that failed (null: it worked). */
  fetchedAt: string | null;
  fetchError: string | null;
}

const remoteRef = (base: string) => `refs/remotes/origin/${base}`;

async function tryGit(r: Remote, cwd: string, ...args: string[]) {
  try {
    return await git(r, cwd, ...args);
  } catch {
    return null;
  }
}

/** Why the remote could not be read or written, in words a person can act on. */
export function explainRemoteError(msg: string) {
  if (/host key verification failed/i.test(msg)) return "O servidor do repositório remoto ainda não é conhecido na máquina do agente. Conecte-se uma vez por SSH lá para aceitá-lo.";
  if (/permission denied \(publickey|could not read username|authentication failed|terminal prompts disabled|invalid username or password|repository not found/i.test(msg)) {
    return "A máquina do agente não tem acesso ao repositório remoto. Configure lá a credencial do git (chave SSH no ssh-agent ou gh auth login).";
  }
  if (/could not resolve host|connection timed out|network is unreachable|connection refused|operation timed out|timed out/i.test(msg)) {
    return "Não foi possível falar com o repositório remoto a partir da máquina do agente.";
  }
  if (/non-fast-forward|fetch first|\[rejected\]/i.test(msg)) return "O remoto recebeu commits novos. Atualize antes de enviar.";
  if (/protected branch|GH006|pre-receive hook declined/i.test(msg)) return "O remoto recusou o envio direto para esta branch (branch protegida).";
  if (/risky commands are refused/i.test(msg)) return "A máquina do agente não permite enviar para o remoto (comandos arriscados recusados).";
  return msg.replace(/^git \w+: /, "").slice(0, 500);
}

/** Runs git against the remote: a short timeout, and never waits for a password or a prompt. */
async function remoteGit(r: Remote, cwd: string, args: string[], o: { approved?: boolean; timeoutMs?: number } = {}) {
  const res = await r.machine.call(
    "exec",
    {
      argv: ["git", ...args],
      cwd,
      env: { ...trustFolder(cwd), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
      timeoutMs: o.timeoutMs ?? 120_000,
      maxOutput: 200_000,
      approved: !!o.approved,
    },
    { signal: r.signal },
  );
  if (res.code !== 0) throw new GitError(explainRemoteError(`${res.stderr}\n${res.stdout}`.trim() || `exit ${res.code}`));
  return res.stdout.trim();
}

/** When each project's remote was last read (kept in memory: a restart only reads it again). */
const fetched = new Map<string, { at: number; base: string; error: string | null }>();
const FETCH_EVERY_MS = 5 * 60 * 1000;

const hasRemote = async (r: Remote, ws: string) => (await tryGit(r, ws, "config", "--get", "remote.origin.url")) !== null;

/**
 * Reads the remote's base branch into origin/<base>. False when the remote does
 * not have that branch (it was never sent); throws when the remote can't be read.
 */
export async function fetchBase(r: Remote, ws: string, base: string, timeoutMs = 120_000) {
  try {
    await remoteGit(r, ws, ["fetch", "--no-tags", "--quiet", "origin", `+refs/heads/${base}:${remoteRef(base)}`], { timeoutMs });
    return true;
  } catch (e) {
    if (/couldn't find remote ref|could not find remote ref/i.test((e as Error).message)) return false;
    throw e;
  }
}

async function readRemote(key: string, r: Remote, ws: string, base: string, timeoutMs?: number) {
  try {
    await fetchBase(r, ws, base, timeoutMs);
    fetched.set(key, { at: Date.now(), base, error: null });
  } catch (e) {
    fetched.set(key, { at: Date.now(), base, error: (e as Error).message });
  }
}

/**
 * The branches a person can pick as the base: the local ones and those only
 * the remote has (as last read), without Auto Pilot's own release and task
 * branches. `detected` is the one used when none is picked.
 */
export async function listBranches(r: Remote, ws: string): Promise<{ branches: string[]; detected: string }> {
  const detected = await detectBase(r, ws);
  const refs = (await tryGit(r, ws, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes/origin")) ?? "";
  const names = new Set<string>();
  for (const ref of refs.split("\n")) {
    const name = ref.startsWith("refs/heads/") ? ref.slice(11) : ref.startsWith("refs/remotes/origin/") ? ref.slice(20) : "";
    if (!name || name === "HEAD" || /^(release|task)\//.test(name)) continue;
    names.add(name);
  }
  const branches = [...names].sort((a, b) => a.localeCompare(b));
  return { branches, detected };
}

/**
 * Where the base stands. Reads the remote first when `refresh` is set or the
 * last read is older than five minutes; a failed read keeps the last known
 * state and says why.
 */
export async function repoStatus(r: Remote, ws: string, o: { key: string; base?: string; refresh?: boolean }): Promise<RepoStatus> {
  const none: RepoStatus = { repo: false, remote: false, base: o.base ?? "", branch: null, remoteBranch: false, ahead: 0, behind: 0, releases: 0, dirty: false, fetchedAt: null, fetchError: null };
  if ((await tryGit(r, ws, "rev-parse", "--verify", "-q", "HEAD")) === null) return none;
  const base = o.base || (await detectBase(r, ws));
  const branch = await currentBranch(r, ws);
  const status: RepoStatus = { ...none, repo: true, base, branch };
  if ((await tryGit(r, ws, "rev-parse", "--verify", "-q", `refs/heads/${base}`)) === null) return status;
  if (!(await hasRemote(r, ws))) return status;
  status.remote = true;
  const last = fetched.get(o.key);
  if (o.refresh || !last || last.base !== base || Date.now() - last.at > FETCH_EVERY_MS) await readRemote(o.key, r, ws, base, 60_000);
  const f = fetched.get(o.key)!;
  status.fetchedAt = new Date(f.at).toISOString();
  status.fetchError = f.error;
  status.remoteBranch = (await tryGit(r, ws, "rev-parse", "--verify", "-q", remoteRef(base))) !== null;
  if (status.remoteBranch) {
    const [ahead, behind] = (await git(r, ws, "rev-list", "--left-right", "--count", `refs/heads/${base}...${remoteRef(base)}`)).split(/\s+/).map(Number);
    status.ahead = ahead ?? 0;
    status.behind = behind ?? 0;
  } else status.ahead = Number(await git(r, ws, "rev-list", "--count", `refs/heads/${base}`));
  if (status.ahead) {
    const tags = await git(r, ws, "tag", "-l", "v*", "--merged", `refs/heads/${base}`, ...(status.remoteBranch ? ["--no-merged", remoteRef(base)] : []));
    status.releases = tags ? tags.split("\n").length : 0;
  }
  status.dirty = branch === base && (await dirtyFiles(r, ws)).length > 0;
  return status;
}

/** The checkout is on the base and has uncommitted changes: the person settles them first ("Resolver alterações"). */
export class DirtyCheckoutError extends GitError {}

/**
 * Moves the base branch from `from` to `to` (a commit that has `from` in its
 * history). When the person's checkout is on the base, their files follow by
 * fast-forward, and only if they have no uncommitted changes; when the base is
 * open in another worktree of theirs, nothing moves.
 */
async function advanceBase(r: Remote, ws: string, base: string, to: string, from: string) {
  if ((await currentBranch(r, ws)) === base) {
    if ((await dirtyFiles(r, ws)).length) throw new DirtyCheckoutError("a pasta do projeto tem alterações não salvas");
    if ((await head(r, ws)) !== from) throw new GitError("a branch mudou enquanto era atualizada; tente de novo");
    await git(r, ws, "merge", "--ff-only", "-q", to);
    return;
  }
  const list = await git(r, ws, "worktree", "list", "--porcelain");
  const elsewhere = list.split("\n\n").some((w) => w.split("\n").includes(`branch refs/heads/${base}`));
  if (elsewhere) throw new GitError(`a branch ${base} está aberta em outra pasta de trabalho; atualize por lá`);
  await git(r, ws, "update-ref", `refs/heads/${base}`, to, from);
}

export type PullResult = "updated" | "current" | "diverged" | "no_remote_branch";

/** Brings the remote's commits into the base, only by fast-forward. */
export async function pullBase(r: Remote, ws: string, key: string, base: string): Promise<{ result: PullResult; commits: number }> {
  if (!(await hasRemote(r, ws))) throw new GitError("o projeto não tem repositório remoto");
  const found = await fetchBase(r, ws, base);
  fetched.set(key, { at: Date.now(), base, error: null });
  if (!found) return { result: "no_remote_branch", commits: 0 };
  return withLock(r, ws, async () => {
    const local = await head(r, ws, `refs/heads/${base}`);
    const theirs = await head(r, ws, remoteRef(base));
    if (local === theirs || (await isAncestor(r, ws, theirs, local))) return { result: "current" as const, commits: 0 };
    if (!(await isAncestor(r, ws, local, theirs))) return { result: "diverged" as const, commits: 0 };
    const commits = Number(await git(r, ws, "rev-list", "--count", `${local}..${theirs}`));
    await advanceBase(r, ws, base, theirs, local);
    return { result: "updated" as const, commits };
  });
}

const isAncestor = async (r: Remote, ws: string, a: string, b: string) => (await tryGit(r, ws, "merge-base", "--is-ancestor", a, b)) !== null;

/**
 * Joins the local base and the remote's when both moved: a merge commit with
 * both as parents (history is never rewritten), made without a checkout. On
 * conflict nothing changes and `conflict` is set: the person picks what stays
 * (baseConflict / resolveBaseConflict).
 */
export async function mergeBase(r: Remote, ws: string, key: string, base: string, who: string) {
  if (!(await hasRemote(r, ws))) throw new GitError("o projeto não tem repositório remoto");
  if (!(await fetchBase(r, ws, base))) throw new GitError(`o remoto não tem a branch ${base}`);
  fetched.set(key, { at: Date.now(), base, error: null });
  return withLock(r, ws, async () => {
    if ((await currentBranch(r, ws)) === base && (await dirtyFiles(r, ws)).length) throw new DirtyCheckoutError("a pasta do projeto tem alterações não salvas");
    const local = await head(r, ws, `refs/heads/${base}`);
    const theirs = await head(r, ws, remoteRef(base));
    if (await isAncestor(r, ws, theirs, local)) return { conflict: false, commit: local };
    if (await isAncestor(r, ws, local, theirs)) {
      await advanceBase(r, ws, base, theirs, local);
      return { conflict: false, commit: theirs };
    }
    const res = await r.machine.call(
      "exec",
      { argv: ["git", "merge-tree", "--write-tree", local, theirs], cwd: ws, env: trustFolder(ws), timeoutMs: 5 * 60 * 1000, maxOutput: 5_000_000 },
      { signal: r.signal },
    );
    if (res.code === 1) return { conflict: true, commit: null };
    if (res.code !== 0) throw new GitError(`git merge-tree: ${(res.stderr || res.stdout).trim().slice(0, 500)}`);
    const tree = res.stdout.trim().split("\n")[0]!;
    const commit = await git(r, ws, "commit-tree", tree, "-p", local, "-p", theirs, "-m", mergeMessage(base, who));
    await advanceBase(r, ws, base, commit, local);
    return { conflict: false, commit };
  });
}

const mergeMessage = (base: string, who: string) => `Junta ${base} com o remoto (${who}, pelo Auto Pilot)`;

/** What conflicts between the local base ("ours") and the remote's ("theirs"), read without touching any checkout. */
export const baseConflict = (r: Remote, ws: string, base: string) => readConflict(r, ws, base, remoteRef(base));

/** Joins both sides with a person's choice for each file in conflict, in a worktree of Auto Pilot's own. */
export async function resolveBaseConflict(
  r: Remote,
  ws: string,
  o: { base: string; expect: { target: string; source: string }; choices: Parameters<typeof resolveConflict>[2]["choices"]; who: string },
) {
  if ((await currentBranch(r, ws)) === o.base && (await dirtyFiles(r, ws)).length) throw new DirtyCheckoutError("a pasta do projeto tem alterações não salvas");
  return resolveConflict(r, ws, {
    target: o.base,
    source: remoteRef(o.base),
    expect: o.expect,
    choices: o.choices,
    message: mergeMessage(o.base, o.who),
    name: "resolve-base",
    advance: (to, from) => advanceBase(r, ws, o.base, to, from),
  });
}

/**
 * Sends the base and the release tags on it to the remote. Never forced: when
 * the remote moved, it refuses and the person updates first. A push is a risky
 * command, so this runs only from a person's click (`approved`).
 */
export async function pushBase(r: Remote, ws: string, key: string, base: string) {
  if (!(await hasRemote(r, ws))) throw new GitError("o projeto não tem repositório remoto");
  await remoteGit(r, ws, ["push", "--follow-tags", "--porcelain", "origin", `refs/heads/${base}:refs/heads/${base}`], { approved: true, timeoutMs: 5 * 60 * 1000 });
  fetched.set(key, { at: Date.now(), base, error: null });
  // The push also moved origin/<base> here; read it again in case the remote had more.
  await fetchBase(r, ws, base).catch(() => {});
}

/**
 * Before a release starts: the base catches up with the remote when that is a
 * fast-forward. Anything else (no remote, diverged, uncommitted changes, no
 * network) leaves it as it is and only says so in the step's log.
 */
export async function catchUpBase(r: Remote, ws: string, base: string | undefined, log: (m: string) => void) {
  try {
    if ((await tryGit(r, ws, "rev-parse", "--verify", "-q", "HEAD")) === null || !(await hasRemote(r, ws))) return;
    const b = base || (await detectBase(r, ws));
    if (!(await fetchBase(r, ws, b, 60_000))) return;
    const out = await withLock(r, ws, async () => {
      const local = await tryGit(r, ws, "rev-parse", "--verify", "-q", `refs/heads/${b}`);
      if (!local) return "sem branch local";
      const theirs = await head(r, ws, remoteRef(b));
      if (local === theirs || (await isAncestor(r, ws, theirs, local))) return null;
      if (!(await isAncestor(r, ws, local, theirs))) return `${b} local e o remoto divergiram; a release parte da ${b} local`;
      await advanceBase(r, ws, b, theirs, local);
      return `${b} atualizada com o remoto (${theirs.slice(0, 10)})`;
    });
    if (out) log(out);
  } catch (e) {
    log(`${base ?? "base"} não foi atualizada com o remoto: ${(e as Error).message}`);
  }
}
