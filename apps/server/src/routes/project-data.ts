/**
 * A project's data by tab, so a page with hundreds of releases, thousands of
 * tasks and issues never loads it all at once:
 * - backlog: one summary line per release; a release's milestones with the tasks
 *   of the ones being worked on; any other milestone's tasks on demand;
 * - issues: by state, paginated, searchable;
 * - quality: reviews and gates.
 */
import { WAITS } from "../requirements.js";
import type { FastifyReply } from "fastify";
import { z } from "zod";
import { requireUser, type AppContext } from "../app.js";
import { projectAccess, type Req } from "./projects.js";
import { openIdeas } from "../ideas.js";
import { awaitingStart, poolKeys } from "../lifecycle/planning.js";
import { likeAny } from "./search.js";

/**
 * A task as the board, the backlog and the task dialog show it. `run` is what its finished
 * executions took: the model's working time, its tokens and which models ran. `changed`: files and
 * lines its integrated diff changed.
 */
export const TASK_ROW = `r.seq AS "releaseSeq", r.title AS release, r.goal AS "releaseGoal", r.status AS "releaseStatus", r.version, r.started_at AS "releaseStartedAt", r.released_at AS "releasedAt",
  m.id AS "milestoneId", m.seq AS "milestoneSeq", m.title AS milestone, m.label, m.status AS "milestoneStatus", m.kind AS "milestoneKind", m.closed_at AS "milestoneClosedAt",
  m.fix_round AS "fixRound", (SELECT g.overall FROM gates g WHERE g.milestone_id = m.id AND g.passed ORDER BY g.round DESC LIMIT 1) AS "gateScore", m.forced, m.goal AS "milestoneGoal", m.exit_check AS "exitCheck",
  t.key, t.title, t.description, t.class, t.estimate, t.status, t.kind, t.blocked_reason AS "blockedReason", t.commit,
  CASE WHEN t.diff_stat IS NOT NULL THEN t.diff_stat || jsonb_build_object('files', jsonb_array_length(t.files)) END AS changed,
  t.summary, (t.origin ? 'instruction') AS "instruction", t.acceptance, t.depends_on AS "dependsOn", (SELECT i.key FROM issues i WHERE i.id = t.issue_id) AS "issueKey",
  (SELECT json_build_object('ms', round(sum((s.usage->>'durationMs')::float)), 'tokens', sum((s.usage->>'tokens')::float),
          'models', (SELECT json_agg(m ORDER BY s2.created_at) FROM steps s2, jsonb_array_elements_text(s2.usage->'models') m
                      WHERE s2.project_id = t.project_id AND s2.stage_meta->>'key' = t.key AND jsonb_typeof(s2.usage->'models') = 'array'),
          'attempts', max(s.attempt))
     FROM steps s WHERE t.key IS NOT NULL AND s.project_id = t.project_id AND s.stage_meta->>'key' = t.key AND s.finished_at IS NOT NULL) AS run`;

/**
 * The release the project works on now: an open hotfix first (the engine builds it
 * first), else the first release not yet published, else the last one.
 */
export const CURRENT_RELEASE = `SELECT id, seq FROM releases WHERE project_id = $1
  ORDER BY (kind = 'hotfix' AND status <> 'released') DESC, (status <> 'released') DESC,
           (status NOT IN ('planned', 'released') OR (status = 'planned' AND start_confirmed_at IS NOT NULL)) DESC,
           CASE WHEN status <> 'released' THEN seq END, seq DESC
  LIMIT 1`;

/** Most urgent first: hotfixes, then by severity (unknown last), then the class of service. */
const ISSUE_BY_SEVERITY = `(i.class = 'expedite') DESC,
  array_position(ARRAY['critical','high','medium','low']::text[], i.severity) NULLS LAST,
  array_position(ARRAY['expedite','current','standard','intangible','change']::text[], i.class) NULLS LAST, `;

