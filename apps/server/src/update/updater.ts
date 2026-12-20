/**
 * Updating the server from its git remote, started by an administrator on
 * the web page: fetch, fast-forward, install dependencies, restart. The new
 * version applies pending migrations as it starts (DATABASE_OWNER_URL), and
 * main.ts goes back to the previous commit if it does not come up.
 */
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { promisify } from "node:util";
import {
  installCommand,
  pendingFile,
  readPending,
  readResult,
  resultFile,
  runInstall,
  writeJson,
  type PendingUpdate,
  type UpdateResult,
} from "./restart.js";

const run = promisify(execFile);

/** The ref the fetched remote branch is kept in, apart from the user's own refs. */
const TARGET_REF = "refs/autopilot/update-target";
const MAX_COMMITS = 50;
const COMMIT_FORMAT = "%H%x1f%s%x1f%an%x1f%cI";

function parseCommit(line: string): Commit {
  const [sha = "", subject = "", author = "", date = ""] = line.split("\x1f");
  return { sha, subject, author, date };
}

export interface UpdaterOptions {
  repoDir: string;
  /** Remote name or URL. Default "origin". */
  remote?: string;
  /** Branch to follow. Default: the branch checked out. */
  branch?: string;
  /** Installs dependencies after the code changes (default `pnpm install --frozen-lockfile`); empty skips it. */
  install?: string[];
  /** Directory for the pending update and the last result. */
  stateDir?: string;
  /** Closes the server and starts the new version; called once the code and dependencies are in place. */
  restart: () => Promise<void> | void;
  /** Off when AUTOPILOT_UPDATES=off: the page shows the version but cannot update. */
  enabled?: boolean;
  /** The steps running here: a graceful update waits for them before it changes anything. */
  drain?: Drain;
  /** Called after each change of phase (the pages show a restart on its way). */
  onPhase?: (phase: Phase) => void;
}

/** What the updater needs from the steps running on this server. */
export interface Drain {
  /** Steps running now. */
  running(): number;
  /** Starts no new step until released. */
  hold(): void;
  release(): void | Promise<void>;
  /** Resolves once no step runs; rejects when the signal aborts. */
  idle(signal: AbortSignal): Promise<void>;
}

export interface Commit {
  sha: string;
  subject: string;
  author: string;
  date: string;
}

/** "waiting": a graceful update waits for the running steps to finish before it changes anything. */
export type Phase = "idle" | "checking" | "waiting" | "updating" | "restarting" | "failed";

export interface UpdateCheck {
  at: string;
  target: string;
  behind: number;
  ahead: number;
  commits: Commit[];
}

export class UpdateError extends Error {
  constructor(
    message: string,
    readonly code: "disabled" | "busy" | "dirty" | "diverged" | "up_to_date" | "git",
  ) {
    super(message);
  }
}

export class Updater {
  private phase: Phase = "idle";
  private log: string[] = [];
  private error: string | null = null;
  private startedAt: string | null = null;
  private lastCheck: UpdateCheck | null = null;
  private readonly install: string[];
  /** Ends the wait of a graceful update: "force" restarts now, "cancel" gives up. */
  private wait: AbortController | null = null;

  constructor(private readonly o: UpdaterOptions) {
    this.install = o.install ?? installCommand();
  }

  get enabled() {
    return this.o.enabled !== false;
  }
  /** The last time the remote was fetched, by a person or by the periodic check; null before the first. */
  get latestCheck() {
    return this.lastCheck;
  }
  /** How the last update ended (kept across restarts), or null. */
  latestResult() {
    return readResult(this.o.stateDir) as UpdateResult | null;
  }
  /** A restart on its way: waiting for the running steps, or already updating and restarting. */
  get restarting(): Phase | null {
    return this.phase === "waiting" || this.phase === "updating" || this.phase === "restarting" ? this.phase : null;
  }
  private setPhase(phase: Phase) {
    if (this.phase === phase) return;
    this.phase = phase;
    this.o.onPhase?.(phase);
  }
  get busy() {
    return this.phase === "checking" || this.phase === "waiting" || this.phase === "updating" || this.phase === "restarting";
  }

