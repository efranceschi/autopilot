/**
 * Operation (phase 4) end to end: issues by class of service, hotfix releases,
 * maintenance releases, scope changes that reopen conception, deploys.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allowRoot } from "../../agent/src/config.js";
import type { Executor } from "../src/runner/executor.js";
import { pair } from "../../agent/src/pair.js";
import { Tunnel } from "../../agent/src/tunnel.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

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
  review_artifact: async () => ok({ findings: [], summary: "" }),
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

describe.skipIf(!pgUp)("operation (issues, hotfix, maintenance, scope change, deploy)", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, dev: Client, viewer: Client;
  let orgId: string, machineId: string, base: string;
  const tunnels: Tunnel[] = [];
  const life = async () => (await owner.get(`${base}/lifecycle`)).body;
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
    ({ orgId } = await owner.signup("dono@example.com", { orgName: "Acme" }));
    const member = async (email: string, role: string) => {
      const inv = await owner.post(`/api/orgs/${orgId}/invites`, { email, role: "member" });
      const c = srv.client();
      const { userId } = await c.signup(email, { inviteToken: inv.body.token });
      return { c, userId, role };
    };
    const id = (await owner.post(`/api/orgs/${orgId}/projects`, { key: "blog", name: "Blog" })).body.id as string;
    base = `/api/orgs/${orgId}/projects/${id}`;
    const d = await member("dev@example.com", "developer");
    const v = await member("leitor@example.com", "viewer");
    dev = d.c;
    viewer = v.c;
    await owner.put(`${base}/members/${d.userId}`, { roles: ["developer"] });
    await owner.put(`${base}/members/${v.userId}`, { roles: ["viewer"] });
    const code = (await owner.post(`/api/orgs/${orgId}/pairing-codes`)).body.code;
    const cfg = allowRoot(await pair(srv.base, code), mkdtempSync(join(tmpdir(), "ap-ws-")));
    machineId = cfg.agentId;
    await owner.put(`/api/orgs/${orgId}/machines/${machineId}/projects`, { projectIds: [id] });
    const tunnel = new Tunnel({ config: cfg, log: () => {}, minBackoffMs: 50 });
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

  it("standard issues wait for a maintenance release, opened at once when the project runs unattended", async () => {
    const b = await dev.post(`${base}/issues`, { title: "Erro de digitação no rodapé", kind: "bug", severity: "low" });
    expect(b.body.class).toBe("standard");
    // Only the product owner rejects, reclassifies or opens maintenance by hand.
    expect((await dev.patch(`${base}/issues/${b.body.id}`, { reject: true })).status).toBe(403);
    expect((await dev.post(`${base}/maintenance`)).status).toBe(403);
    await approveRelease();
    const l = await settled();
    const m = l.releases.find((x: any) => x.title === "Manutenção");
    expect(m).toMatchObject({ status: "released", tag: "v0.1.2" });
    expect(l.issues.find((i: any) => i.title === "Erro de digitação no rodapé").status).toBe("done");
    expect((await owner.post(`${base}/maintenance`)).status).toBe(409); // nothing queued
  });

  it("a scope change reopens conception, keeps what was delivered and plans only the new work", async () => {
    const before = (await life()).plan.map((t: any) => t.key);
    const r = await dev.post(`${base}/issues`, { title: "Comentários nos posts", description: "leitores comentam", kind: "change" });
    expect(r.body.class).toBe("change");
    await approveRelease();
    const l = await settled();
    const prd = calls.filter((c) => c.type === "write_artifact" && c.input.kind === "prd").at(-1)!;
    expect(prd.input.changeRequest).toMatch(/Mudança de escopo I-00\d: Comentários nos posts/);
    expect(prd.input.previous.version).toBe(1);
    const plan = calls.filter((c) => c.type === "write_plan").at(-1)!;
    expect(plan.input.delivered).toMatch(/R1 Posts \(released 0.1.0\)/);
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
    expect(l.costs.length).toBeGreaterThan(0);
  });
});
