/** Pictures of a request, and the ideas tried as a prototype before they become one. */
import type { FastifyReply } from "fastify";
import { z } from "zod";
import { requireUser, type AppContext } from "../app.js";
import { IMAGE_BYTES, ideaPages, ideaTalk, keepImage, MAX_IMAGES } from "../ideas.js";
import { pictureType } from "../pictures.js";
import { EngineError } from "../lifecycle/engine.js";
import { mockupPage } from "../lifecycle/mockup-page.js";
import { projectAccess, type Req } from "./projects.js";

type Idea = { Params: { projectId: string; ideaId: string } };
const Uuid = z.uuid();

export function registerIdeaRoutes({ app, db, engine, relay }: AppContext) {
  const P = "/api/projects/:projectId";
  const guard = async (req: Req, reply: FastifyReply, action: Parameters<typeof projectAccess>[4]) => {
    if (!requireUser(req, reply)) return null;
    const { projectId, ...ids } = req.params as Record<string, string>;
    const access = await projectAccess(db, req, reply, projectId!, action);
    if (!access) return null;
    if ([ids.ideaId, ids.imageId].some((id) => id !== undefined && !Uuid.safeParse(id).success)) {
      void reply.code(404).send({ error: "não encontrado" });
      return null;
    }
    return access;
  };
  const run = async <T>(reply: FastifyReply, fn: () => Promise<T>) => {
    try {
      return { value: await fn() };
    } catch (e) {
      if (!(e instanceof EngineError)) throw e;
      void reply.code(e.status).send({ error: e.message });
      return null;
    }
  };

  app.post<{ Params: { projectId: string } }>(`${P}/images`, { bodyLimit: Math.ceil(IMAGE_BYTES * 1.4) + 1000 }, async (req, reply) => {
    if (!(await guard(req as Req, reply, "comment"))) return;
    const body = z.object({ data: z.string().min(1) }).safeParse(req.body);
    const data = body.success ? Buffer.from(body.data.data, "base64") : Buffer.alloc(0);
    const mime = pictureType(data);
    if (!mime) return reply.code(400).send({ error: "Este arquivo não é uma imagem que dá para usar." });
    if (data.length > IMAGE_BYTES) return reply.code(413).send({ error: "A imagem é grande demais." });
    const id = await db.tx(req.params.projectId, (c) => keepImage(c, req.params.projectId, req.user!.id, { mime, data }));
    if (!id) return reply.code(429).send({ error: "Muitas imagens esperando um pedido. Tente mais tarde." });
    return reply.code(201).send({ id });
  });

  app.get<{ Params: { projectId: string; imageId: string } }>(`${P}/images/:imageId`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const { projectId, imageId } = req.params;
    const r = await db.tx(projectId, async (c) => (await c.query("SELECT mime, data FROM request_images WHERE project_id = $1 AND id = $2", [projectId, imageId])).rows[0]);
    if (!r) return reply.code(404).send({ error: "não encontrado" });
    // Someone else's file: shown as a picture and nothing more.
    return reply
      .headers({ "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff", "cache-control": "private, max-age=86400, immutable" })
      .type(r.mime)
      .send(r.data);
  });

  app.post<{ Params: { projectId: string } }>(`${P}/ideas`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "comment"))) return;
    const body = z
      .object({ text: z.string().trim().min(10).max(5000), kind: z.enum(["bug", "improvement", "change"]).optional(), images: z.array(Uuid).max(MAX_IMAGES).default([]) })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "descreva o pedido em pelo menos 10 letras" });
    const r = await run(reply, () => engine.tryIdea(req.params.projectId, req.user!.id, body.data));
    if (r) return reply.code(201).send({ id: r.value });
  });

  /** The idea and the conversation about it; the screens by name only (they come from mockup/:version). */
  app.get<Idea>(`${P}/ideas/:ideaId`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const talk = await db.tx(req.params.projectId, (c) => ideaTalk(c, req.params.projectId, req.params.ideaId));
    return talk ?? reply.code(404).send({ error: "ideia não encontrada" });
  });

  app.get<{ Params: Idea["Params"] & { version: string } }>(`${P}/ideas/:ideaId/mockup/:version`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const { projectId, ideaId } = req.params;
    const version = Number(req.params.version);
    const { pages, language } = await db.tx(projectId, async (c) => ({
      pages: Number.isInteger(version) && version > 0 && version < 1e6 ? await ideaPages(c, projectId, ideaId, version) : null,
      language: String((await c.query("SELECT language FROM projects WHERE id = $1", [projectId])).rows[0]?.language ?? ""),
    }));
    if (!pages) return reply.code(404).send({ error: "não encontrado" });
    const { html, headers } = mockupPage(pages, language);
    return reply.headers(headers).type("text/html; charset=utf-8").send(html);
  });

  app.post<Idea>(`${P}/ideas/:ideaId/redraw`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "comment"))) return;
    const body = z.object({ note: z.string().trim().max(3500).default("") }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const r = await run(reply, () => engine.redrawIdea(req.params.projectId, req.user!.id, req.params.ideaId, body.data.note));
    if (r) return { ok: true };
  });

  app.post<Idea>(`${P}/ideas/:ideaId/discard`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "comment"))) return;
    const r = await run(reply, () => engine.discardIdea(req.params.projectId, req.user!.id, req.params.ideaId));
    if (!r) return;
    if (r.value) await relay.cancel(req.params.projectId, r.value, `${req.user!.name || req.user!.email} (ideia)`);
    return { ok: true };
  });
}
