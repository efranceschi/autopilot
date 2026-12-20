/**
 * The project's Git page, through the agent's operations (in process) on a real
 * repository: the checkout's state, branches against upstream and base, tags,
 * stashes, the history with merges, a commit in full, and the parsers alone.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import type { Remote } from "../src/runner/git.js";
import { cleanUrl, gitCommit, gitLog, gitOverview, LOG_REF, parseStatus, parseTrack } from "../src/runner/git-view.js";
import { agentBuilt, localMachine } from "./agent.js";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));

describe("git page parsers", () => {
  it("reads porcelain v2 status", () => {
    const out = ["# branch.oid abc", "# branch.head main", "# branch.upstream origin/main", "# branch.ab +2 -1", "1 M. N... 100644 100644 100644 a b x.txt", "1 .M N... 100644 100644 100644 a b y.txt",
      "2 R. N... 100644 100644 100644 a b R100 new.txt", "old.txt", "u UU N... 1 1 1 1 a b c z.txt", "? n.txt", "? m.txt", ""].join("\0");
    expect(parseStatus(out)).toEqual({ status: { staged: 2, changed: 1, untracked: 2, conflicted: 1 }, upstream: { name: "origin/main", ahead: 2, behind: 1 } });
  });
  it("reads upstream tracking and hides credentials", () => {
    expect(parseTrack("ahead 3, behind 4")).toEqual({ ahead: 3, behind: 4, gone: false });
    expect(parseTrack("gone")).toEqual({ ahead: 0, behind: 0, gone: true });
    expect(cleanUrl("https://user:tok@github.com/a/b.git")).toBe("https://github.com/a/b.git");
    expect(cleanUrl("git@github.com:a/b.git")).toBe("git@github.com:a/b.git");
  });
  it("only takes real refs as a filter", () => {
    expect(LOG_REF.test("refs/heads/feature/x")).toBe(true);
    expect(LOG_REF.test("refs/remotes/origin/main")).toBe(true);
    expect(LOG_REF.test("refs/heads/a..b")).toBe(false);
    expect(LOG_REF.test("--all")).toBe(false);
    expect(LOG_REF.test("refs/heads/x y")).toBe(false);
  });
});

describe.skipIf(!agentBuilt())("git page on a real repository", () => {
  it("shows branches, merges, status and a commit", async () => {
    const origin = tmp("ap-origin-");
    sh(origin, "init", "-q", "--bare", "-b", "main");
    const ws = tmp("ap-ws-");
    sh(ws, "init", "-q", "-b", "main");
    sh(ws, "config", "user.email", "dev@example.com");
    sh(ws, "config", "user.name", "Dev");
    writeFileSync(join(ws, "a.txt"), "um\n");
    sh(ws, "add", "-A");
    sh(ws, "commit", "-qm", "inicial");
    sh(ws, "remote", "add", "origin", `https://u:segredo@example.com/x.git`);
    sh(ws, "checkout", "-qb", "feature/login");
    writeFileSync(join(ws, "b.txt"), "dois\n");
    sh(ws, "add", "-A");
    sh(ws, "commit", "-qm", "login");
    sh(ws, "checkout", "-q", "main");
    writeFileSync(join(ws, "c.txt"), "três\n");
    sh(ws, "add", "-A");
    sh(ws, "commit", "-qm", "outra coisa");
    sh(ws, "merge", "-q", "--no-ff", "-m", "Junta o login", "feature/login");
    sh(ws, "tag", "v1.0.0");
    sh(ws, "checkout", "-qb", "fix/x");
    writeFileSync(join(ws, "a.txt"), "um\nmais\n");
    sh(ws, "stash", "-q");
    writeFileSync(join(ws, "a.txt"), "um\noutra\n");
    writeFileSync(join(ws, "novo.txt"), "n\n");

    const m = localMachine([ws]);
    try {
      const r: Remote = { machine: m, path: posix };
      const o = (await gitOverview(r, ws, "main"))!;
      expect(o.branch).toBe("fix/x");
      expect(o.base).toBe("main");
      expect(o.status).toEqual({ staged: 0, changed: 1, untracked: 1, conflicted: 0 });
      expect(o.operation).toBeNull();
      expect(o.remoteUrl).toBe("https://example.com/x.git");
      expect(o.stashes).toHaveLength(1);
      expect(o.tags.map((t) => t.name)).toEqual(["v1.0.0"]);
      expect(o.commits).toBe(4);
      expect(o.branches[0]).toMatchObject({ name: "fix/x", current: true });
      const feature = o.branches.find((b) => b.name === "feature/login")!;
      expect(feature.merged).toBe(true);

      const log = await gitLog(r, ws, { skip: 0, limit: 2 });
      expect(log.more).toBe(true);
      expect(log.commits[0]!.subject).toBe("Junta o login");
      expect(log.commits[0]!.parents).toHaveLength(2);
      expect(log.commits[0]!.refs).toEqual(expect.arrayContaining(["HEAD -> refs/heads/fix/x", "tag: refs/tags/v1.0.0", "refs/heads/main"]));
      const all = await gitLog(r, ws, { skip: 0, limit: 50 });
      expect(all.commits.map((c) => c.subject)).toEqual(["Junta o login", "outra coisa", "login", "inicial"]);
      const only = await gitLog(r, ws, { ref: "refs/heads/feature/login", skip: 0, limit: 50 });
      expect(only.commits.map((c) => c.subject)).toEqual(["login", "inicial"]);

      const merge = await gitCommit(r, ws, all.commits[0]!.hash, 100_000);
      expect(merge.subject).toBe("Junta o login");
      expect(merge.files.map((f) => f.path)).toEqual(["b.txt"]);
      const root = await gitCommit(r, ws, all.commits[3]!.hash.slice(0, 8), 100_000);
      expect(root.files).toEqual([expect.objectContaining({ path: "a.txt", status: "A" })]);
    } finally {
      m.close();
    }
  });
});