/** Issues per page. */
export const ISSUE_PAGE = 50;

const IssueQuery = z.object({
  status: z.enum(["open", "scheduled", "done", "rejected"]).optional(),
  q: z.string().trim().max(200).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  sort: z.enum(["recent", "severity"]).optional(),
  class: z.enum(["expedite", "current", "standard", "intangible", "change"]).optional(),
});

/** Tasks per page in a backlog search. */
export const TASK_PAGE = 50;
const TaskQuery = z.object({
  q: z.string().trim().max(200).optional(),
  status: z.enum(["todo", "doing", "review", "done", "blocked", "skipped"]).optional(),
  class: z.string().trim().max(40).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
/** Planning board: items without a release per page, and how many releases that have not started it shows. */
export const PLAN_POOL_PAGE = 100;
export const PLAN_RELEASES = 20;
const PlanQuery = z.object({
  q: z.string().trim().max(200).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
});
/** What a task is on the board: a request to Claude, a fix (shown as a bug) or a task of the plan. */
const ITEM_TYPE = `CASE WHEN t.origin ? 'instruction' THEN 'instruction' WHEN t.kind = 'fix' THEN 'bug' ELSE 'task' END`;
/** Whether a request (i) shows something besides its text. */
const SHOWS = `EXISTS (SELECT 1 FROM request_images g WHERE g.issue_id = i.id) AS images, EXISTS (SELECT 1 FROM ideas d WHERE d.issue_id = i.id) AS prototype`;
/** A task as a card: the issue's key and title when it came from one. */
const ITEM_ROW = `coalesce(i.key, t.key) AS key, t.key AS task, coalesce(i.title, t.title) AS title,
  CASE WHEN i.id IS NOT NULL THEN (CASE WHEN i.kind = 'bug' THEN 'bug' ELSE 'improvement' END) ELSE ${ITEM_TYPE} END AS type,
  t.estimate, ${SHOWS}, t.status`;
const ITEM_ROW_POOL = ITEM_ROW.replace(", t.status", "");
/** Gates per page in the quality tab. */
export const GATE_PAGE = 20;
const QualityQuery = z.object({
  failed: z.enum(["0", "1"]).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
});
const RoundsQuery = z.union([z.object({ target: z.string().min(1).max(80) }), z.object({ milestone: z.string().uuid() })]);

export function registerProjectDataRoutes({ app, db }: AppContext) {
  const P = "/api/projects/:projectId";

  const guard = async (req: Req, reply: FastifyReply) => {
    if (!requireUser(req, reply)) return null;
    return projectAccess(db, req, reply, (req.params as { projectId: string }).projectId, "view");
  };

  /** One line per release: what it is, its state and how far its tasks are. */
  app.get<{ Params: { projectId: string } }>(`${P}/backlog`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const projectId = req.params.projectId;
    return db.tx(projectId, async (c) => {
      const releases = (
        await c.query(
          // Tasks are counted in one pass over the project's tasks, then summed per release.
          `WITH per_milestone AS (
             SELECT milestone_id, count(*)::int AS tasks,
                    count(*) FILTER (WHERE status IN ('done', 'skipped'))::int AS done,
                    count(*) FILTER (WHERE status = 'blocked')::int AS blocked
               FROM tasks WHERE project_id = $1 GROUP BY milestone_id),
           counts AS (
             SELECT m.release_id, count(*)::int AS milestones, coalesce(sum(pm.tasks), 0)::int AS tasks,
                    coalesce(sum(pm.done), 0)::int AS done, coalesce(sum(pm.blocked), 0)::int AS blocked
               FROM milestones m LEFT JOIN per_milestone pm ON pm.milestone_id = m.id
              WHERE m.project_id = $1 GROUP BY m.release_id)
           SELECT r.id, r.seq, r.title, r.goal, r.kind, r.status, r.version, r.tag, r.deploy, r.pr,
                  r.started_at AS "startedAt", r.released_at AS "releasedAt",
                  coalesce(k.milestones, 0) AS milestones, coalesce(k.tasks, 0) AS tasks, coalesce(k.done, 0) AS done, coalesce(k.blocked, 0) AS blocked
             FROM releases r LEFT JOIN counts k ON k.release_id = r.id
            WHERE r.project_id = $1 ORDER BY r.seq`,
          [projectId],
        )
      ).rows;
      const current = (await c.query(CURRENT_RELEASE, [projectId])).rows[0]?.seq ?? null;
      return { releases, current };
    });
  });

  /**
   * The planning board: the items without a release (queued issues and pool tasks,
   * searchable, a page at a time), the release being built (a glimpse) and the
   * releases that have not started, with their milestones and items.
   */
  app.get<{ Params: { projectId: string }; Querystring: Record<string, string> }>(`${P}/backlog/plan`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const q = PlanQuery.safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "consulta inválida" });
    const { q: text, offset = 0 } = q.data;
    const projectId = req.params.projectId;
    return db.tx(projectId, async (c) => {
      const args: unknown[] = [projectId];
      const like = text ? `$${args.push(likeAny(text))}` : null;
      // One list for both kinds of item, in the order they came in (keys grow with time).
      const poolSql = `
        SELECT i.key, NULL AS task, i.title, CASE WHEN i.kind = 'bug' THEN 'bug' ELSE 'improvement' END AS type, NULL AS estimate, ${SHOWS}, i.id AS "issueId", i.created_at AS at, ${WAITS} AS waits
          FROM issues i WHERE i.project_id = $1 AND i.status = 'open' AND i.class IN ('standard', 'intangible', 'current')
           ${like ? `AND (i.key ILIKE ${like} OR i.title ILIKE ${like})` : ""}
        UNION ALL
        SELECT ${ITEM_ROW_POOL}, i.id AS "issueId", coalesce(i.created_at, now()) AS at, NULL AS waits
          FROM tasks t LEFT JOIN issues i ON i.id = t.issue_id WHERE t.project_id = $1 AND t.milestone_id IS NULL
           ${like ? `AND (t.key ILIKE ${like} OR t.title ILIKE ${like} OR i.key ILIKE ${like})` : ""}`;
      const pool = (
        await c.query(`SELECT * FROM (${poolSql}) x ORDER BY x.at, x.key LIMIT $${args.length + 1} OFFSET $${args.length + 2}`, [...args, PLAN_POOL_PAGE, offset])
      ).rows;
      const poolTotal = (await c.query(`SELECT count(*)::int AS n FROM (${poolSql}) x`, args)).rows[0].n as number;

      const cur = (await c.query(CURRENT_RELEASE, [projectId])).rows[0];
      let current = null;
      if (cur) {
        const r = (
          await c.query(
            `SELECT r.seq, r.title, r.status, r.kind, count(t.id)::int AS tasks, count(t.id) FILTER (WHERE t.status IN ('done', 'skipped'))::int AS done
               FROM releases r LEFT JOIN milestones m ON m.release_id = r.id LEFT JOIN tasks t ON t.milestone_id = m.id
              WHERE r.id = $1 GROUP BY r.id`,
            [cur.id],
          )
        ).rows[0];
        if (r && !["planned", "released"].includes(r.status)) {
          const ms = (
            await c.query("SELECT id, seq, label, title FROM milestones WHERE release_id = $1 AND status <> 'closed' ORDER BY seq LIMIT 1", [cur.id])
          ).rows[0];
          const items = ms
            ? (
                await c.query(
                  `SELECT ${ITEM_ROW} FROM tasks t LEFT JOIN issues i ON i.id = t.issue_id WHERE t.milestone_id = $1 ORDER BY t.priority DESC, t.seq LIMIT 8`,
                  [ms.id],
                )
              ).rows
            : [];
          current = { ...r, milestone: ms ? { label: ms.label || `M${r.seq}.${ms.seq}`, title: ms.title, items } : null };
        }
      }

      const planned = (
        await c.query(
          `SELECT id, seq, title, goal, kind, start_confirmed_at IS NOT NULL AS starting, count(*) OVER ()::int AS total FROM releases
            WHERE project_id = $1 AND status = 'planned' AND kind <> 'hotfix' ORDER BY seq LIMIT ${PLAN_RELEASES}`,
          [projectId],
        )
      ).rows;
      const ids = planned.map((r) => r.id as string);
      const milestones = ids.length
        ? (await c.query("SELECT id, release_id, seq, title, kind FROM milestones WHERE release_id = ANY($1::uuid[]) ORDER BY (kind = 'loose') DESC, seq", [ids])).rows
        : [];
      const items = milestones.length
        ? (
            await c.query(
              `SELECT t.milestone_id, ${ITEM_ROW} FROM tasks t LEFT JOIN issues i ON i.id = t.issue_id
                WHERE t.milestone_id = ANY($1::uuid[]) ORDER BY t.priority DESC, t.seq`,
              [milestones.map((m) => m.id)],
            )
          ).rows
        : [];
      const organizing = new Set(
        ids.length
          ? (
              await c.query(
                `SELECT stage_meta->>'releaseId' AS id FROM steps WHERE project_id = $1 AND stage = 'organize_release'
                    AND state IN ('queued','dispatched','waiting') AND stage_meta->>'releaseId' = ANY($2)`,
                [projectId, ids],
              )
            ).rows.map((r) => r.id as string)
          : [],
      );
      const releases = planned.map((r) => ({
        seq: r.seq,
        title: r.title,
        goal: r.goal,
        kind: r.kind,
        organizing: organizing.has(r.id),
        /** Started by a person: closed to new items while its milestones are put together. */
        starting: r.starting,
        milestones: milestones
          .filter((m) => m.release_id === r.id)
          .map((m) => ({
            seq: m.seq,
            title: m.title,
            loose: m.kind === "loose",
            items: items.filter((t) => t.milestone_id === m.id).map(({ milestone_id: _, ...t }) => t),
          })),
      }));
      return {
        pool: { items: pool.map(({ at: _, ...x }) => x), total: poolTotal, /** Those that can go in a release now: the others wait for answers. */ ready: (await poolKeys(c, projectId)).length, offset, limit: PLAN_POOL_PAGE },
        current,
        releases,
        ideas: await openIdeas(c, projectId),
        releasesTotal: planned[0]?.total ?? 0,
        canStart: !!(await awaitingStart(c, projectId)),
      };
    });
  });

  /**
   * The logbook of a milestone ("Pouso"): what it delivered and how. Its tasks, the fixes Auto Pilot made by
   * itself, the decisions people took, cost and time of its steps (tasks and tests), the models that ran and
   * the scores of its tests.
   */
  app.get<{ Params: { projectId: string; rel: string; ms: string } }>(`${P}/logbook/:rel/:ms`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const rel = Number(req.params.rel), msSeq = Number(req.params.ms);
    if (!Number.isInteger(rel) || !Number.isInteger(msSeq)) return reply.code(400).send({ error: "marco inválido" });
    const projectId = req.params.projectId;
    return db.tx(projectId, async (c) => {
      const m = (
        await c.query(
          `SELECT m.id, m.seq, m.label, m.title, m.status, m.forced, r.seq AS "releaseSeq", r.title AS release
             FROM milestones m JOIN releases r ON r.id = m.release_id WHERE m.project_id = $1 AND r.seq = $2 AND m.seq = $3`,
          [projectId, rel, msSeq],
        )
      ).rows[0];
      if (!m) return reply.code(404).send({ error: "marco não encontrado" });
      const tasks = (
        await c.query(
          `SELECT count(*) FILTER (WHERE status = 'done')::int AS done, count(*)::int AS total,
                  count(*) FILTER (WHERE status = 'done' AND kind = 'fix')::int AS fixes
             FROM tasks WHERE project_id = $1 AND milestone_id = $2`,
          [projectId, m.id],
        )
      ).rows[0];
      // The milestone's steps: its tasks' and its tests'.
      const steps = `SELECT s.* FROM steps s WHERE s.project_id = $1 AND (s.stage_meta->>'milestoneId' = $2::text
                       OR s.stage_meta->>'taskId' IN (SELECT id::text FROM tasks WHERE milestone_id = $2::uuid))`;
      const run = (
        await c.query(
          `SELECT count(*)::int AS steps, coalesce(sum(usage_cost(usage)), 0)::float AS cost, coalesce(sum(usage_duration(usage)), 0)::bigint AS "modelMs",
                  count(*) FILTER (WHERE attempt > 1)::int AS retries, min(created_at) AS "startedAt", max(finished_at) AS "finishedAt"
             FROM (${steps}) s`,
          [projectId, m.id],
        )
      ).rows[0];
      const models = (
        await c.query(
          `SELECT m AS model, count(*)::int AS steps FROM (${steps}) s, jsonb_array_elements_text(CASE WHEN jsonb_typeof(s.usage->'models') = 'array' THEN s.usage->'models' ELSE '[]' END) m
            GROUP BY m ORDER BY count(*) DESC`,
          [projectId, m.id],
        )
      ).rows;
      // Decisions a person took: answered questions and permissions of these steps, and the milestone's checkpoints.
      const decisions = (
        await c.query(
          `SELECT (SELECT count(*) FROM step_asks a WHERE a.step_id IN (SELECT id FROM (${steps}) s) AND a.answered_by IS NOT NULL)::int
                + (SELECT count(*) FROM checkpoints WHERE project_id = $1 AND stage = 'gate:' || $2::text AND decided_by IS NOT NULL AND NOT decided_by_policy)::int AS n`,
          [projectId, m.id],
        )
      ).rows[0].n as number;
      const gate = (
        await c.query(
          "SELECT overall, cutoff, passed, round, scores FROM gates WHERE project_id = $1 AND milestone_id = $2 ORDER BY round DESC LIMIT 1",
          [projectId, m.id],
        )
      ).rows[0] ?? null;
      const { id: _, ...milestone } = m;
      return {
        milestone,
        tasks: { done: tasks.done, total: tasks.total, fixes: tasks.fixes },
        corrections: tasks.fixes + run.retries,
        decisions,
        costUsd: run.cost,
        modelMs: Number(run.modelMs),
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        steps: run.steps,
        models,
        gate,
      };
    });
  });

  /**
   * A release: its review and milestones with their progress. The tasks come for the
   * milestone being worked on and the next one; ?milestone=<seq> gives one milestone's tasks.
   */
  app.get<{ Params: { projectId: string; seq: string }; Querystring: { milestone?: string } }>(`${P}/backlog/releases/:seq`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const seq = Number(req.params.seq);
    const only = req.query.milestone === undefined ? null : Number(req.query.milestone);
    if (!Number.isInteger(seq) || (only !== null && !Number.isInteger(only))) return reply.code(400).send({ error: "release inválida" });
    const projectId = req.params.projectId;
    return db.tx(projectId, async (c) => {
      const rel = (
        await c.query(
          `SELECT id, seq, title, goal, kind, status, version, tag, deploy, pr, review_markdown AS review, delivery,
                  started_at AS "startedAt", released_at AS "releasedAt"
             FROM releases WHERE project_id = $1 AND seq = $2`,
          [projectId, seq],
        )
      ).rows[0];
      if (!rel) return reply.code(404).send({ error: "release não encontrada" });
      const tasksOf = async (milestoneIds: string[]) =>
        milestoneIds.length
          ? (
              await c.query(
                `SELECT ${TASK_ROW}
                   FROM tasks t JOIN milestones m ON m.id = t.milestone_id JOIN releases r ON r.id = m.release_id
                  WHERE t.project_id = $1 AND t.milestone_id = ANY($2::uuid[]) ORDER BY m.seq, t.priority DESC, t.seq`,
                [projectId, milestoneIds],
              )
            ).rows
          : [];
      if (only !== null) {
        const m = (await c.query("SELECT id FROM milestones WHERE project_id = $1 AND release_id = $2 AND seq = $3", [projectId, rel.id, only])).rows[0];
        if (!m) return reply.code(404).send({ error: "marco não encontrado" });
        return { tasks: (await tasksOf([m.id])).map(({ milestoneId: _, ...t }) => t) };
      }
      const milestones = (
        await c.query(
          `SELECT m.id, m.seq, m.label, m.title, m.status, m.kind, m.fix_round AS "fixRound", m.forced, m.goal, m.exit_check AS "exitCheck",
                  count(t.id)::int AS tasks, count(t.id) FILTER (WHERE t.status IN ('done', 'skipped'))::int AS done,
                  (SELECT jsonb_build_object('overall', g.overall, 'cutoff', g.cutoff, 'passed', g.passed, 'round', g.round)
                     FROM gates g WHERE g.milestone_id = m.id ORDER BY g.round DESC LIMIT 1) AS gate
             FROM milestones m LEFT JOIN tasks t ON t.milestone_id = m.id
            WHERE m.project_id = $1 AND m.release_id = $2 GROUP BY m.id ORDER BY m.seq`,
          [projectId, rel.id],
        )
      ).rows;
      // The milestones being worked on: the first two not closed (the current one and the next).
      const open = milestones.filter((m) => m.status !== "closed").slice(0, 2).map((m) => m.id as string);
      const tasks = await tasksOf(open);
      const byMilestone = new Map<string, unknown[]>();
      for (const { milestoneId, ...t } of tasks) {
        const list = byMilestone.get(milestoneId) ?? [];
        list.push(t);
        byMilestone.set(milestoneId, list);
      }
      return {
        release: rel,
        milestones: milestones.map(({ id, ...m }) => ({ ...m, items: open.includes(id) ? (byMilestone.get(id) ?? []) : null })),
      };
    });
  });

  /** Issues of one state (open by default), newest first, a page at a time; with the count per state. */
  app.get<{ Params: { projectId: string }; Querystring: Record<string, string> }>(`${P}/issues`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const q = IssueQuery.safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "consulta inválida" });
    const { status = "open", q: text, offset = 0, limit = ISSUE_PAGE, sort = "recent", class: cls } = q.data;
    const projectId = req.params.projectId;
    const where = ["i.project_id = $1", "i.status = $2"];
    const args: unknown[] = [projectId, status];
    if (cls) where.push(`i.class = $${args.push(cls)}`);
    if (text) {
      const n = text.replace(/^#/, "");
      args.push(likeAny(text));
      const like = `$${args.length}`;
      // A key (I-012), a title, or the issue's number on GitHub (#34).
      where.push(`(i.key ILIKE ${like} OR i.title ILIKE ${like}${/^\d+$/.test(n) ? ` OR i.external->>'number' = $${args.push(n)}` : ""})`);
    }
    return db.tx(projectId, async (c) => {
      const items = (
        await c.query(
          `SELECT i.id, i.key, i.title, i.description, i.kind, i.severity, i.class, i.status, i.external, i.created_at AS "createdAt",
                  u.name AS "reportedBy", t.key AS "taskKey", r.seq AS "releaseSeq", ${WAITS} AS waits
             FROM issues i LEFT JOIN users u ON u.id = i.reported_by LEFT JOIN tasks t ON t.id = i.task_id
             LEFT JOIN releases r ON r.id = i.release_id
            WHERE ${where.join(" AND ")}
            ORDER BY ${sort === "severity" ? ISSUE_BY_SEVERITY : ""}i.seq DESC LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
          [...args, limit, offset],
        )
      ).rows;
      const total = (await c.query(`SELECT count(*)::int AS n FROM issues i WHERE ${where.join(" AND ")}`, args)).rows[0].n as number;
      const byState = (await c.query("SELECT status, count(*)::int AS n FROM issues WHERE project_id = $1 GROUP BY status", [projectId])).rows;
      const counts = { open: 0, scheduled: 0, done: 0, rejected: 0 } as Record<string, number>;
      for (const r of byState) counts[r.status] = r.n;
      // Open issues that a maintenance release would take (scope changes go to planning).
      const maintainable = (await c.query("SELECT count(*)::int AS n FROM issues WHERE project_id = $1 AND status = 'open' AND class <> 'change' AND requirements IS NOT NULL", [projectId])).rows[0].n as number;
      return { items, total, offset, limit, status, counts, maintainable };
    });
  });

  /**
   * Tasks of the whole backlog that match a search (key or title) and/or a state and a class,
   * a page at a time, in plan order; with the count per state of the tasks the search finds.
   */
  app.get<{ Params: { projectId: string }; Querystring: Record<string, string> }>(`${P}/backlog/tasks`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const q = TaskQuery.safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "consulta inválida" });
    const { q: text, status, class: klass, offset = 0, limit = TASK_PAGE } = q.data;
    const projectId = req.params.projectId;
    const where = ["t.project_id = $1"];
    const args: unknown[] = [projectId];
    if (text) where.push(`(t.key ILIKE $${args.push(likeAny(text))} OR t.title ILIKE $${args.length})`);
    if (klass) where.push(`t.class = $${args.push(klass)}`);
    const base = where.join(" AND ");
    const filtered = status ? `${base} AND t.status = $${args.length + 1}` : base;
    const fargs = status ? [...args, status] : args;
    return db.tx(projectId, async (c) => {
      const items = (
        await c.query(
          `SELECT ${TASK_ROW}
             FROM tasks t LEFT JOIN milestones m ON m.id = t.milestone_id LEFT JOIN releases r ON r.id = m.release_id
            WHERE ${filtered}
            ORDER BY r.seq NULLS LAST, m.seq, t.priority DESC, t.seq LIMIT $${fargs.length + 1} OFFSET $${fargs.length + 2}`,
          [...fargs, limit, offset],
        )
      ).rows;
      const byState = (await c.query(`SELECT t.status, count(*)::int AS n FROM tasks t WHERE ${base} GROUP BY t.status`, args)).rows;
      const counts = { todo: 0, doing: 0, review: 0, done: 0, blocked: 0, skipped: 0 } as Record<string, number>;
      for (const r of byState) counts[r.status] = r.n;
      const total = status ? counts[status] : Object.values(counts).reduce((n, x) => n + x, 0);
      return { items, total, offset, limit, counts };
    });
  });

  /**
   * The last round of each document review and of each milestone's gate (the earlier ones on
   * demand, at /quality/rounds). Gates come newest first, a page at a time, optionally only
   * the ones that did not pass.
   */
  app.get<{ Params: { projectId: string }; Querystring: Record<string, string> }>(`${P}/quality`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const q = QualityQuery.safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "consulta inválida" });
    const failed = q.data.failed === "1", offset = q.data.offset ?? 0;
    const projectId = req.params.projectId;
    return db.tx(projectId, async (c) => {
      const reviews = (
        await c.query(
          `SELECT * FROM (
             SELECT DISTINCT ON (target) target, round, overall, cutoff, passed, scores, reasons, summary, artifact_versions AS "artifactVersions",
                    jsonb_array_length(findings) AS "findingCount", created_at AS "createdAt", step_id AS "stepId",
                    count(*) OVER (PARTITION BY target)::int AS rounds
               FROM reviews WHERE project_id = $1 ORDER BY target, round DESC, created_at DESC) x
            ORDER BY "createdAt"`,
          [projectId],
        )
      ).rows;
      const last = `SELECT DISTINCT ON (g.milestone_id) g.milestone_id, g.round, g.overall, g.cutoff, g.passed, g.reasons, g.scores, g.hard_floor,
                           g.exit_check, g.findings, g.created_at, g.step_id, count(*) OVER (PARTITION BY g.milestone_id)::int AS rounds
                      FROM gates g WHERE g.project_id = $1 ORDER BY g.milestone_id, g.round DESC, g.created_at DESC`;
      const gates = (
        await c.query(
          `SELECT m.id AS "milestoneId", m.label, r.seq AS "releaseSeq", r.title AS release, x.round, x.overall, x.cutoff, x.passed, x.reasons, x.scores,
                  x.hard_floor AS "hardFloor", x.exit_check AS "exitCheck", jsonb_array_length(x.findings) AS "findingCount",
                    (SELECT coalesce(json_agg(json_build_object('after', k.id, 'title', k.title) ORDER BY k.created_at), '[]') FROM captures k WHERE k.step_id = x.step_id) AS screens,
                  x.created_at AS "createdAt", x.step_id AS "stepId", x.rounds
             FROM (${last}) x JOIN milestones m ON m.id = x.milestone_id JOIN releases r ON r.id = m.release_id
            WHERE ($2::boolean IS FALSE OR NOT x.passed)
            ORDER BY x.created_at DESC LIMIT $3 OFFSET $4`,
          [projectId, failed, GATE_PAGE, offset],
        )
      ).rows;
      const totals = (await c.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE NOT passed)::int AS failed FROM (${last}) x`, [projectId]))
        .rows[0] as { total: number; failed: number };
      return { reviews, gates: { items: gates, total: failed ? totals.failed : totals.total, offset, limit: GATE_PAGE, failed, counts: totals } };
    });
  });

  /** Every round of one document review (?target=prd) or of one milestone's gate (?milestone=<id>), in time order. */
  app.get<{ Params: { projectId: string }; Querystring: Record<string, string> }>(`${P}/quality/rounds`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const q = RoundsQuery.safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "consulta inválida" });
    const projectId = req.params.projectId;
    return db.tx(projectId, async (c) => {
      if ("target" in q.data)
        return {
          rounds: (
            await c.query(
              `SELECT target, round, overall, cutoff, passed, scores, reasons, summary, artifact_versions AS "artifactVersions",
                      jsonb_array_length(findings) AS "findingCount", created_at AS "createdAt", step_id AS "stepId"
                 FROM reviews WHERE project_id = $1 AND target = $2 ORDER BY created_at`,
              [projectId, q.data.target],
            )
          ).rows,
        };
      return {
        rounds: (
          await c.query(
            `SELECT m.id AS "milestoneId", m.label, r.seq AS "releaseSeq", r.title AS release, g.round, g.overall, g.cutoff, g.passed, g.reasons, g.scores,
                    g.hard_floor AS "hardFloor", g.exit_check AS "exitCheck", jsonb_array_length(g.findings) AS "findingCount",
                    (SELECT coalesce(json_agg(json_build_object('after', k.id, 'title', k.title) ORDER BY k.created_at), '[]') FROM captures k WHERE k.step_id = g.step_id) AS screens,
                    g.created_at AS "createdAt", g.step_id AS "stepId"
               FROM gates g JOIN milestones m ON m.id = g.milestone_id JOIN releases r ON r.id = m.release_id
              WHERE g.project_id = $1 AND g.milestone_id = $2 ORDER BY g.created_at`,
            [projectId, q.data.milestone],
          )
        ).rows,
      };
    });
  });
}
