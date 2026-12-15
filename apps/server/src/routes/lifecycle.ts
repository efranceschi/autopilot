import type { FastifyReply } from "fastify";
import { z } from "zod";
import { DocKind, ReviewTarget } from "@auto-pilot/protocol";
import { requireOrg, type AppContext } from "../app.js";
import { STAGES } from "../lifecycle/flow.js";
import { EngineError } from "../lifecycle/engine.js";
import { projectAccess, type Req } from "./projects.js";

type Params = { Params: { orgId: string; projectId: string } };

export function registerLifecycleRoutes({ app, db, engine }: AppContext) {
  const P = "/api/orgs/:orgId/projects/:projectId";

  const guard = async (req: Req, reply: FastifyReply, action: Parameters<typeof projectAccess>[4]) => {
    if (!requireOrg(req, reply)) return null;
    return projectAccess(db, req, reply, (req.params as { projectId: string }).projectId, action);
  };

  const run = async (reply: FastifyReply, fn: () => Promise<unknown>) => {
    try {
      await fn();
      return true;
    } catch (e) {
      if (e instanceof EngineError) {
        void reply.code(e.status).send({ error: e.message });
        return false;
      }
      throw e;
    }
  };

  /** Everything the project page shows about the lifecycle, in one call. */
  app.get<Params>(`${P}/lifecycle`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const projectId = req.params.projectId;
    return db.tx(req.org!.orgId, async (c) => {
      const p = (
        await c.query(
          `SELECT id, key, name, phase, engine, engine_note, presence, quality_preset, language, idea, lifecycle_started_at
             FROM projects WHERE id = $1`,
          [projectId],
        )
      ).rows[0];
      const rows = (await c.query("SELECT stage, status, round, data, updated_at FROM project_stages WHERE project_id = $1 ORDER BY seq", [projectId])).rows;
      const stages = rows.map((r) => {
        const def = STAGES.find((s) => s.key === r.stage)!;
        return { key: r.stage, label: def.label, phase: def.phase, kind: def.kind, status: r.status, round: r.round, error: r.data.error, forced: !!r.data.forced, updatedAt: r.updated_at };
      });
      const checkpoints = (
        await c.query(
          `SELECT c.id, c.stage, c.kind, c.summary, c.options, c.status, c.decision, c.note, c.decided_by_policy AS "byPolicy",
                  c.decided_at AS "decidedAt", c.created_at AS "createdAt", u.name AS "decidedBy"
             FROM checkpoints c LEFT JOIN users u ON u.id = c.decided_by
            WHERE c.project_id = $1 ORDER BY c.created_at DESC LIMIT 20`,
          [projectId],
        )
      ).rows;
      const artifacts = (
        await c.query(
          `SELECT DISTINCT ON (kind) kind, version, title, summary, created_at AS "createdAt"
             FROM artifacts WHERE project_id = $1 ORDER BY kind, version DESC`,
          [projectId],
        )
      ).rows;
      const reviews = (
        await c.query(
          `SELECT target, round, overall, cutoff, passed, scores, reasons, summary, artifact_versions AS "artifactVersions",
                  jsonb_array_length(findings) AS "findingCount", created_at AS "createdAt"
             FROM reviews WHERE project_id = $1 ORDER BY created_at`,
          [projectId],
        )
      ).rows;
      const plan = (
        await c.query(
          `SELECT r.seq AS "releaseSeq", r.title AS release, r.goal AS "releaseGoal", m.seq AS "milestoneSeq", m.title AS milestone,
                  m.goal AS "milestoneGoal", m.exit_check AS "exitCheck", t.key, t.title, t.class, t.estimate, t.status,
                  t.acceptance, t.depends_on AS "dependsOn"
             FROM releases r JOIN milestones m ON m.release_id = r.id LEFT JOIN tasks t ON t.milestone_id = m.id
            WHERE r.project_id = $1 ORDER BY r.seq, m.seq, t.seq`,
          [projectId],
        )
      ).rows;
      return { project: p, stages, openCheckpoint: checkpoints.find((x) => x.status === "open") ?? null, checkpoints, artifacts, reviews, plan };
    });
  });

  app.get<{ Params: { orgId: string; projectId: string; kind: string; version: string } }>(`${P}/artifacts/:kind/:version`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const kind = DocKind.safeParse(req.params.kind);
    const version = Number(req.params.version);
    if (!kind.success || !Number.isInteger(version) || version < 1) return reply.code(404).send({ error: "documento não encontrado" });
    const a = await db.tx(req.org!.orgId, async (c) =>
      (
        await c.query(
          `SELECT kind, version, title, content, summary, created_at AS "createdAt",
                  (SELECT max(version) FROM artifacts b WHERE b.project_id = a.project_id AND b.kind = a.kind) AS latest
             FROM artifacts a WHERE project_id = $1 AND kind = $2 AND version = $3`,
          [req.params.projectId, kind.data, version],
        )
      ).rows[0],
    );
    return a ?? reply.code(404).send({ error: "documento não encontrado" });
  });

  app.get<{ Params: { orgId: string; projectId: string; target: string; round: string } }>(`${P}/reviews/:target/:round`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const target = ReviewTarget.safeParse(req.params.target);
    const round = Number(req.params.round);
    if (!target.success || !Number.isInteger(round)) return reply.code(404).send({ error: "revisão não encontrada" });
    const r = await db.tx(req.org!.orgId, async (c) =>
      (
        await c.query(
          `SELECT target, round, overall, cutoff, passed, scores, reasons, summary, findings, artifact_versions AS "artifactVersions"
             FROM reviews WHERE project_id = $1 AND target = $2 AND round = $3`,
          [req.params.projectId, target.data, round],
        )
      ).rows[0],
    );
    return r ?? reply.code(404).send({ error: "revisão não encontrada" });
  });

  app.post<Params>(`${P}/lifecycle/start`, async (req, reply) => {
    const body = z
      .object({
        idea: z.string().trim().min(10).max(20_000),
        presence: z.enum(["supervised", "unattended"]).default("supervised"),
        preset: z.enum(["prototype", "standard", "premium"]).default("standard"),
        language: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/).default("pt-BR"),
      })
      .safeParse(req.body);
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    if (!body.success) return reply.code(400).send({ error: "descreva a ideia com pelo menos 10 caracteres" });
    if (!(await run(reply, () => engine.start(req.org!.orgId, req.params.projectId, req.user!.id, body.data)))) return;
    return reply.code(201).send({ ok: true });
  });

  app.post<Params>(`${P}/lifecycle/resume`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    if (!(await run(reply, () => engine.resume(req.org!.orgId, req.params.projectId, req.user!.id)))) return;
    return { ok: true };
  });

  app.post<{ Params: { orgId: string; projectId: string; checkpointId: string } }>(`${P}/checkpoints/:checkpointId/decide`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "confirm_checkpoints"))) return;
    const body = z.object({ decision: z.string().min(1).max(40), note: z.string().max(20_000).optional() }).safeParse(req.body);
    if (!body.success || !z.string().uuid().safeParse(req.params.checkpointId).success) return reply.code(400).send({ error: "dados inválidos" });
    const ok = await run(reply, () =>
      engine.decide(req.org!.orgId, req.params.projectId, req.params.checkpointId, req.user!.id, body.data.decision, body.data.note),
    );
    if (!ok) return;
    return { ok: true };
  });
}
