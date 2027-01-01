import type { FastifyReply } from "fastify";
import { z } from "zod";
import { requireUser, type AppContext } from "../app.js";
import type { Client } from "../db/db.js";
import { audit } from "../steps-repo.js";
import { ANSWERS, PRODUCT_ASK } from "../lifecycle/construction.js";
import { tookSuggestion } from "../runner/asking.js";
import { projectAccess, type Req } from "./projects.js";
import { DAY, periodOf } from "./project-costs.js";

/** How many answers and bugs the page lists. */
const LISTED = 50;

/** One indicator: how many went right (or, for rework and bugs, how many there were) out of how many. */
type Ratio = { ok: number; n: number };
const INDICATORS = ["first", "rework", "release", "request", "escaped", "asked"] as const;
type Indicator = (typeof INDICATORS)[number];
type Bucket = Record<Indicator, Ratio> & { costUsd: number };
const bucket = (): Bucket => ({ first: { ok: 0, n: 0 }, rework: { ok: 0, n: 0 }, release: { ok: 0, n: 0 }, request: { ok: 0, n: 0 }, escaped: { ok: 0, n: 0 }, asked: { ok: 0, n: 0 }, costUsd: 0 });

/** What counted: which indicator, when, and whether it went right. */
interface Fact {
  what: Indicator;
  at: Date;
  ok: boolean;
}

/**
 * What the indicators count (but the questions, in `questions`), from `since` on:
 * - first: a milestone's first gate, passed or not;
 * - rework: a task that is done, `ok` when it only corrects what a gate or a release review sent back;
 * - release: the first answer a person gave to a release, approved or sent back;
 * - request: a document a person confirmed or sent back, one edited by hand, and an answer the AI gave for the person, kept or corrected;
 * - escaped: a bug reported once something was published (only `n` means anything).
 */
async function facts(c: Client, projectId: string, since: Date | null): Promise<Fact[]> {
  return (
    await c.query(
      `SELECT * FROM (
         SELECT 'first' AS what, created_at AS at, passed AS ok FROM gates WHERE project_id = $1 AND round = 1
         UNION ALL
         SELECT 'rework', done_at, kind = 'fix' AND issue_id IS NULL FROM tasks WHERE project_id = $1 AND status = 'done' AND done_at IS NOT NULL
         UNION ALL
         (SELECT DISTINCT ON (stage) 'release', decided_at, decision = 'approve' FROM checkpoints
           WHERE project_id = $1 AND kind = 'release' AND status = 'decided' AND decided_by IS NOT NULL ORDER BY stage, decided_at)
         UNION ALL
         SELECT 'request', decided_at, decision = 'approve' FROM checkpoints
          WHERE project_id = $1 AND kind = 'confirm' AND decided_by IS NOT NULL AND decision IN ('approve', 'request_changes')
         UNION ALL
         SELECT 'request', at, false FROM audit_log WHERE project_id = $1 AND action = 'artifact.edited'
         UNION ALL
         SELECT 'request', a.answered_at, NOT coalesce(a.corrected ? x.key, false) FROM step_asks a, jsonb_each_text(${ANSWERS}) x
          WHERE a.project_id = $1 AND ${PRODUCT_ASK} AND a.payload->>'policy' = 'true'
         UNION ALL
         SELECT 'escaped', i.created_at, true FROM issues i WHERE i.project_id = $1 AND i.kind = 'bug' AND i.status <> 'rejected'
            AND i.created_at >= (SELECT min(released_at) FROM releases WHERE project_id = $1 AND status = 'released')
       ) f WHERE $2::timestamptz IS NULL OR at >= $2 ORDER BY at`,
      [projectId, since],
    )
  ).rows;
}

/** The questions the person answered: how many each time, how many took the suggestion and how long they waited (null: the person was there). */
interface Asked {
  at: Date;
  n: number;
  suggested: number;
  waitMs: number | null;
}

/** Those of the steps (the interview, a task, a gate), and those about a request ("Novo pedido" and its requirements). */
async function questions(c: Client, projectId: string, since: Date | null): Promise<Asked[]> {
  const asks = (
    await c.query(
      `SELECT a.answered_at AS at, (extract(epoch FROM a.answered_at - a.created_at) * 1000)::float8 AS "waitMs",
              (SELECT jsonb_agg(jsonb_build_object('answer', x.value, 'labels', (SELECT jsonb_agg(o->>'label') FROM jsonb_array_elements(q->'options') o)))
                 FROM jsonb_array_elements(a.payload->'questions') q JOIN jsonb_each_text(${ANSWERS}) x ON x.key = q->>'question') AS list
         FROM step_asks a WHERE a.project_id = $1 AND ${PRODUCT_ASK} AND a.answered_by IS NOT NULL AND ($2::timestamptz IS NULL OR a.answered_at >= $2)`,
      [projectId, since],
    )
  ).rows as { at: Date; waitMs: number; list: { answer: string; labels: string[] | null }[] | null }[];
  const requests = (
    await c.query(
      `SELECT at, (detail->>'n')::int AS n, (detail->>'suggested')::int AS suggested, (detail->>'waitMs')::float8 AS "waitMs"
         FROM audit_log WHERE project_id = $1 AND action = 'questions.answered' AND ($2::timestamptz IS NULL OR at >= $2)`,
      [projectId, since],
    )
  ).rows as Asked[];
  // The suggested option comes first.
  return [...asks.map(({ at, waitMs, list }) => ({ at, waitMs, n: list?.length ?? 0, suggested: (list ?? []).filter((q) => tookSuggestion(q.answer, q.labels?.[0])).length })), ...requests];
}

