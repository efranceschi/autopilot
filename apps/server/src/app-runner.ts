/**
 * The project's own app (a dev server, an API), started and stopped by a person
 * like the Run button of an IDE. It runs on the project's agent, in the
 * project's folder, with the command in the project's settings
 * (settings.commands.run), and it does not end with a step.
 *
 * The agent keeps the tail of the app's output; the server follows it with one
 * long app_attach call per running app, keeps its own tail for the pages that
 * open, and pushes each new piece to the pages of the project.
 */
import type { AppInfo } from "@auto-pilot/protocol";
import type { Db } from "./db/db.js";
import type { Relay } from "./relay.js";
import { MachineError, type Machine } from "./runner/machine.js";
import { addWorktree, GitError, removeWorktree, worktreeDir } from "./runner/git.js";
import { offlineMessage, projectRemote } from "./runner/workspace.js";

/** Characters of the app's output kept on the server (the tail). */
export const APP_LOG_KEEP = 256 * 1024;

/** The copy of a release a person tries. */
const TRY_FOLDER = "testar";

export type AppStatus = "stopped" | "running" | "exited" | "unknown";

export interface AppView {
  status: AppStatus;
  /** Why the state is unknown: the agent is offline, too old, or the project has no agent or folder. */
  reason?: string;
  command?: string;
  startedAt?: number;
  endedAt?: number | null;
  code?: number | null;
  signal?: string | null;
  /** The first address the app printed (http://localhost:3000). */
  url?: string | null;
  /** The release being tried, when it is not the product as published. */
  release?: string | null;
  log: string;
}

interface Entry {
  machineId: string;
  info: AppInfo | null;
  log: string;
  url: string | null;
  release: string | null;
  follow: AbortController | null;
}

export class AppError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
/** The output as plain text: no terminal colors, and a lone \r (a redrawn line) ends the line. */
export function plainLog(chunk: string) {
  return chunk.replace(ANSI, "").replace(/\r\n/g, "\n").replace(/\r(?!$)/g, "\n").replace(/\r$/, "");
}

