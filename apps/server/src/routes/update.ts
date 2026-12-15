import { z } from "zod";
import { requireAdmin, type AppContext } from "../app.js";
import { audit } from "../steps-repo.js";
import { UpdateError } from "../update/updater.js";

const STATUS: Record<UpdateError["code"], number> = {
  disabled: 403,
  busy: 409,
  dirty: 409,
  diverged: 409,
  up_to_date: 409,
  git: 502,
};

/** Server updates from the git remote; administrators only. */
export function registerUpdateRoutes({ app, db, relay, updater }: AppContext) {
  const fail = (reply: import("fastify").FastifyReply, e: unknown) => {
    if (e instanceof UpdateError) return reply.code(STATUS[e.code]).send({ error: e.message, code: e.code });
    throw e;
  };

  app.get("/api/admin/update", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!updater) return { available: false };
    return { available: true, runningSteps: relay.runningCount, ...(await updater.status()) };
  });

  app.post("/api/admin/update/check", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!updater) return reply.code(404).send({ error: "atualização indisponível neste servidor" });
    try {
      return await updater.check();
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post("/api/admin/update/apply", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!updater) return reply.code(404).send({ error: "atualização indisponível neste servidor" });
    const body = z.object({ interruptRunning: z.boolean().optional() }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const running = relay.runningCount;
    if (running > 0 && !body.data.interruptRunning) {
      return reply.code(409).send({ error: `${running} passo(s) em andamento seriam interrompidos pelo reinício`, code: "steps_running", runningSteps: running });
    }
    try {
      const r = await updater.start(req.user.id);
      await db.tx(null, (c) => audit(c, null, "server.update_started", { userId: req.user.id, detail: { ...r, interruptedSteps: running } }));
      return reply.code(202).send(r);
    } catch (e) {
      return fail(reply, e);
    }
  });
}
