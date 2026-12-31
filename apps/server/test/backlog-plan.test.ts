/**
 * Planning by hand on the Backlog board: items move between "Sem release" and the
 * releases that have not started, new releases come from a dropped item, Claude
 * groups a release's loose items into milestones before it is built, and a
 * finished project starts the releases planned on the board.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, projectView, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();
const organized: any[] = [];
const built: string[] = [];
const ok = (o: object) => ({ output: o });

const fakes: Record<string, Executor> = {
  interview: async () => ok({ title: "Blog", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: async (c) => {
    const i = c.step.input as any;
    return ok({ title: i.kind, content_markdown: `# ${i.kind}`, summary: "s", ...(i.kind === "prd" ? { has_ui: false } : {}) });
  },
  review_artifact: async () => ok({ findings: [], summary: "" }),
  write_plan: async () =>
    ok({
      plan_markdown: "# Plano",
      releases: [
        { title: "Posts", milestones: [{ title: "Posts", tasks: [{ title: "Escrever posts" }] }] },
        { title: "Busca", milestones: [{ title: "Busca", tasks: [{ title: "Indexar posts" }, { title: "Buscar por título", depends_on: ["Indexar posts"] }] }] },
      ],
    }),
  organize_release: async (c) => {
    const i = c.step.input as any;
    organized.push(i);
    const keys = i.tasks.map((t: any) => t.key);
    // A key Claude made up is ignored; an empty group is dropped.
    return ok({
      milestones: [
        { title: "Primeiro", goal: "g1", exit_check: "e1", tasks: [...keys.slice(0, 1), "T-999"] },
        { title: "Segundo", goal: "g2", exit_check: "e2", tasks: keys.slice(1) },
      ],
      depends_on: keys.length > 1 ? [{ key: keys[1], on: [keys[0]] }] : [],
    });
  },
  implement_task: async (c) => {
    built.push((c.step.input as any).task.key);
    return ok({ summary: "ok", commit: "c1" });
  },
  qa_gate: async () =>
    ok({ hard_floor: { build_ok: true, tests_ok: true, secrets_found: false, evidence: "" }, exit_check: { passed: true, evidence: "" }, findings: [], summary: "" }),
  release_review: async (c) => ok({ version: `0.${(c.step.input as any).release.seq}.0`, review_markdown: "# r", summary: "" }),
  finalize_release: async (c) => ok({ tag: `v${(c.step.input as any).version}`, mainCommit: "m" }),
};

describe.skipIf(!pgUp || !agentBuilt())("planning on the Backlog board", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, dev: Client;
  let base: string;
  const tunnels: AgentHandle[] = [];
  const plan = async () => (await owner.get(`${base}/backlog/plan`)).body;
  const move = (key: string, to: object, who = owner) => who.post(`${base}/backlog/move`, { key, to });
  const keysOf = (r: any) => r.milestones.flatMap((m: any) => m.items.map((i: any) => i.key));
  const approveRelease = async (seq: number) => {
    const l = await until(async () => {
      const x = await projectView(owner, base);
      return x.openCheckpoint?.kind === "release" && x.releases.find((r: any) => r.seq === seq)?.status === "awaiting_approval" && x;
    }, 15000);
    expect((await owner.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "approve" })).status).toBe(200);
  };
  const settled = () => until(async () => (await projectView(owner, base)).project.engine === "done", 15000);

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: fakes });
    owner = srv.client();
    await owner.signup("dono@example.com");
    const id = (await owner.post(`/api/projects`, { key: "blog", name: "Blog" })).body.id as string;
    base = `/api/projects/${id}`;
    dev = srv.client();
    const { userId } = await dev.signup("dev@example.com");
    await owner.put(`${base}/members/${userId}`, { roles: ["developer"] });
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    const cfg = await pairAgent(srv.base, code, mkdtempSync(join(tmpdir(), "ap-ws-")));
    await owner.put(`/api/machines/${cfg.agentId}/projects`, { projectIds: [id] });
    tunnels.push(cfg);
    cfg.start();
    await until(() => srv.relay.isOnline(cfg.agentId));
    const st = await owner.post(`${base}/lifecycle/start`, { idea: "um blog com posts e busca", presence: "unattended" });
    expect(st.status).toBeLessThan(300);
    // R1 waits for its approval; R2 has not started.
    await until(async () => (await projectView(owner, base)).openCheckpoint?.kind === "release", 20000);
  }, 30000);
  afterAll(async () => {
    for (const t of tunnels) t.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("shows the pool, the release being built and the releases that have not started", async () => {
    const i = await dev.post(`${base}/issues`, { title: "Exportar posts em CSV", kind: "improvement" });
    expect(i.body).toMatchObject({ key: "I-001", status: "open" });
    const p = await plan();
    expect(p.pool.items).toEqual([{ key: "I-001", task: null, title: "Exportar posts em CSV", type: "improvement", estimate: null, issueId: expect.any(String), waits: null }]);
    expect(p.current).toMatchObject({ seq: 1, title: "Posts", status: "awaiting_approval" });
    expect(p.releases.map((r: any) => [r.seq, r.title, keysOf(r)])).toEqual([[2, "Busca", ["T-002", "T-003"]]]);
    expect(p.canStart).toBe(false);
  });

  it("moves items between the pool, planned releases and a new release; only who manages the project", async () => {
    expect((await move("I-001", { release: 2 }, dev)).status).toBe(403);
    // An issue dropped in a release becomes a task there, under "A organizar", and keeps its key on the board.
    expect((await move("I-001", { release: 2 })).body).toEqual({ key: "T-004", release: 2 });
    let p = await plan();
    expect(p.pool.total).toBe(0);
    const r2 = p.releases[0];
    expect(r2.milestones.map((m: any) => [m.title, m.loose, m.items.map((x: any) => x.key)])).toEqual([
      ["A organizar", true, ["I-001"]],
      ["Busca", false, ["T-002", "T-003"]],
    ]);
    // A plan task to the pool, then to a new release; what it depended on no longer holds it.
    expect((await move("T-003", { pool: true })).status).toBe(200);
    p = await plan();
    expect(p.pool.items.map((x: any) => x.key)).toEqual(["T-003"]);
    const n = await move("T-003", { newRelease: true });
    expect(n.body).toEqual({ key: "T-003", release: 3 });
    expect((await owner.patch(`${base}/backlog/releases/3`, { title: "Busca avançada" })).status).toBe(200);
    // The issue's task goes back to the pool, still shown as the issue.
    expect((await move("I-001", { pool: true })).status).toBe(200);
    p = await plan();
    expect(p.pool.items).toEqual([{ key: "I-001", task: "T-004", title: "Exportar posts em CSV", type: "improvement", estimate: null, issueId: expect.any(String), waits: null }]);
    expect(p.releases.map((r: any) => [r.seq, r.title, keysOf(r)])).toEqual([
      [2, "Busca", ["T-002"]],
      [3, "Busca avançada", ["T-003"]],
    ]);
    expect((await move("I-001", { release: 3 })).body).toEqual({ key: "T-004", release: 3 });
    // The release being built cannot take items; a milestone must exist.
    expect((await move("T-001", { pool: true })).status).toBe(409);
    expect((await move("T-002", { release: 1 })).status).toBe(409);
    expect((await move("T-002", { release: 3, milestone: 9 })).status).toBe(404);
    // A release removed sends its items back to the pool.
    await move("T-002", { newRelease: true, title: "Descartável" });
    expect((await owner.raw("DELETE", `${base}/backlog/releases/4`)).status).toBe(200);
    p = await plan();
    expect(p.pool.items.map((x: any) => x.key).sort()).toEqual(["T-002"]);
    await move("T-002", { release: 2 });
  });

  it("Claude groups the loose items before the release is built; the plan is kept in order", { timeout: 60000 }, async () => {
    await approveRelease(1);
    await approveRelease(2);
    await approveRelease(3);
    await settled();
    // R2 got its loose item (T-002, moved back) organized as one group; R3 had T-003 and the issue's task.
    const r3 = organized.find((o) => o.release.seq === 3);
    expect(r3.tasks.map((t: any) => t.key)).toEqual(["T-003", "T-004"]);
    expect(r3.release.title).toBe("Busca avançada");
    const l = await projectView(owner, base);
    expect(l.releases.map((r: any) => [r.seq, r.status])).toEqual([[1, "released"], [2, "released"], [3, "released"]]);
    expect(l.issues.find((i: any) => i.key === "I-001").status).toBe("done");
    expect(built).toEqual(expect.arrayContaining(["T-001", "T-002", "T-003", "T-004"]));
    const r = (await owner.get(`${base}/backlog/releases/3`)).body;
    expect(r.milestones.map((m: any) => [m.title, m.exitCheck, m.tasks])).toEqual([
      ["Primeiro", "e1", 1],
      ["Segundo", "e2", 1],
      // The release gate of the Quality phase: its own milestone, with no task when it passes the first time.
      ["Qualidade da release R3", "O build e a suíte inteira passam na branch da release, e cada história dos requisitos entregue nesta release funciona de ponta a ponta.", 0],
    ]);
    // R2's emptied plan milestone was dropped before building.
    const r2 = (await owner.get(`${base}/backlog/releases/2`)).body;
    expect(r2.milestones.map((m: any) => m.title)).toEqual(["Primeiro"]);
  });

  it("a finished project waits for a person to start what was planned on the board", { timeout: 30000 }, async () => {
    // Supervised: queued items wait on the board instead of opening maintenance by themselves.
    expect((await owner.patch(`${base}/settings`, { autonomy: 2 })).status).toBe(200);
    const j = await owner.post(`${base}/issues`, { title: "Feed RSS", kind: "improvement" });
    expect(j.body).toMatchObject({ key: "I-002", status: "open" });
    expect((await move("I-002", { newRelease: true, title: "Feed" })).body).toEqual({ key: "T-005", release: 4 });
    const p = await plan();
    expect(p.canStart).toBe(true);
    const l = await projectView(owner, base);
    expect(l.project.engine).toBe("done");
    expect(l.project.engine_note ?? l.project.engineNote).toMatch(/1 release\(s\) planejada\(s\)/);
    expect((await dev.post(`${base}/backlog/start`)).status).toBe(403);
    expect((await owner.post(`${base}/backlog/start`)).status).toBe(200);
    await approveRelease(4);
    await settled();
    expect((await plan()).canStart).toBe(false);
    expect((await owner.post(`${base}/backlog/start`)).status).toBe(409);
  });
});
