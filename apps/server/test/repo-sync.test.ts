/**
 * The base branch against its remote, through the agent's operations (in
 * process) on real repositories: status, update by fast-forward, join when
 * both moved (also with a person's choice on conflict), send, and the catch-up
 * a new release does by itself.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import type { Remote } from "../src/runner/git.js";
import { baseConflict, catchUpBase, DirtyCheckoutError, mergeBase, pullBase, pushBase, repoStatus, resolveBaseConflict } from "../src/runner/repo-sync.js";
import { agentBuilt, localMachine } from "./agent.js";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const identity = (dir: string) => {
  sh(dir, "config", "user.email", "dev@example.com");
  sh(dir, "config", "user.name", "Dev");
};

/** A bare remote, the project's folder (a clone on main) and a second clone that plays "someone else". */
function setup() {
  const origin = tmp("ap-origin-");
  sh(origin, "init", "-q", "--bare", "-b", "main");
  const seed = tmp("ap-seed-");
  sh(seed, "init", "-q", "-b", "main");
  identity(seed);
  writeFileSync(join(seed, "app.txt"), "um\ndois\ntrês\n");
  sh(seed, "add", "-A");
  sh(seed, "commit", "-qm", "inicial");
  sh(seed, "remote", "add", "origin", origin);
  sh(seed, "push", "-q", "origin", "main");
  const ws = tmp("ap-ws-");
  sh(ws, "clone", "-q", origin, ".");
  identity(ws);
  const r: Remote = { machine: localMachine([ws]), path: posix };
  const other = (file: string, content: string, msg: string) => {
    sh(seed, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(seed, file), content);
    sh(seed, "add", "-A");
    sh(seed, "commit", "-qm", msg);
    sh(seed, "push", "-q", "origin", "main");
  };
  const local = (file: string, content: string, msg: string) => {
    writeFileSync(join(ws, file), content);
    sh(ws, "add", "-A");
    sh(ws, "commit", "-qm", msg);
  };
  return { origin, ws, r, other, local };
}

