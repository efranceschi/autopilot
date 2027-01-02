/**
 * The dashboard: one look at everything the user can see. Per project: phase,
 * engine state, a decision waiting, questions waiting, steps running and in the
 * queue, failures and cost; across projects: what needs this user, the steps in
 * flight, recent failures and, for administrators, the machines.
 */
import { requireUser, type AppContext } from "../app.js";
import { canProject, policyOf, type ProjectRole } from "../permissions.js";

/** Rows of each kind the dashboard lists at most: one strip per project, for dozens of them. */
const DASH_ROWS = 200;
const DAY = 24 * 60 * 60 * 1000;

export function registerDashboardRoutes({ app, db, relay }: AppContext) {
  /** The top bar's "N running": steps running and queued over the user's projects, in one cheap query. */
  app.get("/api/live", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const t = (await db.pool.query("SELECT * FROM user_step_totals($1)", [req.user.id])).rows[0];
    return { running: t?.running ?? 0, queued: t?.queued ?? 0 };
  });

  app.get("/api/dashboard", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const user = req.user;
    const mine = (await db.pool.query("SELECT * FROM user_projects($1)", [user.id])).rows as {
      id: string; key: string; name: string; my_roles: ProjectRole[]; owner: boolean;
    }[];
    const projects: Record<string, any>[] = [];
    const needsYou: Record<string, any>[] = [];
    const inFlight: Record<string, any>[] = [];
    const failures: Record<string, any>[] = [];
    // Every project's numbers in one call (not a transaction per project).
    const rows = new Map((await db.pool.query("SELECT * FROM user_dashboard($1)", [user.id])).rows.map((x) => [x.id as string, x]));
    // The release each project waits for a person to start.
    const planned = new Map((await db.pool.query("SELECT * FROM user_awaiting_releases($1)", [user.id])).rows.map((x) => [x.project_id as string, x]));
    for (const p of mine) {
      // Server administrators and the project's owner may do everything in it.
      const admin = user.isAdmin || p.owner;
      if (!canProject(admin, p.my_roles, "view")) continue;
      const x = rows.get(p.id);
      if (!x) continue;
      const r = {
        head: { phase: x.phase, engine: x.engine, note: x.note, settings: x.settings, paused: Boolean(x.settings?.paused) },
        cp: x.checkpoint as { id: string; kind: string; stage: string; summary: string; createdAt: string } | null,
        asks: x.asks as { stepId: string; kind: string; createdAt: string; type: string }[],
        counts: { queued: x.queued, running: x.running, failed7d: x.failed7d, succeeded7d: x.succeeded7d, cost7d: x.cost7d, lastActivity: x.last_activity },
        active: x.active as Record<string, unknown>[],
        failed: x.failed as { error: string | null; finishedAt: string }[],
        issues: x.open_issues as number,
      };
      const ref = { projectId: p.id, projectKey: p.key, projectName: p.name };
      // A decision needs this user when they may take it: releases need approve_release, the rest confirm_checkpoints.
      const mayDecide = !!r.cp && canProject(admin, p.my_roles, r.cp.kind === "release" ? "approve_release" : "confirm_checkpoints");
      if (mayDecide && r.cp) needsYou.push({ ...ref, kind: "decision", checkpointKind: r.cp.kind, stage: r.cp.stage, createdAt: r.cp.createdAt });
      const start = r.head.paused ? undefined : planned.get(p.id);
      const mayStart = !!start && canProject(admin, p.my_roles, "manage_project");
      if (mayStart && start) needsYou.push({ ...ref, kind: "start", createdAt: start.since, stopped: true });
      // Only what this person may act on: questions need answer_questions, tool permissions need authorize_sensitive.
      const policy = policyOf(r.head.settings);
      const may = (a: { kind: string }) => canProject(admin, p.my_roles, a.kind === "permission" ? "authorize_sensitive" : "answer_questions", policy);
      const ahead = needsYou.length;
      for (const a of r.asks) if (may(a)) needsYou.push({ ...ref, kind: a.kind === "permission" ? "permission" : "question", stepId: a.stepId, stepType: a.type, createdAt: a.createdAt });
      // A step waiting for a person is not the agent working: it shows in "Precisa de você", not here.
      const waitingOn = new Set(x.asks.map((a: { stepId: string }) => a.stepId));
      // Nothing else runs in the project: it stands still until someone answers.
      if (!r.active.some((s) => !waitingOn.has(s.stepId as string))) for (const n of needsYou.slice(mayDecide ? ahead - 1 : ahead)) n.stopped = true;
      for (const s of r.active) if (!waitingOn.has(s.stepId as string)) inFlight.push({ ...ref, ...s });
      for (const f of r.failed) failures.push({ ...ref, ...f });
      projects.push({
        id: p.id, key: p.key, name: p.name, roles: p.my_roles,
        phase: r.head.phase, engine: r.head.engine, note: r.head.note, canResume: canProject(admin, p.my_roles, "resume", policy),
        decision: r.cp ? { kind: r.cp.kind, stage: r.cp.stage, mine: mayDecide } : null,
        starting: start ? { seq: start.seq, mine: mayStart } : null,
        questions: r.asks.length, openIssues: r.issues, paused: r.head.paused, ...r.counts,
      });
    }
    // What holds a whole project first, then the longest wait.
    needsYou.sort((a, b) => Number(!!b.stopped) - Number(!!a.stopped) || +new Date(a.createdAt) - +new Date(b.createdAt));
    inFlight.sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
    failures.sort((a, b) => +new Date(b.finishedAt) - +new Date(a.finishedAt));
    // Administrators see how many agents are connected and which ones are away (not every agent).
    let machines: { id: string; hostname: string; lastSeen: Date | null; online: boolean }[] | null = null;
    let machineCount = 0;
    if (user.isAdmin) {
      const rows = (await db.pool.query("SELECT id, hostname, last_seen AS \"lastSeen\" FROM machines WHERE removed_at IS NULL AND revoked_at IS NULL ORDER BY hostname")).rows;
      machineCount = rows.length;
      machines = rows.map((m) => ({ ...m, online: relay.isOnline(m.id) }));
    }
    const away = machines ? machines.filter((m) => !m.online) : null;
    // Projects where something is going on (a decision, a question, a run, a failure, a stop) come first,
    // the most recently active on top, and then the quiet ones.
    const busy = (p: Record<string, any>) => !!(p.decision || p.starting || p.questions || p.running || p.queued || p.failed7d || p.engine === "blocked");
    const recent = (a: Record<string, any>, b: Record<string, any>) => +new Date(b.lastActivity ?? 0) - +new Date(a.lastActivity ?? 0);
    const active = projects.filter(busy).sort(recent);
    const quiet = projects.filter((p) => !busy(p)).sort(recent);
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
        machinesOnline: machines ? machineCount - away!.length : null,
        machines: machines ? machineCount : null,
        quietProjects: projects.length - active.length,
      },
      needsYou: needsYou.slice(0, DASH_ROWS),
      inFlight: inFlight.slice(0, DASH_ROWS),
      failures: failures.filter((f) => +new Date() - +new Date(f.finishedAt) < 7 * DAY).slice(0, 10),
      projects: [...active, ...quiet].slice(0, DASH_ROWS),
      machines: away ? away.slice(0, 10) : null,
    };
  });

  /**
   * Since the person's last visit (at most 30 days back): tasks finished, milestones that landed with
   * their score, and what the agents cost, over the projects they can see. The Painel greets with it.
   */
  app.get("/api/dashboard/since", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const user = req.user;
    const raw = String((req.query as Record<string, unknown>).at ?? "");
    const at = new Date(raw);
    if (!raw || Number.isNaN(+at)) return reply.code(400).send({ error: "Informe a data da última visita." });
    const since = new Date(Math.max(+at, Date.now() - 30 * DAY));
    const mine = (await db.pool.query("SELECT * FROM user_projects($1)", [user.id])).rows as {
      id: string; name: string; my_roles: ProjectRole[]; owner: boolean;
    }[];
    let tasksDone = 0, costUsd = 0;
    const milestones: Record<string, unknown>[] = [];
    for (const p of mine) {
      if (!canProject(user.isAdmin || p.owner, p.my_roles, "view")) continue;
      await db.tx(p.id, async (c) => {
        const n = await c.query(
          `SELECT (SELECT count(*)::int FROM tasks WHERE project_id = $1 AND status = 'done' AND done_at > $2) AS tasks,
                  (SELECT coalesce(sum(usage_cost(usage)), 0)::float FROM steps WHERE project_id = $1 AND finished_at > $2) AS cost`, [p.id, since]);
        tasksDone += n.rows[0].tasks;
        costUsd += n.rows[0].cost;
        const ms = await c.query(
          `SELECT m.label, m.title, m.seq, r.seq AS "releaseSeq", m.closed_at AS "closedAt",
                  (SELECT g.overall FROM gates g WHERE g.milestone_id = m.id AND g.passed ORDER BY g.round DESC LIMIT 1) AS score
             FROM milestones m JOIN releases r ON r.id = m.release_id
            WHERE m.project_id = $1 AND m.status = 'closed' AND m.closed_at > $2 ORDER BY m.closed_at DESC LIMIT 5`, [p.id, since]);
        for (const m of ms.rows) milestones.push({ projectId: p.id, projectName: p.name, ...m });
      });
    }
    milestones.sort((a, b) => +new Date(b.closedAt as string) - +new Date(a.closedAt as string));
    return { since: since.toISOString(), tasksDone, costUsd: Math.round(costUsd * 100) / 100, milestones: milestones.slice(0, 5) };
  });
}