  private git(...args: string[]) {
    return run("git", ["-C", this.o.repoDir, ...args], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    }).then((r) => r.stdout.trim());
  }

  private async branch() {
    if (this.o.branch) return this.o.branch;
    const b = await this.git("rev-parse", "--abbrev-ref", "HEAD");
    if (b === "HEAD") throw new UpdateError("o servidor está num commit avulso (detached HEAD); defina AUTOPILOT_UPDATE_BRANCH", "git");
    return b;
  }

  private async commit(ref: string): Promise<Commit> {
    return parseCommit(await this.git("log", "-1", `--format=${COMMIT_FORMAT}`, ref));
  }

  private async remoteLabel() {
    const remote = this.o.remote ?? "origin";
    const url = await this.git("remote", "get-url", remote).catch(() => remote);
    // Never show credentials embedded in the URL.
    try {
      const u = new URL(url);
      u.username = "";
      u.password = "";
      return u.toString();
    } catch {
      return url.replace(/\/\/[^@/]*@/, "//");
    }
  }

  /** Files changed by hand in the checkout (untracked files do not count). */
  private async dirty() {
    return (await this.git("status", "--porcelain", "--untracked-files=no")).split("\n").filter(Boolean);
  }

  async status() {
    const pending = readPending(this.o.stateDir);
    let current: Commit | null = null;
    let branch: string | null = null;
    let remote: string | null = null;
    let dirty: string[] = [];
    let problem: string | null = null;
    try {
      current = await this.commit("HEAD");
      branch = await this.branch();
      remote = await this.remoteLabel();
      dirty = await this.dirty();
    } catch (e) {
      problem = e instanceof Error ? e.message : String(e);
    }
    return {
      enabled: this.enabled,
      problem,
      current,
      branch,
      remote,
      dirty,
      install: this.install.join(" "),
      lastCheck: this.lastCheck,
      lastResult: readResult(this.o.stateDir) as UpdateResult | null,
      pending: pending as PendingUpdate | null,
      job: { phase: this.phase, startedAt: this.startedAt, log: this.log, error: this.error },
    };
  }

  private async fetchTarget() {
    const branch = await this.branch();
    await this.git("fetch", "--quiet", "--no-tags", this.o.remote ?? "origin", `+refs/heads/${branch}:${TARGET_REF}`);
    const [behind, ahead] = await Promise.all([
      this.git("rev-list", "--count", `HEAD..${TARGET_REF}`),
      this.git("rev-list", "--count", `${TARGET_REF}..HEAD`),
    ]);
    const lines = await this.git("log", `-${MAX_COMMITS}`, `--format=${COMMIT_FORMAT}`, `HEAD..${TARGET_REF}`);
    const commits = lines ? lines.split("\n").map(parseCommit) : [];
    const check: UpdateCheck = {
      at: new Date().toISOString(),
      target: await this.git("rev-parse", TARGET_REF),
      behind: Number(behind),
      ahead: Number(ahead),
      commits,
    };
    this.lastCheck = check;
    return check;
  }

  /** Fetches the remote branch and says how far behind the server is. */
  async check() {
    if (this.busy) throw new UpdateError("já há uma atualização em andamento", "busy");
    this.setPhase("checking");
    try {
      const c = await this.fetchTarget();
      this.setPhase("idle");
      return c;
    } catch (e) {
      this.setPhase("idle");
      throw e instanceof UpdateError ? e : new UpdateError(`não foi possível buscar a versão nova: ${gitMessage(e)}`, "git");
    }
  }

  /**
   * Validates that the update can apply, then runs it in the background and
   * returns at once; the page follows it through status(). Only a
   * fast-forward of a clean checkout is applied. Unless forced, it first
   * waits for the running steps to finish, starting no new one meanwhile.
   */
  async start(by?: string, opts: { force?: boolean } = {}): Promise<{ from: string; to: string; commits: number; waiting: number }> {
    if (!this.enabled) throw new UpdateError("as atualizações pela interface estão desligadas neste servidor (AUTOPILOT_UPDATES=off)", "disabled");
    if (this.busy) throw new UpdateError("já há uma atualização em andamento", "busy");
    this.setPhase("checking");
    this.log = [];
    this.error = null;
    this.startedAt = new Date().toISOString();
    let check: UpdateCheck;
    let from: string;
    try {
      check = await this.fetchTarget();
      from = await this.git("rev-parse", "HEAD");
      const dirty = await this.dirty();
      if (dirty.length) throw new UpdateError(`há arquivos alterados à mão no servidor: ${dirty.slice(0, 5).join(", ")}`, "dirty");
      if (check.ahead > 0) throw new UpdateError(`o servidor tem ${check.ahead} commit(s) que não estão no remoto; a atualização só avança, não mistura`, "diverged");
      if (check.behind === 0) throw new UpdateError("o servidor já está na versão mais recente", "up_to_date");
    } catch (e) {
      this.setPhase("idle");
      throw e instanceof UpdateError ? e : new UpdateError(`não foi possível buscar a versão nova: ${gitMessage(e)}`, "git");
    }
    const drain = this.o.drain;
    // No new step starts from here on: they would be cut by the restart.
    drain?.hold();
    const waiting = opts.force ? 0 : drain?.running() ?? 0;
    if (waiting > 0) {
      this.setPhase("waiting");
      this.say(`esperando ${waiting} passo(s) em andamento terminarem; nenhum passo novo começa`);
      void this.waitThenApply(from, check.target, by);
    } else {
      if (opts.force && drain?.running()) this.say(`forçado: ${drain.running()} passo(s) em andamento serão interrompidos`);
      this.setPhase("updating");
      void this.apply(from, check.target, by);
    }
    return { from, to: check.target, commits: check.behind, waiting };
  }

  private async waitThenApply(from: string, to: string, by?: string) {
    const wait = (this.wait = new AbortController());
    try {
      await this.o.drain!.idle(wait.signal);
      this.say("os passos em andamento terminaram");
    } catch {
      if (wait.signal.reason !== "force") return; // cancelled: cancel() already put things back
      this.say(`forçado: ${this.o.drain!.running()} passo(s) em andamento serão interrompidos`);
    } finally {
      this.wait = null;
    }
    this.setPhase("updating");
    await this.apply(from, to, by);
  }

  /** Stops waiting for the running steps and updates now; they are interrupted. */
  force() {
    if (this.phase !== "waiting" || !this.wait) throw new UpdateError("nenhuma atualização está esperando", "busy");
    this.wait.abort("force");
  }

  /** Gives up an update still waiting for the running steps; the queued ones start again. */
  async cancel() {
    if (this.phase !== "waiting" || !this.wait) throw new UpdateError("nenhuma atualização está esperando", "busy");
    this.wait.abort("cancel");
    this.say("cancelada");
    this.setPhase("idle");
    await this.o.drain?.release();
  }

  private say(line: string) {
    this.log.push(`${new Date().toISOString().slice(11, 19)} ${line}`);
  }

  private async apply(from: string, to: string, by?: string) {
    const pending: PendingUpdate = { from, to, startedAt: this.startedAt!, by, installed: false };
    let moved = false;
    try {
      writeJson(pendingFile(this.o.stateDir), pending);
      this.say(`avançando de ${from.slice(0, 10)} para ${to.slice(0, 10)}`);
      await this.git("merge", "--ff-only", "--quiet", to);
      moved = true;
      const changed = (await this.git("diff", "--name-only", from, to)).split("\n");
      const depsChanged = changed.some((f) => /(^|\/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/.test(f));
      if (depsChanged && this.install.length) {
        this.say(`instalando dependências: ${this.install.join(" ")}`);
        pending.installed = true;
        writeJson(pendingFile(this.o.stateDir), pending);
        await runInstall(this.o.repoDir, this.install);
      } else {
        this.say("dependências sem mudança");
      }
      this.setPhase("restarting");
      this.say("reiniciando; as migrações do banco rodam quando o servidor sobe");
      // Lets the page read the "restarting" state before the server goes away.
      await new Promise((r) => setTimeout(r, 500));
      await this.o.restart();
    } catch (e) {
      const msg = gitMessage(e);
      this.say(`falhou: ${msg}`);
      if (moved) {
        this.say(`voltando para ${from.slice(0, 10)}`);
        try {
          await this.git("reset", "--hard", from);
          if (pending.installed) await runInstall(this.o.repoDir, this.install);
        } catch (re) {
          this.say(`não foi possível voltar: ${gitMessage(re)}`);
        }
      }
      rmSync(pendingFile(this.o.stateDir), { force: true });
      writeJson(resultFile(this.o.stateDir), {
        ok: false,
        rolledBack: moved,
        from,
        to,
        finishedAt: new Date().toISOString(),
        error: msg.slice(0, 4000),
      } satisfies UpdateResult);
      this.error = msg;
      this.setPhase("failed");
      // The server keeps running this version: the steps held back start.
      await this.o.drain?.release();
    }
  }
}

function gitMessage(e: unknown) {
  const err = e as { stderr?: string; message?: string };
  return (err.stderr?.trim() || err.message || String(e)).slice(0, 2000);
}
