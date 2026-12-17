import { z } from "zod";
import { requireUser, type AppContext } from "../app.js";
import { audit } from "../steps-repo.js";

/**
 * The plan usage in the top bar: for each organization the user works in and
 * that has a Claude credential, how much of the subscription's 5-hour and
 * weekly windows is used, and whether steps go on by themselves after the
 * plan's limit resets ("Retomar sozinho", which the organization's
 * administrators switch).
 */
export function registerPlanUsageRoutes({ app, db, credentials }: AppContext) {
  app.get("/api/plan-usage", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const orgs = (
      await db.pool.query<{ id: string; name: string; auto_resume: boolean; admin: boolean }>(
        `SELECT o.id, o.name::text AS name, o.plan_auto_resume AS auto_resume,
                ($2 OR EXISTS (SELECT 1 FROM organization_admins oa WHERE oa.organization_id = o.id AND oa.user_id = $1)) AS admin
           FROM organizations o
          WHERE EXISTS (SELECT 1 FROM anthropic_credential ac WHERE ac.organization_id = o.id)
            AND ($2 OR EXISTS (SELECT 1 FROM organization_admins oa WHERE oa.organization_id = o.id AND oa.user_id = $1)
                    OR EXISTS (SELECT 1 FROM user_projects($1) p WHERE p.organization_id = o.id))
          ORDER BY o.name`,
        [req.user.id, req.user.isAdmin],
      )
    ).rows;
    // A fresh reading is asked in the background; the page hears of it over the socket.
    for (const o of orgs) void credentials.refreshUsage(o.id).catch(() => {});
    return {
      organizations: orgs.map((o) => ({ id: o.id, name: o.name, usage: credentials.usage.get(o.id), autoResume: o.auto_resume, canManage: o.admin })),
    };
  });

  app.put<{ Params: { orgId: string } }>("/api/organizations/:orgId/plan-auto-resume", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const body = z.object({ on: z.boolean() }).safeParse(req.body);
    if (!body.success || !z.string().uuid().safeParse(req.params.orgId).success) return reply.code(400).send({ error: "dados inválidos" });
    const admin =
      req.user.isAdmin ||
      !!(await db.one("SELECT 1 FROM organization_admins WHERE organization_id = $1 AND user_id = $2", [req.params.orgId, req.user.id]));
    if (!admin) return reply.code(404).send({ error: "organização não encontrada" });
    const done = await db.tx(null, async (c) => {
      const r = await c.query("UPDATE organizations SET plan_auto_resume = $2 WHERE id = $1", [req.params.orgId, body.data.on]);
      if (r.rowCount) await audit(c, null, "organization.plan_auto_resume", { userId: req.user.id, target: req.params.orgId, detail: { on: body.data.on } });
      return r.rowCount;
    });
    if (!done) return reply.code(404).send({ error: "organização não encontrada" });
    return { autoResume: body.data.on };
  });
}
