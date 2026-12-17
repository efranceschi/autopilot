import type { FastifyReply } from "fastify";
import { z } from "zod";
import { requireAdmin, requireUser, type AppContext, type SessionUser } from "../app.js";
import { OAUTH_TOKEN } from "../anthropic-credential.js";
import type { Db } from "../db/db.js";
import { audit } from "../steps-repo.js";
import type { Req } from "./projects.js";
import { PEOPLE_PAGE, likeAny } from "./search.js";

const Uuid = z.string().uuid();
const Name = z.object({ name: z.string().trim().min(1, "informe o nome").max(80) });
const Token = z.object({ token: z.string().trim().max(500).regex(OAUTH_TOKEN) });

/** Whether the user administers the organization (server administrators administer all of them). */
export async function isOrgAdmin(db: Db, user: SessionUser, organizationId: string) {
  if (user.isAdmin) return true;
  return !!(await db.one("SELECT 1 FROM organization_admins WHERE organization_id = $1 AND user_id = $2", [organizationId, user.id]));
}

/**
 * Organizations: server administrators create them; each one's administrators
 * manage its Claude credential, its projects and who has access to them.
 */
export function registerOrganizationRoutes({ app, db, credentials }: AppContext) {
  const O = "/api/organizations";

  /** 404 unless the organization exists and the user administers it. */
  const orgAccess = async (req: Req, reply: FastifyReply, organizationId: string) => {
    const org = Uuid.safeParse(organizationId).success
      ? await db.one<{ id: string; name: string }>("SELECT id, name::text FROM organizations WHERE id = $1", [organizationId])
      : undefined;
    if (!org || !(await isOrgAdmin(db, req.user, org.id))) {
      void reply.code(404).send({ error: "organização não encontrada" });
      return null;
    }
    return org;
  };

  /** The organizations the user administers (all of them for a server administrator). */
  app.get(O, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    return (
      await db.pool.query(
        `SELECT o.id, o.name::text AS name,
                coalesce((SELECT jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name, 'email', u.email) ORDER BY u.name)
                            FROM organization_admins oa JOIN users u ON u.id = oa.user_id WHERE oa.organization_id = o.id), '[]') AS admins,
                (SELECT count(*)::int FROM user_projects($1) p WHERE p.organization_id = o.id) AS projects,
                EXISTS (SELECT 1 FROM anthropic_credential ac WHERE ac.organization_id = o.id) AS "claudeReady"
           FROM organizations o
          WHERE $2 OR EXISTS (SELECT 1 FROM organization_admins oa WHERE oa.organization_id = o.id AND oa.user_id = $1)
          ORDER BY o.name`,
        [req.user.id, req.user.isAdmin],
      )
    ).rows;
  });

  app.post(O, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = Name.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "dados inválidos" });
    try {
      const org = await db.tx(null, async (c) => {
        const row = (await c.query("INSERT INTO organizations(name, created_by) VALUES ($1, $2) RETURNING id, name::text", [body.data.name, req.user.id])).rows[0];
        await audit(c, null, "organization.created", { userId: req.user.id, target: row.id, detail: { name: row.name } });
        return row;
      });
      return reply.code(201).send(org);
    } catch (e) {
      if ((e as { code?: string }).code === "23505") return reply.code(409).send({ error: "já existe uma organização com esse nome" });
      throw e;
    }
  });

  app.patch<{ Params: { orgId: string } }>(`${O}/:orgId`, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = Name.safeParse(req.body);
    if (!body.success || !Uuid.safeParse(req.params.orgId).success) return reply.code(400).send({ error: "dados inválidos" });
    try {
      const n = await db.tx(null, async (c) => {
        const r = await c.query("UPDATE organizations SET name = $2 WHERE id = $1", [req.params.orgId, body.data.name]);
        if (r.rowCount) await audit(c, null, "organization.renamed", { userId: req.user.id, target: req.params.orgId, detail: { name: body.data.name } });
        return r.rowCount;
      });
      if (!n) return reply.code(404).send({ error: "organização não encontrada" });
      return { ok: true };
    } catch (e) {
      if ((e as { code?: string }).code === "23505") return reply.code(409).send({ error: "já existe uma organização com esse nome" });
      throw e;
    }
  });

  /** Only an organization without projects can be deleted; its credential goes with it. */
  app.delete<{ Params: { orgId: string } }>(`${O}/:orgId`, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!Uuid.safeParse(req.params.orgId).success) return reply.code(404).send({ error: "organização não encontrada" });
    try {
      const n = await db.tx(null, async (c) => {
        const r = await c.query("DELETE FROM organizations WHERE id = $1 RETURNING name::text", [req.params.orgId]);
        if (r.rowCount) await audit(c, null, "organization.deleted", { userId: req.user.id, target: req.params.orgId, detail: { name: r.rows[0].name } });
        return r.rowCount;
      });
      if (!n) return reply.code(404).send({ error: "organização não encontrada" });
      return { ok: true };
    } catch (e) {
      if ((e as { code?: string }).code === "23503") return reply.code(409).send({ error: "a organização ainda tem projetos" });
      throw e;
    }
  });

  // ---- administrators ----
  /** The server's people, for the "add an administrator" picker. */
  app.get<{ Params: { orgId: string }; Querystring: { q?: string } }>(`${O}/:orgId/people`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (!(await orgAccess(req, reply, req.params.orgId))) return;
    return (
      await db.pool.query(
        `SELECT * FROM (
           SELECT u.id, u.name, u.email,
                  EXISTS (SELECT 1 FROM organization_admins oa WHERE oa.organization_id = $1 AND oa.user_id = u.id) AS member
             FROM users u WHERE u.disabled_at IS NULL AND (u.name ILIKE $2 OR u.email ILIKE $2)) x
          ORDER BY member, name, email LIMIT ${PEOPLE_PAGE}`,
        [req.params.orgId, likeAny(String(req.query.q ?? "").trim().slice(0, 120))],
      )
    ).rows;
  });

  app.put<{ Params: { orgId: string; userId: string } }>(`${O}/:orgId/admins/:userId`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (!(await orgAccess(req, reply, req.params.orgId))) return;
    if (!Uuid.safeParse(req.params.userId).success) return reply.code(400).send({ error: "dados inválidos" });
    const ok = await db.tx(null, async (c) => {
      const u = await c.query("SELECT 1 FROM users WHERE id = $1 AND disabled_at IS NULL", [req.params.userId]);
      if (!u.rowCount) return false;
      await c.query("INSERT INTO organization_admins(organization_id, user_id, added_by) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [
        req.params.orgId,
        req.params.userId,
        req.user.id,
      ]);
      await audit(c, null, "organization.admin_added", { userId: req.user.id, target: req.params.orgId, detail: { admin: req.params.userId } });
      return true;
    });
    if (!ok) return reply.code(404).send({ error: "pessoa não encontrada" });
    return { ok: true };
  });

  app.delete<{ Params: { orgId: string; userId: string } }>(`${O}/:orgId/admins/:userId`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (!(await orgAccess(req, reply, req.params.orgId))) return;
    if (!Uuid.safeParse(req.params.userId).success) return reply.code(400).send({ error: "dados inválidos" });
    await db.tx(null, async (c) => {
      const r = await c.query("DELETE FROM organization_admins WHERE organization_id = $1 AND user_id = $2", [req.params.orgId, req.params.userId]);
      if (r.rowCount) await audit(c, null, "organization.admin_removed", { userId: req.user.id, target: req.params.orgId, detail: { admin: req.params.userId } });
    });
    return { ok: true };
  });

  // ---- Claude credential ----
  const C = `${O}/:orgId/claude-credential`;
  type OrgParams = { Params: { orgId: string } };

  app.get<OrgParams>(C, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const org = await orgAccess(req, reply, req.params.orgId);
    if (!org) return;
    return credentials.status(org.id);
  });

  app.put<OrgParams>(`${C}/token`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const org = await orgAccess(req, reply, req.params.orgId);
    if (!org) return;
    const body = Token.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "token inválido: cole a linha sk-ant-oat01-... que o claude setup-token mostra" });
    await credentials.saveToken(org.id, body.data.token, req.user.id);
    await db.tx(null, (c) => audit(c, null, "anthropic_credential.set", { userId: req.user.id, target: org.id, detail: { kind: "oauth_token" } }));
    return credentials.status(org.id);
  });

  app.delete<OrgParams>(C, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const org = await orgAccess(req, reply, req.params.orgId);
    if (!org) return;
    await credentials.clear(org.id);
    await db.tx(null, (c) => audit(c, null, "anthropic_credential.removed", { userId: req.user.id, target: org.id }));
    return credentials.status(org.id);
  });

  app.post<OrgParams>(`${C}/test`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const org = await orgAccess(req, reply, req.params.orgId);
    if (!org) return;
    return credentials.test(org.id);
  });
}
