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
    return { available: true, runningSteps: relay.runningCount, waitingOnPeople: relay.waitingOnPeople, ...(await updater.status()) };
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
    // Graceful by default: waits for the running steps to finish. `force` restarts at once and interrupts them.
    const body = z.object({ force: z.boolean().optional(), interruptRunning: z.boolean().optional() }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const force = body.data.force ?? body.data.interruptRunning ?? false;
    const running = relay.runningCount;
    try {
      const r = await updater.start(req.user.id, { force });
      await db.tx(null, (c) => audit(c, null, "server.update_started", { userId: req.user.id, detail: { ...r, force, interruptedSteps: force ? running : 0 } }));
      return reply.code(202).send(r);
    } catch (e) {
      return fail(reply, e);
    }
  });

  // While an update waits for the running steps: restart now (they are interrupted), or give up.
  app.post("/api/admin/update/force", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!updater) return reply.code(404).send({ error: "atualização indisponível neste servidor" });
    const running = relay.runningCount;
    try {
      updater.force();
    } catch (e) {
      return fail(reply, e);
    }
    await db.tx(null, (c) => audit(c, null, "server.update_forced", { userId: req.user.id, detail: { interruptedSteps: running } }));
    return reply.code(202).send({ ok: true });
  });

  app.post("/api/admin/update/cancel", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!updater) return reply.code(404).send({ error: "atualização indisponível neste servidor" });
    try {
      await updater.cancel();
    } catch (e) {
      return fail(reply, e);
    }
    await db.tx(null, (c) => audit(c, null, "server.update_cancelled", { userId: req.user.id }));
    return { ok: true };
  });
}
