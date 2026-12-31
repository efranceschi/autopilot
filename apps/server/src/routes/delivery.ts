/**
 * What a release delivers: the screens the AI photographed, trying the release before it is approved, and the
 * pictures and files a person sends when they ask for a change. The delivery itself comes with the lifecycle.
 */
import type { FastifyReply } from "fastify";
import { z } from "zod";
import { requireUser, type AppContext } from "../app.js";
import { AppError } from "../app-runner.js";
import { ASK_FILE_BYTES, AskFileError, askFiles, keepAskFile, readable } from "../ask-files.js";
import type { Client } from "../db/db.js";
import { audit } from "../steps-repo.js";
import { projectAccess, type Req } from "./projects.js";

const Uuid = z.string().uuid();
/** Someone else's picture: shown as a picture and nothing more. */
const PICTURE_HEADERS = { "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff", "cache-control": "private, max-age=86400, immutable" };

/** The files of a change asked on a release hang on its review: this is what they call the question. */
export const RELEASE_ASK = "release";

/** The review a release waits on, by the open decision; null when it is not one. */
export async function openReview(c: Client, projectId: string, checkpointId: string) {
  return ((
    await c.query(
      `SELECT s.id AS "stepId", r.id AS "releaseId" FROM checkpoints k
         JOIN releases r ON k.stage = 'release:' || r.id
         JOIN LATERAL (SELECT id FROM steps WHERE project_id = $1 AND stage = 'release_review' AND stage_meta->>'releaseId' = r.id::text AND state = 'succeeded'
                        ORDER BY created_at DESC LIMIT 1) s ON true
        WHERE k.id = $2 AND k.project_id = $1 AND k.status = 'open'`,
      [projectId, checkpointId],
    )
  ).rows[0] ?? null) as { stepId: string; releaseId: string } | null;
}

export function registerDeliveryRoutes({ app, db, engine, appRunner }: AppContext) {
  const P = "/api/projects/:projectId";
  type Capture = { Params: { projectId: string; captureId: string } };
  type Files = { Params: { projectId: string; checkpointId: string } };

  const access = (req: Req, reply: FastifyReply, projectId: string, action: Parameters<typeof projectAccess>[4]) => projectAccess(db, req, reply, projectId, action);

  app.get<Capture>(`${P}/captures/:captureId`, async (req, reply) => {
    if (!requireUser(req, reply) || !(await access(req as Req, reply, req.params.projectId, "view"))) return;
    const { projectId, captureId } = req.params;
    const x = Uuid.safeParse(captureId).success ? (await db.tx(projectId, (c) => c.query("SELECT mime, data FROM captures WHERE id = $1 AND project_id = $2", [captureId, projectId]))).rows[0] : null;
    if (!x) return reply.code(404).send({ error: "não encontrado" });
    return reply.headers(PICTURE_HEADERS).type(x.mime).send(x.data);
  });

  app.post<Files>(`${P}/checkpoints/:checkpointId/files`, { bodyLimit: Math.ceil(ASK_FILE_BYTES * 1.4) + 1000 }, async (req, reply) => {
    if (!requireUser(req, reply) || !(await access(req as Req, reply, req.params.projectId, "view"))) return;
    const { projectId, checkpointId } = req.params;
    const review = Uuid.safeParse(checkpointId).success ? await db.tx(projectId, (c) => openReview(c, projectId, checkpointId)) : null;
    if (!review) return reply.code(404).send({ error: "não encontrado" });
    if (!(await access(req as Req, reply, projectId, await engine.checkpointAction(projectId, checkpointId)))) return;
    const body = z.object({ name: z.string().min(1).max(300), data: z.string() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    try {
      const file = await readable(body.data.name, Buffer.from(body.data.data, "base64"));
      const kept = await db.tx(projectId, (c) => keepAskFile(c, { projectId, stepId: review.stepId, askId: RELEASE_ASK, userId: req.user!.id }, file));
      return reply.code(201).send({ id: kept.id, name: body.data.name, image: file.mime.startsWith("image/") });
    } catch (e) {
      if (!(e instanceof AskFileError)) throw e;
      return reply.code(e.status).send({ error: e.message });
    }
  });

  app.get<{ Params: Files["Params"] & { fileId: string } }>(`${P}/checkpoints/:checkpointId/files/:fileId`, async (req, reply) => {
    if (!requireUser(req, reply) || !(await access(req as Req, reply, req.params.projectId, "view"))) return;
    const { projectId, checkpointId, fileId } = req.params;
    const f =
      Uuid.safeParse(checkpointId).success && Uuid.safeParse(fileId).success
        ? await db.tx(projectId, async (c) => {
            const review = await openReview(c, projectId, checkpointId);
            return review && (await askFiles(c, review.stepId, RELEASE_ASK, [fileId]))?.[0];
          })
        : null;
    if (!f || !f.mime.startsWith("image/")) return reply.code(404).send({ error: "não encontrado" });
    return reply.headers(PICTURE_HEADERS).type(f.mime).send(f.data);
  });

  /** Testar agora: the app as the release leaves it, from a copy of its branch. For who may start the app. */
  app.post<{ Params: { projectId: string; releaseId: string } }>(`${P}/releases/:releaseId/try`, async (req, reply) => {
    if (!requireUser(req, reply) || !(await access(req as Req, reply, req.params.projectId, "manage_project"))) return;
    const { projectId, releaseId } = req.params;
    const r = Uuid.safeParse(releaseId).success
      ? (
          await db.tx(projectId, (c) =>
            c.query("SELECT r.seq, r.status, p.settings->'commands' AS commands FROM releases r JOIN projects p ON p.id = r.project_id WHERE r.id = $1 AND p.id = $2", [releaseId, projectId]),
          )
        ).rows[0]
      : null;
    if (!r) return reply.code(404).send({ error: "release não encontrada" });
    if (r.status !== "awaiting_approval") return reply.code(409).send({ error: "Esta release não está esperando aprovação." });
    const run = r.commands?.run?.trim();
    if (!run) return reply.code(409).send({ error: "Defina o comando para iniciar o app nas configurações do projeto." });
    try {
      const view = await appRunner.start(projectId, run, { release: releaseId, branch: `release/R${r.seq}`, setup: r.commands.setup?.trim() });
      await db.tx(projectId, (c) => audit(c, projectId, "app.start", { userId: req.user!.id, target: releaseId, detail: { command: run, release: r.seq } }));
      return view;
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      return reply.code(e.status).send({ error: e.message });
    }
  });
}
