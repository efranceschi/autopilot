/**
 * Any item of a project by its code, for the item window: a task (T-012), an
 * issue (I-004), a release (R3), a milestone (M1.2) or something a document
 * defines (ADR-001, US-01, AC-01). All from the server's own records, so it
 * works with the project's agent away. A code not found here may still be in the
 * project's files (GET files/find).
 */
import { WAITS } from "../requirements.js";
import { shownWith } from "../ideas.js";
import type { FastifyReply } from "fastify";
import { requireUser, type AppContext } from "../app.js";
import type { Client } from "../db/db.js";
import { collectItems, type DocItem } from "../doc-items.js";
import { TASK_ROW } from "./project-data.js";
import { projectAccess, type Req } from "./projects.js";

/** Projects whose documents stay read in memory (a new version reads them again). */
const CACHED = 50;

/** Every milestone with the name people see (M1.2, Q1), also before it starts and gets its label. */
const MILESTONES = `SELECT m.*, r.seq AS release_seq, r.title AS release_title,
    coalesce(m.label, CASE WHEN m.kind = 'quality' THEN 'Q' || r.seq
      ELSE 'M' || r.seq || '.' || row_number() OVER (PARTITION BY m.release_id, m.kind = 'quality' ORDER BY m.seq) END) AS code
  FROM milestones m JOIN releases r ON r.id = m.release_id WHERE m.project_id = $1`;

export function registerItemRoutes({ app, db }: AppContext) {
  const P = "/api/projects/:projectId/items";
  const cache = new Map<string, { sig: string; items: DocItem[] }>();

  const guard = async (req: Req, reply: FastifyReply) => {
    if (!requireUser(req, reply)) return null;
    return projectAccess(db, req, reply, (req.params as { projectId: string }).projectId, "view");
  };

  /** What the latest version of each document defines. */
  const docItems = async (c: Client, projectId: string) => {
    const latest = (await c.query("SELECT kind, max(version)::int AS version FROM artifacts WHERE project_id = $1 GROUP BY kind ORDER BY kind", [projectId])).rows;
    const sig = latest.map((a) => `${a.kind}${a.version}`).join();
    const known = cache.get(projectId);
    if (known?.sig === sig) return known.items;
    const docs = (
      await c.query<{ kind: string; content: string }>(
        "SELECT DISTINCT ON (kind) kind, content FROM artifacts WHERE project_id = $1 ORDER BY kind, version DESC",
        [projectId],
      )
    ).rows;
    const items = collectItems(docs);
    cache.delete(projectId);
    cache.set(projectId, { sig, items });
    if (cache.size > CACHED) cache.delete(cache.keys().next().value!);
    return items;
  };

  /** The items of the documents (without their text) and the milestones' codes: what the page can link and list. */
  app.get<{ Params: { projectId: string } }>(P, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const projectId = req.params.projectId;
    return db.tx(projectId, async (c) => ({
      items: (await docItems(c, projectId)).map(({ content: _, ...i }) => i),
      milestones: (await c.query<{ code: string }>(`SELECT code FROM (${MILESTONES}) x ORDER BY release_seq, seq`, [projectId])).rows.map((m) => m.code),
    }));
  });

  app.get<{ Params: { projectId: string; key: string } }>(`${P}/:key`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const { projectId, key } = req.params;
    const found = await db.tx(projectId, async (c) => {
      if (/^T-\d{3,7}$/.test(key)) {
        const task = (
          await c.query(
            `SELECT ${TASK_ROW} FROM tasks t LEFT JOIN milestones m ON m.id = t.milestone_id LEFT JOIN releases r ON r.id = m.release_id
              WHERE t.project_id = $1 AND t.key = $2`,
            [projectId, key],
          )
        ).rows[0];
        return task && { type: "task", key, task };
      }
      if (/^I-\d{3,7}$/.test(key)) {
        const issue = (
          await c.query(
            `SELECT i.id, i.key, i.title, i.description, i.kind, i.severity, i.class, i.status, i.external, i.created_at AS "createdAt", i.closed_at AS "closedAt",
                    u.name AS "reportedBy", t.key AS "taskKey", r.seq AS "releaseSeq",
                    o.seq AS "originSeq", i.origin_confirmed AS "originConfirmed",
                    ${WAITS} AS waits, i.missing->'missing' AS questions, i.reported_by = $3 AS mine
               FROM issues i LEFT JOIN releases o ON o.id = i.origin_release_id LEFT JOIN users u ON u.id = i.reported_by LEFT JOIN tasks t ON t.id = i.task_id LEFT JOIN releases r ON r.id = i.release_id
              WHERE i.project_id = $1 AND i.key = $2`,
            [projectId, key, req.user!.id],
          )
        ).rows[0];
        if (!issue) return null;
        const { images, idea } = await shownWith(c, issue.id);
        return {
          type: "issue",
          key,
          issue: { ...issue, images, prototype: idea && { idea: idea.id, version: idea.version } },
          // The ones a bug may have come from.
          releases: issue.kind === "bug" ? (await c.query("SELECT seq, title FROM releases WHERE project_id = $1 AND status = 'released' ORDER BY seq DESC", [projectId])).rows : [],
        };
      }
      const rel = /^R(\d{1,6})$/.exec(key);
      if (rel) {
        const release = (
          await c.query(
            `SELECT seq, title, goal, kind, status, version, tag, started_at AS "startedAt", released_at AS "releasedAt" FROM releases WHERE project_id = $1 AND seq = $2`,
            [projectId, rel[1]],
          )
        ).rows[0];
        if (!release) return null;
        const milestones = (await c.query(`SELECT code, title, status FROM (${MILESTONES}) x WHERE release_seq = $2 ORDER BY seq`, [projectId, rel[1]])).rows;
        return { type: "release", key, release: { ...release, milestones } };
      }
      if (/^(M\d{1,6}\.\d{1,6}|Q\d{1,6})$/.test(key)) {
        const m = (
          await c.query(
            `SELECT id, code, title, goal, status, forced, exit_check AS "exitCheck", release_seq AS "releaseSeq", release_title AS release,
                    (SELECT jsonb_build_object('overall', g.overall, 'cutoff', g.cutoff, 'passed', g.passed) FROM gates g WHERE g.milestone_id = x.id ORDER BY g.round DESC LIMIT 1) AS gate
               FROM (${MILESTONES}) x WHERE code = $2 LIMIT 1`,
            [projectId, key],
          )
        ).rows[0];
        if (!m) return null;
        const { id, ...milestone } = m;
        const tasks = (await c.query("SELECT key, title, status FROM tasks WHERE project_id = $1 AND milestone_id = $2 ORDER BY priority DESC, seq", [projectId, id])).rows;
        return { type: "milestone", key, milestone: { ...milestone, tasks } };
      }
      return (await docItems(c, projectId)).find((i) => i.key === key);
    });
    return found ?? reply.code(404).send({ error: "item não encontrado" });
  });
}
