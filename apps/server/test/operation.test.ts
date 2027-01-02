/**
 * Operation (phase 4) end to end: issues by class of service, hotfix releases,
 * maintenance releases, scope changes that reopen conception when started, deploys.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, pairOnly, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";
import { projectView } from "./helpers.js";

const pgUp = await postgresAvailable();
const calls: { type: string; input: any }[] = [];
let deployOk = true;
const ok = (o: object) => ({ output: o });

const fakes: Record<string, Executor> = {
  interview: async () => ok({ title: "Blog", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: async (c) => {
    const i = c.step.input as any;
    calls.push({ type: "write_artifact", input: i });
    return ok({ title: i.kind, content_markdown: `# ${i.kind}\n${i.changeRequest ?? ""}`, summary: "s", ...(i.kind === "prd" ? { has_ui: false } : {}) });
  },
  review_artifact: async (ctx) => {
    calls.push({ type: "review_artifact", input: ctx.step.input });
    return ok({ findings: [], summary: "" });
  },
  write_plan: async (c) => {
    const i = c.step.input as any;
    calls.push({ type: "write_plan", input: i });
    const title = i.delivered ? "Comentários" : "Posts";
    return ok({ plan_markdown: "# Plano", releases: [{ title, milestones: [{ title, tasks: [{ title: `Fazer ${title.toLowerCase()}` }] }] }] });
  },
  implement_task: async (c) => {
    calls.push({ type: "implement_task", input: c.step.input });
    return ok({ summary: "ok", commit: "c1" });
  },
  qa_gate: async () =>
    ok({ hard_floor: { build_ok: true, tests_ok: true, secrets_found: false, evidence: "" }, exit_check: { passed: true, evidence: "" }, findings: [], summary: "" }),
  release_review: async (c) => {
    const r = (c.step.input as any).release;
    calls.push({ type: "release_review", input: c.step.input });
    return ok({ version: r.kind === "hotfix" ? "0.1.1" : r.kind === "maintenance" ? "0.1.2" : `0.${r.seq}.0`, review_markdown: "# r", summary: "" });
  },
  finalize_release: async (c) => ok({ tag: `v${(c.step.input as any).version}`, mainCommit: "m" }),
  deploy_release: async (c) => {
    calls.push({ type: "deploy_release", input: c.step.input });
    return ok(deployOk ? { deployed: true, healthy: true, log: "ok" } : { deployed: false, rolledBack: true, log: "health falhou" });
  },
};

describe.skipIf(!pgUp || !agentBuilt())("operation (issues, hotfix, maintenance, scope change, deploy)", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, dev: Client, viewer: Client;
  let machineId: string, base: string;
  const tunnels: AgentHandle[] = [];
  const life = async () => (await projectView(owner, base));
  const approveRelease = async () => {
    const l = await until(async () => {
      const x = await life();
      return x.openCheckpoint?.kind === "release" && x;
    }, 15000);
    expect((await owner.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "approve" })).status).toBe(200);
    return l;
  };
  const settled = () =>
    until(async () => {
      const x = await life();
      return x.project.engine === "done" && x;
    }, 15000);

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: fakes });
    owner = srv.client();
    expect((await owner.signup("dono@example.com")).isAdmin).toBe(true);
    const member = async (email: string, role: string) => {
      const c = srv.client();
      const { userId } = await c.signup(email);
      return { c, userId, role };
    };
    const id = (await owner.post(`/api/projects`, { key: "blog", name: "Blog" })).body.id as string;
    base = `/api/projects/${id}`;
    const d = await member("dev@example.com", "developer");
    const v = await member("leitor@example.com", "viewer");
    dev = d.c;
    viewer = v.c;
    await owner.put(`${base}/members/${d.userId}`, { roles: ["developer"] });
    await owner.put(`${base}/members/${v.userId}`, { roles: ["viewer"] });
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    const cfg = await pairAgent(srv.base, code, mkdtempSync(join(tmpdir(), "ap-ws-")));
    machineId = cfg.agentId;
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [id] });
    const tunnel = cfg;
    tunnels.push(tunnel);
    tunnel.start();
    await until(() => srv.relay.isOnline(machineId));
  });
  afterAll(async () => {
    for (const t of tunnels) t.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("delivers the first release and deploys it", async () => {
    expect((await dev.post(`${base}/issues`, { title: "cedo demais", kind: "bug" })).status).toBe(409); // lifecycle not started
    await owner.patch(`${base}/settings`, { deploy: { enabled: true } });
    await owner.post(`${base}/lifecycle/start`, { idea: "um blog com posts e comentários", presence: "unattended" });
    await approveRelease();
    const l = await settled();
    expect(l.project.phase).toBe("stable");
    expect(l.releases[0]).toMatchObject({ status: "released", tag: "v0.1.0" });
    expect(l.releases[0].deploy).toMatchObject({ deployed: true, healthy: true });
    expect(calls.filter((c) => c.type === "deploy_release").map((c) => c.input)).toEqual([{ version: "0.1.0", tag: "v0.1.0" }]);
  });

  it("issues follow project roles; only the product owner picks the class", async () => {
    expect((await viewer.post(`${base}/issues`, { title: "não posso", kind: "bug" })).status).toBe(403);
    expect((await dev.post(`${base}/issues`, { title: "classe à força", kind: "bug", class: "expedite" })).status).toBe(403);
  });

  it("a high bug becomes a hotfix release built ahead and released as a patch; a failed deploy opens another", async () => {
    deployOk = false;
    const r = await dev.post(`${base}/issues`, { title: "Post some ao editar", description: "ao salvar, o texto some", kind: "bug", severity: "high" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ key: "I-001", class: "expedite", status: "scheduled" });
    await approveRelease();
    const l = await until(async () => {
      const x = await life();
      return x.issues.some((i: any) => i.title.startsWith("Deploy de v0.1.1 falhou")) && x;
    }, 15000);
    deployOk = true;
    const hot = l.releases.find((x: any) => x.title === "Hotfix I-001");
    expect(hot).toMatchObject({ status: "released", tag: "v0.1.1" });
    expect(l.issues.find((i: any) => i.key === "I-001")).toMatchObject({ status: "done", taskKey: expect.stringMatching(/^T-/) });
    const fail = l.issues.find((i: any) => i.title.startsWith("Deploy de v0.1.1 falhou"));
    expect(fail).toMatchObject({ class: "expedite", severity: "critical", status: "scheduled" });
    expect(calls.find((c) => c.type === "release_review" && c.input.release.kind === "hotfix")).toBeTruthy();
    // The deploy hotfix goes through approval like any release.
    await approveRelease();
    await settled();
  });

  it("standard issues wait for a maintenance release, which only a person opens", async () => {
    const b = await dev.post(`${base}/issues`, { title: "Erro de digitação no rodapé", kind: "bug", severity: "low" });
    expect(b.body.class).toBe("standard");
    // Only the product owner rejects, reclassifies or opens maintenance by hand.
    expect((await dev.patch(`${base}/issues/${b.body.id}`, { reject: true })).status).toBe(403);
    expect((await dev.post(`${base}/maintenance`)).status).toBe(403);
    // Even unattended, nothing starts by itself.
    await new Promise((ok) => setTimeout(ok, 300));
    expect((await life()).project.engine).toBe("done");
    expect((await owner.post(`${base}/maintenance`)).status).toBe(201);
    await approveRelease();
    const l = await settled();
    const m = l.releases.find((x: any) => x.title === "Manutenção");
    expect(m).toMatchObject({ status: "released", tag: "v0.1.2" });
    expect(l.issues.find((i: any) => i.title === "Erro de digitação no rodapé").status).toBe("done");
    expect((await owner.post(`${base}/maintenance`)).status).toBe(409); // nothing queued
  });

  it("scope changes wait until a person starts planning, then reopen conception together and plan only the new work", async () => {
    const before = (await life()).plan.map((t: any) => t.key);
    const prds = () => calls.filter((c) => c.type === "write_artifact" && c.input.kind === "prd").length;
    const prdsBefore = prds();
    const r = await dev.post(`${base}/issues`, { title: "Comentários nos posts", description: "leitores comentam", kind: "change" });
    expect(r.body.class).toBe("change");
    expect((await dev.post(`${base}/issues`, { title: "Curtidas nos comentários", description: "leitores curtem", kind: "change" })).body.class).toBe("change");
    // Nothing starts by itself: the person may still file more requests.
    await new Promise((ok) => setTimeout(ok, 300));
    const queued = await life();
    expect(queued.project.engine).toBe("done");
    expect(queued.counts.queuedChanges).toBe(2);
    const listed = await owner.get(`${base}/issues?status=open&class=change`);
    expect(listed.body.items.map((i: any) => i.title).sort()).toEqual(["Comentários nos posts", "Curtidas nos comentários"]);
    expect(queued.stages.every((s: any) => s.status === "done" || s.status === "skipped")).toBe(true);
    expect(prds()).toBe(prdsBefore);
    expect((await viewer.post(`${base}/changes/start`)).status).toBe(403);
    expect((await owner.post(`${base}/changes/start`)).status).toBe(200);
    expect((await owner.post(`${base}/changes/start`)).status).toBe(409); // nothing left in the queue
    await approveRelease();
    const l = await settled();
    const prd = calls.filter((c) => c.type === "write_artifact" && c.input.kind === "prd").at(-1)!;
    expect(prds()).toBe(prdsBefore + 1); // one replan for both
    expect(prd.input.changeRequest).toMatch(/Mudança de escopo I-00\d: Comentários nos posts/);
    expect(prd.input.changeRequest).toMatch(/Mudança de escopo I-00\d: Curtidas nos comentários/);
    expect(prd.input.previous.version).toBe(1);
    const plan = calls.filter((c) => c.type === "write_plan").at(-1)!;
    expect(plan.input.delivered).toMatch(/R1 Posts \(released 0.1.0\)/);
    // Whoever writes and whoever reviews knows the scope changed: the brief still tells the old one.
    expect(plan.input.changeRequest).toMatch(/remover ou adaptar o que já foi construído/);
    for (const step of [prd, plan, calls.filter((c) => c.type === "review_artifact" && c.input.target === "prd").at(-1)!]) {
      expect(step.input.scope).toMatch(/Comentários nos posts/);
      expect(step.input.scope).toMatch(/Curtidas nos comentários/);
    }
    expect(l.releases.map((x: any) => [x.seq, x.title, x.status])).toEqual([
      [1, "Posts", "released"],
      [2, "Hotfix I-001", "released"],
      [3, expect.stringMatching(/^Hotfix I-00/), "released"],
      [4, "Manutenção", "released"],
      [5, "Comentários", "released"],
    ]);
    const after = l.plan.map((t: any) => t.key);
    expect(after.slice(0, before.length)).toEqual(before); // delivered tasks keep their keys
    expect(new Set(after).size).toBe(after.length);
    expect(l.issues.find((i: any) => i.title === "Comentários nos posts").status).toBe("done");
    expect(l.issues.find((i: any) => i.title === "Curtidas nos comentários").status).toBe("done");
    expect(l.costs.length).toBeGreaterThan(0);
    // The totals per stage, kept as steps report their usage, match adding up every step.
    const pid = base.split("/").pop()!;
    const direct = await env.db.tx(pid, async (c) => (
      await c.query(
        `SELECT coalesce(stage, 'avulso') AS stage, count(*)::int AS steps, round(sum(coalesce((usage->>'costUsd')::numeric, 0)), 4)::float AS "costUsd"
           FROM steps WHERE project_id = $1 GROUP BY 1`,
        [pid],
      )
    ).rows);
    const byStage = (xs: any[]) => Object.fromEntries(xs.map((x) => [x.stage, [x.steps, x.costUsd]]));
    expect(byStage(l.costs)).toEqual(byStage(direct.filter((x: any) => x.steps > 0)));
  });

  it("serves a large project in parts: the board's release, release summaries, closed milestones on demand, issues by page", async () => {
    const first = await owner.raw("GET", `${base}/lifecycle`);
    const light = await first.json();
    // Asked again with nothing changed: "not modified", no body.
    const tag = first.headers.get("etag")!;
    expect(tag).toMatch(/^W\//);
    const again = await fetch(`${srv.base}${base}/lifecycle`, { headers: { cookie: owner.cookie, "if-none-match": tag } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    // All five releases are out: the lifecycle carries the last one's tasks, not the whole plan.
    expect(light.currentReleaseSeq).toBe(5);
    expect(new Set(light.plan.map((t: any) => t.releaseSeq))).toEqual(new Set([5]));
    expect(light.issues).toBeUndefined();
    expect(light.releases[0].review).toBeUndefined();
    expect(light.counts).toEqual({ openIssues: 0, maintainableIssues: 0, queuedChanges: 0, openRequirements: [], failedGates: 0, newRules: 0 });

    const backlog = (await owner.get(`${base}/backlog`)).body;
    expect(backlog.current).toBe(5);
    const r1 = backlog.releases[0];
    expect(r1).toMatchObject({ seq: 1, title: "Posts", status: "released" });
    expect(r1.tasks).toBeGreaterThan(0);
    expect(r1.done).toBe(r1.tasks);

    // A published release: its milestones are closed, so their tasks come only when asked.
    const rel = (await owner.get(`${base}/backlog/releases/1`)).body;
    expect(rel.release).toMatchObject({ seq: 1, status: "released" });
    expect(rel.milestones.every((m: any) => m.status === "closed" && m.items === null)).toBe(true);
    const tasks = (await owner.get(`${base}/backlog/releases/1?milestone=${rel.milestones[0].seq}`)).body.tasks;
    expect(tasks.length).toBe(rel.milestones[0].tasks);
    expect(tasks[0]).toMatchObject({ releaseSeq: 1, milestoneSeq: rel.milestones[0].seq });
    expect((await owner.get(`${base}/backlog/releases/99`)).status).toBe(404);

    // Issues: one state per page, with counts, searchable by key or title.
    const done = (await owner.get(`${base}/issues?status=done&limit=1`)).body;
    expect(done.items.length).toBe(1);
    expect(done.total).toBe(done.counts.done);
    expect(done.total).toBeGreaterThan(1);
    const second = (await owner.get(`${base}/issues?status=done&limit=1&offset=1`)).body.items[0];
    expect(second.key).not.toBe(done.items[0].key);
    const found = (await owner.get(`${base}/issues?status=done&q=${encodeURIComponent("rodapé")}`)).body.items;
    expect(found.map((i: any) => i.title)).toEqual(["Erro de digitação no rodapé"]);
    expect((await owner.get(`${base}/issues?status=done&q=I-001`)).body.items.map((i: any) => i.key)).toEqual(["I-001"]);
    expect((await owner.get(`${base}/issues?status=nope`)).status).toBe(400);
    // Most urgent first: critical and high before the rest.
    const SEV = ["critical", "high", "medium", "low", null];
    const urgent = (await owner.get(`${base}/issues?status=done&sort=severity`)).body.items.filter((i: any) => i.class !== "expedite");
    const ranks = urgent.map((i: any) => SEV.indexOf(i.severity ?? null));
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));

    // Tasks of the whole backlog: by key or title, by state, a page at a time, with counts per state.
    const all = (await owner.get(`${base}/backlog/tasks?limit=2`)).body;
    expect(all.items.length).toBe(2);
    expect(all.total).toBe(backlog.releases.reduce((n: number, r: any) => n + r.tasks, 0));
    expect(all.counts.done).toBeGreaterThan(0);
    const one = all.items[1];
    const byKey = (await owner.get(`${base}/backlog/tasks?q=${one.key}`)).body;
    expect(byKey.items.map((t: any) => t.key)).toEqual([one.key]);
    expect(byKey.items[0]).toMatchObject({ releaseSeq: one.releaseSeq, milestoneSeq: one.milestoneSeq });
    expect((await owner.get(`${base}/backlog/tasks?status=blocked`)).body).toMatchObject({ items: [], total: 0 });
    expect((await owner.get(`${base}/backlog/tasks?status=done&offset=1&limit=1`)).body.items[0].key).toBe(all.items[1].key);
    expect((await owner.get(`${base}/backlog/tasks?status=nope`)).status).toBe(400);

    // Quality: the last round of each gate, newest first, earlier rounds on demand.
    const quality = (await owner.get(`${base}/quality`)).body;
    expect(quality.gates.total).toBe(quality.gates.counts.total);
    expect(quality.gates.items.length).toBe(Math.min(quality.gates.total, quality.gates.limit));
    const g = quality.gates.items[0];
    expect(g).toMatchObject({ releaseSeq: 5 });
    const rounds = (await owner.get(`${base}/quality/rounds?milestone=${g.milestoneId}`)).body.rounds;
    expect(rounds.length).toBe(g.rounds);
    expect(rounds[rounds.length - 1].round).toBe(g.round);
    expect((await owner.get(`${base}/quality?failed=1`)).body.gates.items.every((x: any) => !x.passed)).toBe(true);
    expect((await owner.get(`${base}/quality/rounds?milestone=nope`)).status).toBe(400);
  });
});
