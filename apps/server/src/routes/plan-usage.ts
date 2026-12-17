import { requireUser, type AppContext } from "../app.js";

/**
 * The plan usage in the top bar: for each organization the user works in and
 * that has a Claude credential, how much of the subscription's 5-hour and
 * weekly windows is used.
 */
export function registerPlanUsageRoutes({ app, db, credentials }: AppContext) {
  app.get("/api/plan-usage", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const orgs = (
      await db.pool.query<{ id: string; name: string }>(
        `SELECT o.id, o.name::text AS name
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
    return { organizations: orgs.map((o) => ({ id: o.id, name: o.name, usage: credentials.usage.get(o.id) })) };
  });
}
