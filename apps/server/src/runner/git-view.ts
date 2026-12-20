/**
 * The project's repository as a developer reads it, from the project's Git
 * page: where the checkout is (branch, uncommitted work, an operation half
 * done), its branches against their upstream and the base, recent tags and
 * stashes, the history of every branch (with parents, so the page can draw
 * forks and merges) and one commit in full. Read only: nothing here changes
 * the repository or reads the remote (the overview's line does that).
 */
import { detectBase, folderChanges, git, type Remote } from "./git.js";

const US = "\x1f";
const RS = "\x1e";

async function tryGit(r: Remote, cwd: string, ...args: string[]) {
  try {
    return await git(r, cwd, ...args);
  } catch {
    return null;
  }
}

export interface GitBranch {
  /** Full ref (refs/heads/main, refs/remotes/origin/main): what the history filter takes. */
  ref: string;
  name: string;
  remote: boolean;
  current: boolean;
  /** The upstream it tracks (origin/main) and how far it is from it. */
  upstream: string | null;
  ahead: number;
  behind: number;
  /** The upstream branch no longer exists on the remote (as last read). */
  gone: boolean;
  /** Against the base branch: commits only here, and only there (null: unknown). */
  baseAhead: number | null;
  baseBehind: number | null;
  /** Everything here is already in the base. */
  merged: boolean;
  /** Its last commit. */
  date: string;
  author: string;
  subject: string;
  /** One of Auto Pilot's own branches (release/R<n>, task/<key>). */
  own: boolean;
}

export interface GitOverview {
  base: string;
  /** The branch checked out in the project's folder (null: detached). */
  branch: string | null;
  head: string;
  /** Where the checked out branch stands against its upstream. */
  upstream: { name: string; ahead: number; behind: number } | null;
  /** Files staged, changed but not staged, new (untracked) and in conflict. */
  status: { staged: number; changed: number; untracked: number; conflicted: number };
  /** A merge, rebase, cherry-pick or revert stopped half way in the checkout. */
  operation: "merge" | "rebase" | "cherry-pick" | "revert" | null;
  stashes: { name: string; date: string; message: string }[];
  branches: GitBranch[];
  tags: { name: string; date: string; ref: string }[];
  /** origin's address, without any user or password in it. */
  remoteUrl: string | null;
  commits: number;
}

/** A remote's address without credentials (https://user:token@host/x → https://host/x). */
export function cleanUrl(url: string) {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, "$1");
}

/** `git status --porcelain=v2 --branch -z`: the branch lines and how many files are in each state. */
export function parseStatus(out: string) {
  const status = { staged: 0, changed: 0, untracked: 0, conflicted: 0 };
  let upstream: string | null = null, ahead = 0, behind = 0;
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i]!;
    if (!line) continue;
    if (line.startsWith("# branch.upstream ")) upstream = line.slice(18);
    else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) [ahead, behind] = [Number(m[1]), Number(m[2])];
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
      const xy = line.slice(2, 4);
      if (xy[0] !== ".") status.staged++;
      if (xy[1] !== ".") status.changed++;
      // A rename carries its old name in the next field.
      if (line.startsWith("2 ")) i++;
    } else if (line.startsWith("u ")) status.conflicted++;
    else if (line.startsWith("? ")) status.untracked++;
  }
  return { status, upstream: upstream ? { name: upstream, ahead, behind } : null };
}

/** `%(upstream:track,nobracket)`: "ahead 1, behind 2", "gone" or nothing. */
export function parseTrack(track: string) {
  const ahead = /ahead (\d+)/.exec(track), behind = /behind (\d+)/.exec(track);
  return { ahead: ahead ? Number(ahead[1]) : 0, behind: behind ? Number(behind[1]) : 0, gone: track.trim() === "gone" };
}

const OWN = /^(release|task)\//;

