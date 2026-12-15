import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireOrg, type AppContext, type OrgContext, type SessionUser } from "../app.js";
import type { Client, Db } from "../db/db.js";
import { canOrg, canProject, type ProjectAction, type ProjectRole } from "../permissions.js";
import { audit, loadStep } from "../steps-repo.js";

const Uuid = z.string().uuid();
const ProjectRoleZ = z.enum(["product_owner", "approver", "developer", "viewer"]);

export type Req = FastifyRequest & { user: SessionUser; org: OrgContext };

async function rolesIn(c: Client, projectId: string, userId: string) {
  return (await c.query("SELECT role FROM project_memberships WHERE project_id = $1 AND user_id = $2", [projectId, userId])).rows.map(
    (r) => r.role as ProjectRole,
  );
}

/**
 * Loads a project and checks an action on it. Answers 404 when the user may
 * not even view it, so project names do not leak; 403 when they may view it
 * but not do this.
 */
export async function projectAccess(db: Db, req: Req, reply: FastifyReply, projectId: string, action: ProjectAction) {
  if (!Uuid.safeParse(projectId).success) {
    void reply.code(404).send({ error: "projeto não encontrado" });
    return null;
  }
  const r = await db.tx(req.org.orgId, async (c) => {
    const p = (await c.query("SELECT id, key, name, description, created_at, archived_at FROM projects WHERE id = $1", [projectId])).rows[0];
    return p ? { project: p, roles: await rolesIn(c, projectId, req.user.id) } : null;
  });
  if (!r || !canProject(req.org.role, r.roles, "view")) {
    void reply.code(404).send({ error: "projeto não encontrado" });
    return null;
  }
  if (!canProject(req.org.role, r.roles, action)) {
    void reply.code(403).send({ error: "sem permissão" });
    return null;
  }
  return r;
}

