/**
 * The notification bell: what each person is told about (by role and project),
 * the events they caused themselves left out, and the read marks.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { audit } from "../src/steps-repo.js";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer } from "./helpers.js";

const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("notifications", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  let viewer: Client;
  let adminId: string;
  let projectId: string;
  let otherId: string;
  let machineId: string;
  let askedStep: string;
  let failedStep: string;

  beforeAll(async () => {
    env = await freshDatabase();
    // No Claude credential anywhere: administrators are told.
    srv = await startServer(env.db, { anthropicEnv: {} });
    admin = srv.client();
    adminId = (await admin.signup("admin@example.com")).userId;
    await makeAdmin(env.db, adminId);
    viewer = srv.client();
    await viewer.signup("viewer@example.com");
    projectId = (await admin.post("/api/projects", { key: "bell-app", name: "Sino" })).body.id;
    otherId = (await admin.post("/api/projects", { key: "other-app", name: "Outro" })).body.id;
    expect((await admin.post(`/api/projects/${projectId}/invites`, { email: "viewer@example.com", roles: ["viewer"] })).body.added).toBe(true);

    // A machine that is not connected, a step waiting in the queue with a question, and a failed step.
    machineId = (await env.db.pool.query("INSERT INTO machines(hostname, public_key) VALUES ('offline', 'x') RETURNING id")).rows[0].id;
    await env.db.tx(projectId, async (c) => {
      askedStep = (await c.query("INSERT INTO steps(project_id, machine_id, type) VALUES ($1, $2, 'interview') RETURNING id", [projectId, machineId])).rows[0].id;
      await c.query("INSERT INTO step_asks(project_id, step_id, ask_id, kind, payload) VALUES ($1, $2, 'q1', 'question', '{}')", [projectId, askedStep]);
      failedStep = (
        await c.query("INSERT INTO steps(project_id, machine_id, type, state, error, finished_at) VALUES ($1, $2, 'write_prd', 'failed', 'quebrou\nstack', now()) RETURNING id", [projectId, machineId])
      ).rows[0].id;
      await audit(c, projectId, "release.released", { target: "r1", detail: { tag: "v1.0.0" } });
      await audit(c, projectId, "lifecycle.phase", { userId: adminId, target: projectId, detail: { phase: "planning" } });
      await audit(c, projectId, "step.created", { target: askedStep });
    });
    await env.db.tx(otherId, (c) => audit(c, otherId, "issue.reported", { target: "i1", detail: { key: "ISS-1" } }));
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  const types = (items: { type: string; projectId?: string }[]) => items.map((n) => n.type).sort();

  it("tells administrators what needs them and what happened", async () => {
    const r = await admin.get("/api/notifications");
    expect(r.status).toBe(200);
    expect(types(r.body.items)).toEqual(["credential_missing", "event", "event", "machines_offline", "question", "step_failed"].sort());
    // Pending items come first, and the admin's own phase change is not news to them.
    expect(r.body.items.slice(0, r.body.pending).every((n: { pending: boolean }) => n.pending)).toBe(true);
    expect(r.body.items.find((n: { data: { action?: string } }) => n.data.action === "lifecycle.phase")).toBeUndefined();
    expect(r.body.items.find((n: { type: string }) => n.type === "step_failed").data).toMatchObject({ stepId: failedStep, stepType: "write_prd", error: "quebrou" });
    expect(r.body.items.find((n: { type: string }) => n.type === "question")).toMatchObject({ severity: "important", projectId, data: { stepId: askedStep } });
    expect(r.body.unread).toBe(6);
    expect(r.body.unreadImportant).toBe(3);
  });

  it("shows a viewer only their projects' news, with no actions", async () => {
    const r = await viewer.get("/api/notifications");
    expect(types(r.body.items)).toEqual(["event", "event", "step_failed"]);
    expect(r.body.items.every((n: { projectId: string }) => n.projectId === projectId)).toBe(true);
    // Someone else's phase change is news to the viewer; internal actions are not.
    expect(r.body.items.map((n: { data: { action?: string } }) => n.data.action).filter(Boolean).sort()).toEqual(["lifecycle.phase", "release.released"]);
    expect(r.body.unreadImportant).toBe(0);
  });

  it("keeps read marks per person", async () => {
    const before = (await admin.get("/api/notifications")).body;
    const failed = before.items.find((n: { type: string }) => n.type === "step_failed").key;
    expect((await admin.post("/api/notifications/read", { keys: [failed] })).status).toBe(200);
    const after = (await admin.get("/api/notifications")).body;
    expect(after.unread).toBe(before.unread - 1);
    expect(after.items.find((n: { key: string }) => n.key === failed).read).toBe(true);
    // The viewer's copy of the same notification is still unread.
    expect((await viewer.get("/api/notifications")).body.items.find((n: { key: string }) => n.key === failed).read).toBe(false);

    expect((await admin.post("/api/notifications/read", { all: true })).body.marked).toBe(6);
    const none = (await admin.get("/api/notifications")).body;
    expect(none.unread).toBe(0);
    // What needs someone stays listed until it is dealt with.
    expect(types(none.items.filter((n: { pending: boolean }) => n.pending))).toEqual(["credential_missing", "machines_offline", "question"]);
  });

  it("drops an ask once it is answered, and a new one is unread", async () => {
    await env.db.tx(projectId, (c) => c.query("UPDATE step_asks SET answered_at = now() WHERE step_id = $1", [askedStep]));
    expect(types((await admin.get("/api/notifications")).body.items)).not.toContain("question");
    await env.db.tx(projectId, (c) => c.query("INSERT INTO step_asks(project_id, step_id, ask_id, kind, payload) VALUES ($1, $2, 'p1', 'permission', '{}')", [projectId, askedStep]));
    const r = (await admin.get("/api/notifications")).body;
    expect(r.items.find((n: { type: string }) => n.type === "permission").read).toBe(false);
    expect(r.unreadImportant).toBe(1);
  });

  it("refuses anonymous callers and bad bodies", async () => {
    expect((await srv.client().get("/api/notifications")).status).toBe(401);
    expect((await admin.post("/api/notifications/read", { keys: [] })).status).toBe(400);
  });
});
