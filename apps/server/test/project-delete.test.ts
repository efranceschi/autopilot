import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freshDatabase, makeAdmin, postgresAvailable, startServer } from "./helpers.js";

const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("deleting a project", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db);
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  it("lets the product owner delete it with everything in it; others may not", async () => {
    const admin = srv.client();
    const { userId: adminId } = await admin.signup("dono@example.com");
    await makeAdmin(env.db, adminId);
    const dev = srv.client();
    const { userId: devId } = await dev.signup("dev@example.com");
    const outsider = srv.client();
    await outsider.signup("fora@example.com");

    const p = (await admin.post("/api/projects", { key: "apagar", name: "Apagar" })).body;
    const other = (await admin.post("/api/projects", { key: "fica", name: "Fica" })).body;
    expect((await admin.put(`/api/projects/${p.id}/members/${devId}`, { roles: ["developer"] })).status).toBe(200);

    // A machine with a finished step and its log, to show the cascade reaches every table.
    const m = await env.db.tx(null, async (c) => (await c.query("INSERT INTO machines(hostname, public_key) VALUES ('h', 'k') RETURNING id")).rows[0]);
    await env.db.tx(p.id, async (c) => {
      await c.query("INSERT INTO machine_projects(machine_id, project_id) VALUES ($1,$2)", [m.id, p.id]);
      const s = (await c.query("INSERT INTO steps(project_id, machine_id, type, state) VALUES ($1,$2,'echo','succeeded') RETURNING id", [p.id, m.id])).rows[0];
      await c.query("INSERT INTO step_events(project_id, step_id, seq, kind, text) VALUES ($1,$2,0,'status','ok')", [p.id, s.id]);
    });

    expect((await outsider.del(`/api/projects/${p.id}`)).status).toBe(404);
    expect((await dev.del(`/api/projects/${p.id}`)).status).toBe(403);

    expect((await admin.del(`/api/projects/${p.id}`)).body).toEqual({ ok: true });
    expect((await admin.get(`/api/projects/${p.id}`)).status).toBe(404);
    expect((await admin.get("/api/projects")).body.map((x: { id: string }) => x.id)).toEqual([other.id]);
    expect((await admin.del(`/api/projects/${p.id}`)).status).toBe(404);

    const left = await env.db.tx(p.id, async (c) => ({
      steps: (await c.query("SELECT count(*)::int AS n FROM steps WHERE project_id = $1", [p.id])).rows[0].n,
      events: (await c.query("SELECT count(*)::int AS n FROM step_events WHERE project_id = $1", [p.id])).rows[0].n,
      members: (await c.query("SELECT count(*)::int AS n FROM project_memberships WHERE project_id = $1", [p.id])).rows[0].n,
      machines: (await c.query("SELECT count(*)::int AS n FROM machine_projects WHERE project_id = $1", [p.id])).rows[0].n,
    }));
    expect(left).toEqual({ steps: 0, events: 0, members: 0, machines: 0 });

    // The deletion itself stays on record, server-wide; the machine stays.
    const log = await env.db.tx(null, async (c) => (await c.query("SELECT project_id, detail FROM audit_log WHERE action = 'project.deleted'")).rows);
    expect(log).toEqual([{ project_id: null, detail: { key: "apagar", name: "Apagar" } }]);
    const machines = await env.db.tx(null, async (c) => (await c.query("SELECT count(*)::int AS n FROM machines")).rows[0].n);
    expect(machines).toBe(1);
  });
});
