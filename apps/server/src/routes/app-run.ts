/**
 * Iniciar / Parar the project's own app, and its output. Only for who manages
 * the project: the command runs on the project's machine and the output may
 * carry secrets.
 */
import type { FastifyReply } from "fastify";
import { requireUser, type AppContext } from "../app.js";
import { AppError } from "../app-runner.js";
import { audit } from "../steps-repo.js";
import { projectAccess, type Req } from "./projects.js";

type Params = { Params: { projectId: string } };

export function registerAppRunRoutes({ app, db, appRunner }: AppContext) {
  const P = "/api/projects/:projectId/app";

  const guard = async (req: Req, reply: FastifyReply) => {
    if (!requireUser(req, reply)) return null;
    return projectAccess(db, req, reply, (req.params as { projectId: string }).projectId, "manage_project");
  };
  const fail = (reply: FastifyReply, e: unknown) => {
    if (e instanceof AppError) return reply.code(e.status).send({ error: e.message });
    throw e;
  };
  const commandOf = async (projectId: string) =>
    db.tx(projectId, async (c) => {
      const s = (await c.query<{ settings: { commands?: { run?: string } } }>("SELECT settings FROM projects WHERE id = $1", [projectId])).rows[0]?.settings;
      return (s?.commands?.run ?? "").trim();
    });

  app.get<Params>(P, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    try {
      return await appRunner.state(req.params.projectId);
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post<Params>(`${P}/start`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const projectId = req.params.projectId;
    const command = await commandOf(projectId);
    if (!command) return reply.code(409).send({ error: "Defina o comando para iniciar o app nas configurações do projeto." });
    try {
      const view = await appRunner.start(projectId, command);
      await db.tx(projectId, (c) => audit(c, projectId, "app.start", { userId: (req as Req).user.id, target: projectId, detail: { command } }));
      return view;
    } catch (e) {
      return fail(reply, e);
    }
  });

  app.post<Params>(`${P}/stop`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const projectId = req.params.projectId;
    try {
      const view = await appRunner.stop(projectId);
      await db.tx(projectId, (c) => audit(c, projectId, "app.stop", { userId: (req as Req).user.id, target: projectId }));
      return view;
    } catch (e) {
      return fail(reply, e);
    }
  });
}
