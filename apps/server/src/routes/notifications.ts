import { z } from "zod";
import { requireUser, type AppContext } from "../app.js";
import { markRead, notificationsFor } from "../notifications.js";

/** The notification bell: what the user should know about, and which of it they have read. */
export function registerNotificationRoutes({ app, db, relay, updater, credentials }: AppContext) {
  const src = { db, relay, updater, credentials };

  app.get("/api/notifications", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    return notificationsFor(src, req.user);
  });

  app.post("/api/notifications/read", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const body = z.union([z.object({ all: z.literal(true) }), z.object({ keys: z.array(z.string().min(1).max(300)).min(1).max(200) })]).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const marked = await markRead(src, req.user, "all" in body.data ? "all" : body.data.keys);
    return { marked };
  });
}
