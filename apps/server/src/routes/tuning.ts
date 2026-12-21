import { requireAdmin, type AppContext } from "../app.js";
import { audit } from "../steps-repo.js";
import { DEFAULT_TUNING, EFFORTS, MODELS, Tuning, resetTuning, saveTuning, tuning } from "../tuning.js";

/** Administração › Notas mínimas: the minimum of each review dimension, for the whole server. */
export function registerTuningRoutes({ app, db }: AppContext) {
  app.get("/api/admin/tuning", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return { value: tuning(), defaults: DEFAULT_TUNING, models: MODELS, efforts: EFFORTS };
  });

  app.put("/api/admin/tuning", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = Tuning.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: `valor inválido em ${body.error.issues[0]?.path.join(".") ?? "?"}` });
    const value = await saveTuning(db, body.data);
    await db.tx(null, (c) => audit(c, null, "tuning.changed", { userId: req.user.id, detail: value }));
    return { value, defaults: DEFAULT_TUNING, models: MODELS, efforts: EFFORTS };
  });

  app.delete("/api/admin/tuning", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const value = await resetTuning(db);
    await db.tx(null, (c) => audit(c, null, "tuning.reset", { userId: req.user.id }));
    return { value, defaults: DEFAULT_TUNING, models: MODELS, efforts: EFFORTS };
  });
}