/** The one in the middle: a question left over a weekend does not speak for the others. */
const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)]! : null);

/** Monday of a day's week. */
const weekOf = (d: string) => {
  const t = Date.parse(d);
  return new Date(t - ((new Date(t).getUTCDay() + 6) % 7) * DAY).toISOString().slice(0, 10);
};

/**
 * The project's Assertividade tab: how often it gets things right, in five
 * indicators over time, how much it asks the person, with what it spent beside them and when the strategy or
 * Auto Pilot changed. Always counts, so a percentage of three cases shows as such.
 */
export function registerProjectAccuracyRoutes({ app, db }: AppContext) {
  const P = "/api/projects/:projectId";
  app.get<{ Params: { projectId: string }; Querystring: Record<string, string> }>(`${P}/accuracy`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const projectId = req.params.projectId;
    if (!(await projectAccess(db, req as Req, reply as FastifyReply, projectId, "view"))) return;
    const { days, tz, now, dayOf, start } = periodOf(req.query ?? {});
    const since = days ? new Date(now.getTime() - (2 * days + 1) * DAY) : null;
    // Updates belong to the server, not to a project.
    const updates = (await db.tx(null, (c) => c.query("SELECT at FROM audit_log WHERE project_id IS NULL AND action = 'server.update_started' ORDER BY at DESC LIMIT 500"))).rows as { at: Date }[];

    return db.tx(projectId, async (c) => {
      const asked = await questions(c, projectId, since);
      const all = [...(await facts(c, projectId, since)), ...asked.flatMap((a): Fact[] => Array.from({ length: a.n }, (_, i) => ({ what: "asked", at: a.at, ok: i < a.suggested })))];
      const costs = (
        await c.query(
          `SELECT s.finished_at AS at, usage_cost(s.usage)::float8 AS usd, coalesce(t.kind = 'fix' AND t.issue_id IS NULL, false) AS rework
             FROM steps s LEFT JOIN tasks t ON t.project_id = s.project_id AND t.key = s.stage_meta->>'key'
            WHERE s.project_id = $1 AND s.usage IS NOT NULL AND s.finished_at IS NOT NULL AND ($2::timestamptz IS NULL OR s.finished_at >= $2)`,
          [projectId, since],
        )
      ).rows as { at: Date; usd: number; rework: boolean }[];
      const today = dayOf(now);
      const oldest = [...all, ...costs].reduce((a, x) => (dayOf(x.at) < a ? dayOf(x.at) : a), today);
      const first = start ?? oldest;
      const before = days ? dayOf(new Date(now.getTime() - (2 * days - 1) * DAY)) : null;
      const span = Math.round((Date.parse(today) - Date.parse(first)) / DAY) + 1;
      // Few things happen in one day: a longer period goes by week, then by month.
      const unit: "day" | "week" | "month" = span > 190 ? "month" : span > 10 ? "week" : "day";
      const keyOf = (d: string) => (unit === "month" ? d.slice(0, 7) : unit === "week" ? weekOf(d) : d);
      const series = new Map<string, { key: string } & Bucket>();
      for (let t = Date.parse(first); t <= Date.parse(today); t += DAY) {
        const k = keyOf(new Date(t).toISOString().slice(0, 10));
        if (!series.has(k)) series.set(k, { key: k, ...bucket() });
      }
      const total = bucket();
      const previous = bucket();
      let reworkUsd = 0;
      /** The buckets something of this day goes into; none when it is older than both periods. */
      const into = (at: Date): Bucket[] => {
        const d = dayOf(at);
        if (d >= first) return [total, series.get(keyOf(d))].filter((x) => !!x);
        return before && d >= before ? [previous] : [];
      };
      for (const f of all)
        for (const b of into(f.at)) {
          b[f.what].n++;
          if (f.ok) b[f.what].ok++;
        }
      for (const s of costs) {
        for (const b of into(s.at)) b.costUsd += s.usd;
        if (s.rework && dayOf(s.at) >= first) reworkUsd += s.usd;
      }

      const changes = (
        await c.query(
          `SELECT at FROM audit_log WHERE project_id = $1 AND ((action = 'project.settings' AND (detail ? 'strategy' OR detail ? 'preset')) OR action IN ('strategy.advice_accepted', 'strategy.calibrated'))`,
          [projectId],
        )
      ).rows as { at: Date }[];
      const marks = new Map<string, { key: string; strategy: boolean; version: boolean }>();
      const mark = (at: Date, what: "strategy" | "version") => {
        const d = dayOf(at);
        const key = keyOf(d);
        if (d < first || !series.has(key)) return;
        const m = marks.get(key) ?? { key, strategy: false, version: false };
        m[what] = true;
        marks.set(key, m);
      };
      for (const x of changes) mark(x.at, "strategy");
      for (const x of updates) mark(x.at, "version");

      const bugs = (
        await c.query(
          `SELECT i.key, i.title, i.created_at AS at, r.seq AS release, r.title AS "releaseTitle", i.origin_confirmed AS confirmed
             FROM issues i LEFT JOIN releases r ON r.id = i.origin_release_id
            WHERE i.project_id = $1 AND i.kind = 'bug' AND i.status <> 'rejected'
              AND i.created_at >= (SELECT min(released_at) FROM releases WHERE project_id = $1 AND status = 'released')
            ORDER BY i.created_at DESC`,
          [projectId],
        )
      ).rows.filter((b) => dayOf(b.at) >= first) as { key: string; title: string; at: Date; release: number | null; releaseTitle: string | null; confirmed: boolean }[];
      const answers = (
        await c.query(
          `SELECT a.ask_id AS "askId", x.key AS question, x.value AS answer, a.corrected->>x.key AS corrected, a.answered_at AS at, s.stage, s.stage_meta->>'key' AS task,
                  (SELECT q->'options' FROM jsonb_array_elements(a.payload->'questions') q WHERE q->>'question' = x.key LIMIT 1) AS options
             FROM step_asks a JOIN steps s ON s.id = a.step_id, jsonb_each_text(${ANSWERS}) x
            WHERE a.project_id = $1 AND ${PRODUCT_ASK} AND a.payload->>'policy' = 'true' ORDER BY a.answered_at DESC, x.key LIMIT ${LISTED + 1}`,
          [projectId],
        )
      ).rows.filter((a) => dayOf(a.at) >= first);
      return {
        days,
        tz,
        unit,
        total,
        previous: days ? previous : null,
        reworkUsd,
        askedWaitMs: median(asked.filter((a) => a.waitMs !== null && dayOf(a.at) >= first).map((a) => a.waitMs!)),
        series: [...series.values()],
        marks: [...marks.values()],
        releases: (await c.query("SELECT seq, title FROM releases WHERE project_id = $1 AND status = 'released' ORDER BY seq DESC", [projectId])).rows as { seq: number; title: string }[],
        bugs: bugs.slice(0, LISTED),
        answers: answers.slice(0, LISTED),
      };
    });
  });

  /** A person says which release a bug came from (null: from none of them). */
  app.put<{ Params: { projectId: string; key: string } }>(`${P}/issues/:key/origin`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const { projectId, key } = req.params;
    if (!(await projectAccess(db, req as Req, reply as FastifyReply, projectId, "manage_project"))) return;
    const body = z.object({ release: z.number().int().min(1).nullable() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const seq = body.data.release;
    const ok = await db.tx(projectId, async (c) => {
      const release = seq === null ? null : (await c.query("SELECT id FROM releases WHERE project_id = $1 AND seq = $2 AND status = 'released'", [projectId, seq])).rows[0]?.id;
      if (release === undefined) return false;
      const r = await c.query("UPDATE issues SET origin_release_id = $3, origin_confirmed = true WHERE project_id = $1 AND key = $2 AND kind = 'bug' RETURNING id", [projectId, key, release]);
      if (!r.rowCount) return false;
      await audit(c, projectId, "issue.origin_set", { userId: req.user!.id, target: r.rows[0].id, detail: { key, release: seq } });
      return true;
    });
    return ok ? { ok: true } : reply.code(404).send({ error: "item não encontrado" });
  });

  /** A person corrects an answer the AI gave for them: the next tasks follow it. The AI's own answer again takes the correction back. */
  app.put<{ Params: { projectId: string; askId: string } }>(`${P}/answers/:askId`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const { projectId, askId } = req.params;
    if (!(await projectAccess(db, req as Req, reply as FastifyReply, projectId, "confirm_checkpoints"))) return;
    const body = z.object({ question: z.string().min(1).max(8000), answer: z.string().trim().min(1).max(2000) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const { question, answer } = body.data;
    const ok = await db.tx(projectId, async (c) => {
      const r = await c.query(
        `UPDATE step_asks a SET corrected = CASE WHEN a.answer->'answers'->>$3 = $4 THEN coalesce(a.corrected, '{}') - $3 ELSE coalesce(a.corrected, '{}') || jsonb_build_object($3::text, $4::text) END,
                corrected_by = $5, corrected_at = now()
          WHERE a.project_id = $1 AND a.ask_id = $2 AND a.payload->>'policy' = 'true' AND ${ANSWERS} ? $3 RETURNING a.step_id`,
        [projectId, askId, question, answer, req.user!.id],
      );
      if (!r.rowCount) return false;
      await audit(c, projectId, "answer.corrected", { userId: req.user!.id, target: r.rows[0].step_id, detail: { askId } });
      return true;
    });
    return ok ? { ok: true } : reply.code(404).send({ error: "item não encontrado" });
  });
}
