/** Convenções: the project's documents by subject, and the rules waiting for a person. */
import { z } from "zod";
import { requireUser, type AppContext } from "../app.js";
import { conventionVersion, decideRule, isSubject, loadConventions, MAX_DOC, pendingRules, saveConvention } from "../conventions.js";
import { EngineError } from "../lifecycle/engine.js";
import { projectAccess, type Req } from "./projects.js";
import type { FastifyReply } from "fastify";

type Params = { Params: { projectId: string } };
type DocParams = { Params: { projectId: string; subject: string } };

export function registerConventionRoutes({ app, db, engine }: AppContext) {
  const P = "/api/projects/:projectId/conventions";
  const guard = async (req: Req, reply: FastifyReply, action: "view" | "manage_project") => {
    if (!requireUser(req, reply)) return null;
    return projectAccess(db, req, reply, (req.params as { projectId: string }).projectId, action);
  };

  app.get<Params>(P, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const id = req.params.projectId;
    return db.tx(id, async (c) => {
      const { enabled, docs } = await loadConventions(c, id);
      // The last time someone imported from the project: still running, or how it ended.
      const imported =
        (await c.query(`SELECT state, stage_meta->'added' AS added FROM steps WHERE project_id = $1 AND stage = 'import_conventions' ORDER BY created_at DESC LIMIT 1`, [id])).rows[0] ?? null;
      return { enabled, docs, rules: await pendingRules(c, id), imported };
    });
  });

  /** Claude reads the project and adds what it finds to the documents; nothing written changes. */
  app.post<Params>(`${P}/import`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    try {
      await engine.importConventions(req.params.projectId, req.user!.id);
    } catch (e) {
      if (e instanceof EngineError) return reply.code(e.status).send({ error: e.message });
      throw e;
    }
    return reply.code(202).send({ ok: true });
  });

  app.put<DocParams & { Body: unknown }>(`${P}/:subject`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    const { projectId, subject } = req.params;
    if (!isSubject(subject)) return reply.code(404).send({ error: "documento não encontrado" });
    const body = z.object({ content: z.string().max(MAX_DOC), version: z.number().int().min(0) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const ok = await db.tx(projectId, (c) => saveConvention(c, projectId, subject, body.data.content, body.data.version, req.user!.id));
    return ok ? { ok } : reply.code(409).send({ error: "O documento mudou enquanto você editava. Copie o seu texto e abra de novo." });
  });

  app.get<{ Params: { projectId: string; subject: string; version: string } }>(`${P}/:subject/:version`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const { projectId, subject } = req.params;
    const version = Number(req.params.version);
    const content = isSubject(subject) && Number.isInteger(version) && version >= 0 && version < 1e9 ? await db.tx(projectId, (c) => conventionVersion(c, projectId, subject, version)) : null;
    return content === null ? reply.code(404).send({ error: "documento não encontrado" }) : { content };
  });

  app.post<{ Params: { projectId: string; id: string }; Body: unknown }>(`${P}/rules/:id`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    const { projectId, id } = req.params;
    const body = z.object({ accept: z.boolean() }).safeParse(req.body);
    if (!body.success || !z.uuid().safeParse(id).success) return reply.code(400).send({ error: "dados inválidos" });
    const r = await db.tx(projectId, (c) => decideRule(c, projectId, id, body.data.accept, req.user!.id));
    if (r === "gone") return reply.code(409).send({ error: "Esta regra já foi decidida." });
    if (r === "full") return reply.code(409).send({ error: "O documento de regras está cheio. Encurte-o antes de aceitar mais uma." });
    return { ok: true };
  });
}
