import type { Client } from "./db/db.js";
import { modelChoice, strategyFrom } from "./tuning.js";

/** Steps whose model is not chosen by the tuning (no Claude, or Capt. Tom's chat with its own fast model). */
const CLAUDE_FREE = new Set(["echo", "finalize_release", "deploy_release", "pilot_chat"]);

export const FINAL_STATES = ["succeeded", "failed", "cancelled", "timed_out"];
export type FinalState = "succeeded" | "failed" | "cancelled" | "timed_out";

/** Log lines a step comes with: the latest ones; older ones come by page (GET steps/:id/events). */
export const EVENT_TAIL = 300; // LOG_TAIL in public/js/log-lines.js
/** Log lines of a step in a list (enough for what it is doing now). */
export const EVENT_TAIL_LIST = 30;

/**
 * A step as the API and the web page see it, with the last `tail` lines of its log
 * (a long run has tens of thousands). Caller must be inside the step's project.
 */
/**
 * Executions that finished more than `days` ago keep only their last `keep` log lines and the
 * lines that show an error. Works through `limit` steps per call; returns the lines dropped.
 */
export async function compactStepLogs(db: { pool: { query: (q: string, a: unknown[]) => Promise<{ rows: any[] }> } }, days: number, keep = LOG_KEEP, limit = 200) {
  return Number((await db.pool.query("SELECT compact_step_logs($1, $2, $3) AS n", [days, keep, limit])).rows[0].n);
}
/** Lines an old execution keeps (besides its errors). */
export const LOG_KEEP = 200;

export async function loadStep(c: Client, stepId: string, tail = EVENT_TAIL) {
  const s = (
    await c.query(
      `SELECT s.id, s.project_id, p.key AS project_key, p.settings->'strategy' AS strategy, p.quality_preset, s.machine_id, s.type, s.stage, s.stage_meta, s.attempt, s.input, s.state,
              s.output, s.error, s.usage, s.traffic, s.created_by, s.created_at, s.finished_at, s.priority, s.events_dropped,
              (SELECT g.passed FROM gates g WHERE s.type = 'qa_gate' AND g.project_id = s.project_id AND g.step_id = s.id LIMIT 1) AS gate_passed,
              m.hostname AS machine_hostname, m.last_seen AS machine_last_seen, m.revoked_at IS NOT NULL AS machine_revoked
         FROM steps s JOIN projects p ON p.id = s.project_id LEFT JOIN machines m ON m.id = s.machine_id WHERE s.id = $1`,
      [stepId],
    )
  ).rows[0];
  if (!s) return null;
  const events = (
    await c.query("SELECT * FROM (SELECT seq, kind, text, at FROM step_events WHERE step_id = $1 ORDER BY seq DESC LIMIT $2) e ORDER BY seq", [stepId, tail])
  ).rows;
  const eventCount = events.length < tail ? events.length : ((await c.query("SELECT count(*)::int AS n FROM step_events WHERE step_id = $1", [stepId])).rows[0].n as number);
  // Files the run changed and their lines, from all its "change" lines (the page holds only the latest lines).
  const ch = (
    await c.query(
      `SELECT coalesce(json_agg(DISTINCT j->>'p'), '[]') AS paths, coalesce(sum((j->>'a')::int), 0)::int AS add, coalesce(sum((j->>'d')::int), 0)::int AS del
         FROM (SELECT regexp_replace(text, '^#[A-Za-z0-9]{1,8} ', '')::jsonb AS j FROM step_events WHERE step_id = $1 AND kind = 'change') x`,
      [stepId],
    )
  ).rows[0];
  const asks = (
    await c.query(
      `SELECT ask_id AS "askId", kind, payload, answer, answered_by AS "answeredBy", answered_at IS NOT NULL AS answered
         FROM step_asks WHERE step_id = $1 ORDER BY created_at`,
      [stepId],
    )
  ).rows.map((a) => ({
    ...a,
    // A finished step answers nothing more: its leftover asks are closed.
    answered: a.answered || FINAL_STATES.includes(s.state),
    questions: a.payload.questions ?? [],
    tool: a.payload.tool,
    detail: a.payload.detail,
    risk: a.payload.risk ?? null,
    /** Plain-words explanation by a small model: null while it is written, "" when there is none. */
    explain: a.payload.explain,
  }));
  return {
    stepId: s.id as string,
    projectId: s.project_id as string,
    projectKey: s.project_key as string,
    machineId: s.machine_id as string,
    /** The machine as it was when the step was loaded (the pages show why a step waits). */
    machine: { hostname: (s.machine_hostname as string | null) ?? null, lastSeen: s.machine_last_seen as Date | null, revoked: s.machine_revoked === true },
    priority: (s.priority as number) ?? 0,
    type: s.type as string,
    /** Lifecycle stage the step belongs to; null for a step sent by hand. */
    stage: (s.stage as string | null) ?? null,
    /** The task (by key) or the release (by id) the step works on, when it is one of theirs. */
    taskKey: (s.stage_meta?.key as string | undefined) ?? null,
    releaseId: (s.stage_meta?.releaseId as string | undefined) ?? null,
    /** The milestone a run of tests is about, and whether it passed (null until there is a result). */
    milestoneId: (s.stage_meta?.milestoneId as string | undefined) ?? null,
    gatePassed: (s.gate_passed as boolean | null) ?? null,
    attempt: s.attempt as number,
    input: s.input,
    /** Why it runs with its model: kind of work, level, and the level a correction escalated from. */
    modelChoice: CLAUDE_FREE.has(s.type as string) ? null : modelChoice({ type: s.type, attempt: s.attempt, input: s.input ?? {} }, strategyFrom(s.strategy, s.quality_preset)),
    state: s.state as string,
    output: s.output ?? undefined,
    error: s.error ?? undefined,
    usage: s.usage ?? undefined,
    /** Bytes and time of the step's calls to its machine (finished steps). */
    traffic: s.traffic ?? undefined,
    createdBy: s.created_by,
    createdAt: s.created_at,
    finishedAt: s.finished_at,
    events,
    /** Lines in the whole log; more than `events` holds when only the latest came. */
    eventCount,
    /** Lines removed when the old log was compacted (its last lines and its errors stay). */
    eventsDropped: (s.events_dropped as number) ?? 0,
    asks,
    /** Files the run changed (edits and writes) and the lines it added and removed. */
    changes: { paths: (ch?.paths as string[]) ?? [], add: (ch?.add as number) ?? 0, del: (ch?.del as number) ?? 0 },
  };
}
export type PublicStep = NonNullable<Awaited<ReturnType<typeof loadStep>>>;

export async function audit(
  c: Client,
  projectId: string | null,
  action: string,
  opts: { userId?: string | null; machineId?: string | null; target?: string; detail?: Record<string, unknown> } = {},
) {
  await c.query(
    "INSERT INTO audit_log(project_id, actor_user_id, actor_machine_id, action, target, detail) VALUES ($1,$2,$3,$4,$5,$6)",
    [projectId, opts.userId ?? null, opts.machineId ?? null, action, opts.target ?? null, JSON.stringify(opts.detail ?? {})],
  );
}