async function operation(r: Remote, ws: string): Promise<GitOverview["operation"]> {
  const gitDir = await tryGit(r, ws, "rev-parse", "--absolute-git-dir");
  if (!gitDir) return null;
  const has = async (name: string) => (await r.machine.call("stat", { path: r.path.join(gitDir, name) }).catch(() => ({ exists: false }))).exists;
  const [merge, rm, ra, cp, rv] = await Promise.all(["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"].map(has));
  return rm || ra ? "rebase" : merge ? "merge" : cp ? "cherry-pick" : rv ? "revert" : null;
}

/** Everything the Git page shows beside the history. Null when the folder is not a repository with a commit. */
export async function gitOverview(r: Remote, ws: string, savedBase?: string): Promise<GitOverview | null> {
  const head = await tryGit(r, ws, "rev-parse", "--verify", "-q", "HEAD");
  if (!head) return null;
  const base = savedBase || (await detectBase(r, ws));
  const [statusOut, branch, refsOut, tagsOut, stashOut, url, count, op] = await Promise.all([
    git(r, ws, "status", "--porcelain=v2", "--branch", "-z"),
    tryGit(r, ws, "symbolic-ref", "--short", "-q", "HEAD"),
    git(
      r,
      ws,
      "for-each-ref",
      `--format=%(refname)${US}%(upstream:short)${US}%(upstream:track,nobracket)${US}%(committerdate:iso-strict)${US}%(authorname)${US}%(subject)${US}%(HEAD)${US}%(symref)`,
      "refs/heads",
      "refs/remotes",
    ),
    tryGit(r, ws, "for-each-ref", "--sort=-creatordate", "--count=20", `--format=%(refname)${US}%(creatordate:iso-strict)`, "refs/tags"),
    tryGit(r, ws, "stash", "list", `--format=%gd${US}%cI${US}%gs`),
    tryGit(r, ws, "config", "--get", "remote.origin.url"),
    tryGit(r, ws, "rev-list", "--count", "HEAD"),
    operation(r, ws),
  ]);
  const { status, upstream } = parseStatus(statusOut);

  const branches: GitBranch[] = [];
  for (const line of refsOut.split("\n")) {
    if (!line) continue;
    const [ref, up, track, date, author, subject, mark, symref] = line.split(US);
    // origin/HEAD only points at another branch.
    if (!ref || symref) continue;
    const remote = ref.startsWith("refs/remotes/");
    const name = remote ? ref.slice(13) : ref.slice(11);
    const t = parseTrack(track ?? "");
    branches.push({
      ref,
      name,
      remote,
      current: mark === "*",
      upstream: up || null,
      ahead: t.ahead,
      behind: t.behind,
      gone: t.gone,
      baseAhead: null,
      baseBehind: null,
      merged: false,
      date: date ?? "",
      author: author ?? "",
      subject: subject ?? "",
      own: OWN.test(remote ? name.replace(/^[^/]+\//, "") : name),
    });
  }
  await compareWithBase(r, ws, base, branches);
  branches.sort((a, b) => Number(b.current) - Number(a.current) || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

  const tags = (tagsOut ?? "")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [ref, date] = l.split(US);
      return { ref: ref!, name: ref!.slice(10), date: date ?? "" };
    });
  const stashes = (stashOut ?? "")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [name, date, message] = l.split(US);
      return { name: name!, date: date ?? "", message: message ?? "" };
    });
  return {
    base,
    branch,
    head,
    upstream: branch ? upstream : null,
    status,
    operation: op,
    stashes,
    branches,
    tags,
    remoteUrl: url ? cleanUrl(url) : null,
    commits: Number(count) || 0,
  };
}

/**
 * How far each branch is from the base. Git 2.41+ answers for all of them in
 * one command; an older git only says which are already merged into it.
 */
