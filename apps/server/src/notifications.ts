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
import type { ModelProviders } from "./model-provider.js";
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
  "strategy.advice": "info",
};

export interface Sources {
  db: Db;
  relay: Relay;
  updater?: Updater;
  credentials: ModelProviders;
}

const iso = (d: Date | string) => new Date(d).toISOString();

/** Everything the user should hear about, newest first, without the read flag. */
async function collect({ db, relay, updater, credentials }: Sources, user: SessionUser): Promise<Omit<Notification, "read">[]> {
  const out: Omit<Notification, "read">[] = [];
  const mine = (await db.pool.query("SELECT * FROM user_projects($1)", [user.id])).rows as {
    id: string; key: string; name: string; my_roles: ProjectRole[]; owner: boolean;
  }[];
  let queuedSteps = 0;
  /** Whether this person moves some project (their subscription would pay for the steps). */
  let acts = false;
  // Every project's sources in one call (not a transaction per project).
  const rows = new Map(
    (await db.pool.query("SELECT * FROM user_notification_sources($1, $2, $3)", [user.id, WINDOW_DAYS, Object.keys(EVENT_SEVERITY)])).rows.map((x) => [x.id as string, x]),
  );
  const open = (await db.pool.query("SELECT * FROM user_open_requirements($1)", [user.id])).rows;
  // The release each project waits for a person to start.
  const planned = new Map((await db.pool.query("SELECT * FROM user_awaiting_releases($1)", [user.id])).rows.map((x) => [x.project_id as string, x]));
  for (const p of mine) {
    // Server administrators and the project's owner may do everything in it.
    const admin = user.isAdmin || p.owner;
    if (!canProject(admin, p.my_roles, "view")) continue;
    if (canProject(admin, p.my_roles, "run_steps") || canProject(admin, p.my_roles, "confirm_checkpoints")) acts = true;
    const ref = { projectId: p.id, projectKey: p.key, projectName: p.name };
    for (const i of open) {
      if (i.project_id !== p.id || (i.reported_by !== user.id && !canProject(admin, p.my_roles, "manage_project"))) continue;
      out.push({ key: `requirements:${i.issue_id}:${iso(i.at)}`, type: "requirements", severity: "important", pending: true, at: iso(i.at), ...ref, data: { key: i.key, title: i.title } });
    }
    const x = rows.get(p.id);
    if (!x) continue;
    const r = {
      head: { engine: x.engine as string, note: x.note as string | null, settings: x.settings },
      cp: x.checkpoint as { id: string; kind: string; stage: string; created_at: string } | null,
      asks: x.asks as { step_id: string; kind: string; created_at: string; type: string }[],
      failed: x.failed as { id: string; type: string; stage: string | null; error: string | null; finished_at: string }[],
      events: x.events as { id: number; action: string; target: string | null; detail: Record<string, unknown> | null; at: string }[],
      queued: x.queued as number,
    };
    queuedSteps += r.queued;

    // A decision goes to whoever may take it: releases need approve_release, the rest confirm_checkpoints.
    if (r.cp) {
      if (canProject(admin, p.my_roles, r.cp.kind === "release" ? "approve_release" : "confirm_checkpoints")) {
        out.push({ key: `decision:${r.cp.id}`, type: "decision", severity: "important", pending: true, at: iso(r.cp.created_at), ...ref, data: { checkpointKind: r.cp.kind, stage: r.cp.stage } });
      }
    }
    const start = planned.get(p.id);
    if (start && !r.head.settings?.paused && canProject(admin, p.my_roles, "manage_project")) {
      out.push({ key: `start:${start.release_id}`, type: "release_start", severity: "important", pending: true, at: iso(start.since), ...ref, data: { seq: start.seq, title: start.title } });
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
        data: { stepId: f.id, stepType: f.type, stage: f.stage, error: typeof f.error === "string" ? (f.error.split("\n")[0] ?? "").slice(0, 300) : null },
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

  // Someone who moves projects without their own Claude subscription: the steps they cause would fail.
  const provider = await credentials.status(user.id);
  if ((acts || (!mine.length && user.isAdmin)) && !provider.configured) {
    out.push({ key: "credential:missing", type: "credential_missing", severity: "important", pending: true, at: iso(new Date()), data: {} });
  }
  // The Databricks sign-in ended: their steps wait until they sign in again.
  if (provider.expired) out.push({ key: "credential:expired", type: "credential_expired", severity: "important", pending: true, at: iso(new Date()), data: {} });
  // The provider refused their requests (a budget ran out): their steps pause until they continue.
  if (provider.paused) out.push({ key: "credential:paused", type: "provider_paused", severity: "important", pending: true, at: provider.paused.at, data: { note: provider.paused.note } });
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

/**
 * Every open page asks again after each change on the server: pages of the same person
 * asking at the same time share the reading in flight. A change starts a fresh one.
 */
const inFlight = new Map<string, Promise<Omit<Notification, "read">[]>>();
const changeListeners = new Set<() => void>();
/** Called after each change that may move what the bells show (notices on the phone listen). */
export function onNotificationsChanged(fn: () => void) {
  changeListeners.add(fn);
  return () => void changeListeners.delete(fn);
}
/** Something changed on the server: the next reading is a fresh one. */
export function forgetNotifications() {
  inFlight.clear();
  for (const fn of changeListeners) fn();
}
function collectShared(src: Sources, user: SessionUser) {
  const key = `${user.id}:${user.isAdmin}`;
  const hit = inFlight.get(key);
  if (hit) return hit;
  const items = collect(src, user);
  inFlight.set(key, items);
  const done = () => { if (inFlight.get(key) === items) inFlight.delete(key); };
  items.then(done, done);
  return items;
}

/** What needs the person now (decisions, questions, permissions, a blocked project...), newest first. */
export async function needsFor(src: Sources, user: SessionUser) {
  return (await collectShared(src, user)).filter((n) => n.pending && n.severity === "important");
}

/** The user's notifications with their read state, and the counts the bell shows. */
export async function notificationsFor(src: Sources, user: SessionUser) {
  const items = await collectShared(src, user);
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
