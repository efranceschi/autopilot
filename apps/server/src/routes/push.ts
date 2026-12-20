import { z } from "zod";
import { requireUser, type AppContext } from "../app.js";

/** Notices on the phone: the server's public key, and turning them on or off on a device. */
export function registerPushRoutes({ app, push }: AppContext) {
  app.get("/api/push/key", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    return { publicKey: push.publicKey };
  });

  const Endpoint = z.string().url().startsWith("https://").max(2048);
  app.post("/api/push/subscribe", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const body = z
      .object({
        subscription: z.object({ endpoint: Endpoint, keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }) }),
        lang: z.string().max(10).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    return push.subscribe(req.user, body.data.subscription, body.data.lang ?? "en", req.headers["user-agent"] ?? "");
  });

  app.post("/api/push/unsubscribe", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const body = z.object({ endpoint: Endpoint }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    await push.unsubscribe(req.user, body.data.endpoint);
    return { ok: true };
  });
}
