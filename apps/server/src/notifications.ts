/**
 * The notification bell. Nothing is stored per notification: each one is
 * derived from what the database already says (decisions and questions
 * waiting, a blocked project, failed steps, project events in the audit log,
 * a new server version, a missing credential). Each has a stable key, and the
 * keys a person has read are kept in notification_reads.
 *
 * Severity: "important" needs someone to act; "warning" went wrong; "success"
 * and "info" are news. `pending` marks what stays until it is dealt with,
 * read or not.
 */
import type { AnthropicCredentials } from "./anthropic-credential.js";
import type { SessionUser } from "./app.js";
import type { Db } from "./db/db.js";
import { canProject, policyOf, type ProjectRole } from "./permissions.js";
import type { Relay } from "./relay.js";
import type { Updater } from "./update/updater.js";

export type Severity = "important" | "warning" | "success" | "info";

export interface Notification {
  key: string;
  type: string;
  severity: Severity;
  pending: boolean;
  at: string;
  projectId?: string;
  projectKey?: string;
  projectName?: string;
  data: Record<string, unknown>;
  read: boolean;
}

/** How far back failures and project events go. */
export const WINDOW_DAYS = 7;
const MAX_NEWS = 50;

/** Audit actions shown as project news, with their severity. */
export const EVENT_SEVERITY: Record<string, Severity> = {
  "lifecycle.phase": "info",
  "lifecycle.planning_done": "success",
  "lifecycle.construction_done": "success",
  "lifecycle.blocked": "warning",
  "milestone.closed": "success",
  "release.approved": "success",
  "release.rejected": "warning",
  "release.released": "success",
  "task.blocked": "warning",
  "issue.reported": "info",
  "checkpoint.decided_by_policy": "info",
};

interface Sources {
  db: Db;
  relay: Relay;
  updater?: Updater;
  credentials: AnthropicCredentials;
}

const iso = (d: Date | string) => new Date(d).toISOString();

