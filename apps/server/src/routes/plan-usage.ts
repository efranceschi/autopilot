import { z } from "zod";
import { requireUser, type AppContext } from "../app.js";
import { audit } from "../steps-repo.js";

/**
 * The plan usage in the top bar: how much of the person's own subscription's
 * 5-hour and weekly windows is used, and whether their steps go on by
 * themselves after the plan's limit resets ("Retomar sozinho", their choice).
 */
export function registerPlanUsageRoutes({ app, db, credentials }: AppContext) {
  app.get("/api/plan-usage", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const me = await db.one<{ auto_resume: boolean; configured: boolean }>(
      `SELECT plan_auto_resume AS auto_resume, EXISTS (SELECT 1 FROM model_provider WHERE user_id = $1 AND kind = 'subscription') AS configured FROM users WHERE id = $1`,
      [req.user.id],
    );
    if (!me?.configured) return { configured: false, usage: null, autoResume: me?.auto_resume ?? true };
    // A fresh reading is asked in the background; the page hears of it over the socket.
    void credentials.refreshUsage(req.user.id).catch(() => {});
    return { configured: true, usage: credentials.usage.get(req.user.id), autoResume: me.auto_resume };
  });

  app.put("/api/plan-usage/auto-resume", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const body = z.object({ on: z.boolean() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    await db.tx(null, async (c) => {
      await c.query("UPDATE users SET plan_auto_resume = $2 WHERE id = $1", [req.user.id, body.data.on]);
      await audit(c, null, "user.plan_auto_resume", { userId: req.user.id, target: req.user.id, detail: { on: body.data.on } });
    });
    return { autoResume: body.data.on };
  });
}
