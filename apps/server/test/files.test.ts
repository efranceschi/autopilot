/**
 * The file viewer: a project's folder, an open release's branch and a task's
 * copy, read through the real agent with its policy (secrets listed, never read).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";
import { bestDefinition } from "../src/routes/files.js";

const pgUp = await postgresAvailable();

describe("bestDefinition", () => {
  it("prefers the line that defines the id, in a Markdown document", () => {
    expect(
      bestDefinition(["src/a.py:10:# fixes BL-02", "docs/backlog.md:3:see BL-02 below", "docs/backlog.md:7:## BL-02 Backup", "x:y"], "BL-02"),
    ).toEqual({ path: "docs/backlog.md", line: 7 });
    expect(bestDefinition(["docs/b.md:4:| BL-02 | Backup |"], "BL-02")).toEqual({ path: "docs/b.md", line: 4 });
    expect(bestDefinition([""], "BL-02")).toBeNull();
  });
});

describe.skipIf(!pgUp || !agentBuilt())("file viewer", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, outsider: Client;
  let root: string, base: string, id: string;
  const tunnels: AgentHandle[] = [];

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db);
    owner = srv.client();
    await owner.signup("dono@example.com");
    outsider = srv.client();
    await outsider.signup("fora@example.com");
    root = mkdtempSync(join(tmpdir(), "ap-files-"));
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    // The project's own folder is <shared folder>/<key>.
    const agent = await pairAgent(srv.base, code, root);
    root = join(root, "app");
    mkdirSync(root);
    tunnels.push(agent);
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
    id = (await owner.post(`/api/projects`, { key: "app", name: "App" })).body.id;
    base = `/api/projects/${id}/files`;
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });

    const git = (...a: string[]) => execFileSync("git", a, { cwd: root, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    git("init", "-q", "-b", "main");
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs", "backlog.md"), "# Backlog\n\n## BL-01 Login\n");
    writeFileSync(join(root, "app.py"), "print('oi')\n");
    git("add", "-A");
    git("commit", "-qm", "1");
    git("checkout", "-qb", "release/R1");
    writeFileSync(join(root, "docs", "backlog.md"), "# Backlog\n\n## BL-01 Login\n\n## BL-02 Backup\n");
    git("commit", "-qam", "2");
    git("checkout", "-q", "main");
    writeFileSync(join(root, ".env"), "SECRET=1\n");
    writeFileSync(join(root, "logo.bin"), Buffer.from([0, 1, 2, 3]));
    writeFileSync(join(root, "big.txt"), "x".repeat(1024 * 1024 + 10));
    mkdirSync(join(root, ".autopilot", "worktrees", "T-001"), { recursive: true });
    writeFileSync(join(root, ".autopilot", "worktrees", "T-001", "novo.ts"), "export const a = 1;\n");
  });
  afterAll(async () => {
    for (const t of tunnels) t.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("lists and reads the project's folder, never a secret", async () => {
    const list = await owner.get(base);
    expect(list.status).toBe(200);
    const names = list.body.entries.map((e: any) => `${e.name}:${e.type}${e.denied ? "!" : ""}`);
    expect(names).toEqual(["docs:dir", ".env:file!", "app.py:file", "big.txt:file", "logo.bin:file"]);
    expect((await owner.get(`${base}?path=docs`)).body.entries.map((e: any) => e.name)).toEqual(["backlog.md"]);
    expect((await owner.get(`${base}/content?path=app.py`)).body).toMatchObject({ content: "print('oi')\n", size: 12 });
    expect((await owner.get(`${base}/content?path=.env`)).body).toEqual({ path: ".env", denied: true });
    expect((await owner.get(`${base}/content?path=logo.bin`)).body).toMatchObject({ binary: true });
    expect((await owner.get(`${base}/content?path=big.txt`)).body).toMatchObject({ tooLarge: true });
    expect((await owner.get(`${base}/content?path=nada.txt`)).status).toBe(404);
    for (const bad of ["../etc/passwd", "/etc/passwd", "docs/../../x", "a\\b"]) {
      expect((await owner.get(`${base}/content?path=${encodeURIComponent(bad)}`)).status).toBe(400);
    }
    expect((await outsider.get(base)).status).toBe(404);
    // A file by name, anywhere in the folder and in any case; hidden folders stay out.
    expect((await owner.get(`${base}/search?q=BACK`)).body).toEqual({ files: ["docs/backlog.md"], truncated: false });
    expect((await owner.get(`${base}/search?q=.py`)).body.files).toEqual(["app.py"]);
    expect((await owner.get(`${base}/search?q=novo`)).body.files).toEqual([]);
    expect((await owner.get(`${base}/search?q=`)).status).toBe(400);
    expect((await outsider.get(`${base}/search?q=app`)).status).toBe(404);
  });

  it("offers an open release's branch and a task's copy", async () => {
    await env.db.tx(id, async (c) => {
      const rel = (await c.query("INSERT INTO releases(project_id, seq, title, plan_version, status) VALUES ($1, 1, 'MVP', 1, 'building') RETURNING id", [id])).rows[0].id;
      const ms = (await c.query("INSERT INTO milestones(project_id, release_id, seq, title) VALUES ($1, $2, 1, 'Base') RETURNING id", [id, rel])).rows[0].id;
      await c.query("INSERT INTO tasks(project_id, milestone_id, key, seq, title, status) VALUES ($1, $2, 'T-001', 1, 'Backup', 'doing'), ($1, $2, 'T-002', 2, 'Feito', 'done')", [id, ms]);
    });
    const s = await owner.get(`${base}/sources?prefer=task:T-002`);
    expect(s.body.sources.map((x: any) => x.id)).toEqual(["folder", "release:1", "task:T-001"]);
    expect(s.body.selected).toBe("release:1"); // T-002's copy is gone: its release has its code
    expect((await owner.get(`${base}/sources?prefer=task:T-001`)).body.selected).toBe("task:T-001");

    expect((await owner.get(`${base}/content?source=release:1&path=docs/backlog.md`)).body.content).toContain("BL-02 Backup");
    expect((await owner.get(`${base}?source=task:T-001`)).body.entries.map((e: any) => e.name)).toEqual(["novo.ts"]);
    expect((await owner.get(`${base}/search?source=task:T-001&q=novo`)).body.files).toEqual(["novo.ts"]);
    expect((await owner.get(`${base}/search?source=release:1&q=backlog`)).status).toBe(400);
    expect((await owner.get(`${base}/content?source=release:9&path=a`)).status).toBe(404);

    // An id from the project's documents: found where it is defined.
    expect((await owner.get(`${base}/find?ref=BL-02&source=release:1`)).body).toEqual({ source: "release:1", path: "docs/backlog.md", line: 5 });
    expect((await owner.get(`${base}/find?ref=BL-01`)).body).toEqual({ source: "folder", path: "docs/backlog.md", line: 3 });
    expect((await owner.get(`${base}/find?ref=BL-02`)).status).toBe(404);
  });

  it("shows what changed: the folder's uncommitted work, a release's branch and a task's copy", async () => {
    const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    writeFileSync(join(root, ".git", "info", "exclude"), ".autopilot/\n");
    writeFileSync(join(root, "app.py"), "print('olá')\nprint('fim')\n");
    const folder = (await owner.get(`${base}/changes`)).body;
    expect(folder.files).toEqual([
      { path: ".env", status: "A", add: 0, del: 0, denied: true },
      { path: "app.py", status: "M", add: 2, del: 1 },
      { path: "big.txt", status: "A", add: 0, del: 0, binary: true },
      { path: "logo.bin", status: "A", add: 0, del: 0, binary: true },
    ]);
    expect(folder.diff).toContain("+print('fim')");
    expect(folder.diff).not.toContain("SECRET");
    const one = (await owner.get(`${base}/changes?path=app.py`)).body;
    expect(one.files.map((f: any) => f.path)).toEqual(["app.py"]);

    const rel = (await owner.get(`${base}/changes?source=release:1`)).body;
    expect(rel.files).toEqual([{ path: "docs/backlog.md", status: "M", add: 2, del: 0 }]);
    expect(rel.diff).toContain("+## BL-02 Backup");

    // A real copy for a task of release 1, with work not yet saved.
    await env.db.tx(id, async (c) => {
      const ms = (await c.query("SELECT id FROM milestones WHERE project_id = $1", [id])).rows[0].id;
      await c.query("INSERT INTO tasks(project_id, milestone_id, key, seq, title, status) VALUES ($1, $2, 'T-003', 3, 'Docs', 'doing')", [id, ms]);
    });
    const wt = join(root, ".autopilot", "worktrees", "T-003");
    git(root, "worktree", "add", "-q", "-b", "task/T-003", wt, "release/R1");
    writeFileSync(join(wt, "docs", "backlog.md"), "# Backlog\n");
    writeFileSync(join(wt, "novo.md"), "a\nb\n");
    const task = (await owner.get(`${base}/changes?source=task:T-003`)).body;
    expect(task.files).toEqual([
      { path: "docs/backlog.md", status: "M", add: 0, del: 4 },
      { path: "novo.md", status: "A", add: 2, del: 0 },
    ]);
    // The task's changes say the same while it is built.
    const live = (await owner.get(`/api/projects/${id}/tasks/T-003/changes`)).body;
    expect(live).toMatchObject({ key: "T-003", live: true, files: ["docs/backlog.md", "novo.md"] });
    expect(live.diff).toContain("+a");
    // Once the task saved its work, its changes still start where it met its release.
    git(wt, "add", "-A");
    git(wt, "commit", "-qm", "T-003");
    expect((await owner.get(`${base}/changes?source=task:T-003`)).body.files.map((f: any) => f.path)).toEqual(["docs/backlog.md", "novo.md"]);
    expect((await outsider.get(`${base}/changes`)).status).toBe(404);
  });

  it("saves a file of the folder over the version shown, only for who manages the project", async () => {
    const read = (await owner.get(`${base}/content?path=app.py`)).body;
    expect(read.sha256).toMatch(/^[0-9a-f]{64}$/);
    // Only the folder gives a hash to save over.
    expect((await owner.get(`${base}/content?source=release:1&path=app.py`)).body.sha256).toBeUndefined();

    const saved = await owner.put(`${base}/content`, { path: "app.py", content: "print('olá')\n", sha256: read.sha256 });
    expect(saved.status).toBe(200);
    expect(readFileSync(join(root, "app.py"), "utf8")).toBe("print('olá')\n");
    expect(saved.body.sha256).toBe((await owner.get(`${base}/content?path=app.py`)).body.sha256);

    // Saving again over the old version: the file changed since, nothing is written.
    const stale = await owner.put(`${base}/content`, { path: "app.py", content: "print('velho')\n", sha256: read.sha256 });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toContain("mudou desde que você abriu");
    expect(readFileSync(join(root, "app.py"), "utf8")).toBe("print('olá')\n");

    // Secrets are never written; paths stay inside the folder.
    const env = (await owner.put(`${base}/content`, { path: ".env", content: "X=1\n", sha256: saved.body.sha256 })).status;
    expect([403, 409]).toContain(env);
    expect(readFileSync(join(root, ".env"), "utf8")).toBe("SECRET=1\n");
    expect((await owner.put(`${base}/content`, { path: "../fora.txt", content: "x", sha256: saved.body.sha256 })).status).toBe(400);

    // Someone who only sees the project cannot save.
    const viewer = srv.client();
    const viewerId = (await viewer.signup("leitor@example.com")).userId;
    await owner.put(`/api/projects/${id}/members/${viewerId}`, { roles: ["viewer"] });
    expect((await viewer.put(`${base}/content`, { path: "app.py", content: "x", sha256: saved.body.sha256 })).status).toBe(403);
    expect((await outsider.put(`${base}/content`, { path: "app.py", content: "x", sha256: saved.body.sha256 })).status).toBe(404);
  });
});