/** Everything the user should hear about, newest first, without the read flag. */
async function collect({ db, relay, updater, credentials }: Sources, user: SessionUser): Promise<Omit<Notification, "read">[]> {
  const out: Omit<Notification, "read">[] = [];
  const mine = (await db.pool.query("SELECT * FROM user_projects($1)", [user.id])).rows as {
    id: string; key: string; name: string; my_roles: ProjectRole[]; org_admin: boolean;
  }[];
  let queuedSteps = 0;
  for (const p of mine) {
    // Server and organization administrators may do everything in the project.
    const admin = user.isAdmin || p.org_admin;
    if (!canProject(admin, p.my_roles, "view")) continue;
    const ref = { projectId: p.id, projectKey: p.key, projectName: p.name };
    const r = await db.tx(p.id, async (c) => {
      const head = (await c.query("SELECT engine, engine_note AS note, settings FROM projects WHERE id = $1", [p.id])).rows[0];
      const cp = (await c.query("SELECT id, kind, stage, created_at FROM checkpoints WHERE project_id = $1 AND status = 'open' ORDER BY created_at DESC LIMIT 1", [p.id])).rows[0] ?? null;
      const asks = (
        await c.query(
          `SELECT a.step_id, a.kind, a.created_at, s.type
             FROM step_asks a JOIN steps s ON s.id = a.step_id
            WHERE a.project_id = $1 AND a.answered_at IS NULL AND s.state IN ('queued', 'dispatched', 'waiting')
            ORDER BY a.created_at`,
          [p.id],
        )
      ).rows;
      const failed = (
        await c.query(
          `SELECT id, type, stage, error, finished_at FROM steps
            WHERE project_id = $1 AND state = 'failed' AND finished_at > now() - make_interval(days => $2)
            ORDER BY finished_at DESC LIMIT 20`,
          [p.id, WINDOW_DAYS],
        )
      ).rows;
      const events = (
        await c.query(
          `SELECT id, action, target, detail, at FROM audit_log
            WHERE project_id = $1 AND action = ANY($2) AND at > now() - make_interval(days => $3)
              AND actor_user_id IS DISTINCT FROM $4
            ORDER BY at DESC LIMIT 30`,
          [p.id, Object.keys(EVENT_SEVERITY), WINDOW_DAYS, user.id],
        )
      ).rows;
      const queued = (await c.query("SELECT count(*)::int AS n FROM steps WHERE project_id = $1 AND state = 'queued'", [p.id])).rows[0].n as number;
      return { head, cp, asks, failed, events, queued };
    });
    queuedSteps += r.queued;

    // A decision goes to whoever may take it: releases need approve_release, the rest confirm_checkpoints.
    if (r.cp) {
      if (canProject(admin, p.my_roles, r.cp.kind === "release" ? "approve_release" : "confirm_checkpoints")) {
        out.push({ key: `decision:${r.cp.id}`, type: "decision", severity: "important", pending: true, at: iso(r.cp.created_at), ...ref, data: { checkpointKind: r.cp.kind, stage: r.cp.stage } });
      }
    }
    // Only what this person may act on: questions, tool permissions (authorize_sensitive) and unblocking (resume).
    const policy = policyOf(r.head.settings);
    const may = (action: "answer_questions" | "authorize_sensitive" | "resume") => canProject(admin, p.my_roles, action, policy);
    {
      for (const a of r.asks) {
        if (!may(a.kind === "permission" ? "authorize_sensitive" : "answer_questions")) continue;
        out.push({
          key: `ask:${a.step_id}:${a.kind}:${iso(a.created_at)}`,
          type: a.kind === "permission" ? "permission" : "question",
          severity: "important", pending: true, at: iso(a.created_at), ...ref, data: { stepId: a.step_id, stepType: a.type },
        });
      }
    }
    // While the project is blocked, its latest block is something to act on, not news.
    let blockedEventId: string | null = null;
    if (r.head.engine === "blocked") {
      const ev = r.events.find((e) => e.action === "lifecycle.blocked");
      blockedEventId = ev ? String(ev.id) : null;
      if (may("resume")) {
        out.push({
          key: `blocked:${p.id}:${blockedEventId ?? "now"}`, type: "blocked", severity: "important", pending: true,
          at: iso(ev ? ev.at : new Date()), ...ref, data: { note: r.head.note ?? null },
        });
      }
    }
    for (const f of r.failed) {
      out.push({
        key: `failed:${f.id}`, type: "step_failed", severity: "warning", pending: false, at: iso(f.finished_at), ...ref,
        data: { stepId: f.id, stepType: f.type, stage: f.stage, error: typeof f.error === "string" ? f.error.split("\n")[0].slice(0, 300) : null },
      });
    }
    for (const e of r.events) {
      if (String(e.id) === blockedEventId) continue;
      out.push({
        key: `event:${e.id}`, type: "event", severity: EVENT_SEVERITY[e.action] ?? "info", pending: false, at: iso(e.at), ...ref,
        data: { action: e.action, target: e.target, detail: e.detail ?? {} },
      });
    }
  }

  // Each organization the user administers that has no Claude credential.
  const orgs = (
    await db.pool.query<{ id: string; name: string }>(
      `SELECT o.id, o.name::text AS name FROM organizations o
        WHERE NOT EXISTS (SELECT 1 FROM anthropic_credential ac WHERE ac.organization_id = o.id)
          AND ($2 OR EXISTS (SELECT 1 FROM organization_admins oa WHERE oa.organization_id = o.id AND oa.user_id = $1))
        ORDER BY o.name`,
      [user.id, user.isAdmin],
    )
  ).rows;
  for (const o of orgs) {
    out.push({ key: `credential:missing:${o.id}`, type: "credential_missing", severity: "important", pending: true, at: iso(new Date()), data: { organizationId: o.id, organizationName: o.name } });
  }
  if (user.isAdmin) {
    if (queuedSteps > 0) {
      const machines = (await db.pool.query("SELECT id FROM machines WHERE removed_at IS NULL AND revoked_at IS NULL")).rows as { id: string }[];
      if (!machines.some((m) => relay.isOnline(m.id))) {
        out.push({ key: "machines:offline", type: "machines_offline", severity: "important", pending: true, at: iso(new Date()), data: { queued: queuedSteps, machines: machines.length } });
      }
    }
    if (updater) {
      const check = updater.latestCheck;
      if (check && check.behind > 0) {
        out.push({
          key: `update:${check.target}`, type: "server_update", severity: "info", pending: false, at: check.commits[0]?.date ? iso(check.commits[0].date) : check.at,
          data: { behind: check.behind, latest: check.commits[0] ?? null },
        });
      }
      const result = updater.latestResult();
      if (result && !result.ok && Date.now() - +new Date(result.finishedAt) < WINDOW_DAYS * 86_400_000) {
        out.push({
          key: `update-failed:${result.finishedAt}`, type: "update_failed", severity: "warning", pending: false, at: iso(result.finishedAt),
          data: { error: result.error ?? null, rolledBack: !!result.rolledBack },
        });
      }
    }
  }

  out.sort((a, b) => +new Date(b.at) - +new Date(a.at));
  const pending = out.filter((n) => n.pending);
  const news = out.filter((n) => !n.pending).slice(0, MAX_NEWS);
  return [...pending, ...news];
}

/** The user's notifications with their read state, and the counts the bell shows. */
export async function notificationsFor(src: Sources, user: SessionUser) {
  const items = await collect(src, user);
  const keys = items.map((n) => n.key);
  const read = new Set(
    (await src.db.pool.query("SELECT key FROM notification_reads WHERE user_id = $1 AND key = ANY($2)", [user.id, keys])).rows.map((r) => r.key as string),
  );
  // Read marks of notifications gone for a while are not needed any more.
  await src.db.pool.query("DELETE FROM notification_reads WHERE user_id = $1 AND read_at < now() - interval '30 days' AND NOT (key = ANY($2))", [user.id, keys]);
  const list: Notification[] = items.map((n) => ({ ...n, read: read.has(n.key) }));
  return {
    at: new Date().toISOString(),
    unread: list.filter((n) => !n.read).length,
    /** Unread notifications that need someone to act: the bell shows these in the attention color. */
    unreadImportant: list.filter((n) => !n.read && n.severity === "important").length,
    pending: list.filter((n) => n.pending).length,
    items: list,
  };
}

/** Marks notifications as read: the given keys, or every one the user has now. */
export async function markRead(src: Sources, user: SessionUser, keys: string[] | "all") {
  const list = keys === "all" ? (await collect(src, user)).map((n) => n.key) : keys;
  if (!list.length) return 0;
  await src.db.pool.query(
    `INSERT INTO notification_reads (user_id, key) SELECT $1, k FROM unnest($2::text[]) AS k
     ON CONFLICT (user_id, key) DO NOTHING`,
    [user.id, list],
  );
  return list.length;
}
