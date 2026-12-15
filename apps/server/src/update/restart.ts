/**
 * Restarting the server after an update, and putting the previous version
 * back when the new one does not come up.
 *
 * Kept small and free of imports from the rest of the server on purpose: it
 * runs before the server modules load (see main.ts), so it still works when
 * the new version cannot even be imported.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

/** The update in progress: written before the code changes, removed once the new version listens. */
export interface PendingUpdate {
  from: string;
  to: string;
  startedAt: string;
  by?: string;
  /** Whether the dependencies were installed for `to` (so a rollback reinstalls them for `from`). */
  installed: boolean;
}

/** How the last update ended, shown on the update page after the restart. */
export interface UpdateResult {
  ok: boolean;
  from: string;
  to: string;
  finishedAt: string;
  error?: string;
  rolledBack?: boolean;
}

export function stateDir() {
  return resolve(process.env.AUTOPILOT_DATA_DIR ?? "data");
}
export const pendingFile = (dir = stateDir()) => join(dir, "update-pending.json");
export const resultFile = (dir = stateDir()) => join(dir, "update-result.json");

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}
export function writeJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}
export const readPending = (dir?: string) => readJson<PendingUpdate>(pendingFile(dir));
export const readResult = (dir?: string) => readJson<UpdateResult>(resultFile(dir));

/** The git checkout this server runs from. */
export const serverRepoDir = () => resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

/** Command that installs the dependencies after the code changes. Empty disables it. */
export function installCommand(env = process.env): string[] {
  const raw = env.AUTOPILOT_UPDATE_INSTALL ?? "pnpm install --frozen-lockfile";
  return raw.trim() ? raw.trim().split(/\s+/) : [];
}

export async function runInstall(repoDir: string, cmd = installCommand()) {
  if (!cmd.length) return "";
  const [bin, ...args] = cmd as [string, ...string[]];
  const { stdout, stderr } = await run(bin, args, {
    cwd: repoDir,
    timeout: 15 * 60_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, CI: "true" },
  });
  return `${stdout}${stderr}`;
}

export type RestartMode = "exit" | "spawn";

/**
 * "exit" when something brings the server back on its own (systemd, Docker,
 * pm2); "spawn" otherwise, where the server starts its own replacement.
 */
export function restartMode(env = process.env): RestartMode {
  const m = env.AUTOPILOT_RESTART ?? "auto";
  if (m === "exit" || m === "spawn") return m;
  if (env.INVOCATION_ID || env.pm_id !== undefined || existsSync("/.dockerenv") || env.KUBERNETES_SERVICE_HOST) return "exit";
  return "spawn";
}

/** Exit code that asks a supervisor for a restart (systemd Restart=on-failure, Docker restart policies). */
export const RESTART_EXIT_CODE = 75;

/**
 * Replaces this process with the code now on disk. The caller has already
 * closed the listener, so the replacement can take the port.
 */
export function restartProcess(repoDir = serverRepoDir(), mode = restartMode()): never {
  if (mode === "spawn") {
    // Under tsx the loader path in execArgv can vanish when the update changes
    // the tsx version, so start again through the tsx the checkout has now.
    const viaTsx = process.execArgv.some((a) => a.includes("tsx"));
    const tsxCli = join(repoDir, "node_modules", "tsx", "dist", "cli.mjs");
    const args = viaTsx && existsSync(tsxCli)
      ? [tsxCli, ...process.argv.slice(1)]
      : [...process.execArgv, ...process.argv.slice(1)];
    const child = spawn(process.execPath, args, { cwd: process.cwd(), env: process.env, stdio: "inherit", detached: true });
    child.unref();
    process.exit(0);
  }
  process.exit(RESTART_EXIT_CODE);
}

const git = (repoDir: string, ...args: string[]) =>
  run("git", ["-C", repoDir, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 120_000 });

/**
 * Starts the server through `start`. When an update is pending and the new
 * version fails to start, puts the previous commit back, reinstalls its
 * dependencies and restarts on it.
 */
export async function bootWithRollback(start: () => Promise<unknown>, opts: { repoDir?: string; dir?: string; install?: string[]; restart?: () => void } = {}) {
  const repoDir = opts.repoDir ?? serverRepoDir();
  const pending = readPending(opts.dir);
  try {
    await start();
  } catch (e) {
    if (!pending) throw e;
    const error = e instanceof Error ? e.stack ?? e.message : String(e);
    console.error(`the update to ${pending.to.slice(0, 10)} did not start; going back to ${pending.from.slice(0, 10)}\n${error}`);
    try {
      await git(repoDir, "reset", "--hard", pending.from);
      if (pending.installed) await runInstall(repoDir, opts.install);
    } catch (rollbackError) {
      console.error("rollback failed; fix the checkout by hand", rollbackError);
      rmSync(pendingFile(opts.dir), { force: true });
      throw e;
    }
    writeJson(resultFile(opts.dir), { ok: false, rolledBack: true, from: pending.from, to: pending.to, finishedAt: new Date().toISOString(), error: error.slice(0, 4000) } satisfies UpdateResult);
    rmSync(pendingFile(opts.dir), { force: true });
    (opts.restart ?? (() => restartProcess(repoDir)))();
    return;
  }
  if (pending) {
    writeJson(resultFile(opts.dir), { ok: true, from: pending.from, to: pending.to, finishedAt: new Date().toISOString() } satisfies UpdateResult);
    rmSync(pendingFile(opts.dir), { force: true });
  }
}