async function compareWithBase(r: Remote, ws: string, base: string, branches: GitBranch[]) {
  const baseRef = `refs/heads/${base}`;
  if (!(await tryGit(r, ws, "rev-parse", "--verify", "-q", baseRef))) return;
  const byRef = new Map(branches.map((b) => [b.ref, b]));
  const ab = await tryGit(r, ws, "for-each-ref", `--format=%(refname)${US}%(ahead-behind:${baseRef})`, "refs/heads", "refs/remotes");
  if (ab && !ab.includes("%(ahead-behind")) {
    for (const line of ab.split("\n")) {
      const [ref, counts] = line.split(US);
      const b = byRef.get(ref ?? "");
      const m = /^(\d+) (\d+)$/.exec((counts ?? "").trim());
      if (!b || !m) continue;
      b.baseAhead = Number(m[1]);
      b.baseBehind = Number(m[2]);
      b.merged = b.baseAhead === 0;
    }
    return;
  }
  const merged = await tryGit(r, ws, "for-each-ref", "--format=%(refname)", `--merged=${baseRef}`, "refs/heads", "refs/remotes");
  for (const ref of (merged ?? "").split("\n")) {
    const b = byRef.get(ref);
    if (b) b.merged = true;
  }
}

export interface GitCommit {
  hash: string;
  parents: string[];
  author: string;
  email: string;
  date: string;
  subject: string;
  /** Branches, tags and HEAD pointing at it, as git decorates them (full ref names). */
  refs: string[];
}

/** One commit per record: hash, parents, author, e-mail, date, subject, decorations. */
const LOG_FORMAT = `--format=%H${US}%P${US}%an${US}%ae${US}%aI${US}%s${US}%D${RS}`;

export function parseLog(out: string): GitCommit[] {
  return out
    .split(RS)
    .map((x) => x.replace(/^\n/, ""))
    .filter(Boolean)
    .map((rec) => {
      const [hash, parents, author, email, date, subject, refs] = rec.split(US);
      return {
        hash: hash!,
        parents: parents ? parents.split(" ").filter(Boolean) : [],
        author: author ?? "",
        email: email ?? "",
        date: date ?? "",
        subject: subject ?? "",
        refs: refs ? refs.split(", ").map((s) => s.trim()).filter(Boolean) : [],
      };
    });
}

/** A ref the history may be filtered by: a branch, a remote branch or a tag. */
export const LOG_REF = /^refs\/(heads|remotes|tags)\/(?!.*\.\.)[\w.@+/-]{1,200}$/;

/**
 * The history, newest first in date order with parents before children never
 * mixed up (what a graph needs). `ref`: one branch or tag; none: every branch,
 * remote branch and tag (stashes left out).
 */
export async function gitLog(r: Remote, ws: string, o: { ref?: string; skip: number; limit: number }) {
  const what = o.ref ? [o.ref] : ["--branches", "--remotes", "--tags", "HEAD"];
  const out = await git(r, ws, "log", "--date-order", "--decorate=full", LOG_FORMAT, `--skip=${o.skip}`, `--max-count=${o.limit + 1}`, ...what, "--");
  const commits = parseLog(out);
  const more = commits.length > o.limit;
  return { commits: commits.slice(0, o.limit), more };
}

/** One commit in full: its whole message, committer, and what it changed (a merge: against its first parent). */
export async function gitCommit(r: Remote, ws: string, hash: string, max: number) {
  const out = await git(r, ws, "show", "-s", "--decorate=full", `--format=%H${US}%P${US}%an${US}%ae${US}%aI${US}%cn${US}%cI${US}%D${US}%B`, hash, "--");
  const [full, parents, author, email, date, committer, committedAt, refs, ...body] = out.split(US);
  const ps = parents ? parents.split(" ").filter(Boolean) : [];
  const message = body.join(US).trim();
  const nl = message.indexOf("\n");
  const range = ps[0] ? `${ps[0]}..${full}` : `4b825dc642cb6eb9a060e54bf8d69288fbee4904..${full}`;
  const changes = await folderChanges(r, ws, range, { live: false, max });
  return {
    hash: full!,
    parents: ps,
    author: author ?? "",
    email: email ?? "",
    date: date ?? "",
    committer: committer ?? "",
    committedAt: committedAt ?? "",
    refs: refs ? refs.split(", ").map((s) => s.trim()).filter(Boolean) : [],
    subject: nl < 0 ? message : message.slice(0, nl),
    body: nl < 0 ? "" : message.slice(nl + 1).trim(),
    files: changes.files,
    diff: changes.diff,
  };
}