const URL_RE = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[a-z0-9][a-z0-9.-]*)(?::\d{2,5})(?:\/[^\s'"<>)\]]*)?/i;
/** The first address with a port the app printed; 0.0.0.0 and [::] become localhost. */
export function findUrl(text: string): string | null {
  const m = URL_RE.exec(text);
  if (!m) return null;
  return m[0].replace(/\/\/(0\.0\.0\.0|\[::\])/, "//localhost").replace(/[.,;:]+$/, "");
}

export class AppRunner {
  private readonly apps = new Map<string, Entry>();

  constructor(
    private readonly db: Db,
    private readonly relay: Relay,
    /** Sends a message to the pages of the project that may manage it. */
    private readonly push: (projectId: string, message: unknown) => void,
  ) {}

  private async remote(projectId: string) {
    const r = await projectRemote(this.db, this.relay, projectId, AbortSignal.timeout(30_000)).catch((e) => {
      throw explain(e);
    });
    if ("offline" in r) throw new AppError(409, offlineMessage(r));
    return r;
  }

  private view(e: Entry | undefined): AppView {
    if (!e || !e.info) return { status: "stopped", log: e?.log ?? "" };
    const i = e.info;
    return {
      status: i.running ? "running" : i.stopped ? "stopped" : "exited",
      command: i.command,
      startedAt: i.startedAt,
      endedAt: i.endedAt,
      code: i.code,
      signal: i.signal,
      url: e.url,
      release: e.release,
      log: e.log,
    };
  }

  private changed(projectId: string) {
    const { log: _log, ...app } = this.view(this.apps.get(projectId));
    this.push(projectId, { type: "app", projectId, app });
  }

  /** How the app is now, with the tail of its output. Asks the agent when the server does not follow it. */
  async state(projectId: string): Promise<AppView> {
    const e = this.apps.get(projectId);
    if (e?.follow) return this.view(e);
    let r;
    try {
      r = await this.remote(projectId);
    } catch (err) {
      if (err instanceof AppError && err.status === 409) return { ...this.view(e), status: "unknown", reason: err.message };
      throw err;
    }
    const st = await r.machine.call("app_status", {}, { signal: AbortSignal.timeout(15_000) }).catch((err) => {
      throw explain(err);
    });
    const info = st.apps.find((a) => a.key === projectId) ?? null;
    const entry = this.entry(projectId, r.machine.id);
    entry.info = info;
    if (info?.running) this.follow(projectId, r.machine);
    return this.view(entry);
  }

  private entry(projectId: string, machineId: string) {
    let e = this.apps.get(projectId);
    if (!e || e.machineId !== machineId) {
      e?.follow?.abort();
      e = { machineId, info: null, log: "", url: null, release: null, follow: null };
      this.apps.set(projectId, e);
    }
    return e;
  }

  /** `trying`: the app as a release leaves it, from a copy of its branch that goes away when it stops. */
  async start(projectId: string, command: string, trying?: { release: string; branch: string; setup?: string }): Promise<AppView> {
    const r = await this.remote(projectId);
    let cwd = r.cwd;
    if (trying) {
      await this.stop(projectId);
      try {
        cwd = await addWorktree({ ...r, signal: AbortSignal.timeout(120_000) }, r.cwd, TRY_FOLDER, trying.branch);
      } catch (e) {
        throw e instanceof GitError ? new AppError(409, `O agente não conseguiu: ${e.message.slice(0, 300)}`) : explain(e);
      }
      // The copy comes without what git leaves out: it is prepared first, in sight on the console.
      if (trying.setup) command = r.path.sep === "\\" ? `${trying.setup} && ${command}` : `( set -e\n${trying.setup}\n) || exit 1\n${command}`;
    }
    const res = await r.machine.call("app_start", { key: projectId, cwd, command }, { signal: AbortSignal.timeout(30_000) }).catch((err) => {
      throw explain(err);
    });
    const e = this.entry(projectId, r.machine.id);
    if (!res.already) {
      e.follow?.abort();
      e.follow = null;
      e.log = "";
      e.url = null;
      e.release = trying?.release ?? null;
    }
    e.info = res.app;
    this.follow(projectId, r.machine);
    this.changed(projectId);
    return this.view(e);
  }

  async stop(projectId: string): Promise<AppView> {
    const r = await this.remote(projectId);
    const res = await r.machine.call("app_stop", { key: projectId }, { signal: AbortSignal.timeout(30_000) }).catch((err) => {
      throw explain(err);
    });
    const e = this.entry(projectId, r.machine.id);
    if (res.app) e.info = res.app;
    e.release = null;
    await removeWorktree(r, r.cwd, worktreeDir(r, r.cwd, TRY_FOLDER)).catch(() => {});
    this.changed(projectId);
    return this.view(e);
  }

  /** Follows the app's output until it ends; the agent first sends the tail it kept. */
  private follow(projectId: string, machine: Machine) {
    const e = this.apps.get(projectId);
    if (!e || e.follow) return;
    const ctl = new AbortController();
    e.follow = ctl;
    e.log = "";
    // The agent sends again the output it kept: the pages start over.
    this.push(projectId, { type: "app_log", projectId, reset: true, chunk: "" });
    let pending = "";
    let timer: NodeJS.Timeout | null = null;
    const flush = () => {
      timer = null;
      if (!pending || ctl.signal.aborted) return;
      this.push(projectId, { type: "app_log", projectId, chunk: pending });
      pending = "";
    };
    machine
      .call("app_attach", { key: projectId }, {
        signal: ctl.signal,
        onOutput: (_stream, raw) => {
          const chunk = plainLog(raw);
          if (!chunk) return;
          e.log = (e.log + chunk).slice(-APP_LOG_KEEP);
          if (!e.url) {
            const url = findUrl(chunk);
            if (url) {
              e.url = url;
              this.changed(projectId);
            }
          }
          pending += chunk;
          if (pending.length > 32_000) flush();
          else timer ??= setTimeout(flush, 250);
        },
      })
      .then((info) => {
        if (e.follow !== ctl) return;
        e.info = info;
      })
      .catch(() => {
        // Cancelled, or the agent went away: the next look asks it again.
      })
      .finally(() => {
        if (timer) clearTimeout(timer);
        flush();
        if (e.follow !== ctl) return;
        e.follow = null;
        if (e.info?.running) e.info = null; // not known any more
        this.changed(projectId);
      });
  }

  /** The project's agent came back: follow the app again if it still runs there. */
  machineOnline(machineId: string) {
    for (const [projectId, e] of this.apps) {
      if (e.machineId === machineId && !e.follow) void this.state(projectId).then(() => this.changed(projectId)).catch(() => {});
    }
  }

  close() {
    for (const e of this.apps.values()) e.follow?.abort();
    this.apps.clear();
  }
}

/** A machine's refusal or failure in words for the page. */
function explain(e: unknown): Error {
  if (e instanceof AppError) return e;
  if (e instanceof MachineError) {
    if (/unknown operation/i.test(e.message)) return new AppError(409, "Atualize o agente: a versão dele não sabe iniciar o app.");
    if (e.denied) return new AppError(403, `O agente não deixa rodar este comando: ${e.message.slice(0, 300)}`);
    if (/app not running/i.test(e.message)) return new AppError(409, "O app não está rodando.");
    return new AppError(409, `O agente não conseguiu: ${e.message.slice(0, 300)}`);
  }
  if (e instanceof Error && e.message === "cancelled") return new AppError(409, "O agente não respondeu.");
  if (e instanceof Error && /no answer from the machine|offline/i.test(e.message)) return new AppError(409, "O agente não respondeu.");
  return e instanceof Error ? e : new Error(String(e));
}
