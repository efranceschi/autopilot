/**
 * First steps: the tips each person has seen (welcome, pre-flight checklist...) are kept on their account,
 * and /api/me says whether their model provider is saved, which the pre-flight checklist shows.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer } from "./helpers.js";

const TOKEN = "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-wxyz";
const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("first-time tips", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let one: Client;
  let two: Client;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { credentialProbe: async () => ({ ok: true, message: "ok" }) });
    one = srv.client();
    two = srv.client();
    await one.signup("um@example.com");
    await two.signup("dois@example.com");
  });
  afterAll(async () => {
    await srv?.app.close().catch(() => {});
    await env?.drop();
  });

  it("starts with nothing seen and no provider", async () => {
    expect((await one.get("/api/me")).body).toMatchObject({ tips: {}, provider: false });
  });

  it("keeps what each person saw, apart from the others", async () => {
    const r = await one.post("/api/me/tips", { seen: ["welcome", "route"] });
    expect(r.status).toBe(200);
    expect(Object.keys(r.body.tips).sort()).toEqual(["route", "welcome"]);
    expect(Object.keys((await one.get("/api/me")).body.tips).sort()).toEqual(["route", "welcome"]);
    expect((await two.get("/api/me")).body.tips).toEqual({});
    // Seeing a tip again keeps the first time.
    const first = r.body.tips.welcome;
    expect((await one.post("/api/me/tips", { seen: ["welcome"] })).body.tips.welcome).toBe(first);
  });

  it("shows everything again on reset and refuses odd names", async () => {
    expect((await one.post("/api/me/tips", { reset: true })).body.tips).toEqual({});
    expect((await one.post("/api/me/tips", { seen: ["Não vale!"] })).status).toBe(400);
    expect((await new Client(srv.base).raw("POST", "/api/me/tips", { seen: ["welcome"] })).status).toBe(401);
  });

  it("says when the person's provider is saved", async () => {
    expect((await one.put("/api/me/claude-credential/token", { token: TOKEN })).status).toBe(200);
    expect((await one.get("/api/me")).body.provider).toBe(true);
    expect((await two.get("/api/me")).body.provider).toBe(false);
  });
});

describe.skipIf(!pgUp)("since the last visit", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  let outsider: Client;
  let id: string;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db);
    owner = srv.client();
    outsider = srv.client();
    await owner.signup("dono@example.com");
    await makeAdmin(env.db, (await owner.get("/api/me")).body.user.id);
    await outsider.signup("fora@example.com");
    id = (await owner.post("/api/projects", { key: "visita", name: "Visita" })).body.id;
    await env.db.tx(id, async (c) => {
      const rel = (await c.query("INSERT INTO releases(project_id, seq, title, plan_version, status) VALUES ($1, 1, 'MVP', 1, 'building') RETURNING id", [id])).rows[0].id;
      const ms = (await c.query("INSERT INTO milestones(project_id, release_id, seq, title, label, status, closed_at) VALUES ($1, $2, 2, 'Fotos', 'M1.2', 'closed', now()) RETURNING id", [id, rel])).rows[0].id;
      await c.query("INSERT INTO milestones(project_id, release_id, seq, title, label, status, closed_at) VALUES ($1, $2, 1, 'Base', 'M1.1', 'closed', now() - interval '3 days')", [id, rel]);
      await c.query("INSERT INTO tasks(project_id, milestone_id, key, seq, title, status, done_at) VALUES ($1, $2, 'T-001', 1, 'a', 'done', now()), ($1, $2, 'T-002', 2, 'b', 'done', now() - interval '3 days'), ($1, $2, 'T-003', 3, 'c', 'doing', null)", [id, ms]);
      await c.query("INSERT INTO gates(project_id, milestone_id, round, overall, cutoff, passed, hard_floor, exit_check, findings, scores) VALUES ($1, $2, 1, 80, 85, false, '{}', '{}', '[]', '{}'), ($1, $2, 2, 91, 85, true, '{}', '{}', '[]', '{}')", [id, ms]);
    });
  });
  afterAll(async () => {
    await srv?.app.close().catch(() => {});
    await env?.drop();
  });

  it("counts what finished after the visit, with the score that passed", async () => {
    const at = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const r = await owner.get(`/api/dashboard/since?at=${encodeURIComponent(at)}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ tasksDone: 1, costUsd: 0, milestones: [{ projectId: id, projectName: "Visita", label: "M1.2", seq: 2, releaseSeq: 1, score: 91 }] });
    expect(r.body.milestones).toHaveLength(1);
  });

  it("shows nothing of other people's projects and refuses a bad date", async () => {
    const at = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    expect((await outsider.get(`/api/dashboard/since?at=${encodeURIComponent(at)}`)).body).toMatchObject({ tasksDone: 0, milestones: [] });
    expect((await owner.get("/api/dashboard/since?at=ontem")).status).toBe(400);
  });

  it("opens the logbook of a closed milestone", async () => {
    const r = await owner.get(`/api/projects/${id}/logbook/1/2`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ milestone: { label: "M1.2", title: "Fotos", releaseSeq: 1 }, tasks: { done: 2, total: 3 }, decisions: 0, gate: { overall: 91, passed: true } });
    expect((await owner.get(`/api/projects/${id}/logbook/1/9`)).status).toBe(404);
  });
});
