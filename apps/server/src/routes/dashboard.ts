/**
 * The dashboard: one look at everything the user can see. Per project: phase,
 * engine state, a decision waiting, questions waiting, steps running and in the
 * queue, failures and cost; across projects: what needs this user, the steps in
 * flight, recent failures and, for administrators, the machines.
 */
import { requireUser, type AppContext } from "../app.js";
import { canProject, policyOf, type ProjectRole } from "../permissions.js";

const DAY = 24 * 60 * 60 * 1000;

export function registerDashboardRoutes({ app, db, relay }: AppContext) {
  app.get("/api/dashboard", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const user = req.user;
    const mine = (await db.pool.query("SELECT * FROM user_projects($1)", [user.id])).rows as {
      id: string; key: string; name: string; my_roles: ProjectRole[]; org_admin: boolean;
    }[];
    const projects: Record<string, any>[] = [];
    const needsYou: Record<string, any>[] = [];
    const inFlight: Record<string, any>[] = [];
    const failures: Record<string, any>[] = [];
    for (const p of mine) {
      // Server and organization administrators may do everything in the project.
      const admin = user.isAdmin || p.org_admin;
      if (!canProject(admin, p.my_roles, "view")) continue;
      // One project at a time: row-level security scopes each transaction to one project.
      const r = await db.tx(p.id, async (c) => {
        const head = (await c.query("SELECT phase, engine, engine_note AS note, settings FROM projects WHERE id = $1", [p.id])).rows[0];
        const cp = (await c.query("SELECT id, kind, stage, summary, created_at AS \"createdAt\" FROM checkpoints WHERE project_id = $1 AND status = 'open' ORDER BY created_at DESC LIMIT 1", [p.id])).rows[0] ?? null;
        const asks = (
          await c.query(
            `SELECT a.step_id AS "stepId", a.kind, a.created_at AS "createdAt", s.type
               FROM step_asks a JOIN steps s ON s.id = a.step_id
              WHERE a.project_id = $1 AND a.answered_at IS NULL AND s.state IN ('queued', 'dispatched', 'waiting')
              ORDER BY a.created_at`,
            [p.id],
          )
        ).rows;
        const counts = (
          await c.query(
            `SELECT count(*) FILTER (WHERE state = 'queued')::int AS queued,
                    count(*) FILTER (WHERE state IN ('dispatched', 'waiting'))::int AS running,
                    count(*) FILTER (WHERE state = 'failed' AND finished_at > now() - interval '7 days')::int AS "failed7d",
                    count(*) FILTER (WHERE state = 'succeeded' AND finished_at > now() - interval '7 days')::int AS "succeeded7d",
                    round(coalesce(sum((usage->>'costUsd')::numeric) FILTER (WHERE created_at > now() - interval '7 days'), 0), 4)::float AS "cost7d",
                    round(coalesce(sum((usage->>'costUsd')::numeric), 0), 4)::float AS "costTotal",
                    max(created_at) AS "lastActivity"
               FROM steps WHERE project_id = $1`,
            [p.id],
          )
        ).rows[0];
        const active = (
          await c.query(
            `SELECT id AS "stepId", type, state, stage, created_at AS "createdAt", machine_id AS "machineId",
                    input->'task'->>'key' AS "taskKey", input->'task'->>'title' AS "taskTitle"
               FROM steps WHERE project_id = $1 AND state IN ('queued', 'dispatched', 'waiting') ORDER BY created_at DESC LIMIT 20`,
            [p.id],
          )
        ).rows;
        const failed = (
          await c.query(
            `SELECT id AS "stepId", type, stage, error, finished_at AS "finishedAt"
               FROM steps WHERE project_id = $1 AND state = 'failed' AND finished_at > now() - interval '7 days'
              ORDER BY finished_at DESC LIMIT 5`,
            [p.id],
          )
        ).rows;
        const issues = (await c.query("SELECT count(*)::int AS n FROM issues WHERE project_id = $1 AND status = 'open'", [p.id])).rows[0].n as number;
        return { head, cp, asks, counts, active, failed, issues };
      });
      const ref = { projectId: p.id, projectKey: p.key, projectName: p.name };
      // A decision needs this user when they may take it: releases need approve_release, the rest confirm_checkpoints.
      const mayDecide = !!r.cp && canProject(admin, p.my_roles, r.cp.kind === "release" ? "approve_release" : "confirm_checkpoints");
      if (mayDecide) needsYou.push({ ...ref, kind: "decision", checkpointKind: r.cp.kind, stage: r.cp.stage, createdAt: r.cp.createdAt });
      // Only what this person may act on: questions need answer_questions, tool permissions need authorize_sensitive.
      const policy = policyOf(r.head.settings);
      const may = (a: { kind: string }) => canProject(admin, p.my_roles, a.kind === "permission" ? "authorize_sensitive" : "answer_questions", policy);
      for (const a of r.asks) if (may(a)) needsYou.push({ ...ref, kind: a.kind === "permission" ? "permission" : "question", stepId: a.stepId, stepType: a.type, createdAt: a.createdAt });
      for (const s of r.active) inFlight.push({ ...ref, ...s });
      for (const f of r.failed) failures.push({ ...ref, ...f, error: typeof f.error === "string" ? f.error.split("\n")[0].slice(0, 300) : null });
      projects.push({
        id: p.id, key: p.key, name: p.name, roles: p.my_roles,
        phase: r.head.phase, engine: r.head.engine, note: r.head.note, canResume: canProject(admin, p.my_roles, "resume", policy),
        decision: r.cp ? { kind: r.cp.kind, stage: r.cp.stage, mine: mayDecide } : null,
        questions: r.asks.length, openIssues: r.issues, ...r.counts,
      });
    }
    needsYou.sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt));
    inFlight.sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
    failures.sort((a, b) => +new Date(b.finishedAt) - +new Date(a.finishedAt));
    let machines = null;
    if (user.isAdmin) {
      const rows = (await db.pool.query("SELECT id, hostname, last_seen AS \"lastSeen\" FROM machines WHERE removed_at IS NULL AND revoked_at IS NULL ORDER BY hostname")).rows;
      machines = rows.map((m) => ({ ...m, online: relay.isOnline(m.id) }));
    }
    const sum = (k: "queued" | "running" | "failed7d" | "succeeded7d" | "cost7d" | "openIssues") => projects.reduce((n, p) => n + (Number(p[k]) || 0), 0);
    return {
      at: new Date().toISOString(),
      totals: {
        projects: projects.length,
        needsYou: needsYou.length,
        running: sum("running"),
        queued: sum("queued"),
        failed7d: sum("failed7d"),
        succeeded7d: sum("succeeded7d"),
        cost7d: Math.round(sum("cost7d") * 100) / 100,
        openIssues: sum("openIssues"),
        machinesOnline: machines ? machines.filter((m) => m.online).length : null,
        machines: machines ? machines.length : null,
      },
      needsYou: needsYou.slice(0, 20),
      inFlight: inFlight.slice(0, 20),
      failures: failures.filter((f) => +new Date() - +new Date(f.finishedAt) < 7 * DAY).slice(0, 10),
      projects,
      machines,
    };
  });
}
