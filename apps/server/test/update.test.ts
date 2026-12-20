/**
 * Updating the server from its git remote: only fast-forwards of a clean
 * checkout, dependencies reinstalled when they change, the previous commit
 * put back when the install or the new version's start fails.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootWithRollback, pendingFile, readResult, writeJson } from "../src/update/restart.js";
import { Updater, UpdateError } from "../src/update/updater.js";
import { WebSocket } from "ws";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env: gitEnv, encoding: "utf8" }).trim();

/** A bare "remote", a clone the server runs from, and a second clone where new versions are pushed. */
function repos() {
  const root = mkdtempSync(join(tmpdir(), "ap-update-"));
  const remote = join(root, "remote.git");
  const server = join(root, "server");
  const dev = join(root, "dev");
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", "--quiet", remote, dev], { env: gitEnv });
  git(dev, "checkout", "--quiet", "-b", "main");
  writeFileSync(join(dev, "a.txt"), "1\n");
  git(dev, "add", ".");
  git(dev, "commit", "--quiet", "-m", "primeira");
  git(dev, "push", "--quiet", "origin", "main");
  execFileSync("git", ["clone", "--quiet", remote, server], { env: gitEnv });
  const push = (file: string, content: string, msg: string) => {
    writeFileSync(join(dev, file), content);
    git(dev, "add", ".");
    git(dev, "commit", "--quiet", "-m", msg);
    git(dev, "push", "--quiet", "origin", "main");
    return git(dev, "rev-parse", "HEAD");
  };
  return { root, server, dev, push, state: join(root, "state"), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("updater", () => {
  let r: ReturnType<typeof repos>;
  let restarts: number;
  const updater = (extra: Partial<ConstructorParameters<typeof Updater>[0]> = {}) =>
    new Updater({ repoDir: r.server, stateDir: r.state, install: [], restart: () => void restarts++, ...extra });

  beforeEach(() => {
    r = repos();
    restarts = 0;
  });
  afterEach(() => r.cleanup());

  it("lists the commits the server does not have yet", async () => {
    const u = updater();
    r.push("a.txt", "2\n", "segunda");
    const tip = r.push("b.txt", "x\n", "terceira");
    const c = await u.check();
    expect(c).toMatchObject({ behind: 2, ahead: 0, target: tip });
    expect(c.commits.map((x) => x.subject)).toEqual(["terceira", "segunda"]);
    const s = await u.status();
    expect(s).toMatchObject({ enabled: true, branch: "main", dirty: [], current: { subject: "primeira" } });
    expect(s.remote).toContain("remote.git");
  });

  it("fast-forwards to the remote and restarts", async () => {
    const u = updater();
    const tip = r.push("a.txt", "2\n", "segunda");
    const started = await u.start("user-1");
    expect(started).toMatchObject({ to: tip, commits: 1 });
    await until(() => restarts === 1, 5000);
    expect(git(r.server, "rev-parse", "HEAD")).toBe(tip);
    expect((await u.status()).job.phase).toBe("restarting");
    // The pending update stays until the new version is up (bootWithRollback clears it).
    expect(JSON.parse(readFileSync(pendingFile(r.state), "utf8"))).toMatchObject({ to: tip, by: "user-1" });
  });

  /** Steps running on the server, as the updater sees them. */
  function fakeDrain(running: number) {
    const d = {
      running,
      held: false,
      waiters: [] as (() => void)[],
      finishAll() {
        d.running = 0;
        for (const w of d.waiters.splice(0)) w();
      },
      api: {
        running: () => d.running,
        hold: () => void (d.held = true),
        release: () => void (d.held = false),
        idle: (signal: AbortSignal) =>
          new Promise<void>((resolve, reject) => {
            if (d.running === 0) return resolve();
            d.waiters.push(resolve);
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      },
    };
    return d;
  }

  it("waits for the running steps before it changes anything, starting no new one", async () => {
    const d = fakeDrain(2);
    const u = updater({ drain: d.api });
    const before = git(r.server, "rev-parse", "HEAD");
    const tip = r.push("a.txt", "2\n", "segunda");
    expect(await u.start()).toMatchObject({ to: tip, waiting: 2 });
    expect(d.held).toBe(true);
    await new Promise((res) => setTimeout(res, 200));
    expect((await u.status()).job.phase).toBe("waiting");
    expect(git(r.server, "rev-parse", "HEAD")).toBe(before);
    expect(restarts).toBe(0);
    await expect(u.start()).rejects.toMatchObject({ code: "busy" });
    d.finishAll();
    await until(() => restarts === 1, 5000);
    expect(git(r.server, "rev-parse", "HEAD")).toBe(tip);
  });

  it("says when a restart is on its way, for the pages to show it, and when it is not anymore", async () => {
    const d = fakeDrain(1);
    const phases: string[] = [];
    const u = updater({ drain: d.api, onPhase: (p) => phases.push(p) });
    expect(u.restarting).toBeNull();
    r.push("a.txt", "2\n", "segunda");
    await u.start();
    expect(u.restarting).toBe("waiting");
    await u.cancel();
    expect(u.restarting).toBeNull();
    await u.start();
    d.finishAll();
    await until(() => restarts === 1, 5000);
    expect(u.restarting).toBe("restarting");
    expect(phases).toEqual(["checking", "waiting", "idle", "checking", "waiting", "updating", "restarting"]);
  });

  it("restarts at once when forced, before or while waiting", async () => {
    const d = fakeDrain(1);
    const u = updater({ drain: d.api });
    r.push("a.txt", "2\n", "segunda");
    await u.start();
    expect((await u.status()).job.phase).toBe("waiting");
    u.force();
    await until(() => restarts === 1, 5000);
    expect((await u.status()).job.log.join("\n")).toMatch(/forçado: 1 passo/);

    const d2 = fakeDrain(3);
    const u2 = updater({ drain: d2.api });
    r.push("a.txt", "3\n", "terceira");
    expect(await u2.start(undefined, { force: true })).toMatchObject({ waiting: 0 });
    await until(() => restarts === 2, 5000);
  });

  it("a cancelled wait changes nothing and lets the held steps start", async () => {
    const d = fakeDrain(1);
    const u = updater({ drain: d.api });
    const before = git(r.server, "rev-parse", "HEAD");
    r.push("a.txt", "2\n", "segunda");
    await u.start();
    await u.cancel();
    expect(d.held).toBe(false);
    expect((await u.status()).job.phase).toBe("idle");
    d.finishAll();
    await new Promise((res) => setTimeout(res, 200));
    expect(restarts).toBe(0);
    expect(git(r.server, "rev-parse", "HEAD")).toBe(before);
    expect(() => u.force()).toThrow(UpdateError);
  });

  it("refuses when there is nothing new, local edits, or local commits", async () => {
    const u = updater();
    await expect(u.start()).rejects.toMatchObject({ code: "up_to_date" });
    r.push("a.txt", "2\n", "segunda");
    writeFileSync(join(r.server, "a.txt"), "editado à mão\n");
    await expect(u.start()).rejects.toMatchObject({ code: "dirty" });
    git(r.server, "commit", "--quiet", "-am", "local");
    await expect(u.start()).rejects.toMatchObject({ code: "diverged" });
    expect(restarts).toBe(0);
  });

  it("does nothing when updates are switched off", async () => {
    r.push("a.txt", "2\n", "segunda");
    await expect(updater({ enabled: false }).start()).rejects.toBeInstanceOf(UpdateError);
  });

  it("goes back to the previous commit when installing the dependencies fails", async () => {
    const before = git(r.server, "rev-parse", "HEAD");
    const u = updater({ install: ["sh", "-c", "echo sem rede >&2; exit 1"] });
    r.push("package.json", "{}\n", "dependência nova");
    await u.start();
    await until(async () => (await u.status()).job.phase === "failed", 5000);
    const s = await u.status();
    expect(s.job.error).toContain("sem rede");
    expect(git(r.server, "rev-parse", "HEAD")).toBe(before);
    expect(existsSync(pendingFile(r.state))).toBe(false);
    expect(readResult(r.state)).toMatchObject({ ok: false, rolledBack: true, from: before });
    expect(restarts).toBe(0);
  });

  it("skips the install when no dependency file changed", async () => {
    const u = updater({ install: ["sh", "-c", "exit 1"] });
    r.push("a.txt", "2\n", "segunda");
    await u.start();
    await until(() => restarts === 1, 5000);
  });

  it("puts the previous commit back when the new version does not start", async () => {
    const from = git(r.server, "rev-parse", "HEAD");
    const to = r.push("a.txt", "quebrado\n", "versão quebrada");
    git(r.server, "pull", "--quiet", "--ff-only");
    writeJson(pendingFile(r.state), { from, to, startedAt: new Date().toISOString(), installed: false });
    let restarted = false;
    await bootWithRollback(() => Promise.reject(new Error("SyntaxError: boom")), { repoDir: r.server, dir: r.state, restart: () => { restarted = true; } });
    expect(restarted).toBe(true);
    expect(git(r.server, "rev-parse", "HEAD")).toBe(from);
    expect(readResult(r.state)).toMatchObject({ ok: false, rolledBack: true, to });
    expect(readResult(r.state)!.error).toContain("boom");
  });

  it("records success once the new version starts", async () => {
    const from = git(r.server, "rev-parse", "HEAD");
    writeJson(pendingFile(r.state), { from, to: "abc", startedAt: new Date().toISOString(), installed: false });
    await bootWithRollback(async () => {}, { repoDir: r.server, dir: r.state });
    expect(readResult(r.state)).toMatchObject({ ok: true, from, to: "abc" });
    expect(existsSync(pendingFile(r.state))).toBe(false);
  });
});

const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("update page API", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let r: ReturnType<typeof repos>;
  let restarted = false;
  let admin: Client;
  let other: Client;

  beforeAll(async () => {
    r = repos();
    env = await freshDatabase();
    srv = await startServer(env.db, {
      updates: { repoDir: r.server, stateDir: r.state, install: [], restart: () => { restarted = true; } },
    });
    admin = srv.client();
    other = srv.client();
    await admin.signup("admin@example.com");
    await other.signup("outra@example.com");
  });
  afterAll(async () => {
    await srv?.app.close().catch(() => {});
    await env?.drop();
    r?.cleanup();
  });

  it("only administrators see or start updates", async () => {
    expect((await other.get("/api/admin/update")).status).toBe(403);
    expect((await other.post("/api/admin/update/check")).status).toBe(403);
    expect((await other.post("/api/admin/update/apply")).status).toBe(403);
    const s = await admin.get("/api/admin/update");
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({ available: true, enabled: true, branch: "main", runningSteps: 0, job: { phase: "idle" } });
  });

  it("checks, updates, audits and restarts", async () => {
    expect((await admin.post("/api/admin/update/apply")).body).toMatchObject({ code: "up_to_date" });
    const tip = r.push("a.txt", "2\n", "nova versão");
    const c = await admin.post("/api/admin/update/check");
    expect(c.body).toMatchObject({ behind: 1, target: tip });
    // Every open page, not only the administrators', learns that the server is about to restart.
    const page = new WebSocket(`${srv.base.replace(/^http/, "ws")}/v1/ui`, { headers: { cookie: other.cookie } });
    const notices: unknown[] = [];
    page.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === "restart") notices.push(m.data);
    });
    await new Promise((res) => page.once("open", res));
    const a = await admin.post("/api/admin/update/apply", {});
    expect(a.status).toBe(202);
    await until(() => restarted, 5000);
    expect(notices.length).toBeGreaterThan(0);
    expect(notices.at(-1)).toMatchObject({ phase: expect.stringMatching(/^(updating|restarting)$/), running: 0 });
    page.close();
    expect(git(r.server, "rev-parse", "HEAD")).toBe(tip);
    const log = await env.db.pool.query("SELECT action, detail FROM audit_log WHERE action = 'server.update_started'");
    expect(log.rows[0].detail).toMatchObject({ to: tip, commits: 1 });
  });
});