export function registerProjectRoutes({ app, db, relay }: AppContext) {
  const P = "/api/orgs/:orgId/projects";

  const access = (req: Req, reply: FastifyReply, projectId: string, action: ProjectAction) =>
    projectAccess(db, req, reply, projectId, action);

  app.get(P, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    return db.tx(req.org.orgId, async (c) => {
      const all = canOrg(req.org.role, "create_projects");
      const rows = (
        await c.query(
          `SELECT p.id, p.key, p.name, p.description, p.created_at,
                  coalesce(array_agg(pm.role::text) FILTER (WHERE pm.user_id = $1), '{}'::text[]) AS my_roles
             FROM projects p LEFT JOIN project_memberships pm ON pm.project_id = p.id
            WHERE p.archived_at IS NULL
            GROUP BY p.id ORDER BY p.name`,
          [req.user.id],
        )
      ).rows;
      return all ? rows : rows.filter((p) => p.my_roles.length > 0);
    });
  });

  app.post(P, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    if (!canOrg(req.org.role, "create_projects")) return reply.code(403).send({ error: "sem permissão" });
    const body = z
      .object({
        key: z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/, "use letras minúsculas, números e hífen"),
        name: z.string().trim().min(1).max(120),
        description: z.string().max(5000).default(""),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "dados inválidos" });
    try {
      const p = await db.tx(req.org.orgId, async (c) => {
        const row = (
          await c.query(
            "INSERT INTO projects(org_id, key, name, description, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, key, name, description, created_at",
            [req.org.orgId, body.data.key, body.data.name, body.data.description, req.user.id],
          )
        ).rows[0];
        await c.query("INSERT INTO project_memberships(org_id, project_id, user_id, role) VALUES ($1,$2,$3,'product_owner')", [
          req.org.orgId,
          row.id,
          req.user.id,
        ]);
        await audit(c, req.org.orgId, "project.created", { userId: req.user.id, target: row.id, detail: { key: row.key } });
        return row;
      });
      return reply.code(201).send(p);
    } catch (e) {
      if ((e as { code?: string }).code === "23505") return reply.code(409).send({ error: "já existe um projeto com essa chave" });
      throw e;
    }
  });

  app.get<{ Params: { orgId: string; projectId: string } }>(`${P}/:projectId`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    const r = await access(req, reply, req.params.projectId, "view");
    if (!r) return;
    return { ...r.project, myRoles: r.roles };
  });

  app.get<{ Params: { orgId: string; projectId: string } }>(`${P}/:projectId/members`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    if (!(await access(req, reply, req.params.projectId, "view"))) return;
    return db.tx(req.org.orgId, async (c) =>
      (
        await c.query(
          `SELECT u.id, u.name, u.email, array_agg(pm.role::text ORDER BY pm.role) AS roles
             FROM project_memberships pm JOIN users u ON u.id = pm.user_id
            WHERE pm.project_id = $1 GROUP BY u.id ORDER BY u.name`,
          [req.params.projectId],
        )
      ).rows,
    );
  });

  /** Sets all of a user's roles in the project (empty list removes them). */
  app.put<{ Params: { orgId: string; projectId: string; userId: string } }>(`${P}/:projectId/members/:userId`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    if (!(await access(req, reply, req.params.projectId, "manage_project"))) return;
    const body = z.object({ roles: z.array(ProjectRoleZ).max(4) }).safeParse(req.body);
    if (!body.success || !Uuid.safeParse(req.params.userId).success) return reply.code(400).send({ error: "dados inválidos" });
    const ok = await db.tx(req.org.orgId, async (c) => {
      const member = await c.query("SELECT 1 FROM org_memberships WHERE user_id = $1", [req.params.userId]);
      if (!member.rowCount) return false; // only members of this organization
      await c.query("DELETE FROM project_memberships WHERE project_id = $1 AND user_id = $2", [req.params.projectId, req.params.userId]);
      for (const role of new Set(body.data.roles)) {
        await c.query("INSERT INTO project_memberships(org_id, project_id, user_id, role) VALUES ($1,$2,$3,$4)", [
          req.org.orgId,
          req.params.projectId,
          req.params.userId,
          role,
        ]);
      }
      await audit(c, req.org.orgId, "project.member_roles_set", {
        userId: req.user.id,
        target: req.params.projectId,
        detail: { member: req.params.userId, roles: body.data.roles },
      });
      return true;
    });
    if (!ok) return reply.code(404).send({ error: "usuário não é membro da organização" });
    return { ok: true };
  });

  // ---- steps ----
  app.post<{ Params: { orgId: string; projectId: string } }>(`${P}/:projectId/steps`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    if (!(await access(req, reply, req.params.projectId, "run_steps"))) return;
    const body = z
      .object({ type: z.enum(["echo", "write_prd"]), input: z.record(z.string(), z.string().max(20_000)).default({}), machineId: Uuid.optional() })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const step = await db.tx(req.org.orgId, async (c) => {
      const machines = (
        await c.query(
          `SELECT m.id FROM machine_projects mp JOIN machines m ON m.id = mp.machine_id
            WHERE mp.project_id = $1 AND m.revoked_at IS NULL`,
          [req.params.projectId],
        )
      ).rows.map((r) => r.id as string);
      const machineId = body.data.machineId ?? machines.find((id) => relay.isOnline(id)) ?? machines[0];
      if (!machineId || !machines.includes(machineId)) return null;
      const id = (
        await c.query(
          "INSERT INTO steps(org_id, project_id, machine_id, type, input, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
          [req.org.orgId, req.params.projectId, machineId, body.data.type, JSON.stringify(body.data.input), req.user.id],
        )
      ).rows[0].id as string;
      await audit(c, req.org.orgId, "step.created", { userId: req.user.id, target: id, detail: { type: body.data.type, machineId } });
      return id;
    });
    if (!step) return reply.code(409).send({ error: "nenhuma máquina atribuída a este projeto" });
    await relay.dispatch(req.org.orgId, step);
    return reply.code(201).send(await db.tx(req.org.orgId, (c) => loadStep(c, step)));
  });

  app.get<{ Params: { orgId: string; projectId: string } }>(`${P}/:projectId/steps`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    if (!(await access(req, reply, req.params.projectId, "view"))) return;
    return db.tx(req.org.orgId, async (c) => {
      const ids = (await c.query("SELECT id FROM steps WHERE project_id = $1 ORDER BY created_at DESC LIMIT 50", [req.params.projectId])).rows;
      // One client runs one query at a time: load the steps in sequence.
      const out = [];
      for (const r of ids) out.push(await loadStep(c, r.id));
      return out;
    });
  });

  const stepOf = async (req: Req, reply: FastifyReply, projectId: string, stepId: string, action: ProjectAction) => {
    if (!(await access(req, reply, projectId, action))) return null;
    const s = Uuid.safeParse(stepId).success ? await db.tx(req.org.orgId, (c) => loadStep(c, stepId)) : null;
    if (!s || s.projectId !== projectId) {
      void reply.code(404).send({ error: "passo não encontrado" });
      return null;
    }
    return s;
  };

  type StepParams = { Params: { orgId: string; projectId: string; stepId: string } };

  app.get<StepParams>(`${P}/:projectId/steps/:stepId`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    return (await stepOf(req, reply, req.params.projectId, req.params.stepId, "view")) ?? undefined;
  });

  app.post<StepParams>(`${P}/:projectId/steps/:stepId/answers`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    const body = z
      .object({ askId: z.string().min(1).max(128), answers: z.record(z.string(), z.string().max(5000)).default({}), allow: z.boolean().optional() })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const s = await stepOf(req, reply, req.params.projectId, req.params.stepId, "view");
    if (!s) return;
    const ask = s.asks.find((a) => a.askId === body.data.askId);
    if (!ask) return reply.code(404).send({ error: "pergunta não encontrada" });
    // Questions: anyone who may answer questions. Tool permissions: only who may authorize sensitive actions.
    const needed: ProjectAction = ask.kind === "permission" ? "authorize_sensitive" : "answer_questions";
    if (!(await access(req, reply, req.params.projectId, needed))) return;
    const ok = await relay.answer(req.org.orgId, s.stepId, body.data.askId, body.data.answers, body.data.allow, req.user.id);
    if (!ok) return reply.code(409).send({ error: "pergunta já respondida ou máquina offline" });
    return db.tx(req.org.orgId, (c) => loadStep(c, s.stepId));
  });

  app.post<StepParams>(`${P}/:projectId/steps/:stepId/cancel`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    const s = await stepOf(req, reply, req.params.projectId, req.params.stepId, "run_steps");
    if (!s) return;
    await relay.cancel(req.org.orgId, s.stepId);
    await db.tx(req.org.orgId, (c) => audit(c, req.org.orgId, "step.cancel_requested", { userId: req.user.id, target: s.stepId }));
    return { ok: true };
  });
}
