/**
 * GitHub, through the machine: git pushes with the machine's own credentials
 * and the GitHub CLI (`gh`) logged in there. The server never holds a GitHub
 * token. A project opts in (settings.github.enabled), which is the person's
 * approval for pushing Auto Pilot's own branches (release/*) and tags.
 */
import { type Remote, trustFolder } from "./git.js";

export class GitHubError extends Error {}

async function run(r: Remote, cwd: string, argv: string[], opts: { stdin?: string; approved?: boolean } = {}) {
  let res;
  try {
    res = await r.machine.call(
      "exec",
      { argv, cwd, env: trustFolder(cwd), timeoutMs: 5 * 60 * 1000, maxOutput: 2_000_000, ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}), approved: !!opts.approved },
      { signal: r.signal },
    );
  } catch (e) {
    const msg = (e as Error).message;
    if (argv[0] === "gh" && /not found|no such file|executable/i.test(msg)) throw new GitHubError("O GitHub CLI (gh) não está instalado na máquina do agente.");
    throw new GitHubError(msg);
  }
  if (res.code === 127 && argv[0] === "gh") throw new GitHubError("O GitHub CLI (gh) não está instalado na máquina do agente.");
  if (res.code !== 0) {
    const err = (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 1500);
    if (argv[0] === "gh" && /auth login|not logged|authentication/i.test(err)) throw new GitHubError("O GitHub CLI (gh) não está autenticado na máquina do agente: rode gh auth login lá.");
    throw new GitHubError(`${argv.slice(0, 3).join(" ")}: ${err}`);
  }
  return res.stdout.trim();
}

const gh = (r: Remote, cwd: string, args: string[], stdin?: string) => run(r, cwd, ["gh", ...args], stdin === undefined ? {} : { stdin });

/** Pushes one of Auto Pilot's refs (a release branch or a tag) to origin. */
export async function pushRef(r: Remote, ws: string, ref: string) {
  await run(r, ws, ["git", "push", "origin", ref], { approved: true });
}

export interface PrRef {
  number: number;
  url: string;
}

/** Opens the pull request of a release branch, or updates its title and text when it is already open. */
export async function openOrUpdatePr(r: Remote, ws: string, p: { base: string; head: string; title: string; body: string }): Promise<PrRef> {
  const open = JSON.parse((await gh(r, ws, ["pr", "list", "--head", p.head, "--state", "open", "--json", "number,url", "--limit", "1"])) || "[]") as PrRef[];
  if (open[0]) {
    await gh(r, ws, ["pr", "edit", String(open[0].number), "--title", p.title, "--body-file", "-"], p.body);
    return { number: open[0].number, url: open[0].url };
  }
  await gh(r, ws, ["pr", "create", "--base", p.base, "--head", p.head, "--title", p.title, "--body-file", "-"], p.body);
  const v = JSON.parse(await gh(r, ws, ["pr", "view", p.head, "--json", "number,url"])) as PrRef;
  return { number: v.number, url: v.url };
}

export interface PrStatus {
  number: number;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  mergeCommit: string | null;
  reviewDecision: string | null;
  checks: { passed: number; failed: number; pending: number; failedNames: string[] };
}

const FAILED = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

export async function prStatus(r: Remote, ws: string, n: number): Promise<PrStatus> {
  const v = JSON.parse(await gh(r, ws, ["pr", "view", String(n), "--json", "number,url,state,mergeCommit,reviewDecision,statusCheckRollup"]));
  const checks = { passed: 0, failed: 0, pending: 0, failedNames: [] as string[] };
  for (const c of (v.statusCheckRollup ?? []) as { name?: string; context?: string; status?: string; conclusion?: string; state?: string }[]) {
    // Check runs carry status + conclusion; commit statuses carry state.
    const result = (c.conclusion || c.state || "").toUpperCase();
    if (c.status && c.status.toUpperCase() !== "COMPLETED") checks.pending++;
    else if (FAILED.has(result)) {
      checks.failed++;
      checks.failedNames.push(c.name || c.context || "?");
    } else if (PASSED.has(result)) checks.passed++;
    else checks.pending++;
  }
  return { number: v.number, url: v.url, state: v.state, mergeCommit: v.mergeCommit?.oid ?? null, reviewDecision: v.reviewDecision || null, checks };
}

/** Merges the pull request on GitHub, so branch protection and required checks apply. */
export async function mergePr(r: Remote, ws: string, n: number) {
  await gh(r, ws, ["pr", "merge", String(n), "--merge"]);
}

export interface GitHubIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
}

export async function openIssues(r: Remote, ws: string, limit = 100): Promise<GitHubIssue[]> {
  const list = JSON.parse((await gh(r, ws, ["issue", "list", "--state", "open", "--limit", String(limit), "--json", "number,title,body,url,labels"])) || "[]");
  return list.map((i: { number: number; title: string; body?: string; url: string; labels?: { name: string }[] }) => ({
    number: i.number,
    title: i.title,
    body: i.body ?? "",
    url: i.url,
    labels: (i.labels ?? []).map((l) => l.name.toLowerCase()),
  }));
}

export async function closeIssue(r: Remote, ws: string, n: number, comment: string) {
  await gh(r, ws, ["issue", "close", String(n), "--comment", comment]);
}

/** Kind and severity of an imported issue, from its labels. */
export function classifyLabels(labels: string[]) {
  const has = (...names: string[]) => labels.some((l) => names.some((n) => l === n || l.includes(n)));
  const kind = has("bug", "defeito", "erro") ? ("bug" as const) : ("improvement" as const);
  const severity = has("critical", "crítico", "critico", "p0", "sev1")
    ? ("critical" as const)
    : has("high", "alta", "p1", "sev2")
      ? ("high" as const)
      : has("low", "baixa", "p3")
        ? ("low" as const)
        : ("medium" as const);
  return { kind, severity };
}