describe.skipIf(!agentBuilt())("base branch against the remote", () => {
  it("sees the remote move and brings it in by fast-forward, on the checkout too", async () => {
    const { ws, r, other } = setup();
    expect(await repoStatus(r, ws, { key: "a", refresh: true })).toMatchObject({ repo: true, remote: true, base: "main", branch: "main", ahead: 0, behind: 0, fetchError: null });
    other("app.txt", "um\ndois\ntrês\nquatro\n", "remoto 1");
    other("b.txt", "b\n", "remoto 2");
    expect(await repoStatus(r, ws, { key: "a", refresh: true })).toMatchObject({ behind: 2, ahead: 0 });
    expect(await pullBase(r, ws, "a", "main")).toEqual({ result: "updated", commits: 2 });
    expect(readFileSync(join(ws, "b.txt"), "utf8")).toBe("b\n");
    expect(sh(ws, "status", "--porcelain")).toBe("");
    expect(await pullBase(r, ws, "a", "main")).toEqual({ result: "current", commits: 0 });
  });

  it("never touches a dirty checkout, and moves the base without a checkout when the person is elsewhere", async () => {
    const { ws, r, other } = setup();
    other("app.txt", "um\ndois\ntrês\nquatro\n", "remoto");
    writeFileSync(join(ws, "app.txt"), "mexendo\n");
    expect((await repoStatus(r, ws, { key: "b", refresh: true })).dirty).toBe(true);
    await expect(pullBase(r, ws, "b", "main")).rejects.toBeInstanceOf(DirtyCheckoutError);
    expect(readFileSync(join(ws, "app.txt"), "utf8")).toBe("mexendo\n");
    sh(ws, "stash", "-q");
    sh(ws, "checkout", "-q", "-b", "minha");
    sh(ws, "stash", "pop", "-q");
    expect(await pullBase(r, ws, "b", "main")).toMatchObject({ result: "updated" });
    expect(sh(ws, "rev-parse", "main")).toBe(sh(ws, "rev-parse", "origin/main"));
    expect(readFileSync(join(ws, "app.txt"), "utf8")).toBe("mexendo\n");
  });

  it("joins diverged sides with a merge and sends them with the release tags", async () => {
    const { origin, ws, r, other, local } = setup();
    local("docs.md", "# PRD\n", "docs");
    sh(ws, "tag", "-a", "v0.1.0", "-m", "Release v0.1.0");
    other("b.txt", "b\n", "remoto");
    const st = await repoStatus(r, ws, { key: "c", refresh: true });
    expect(st).toMatchObject({ ahead: 1, behind: 1, releases: 1 });
    expect(await pullBase(r, ws, "c", "main")).toMatchObject({ result: "diverged" });
    expect(await mergeBase(r, ws, "c", "main", "Dev")).toMatchObject({ conflict: false });
    expect(sh(ws, "log", "-1", "--format=%p", "main").split(" ")).toHaveLength(2);
    expect(readFileSync(join(ws, "b.txt"), "utf8")).toBe("b\n");
    await pushBase(r, ws, "c", "main");
    expect(sh(origin, "rev-parse", "main")).toBe(sh(ws, "rev-parse", "main"));
    expect(sh(origin, "tag", "-l")).toBe("v0.1.0");
    expect(await repoStatus(r, ws, { key: "c" })).toMatchObject({ ahead: 0, behind: 0, releases: 0 });
  });

  it("refuses to send over the remote's new commits", async () => {
    const { ws, r, other, local } = setup();
    local("x.txt", "x\n", "local");
    other("b.txt", "b\n", "remoto");
    await expect(pushBase(r, ws, "d", "main")).rejects.toThrow(/Atualize antes de enviar/);
  });

  it("shows a conflict between both sides and joins with the person's choice", async () => {
    const { ws, r, other, local } = setup();
    local("app.txt", "um\nDOIS local\ntrês\n", "local");
    other("app.txt", "um\nDOIS remoto\ntrês\n", "remoto");
    expect(await mergeBase(r, ws, "e", "main", "Dev")).toEqual({ conflict: true, commit: null });
    const c = await baseConflict(r, ws, "main");
    expect(c.files.map((f) => f.path)).toEqual(["app.txt"]);
    await resolveBaseConflict(r, ws, { base: "main", expect: { target: c.target, source: c.source }, choices: [{ path: "app.txt", content: "um\nDOIS juntos\ntrês\n" }], who: "Dev" });
    expect(readFileSync(join(ws, "app.txt"), "utf8")).toBe("um\nDOIS juntos\ntrês\n");
    expect(sh(ws, "status", "--porcelain")).toBe("");
    expect(sh(ws, "merge-base", "--is-ancestor", "origin/main", "main")).toBe("");
  });

  it("catches up before a release when that is a fast-forward, and only logs otherwise", async () => {
    const { ws, r, other, local } = setup();
    const log: string[] = [];
    other("b.txt", "b\n", "remoto");
    await catchUpBase(r, ws, "main", (m) => log.push(m));
    expect(sh(ws, "rev-parse", "main")).toBe(sh(ws, "rev-parse", "origin/main"));
    local("x.txt", "x\n", "local");
    other("c.txt", "c\n", "remoto 2");
    const before = sh(ws, "rev-parse", "main");
    await catchUpBase(r, ws, "main", (m) => log.push(m));
    expect(sh(ws, "rev-parse", "main")).toBe(before);
    expect(log.at(-1)).toMatch(/divergiram/);
  });

  it("says nothing about a remote when there is none", async () => {
    const ws = tmp("ap-solo-");
    sh(ws, "init", "-q", "-b", "main");
    identity(ws);
    writeFileSync(join(ws, "a"), "a");
    sh(ws, "add", "-A");
    sh(ws, "commit", "-qm", "a");
    const r: Remote = { machine: localMachine([ws]), path: posix };
    expect(await repoStatus(r, ws, { key: "f" })).toMatchObject({ repo: true, remote: false });
    const empty = tmp("ap-empty-");
    expect((await repoStatus({ machine: localMachine([empty]), path: posix }, empty, { key: "g" })).repo).toBe(false);
  });
});
