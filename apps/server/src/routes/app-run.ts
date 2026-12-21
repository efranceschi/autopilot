/**
 * Iniciar / Parar the project's own app, and its output. Only for who manages
 * the project: the command runs on the project's machine and the output may
 * carry secrets.
 */
import type { FastifyReply } from "fastify";
import { requireUser, type AppContext } from "../app.js";
import { AppError } from "../app-runner.js";
import { runTerminal, TerminalError } from "../runner/terminal.js";
import { runFromAnswer, runFromMachine, runPrompt, type RunCandidate } from "../app-detect.js";
import { MachineError } from "../runner/machine.js";
import { offlineMessage, projectRemote } from "../runner/workspace.js";
import { projectStrategy } from "../tuning.js";
import { audit } from "../steps-repo.js";
import { projectAccess, type Req } from "./projects.js";

type Params = { Params: { projectId: string } };

export function registerAppRunRoutes({ app, db, relay, appRunner, credentials, haiku }: AppContext) {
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

  /** The Terminal tab: one command in the project's folder, under the agent's sandbox. */
  app.post<Params>("/api/projects/:projectId/terminal", async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const body = (req.body ?? {}) as { command?: unknown; approved?: unknown };
    const command = typeof body.command === "string" ? body.command.trim() : "";
    if (!command || command.length > 4000) return reply.code(400).send({ error: "Digite um comando (até 4000 caracteres)." });
    try {
      return await runTerminal(db, relay, req.params.projectId, command, body.approved === true, (req as Req).user.id);
    } catch (e) {
      if (e instanceof TerminalError) return reply.code(e.status).send({ error: e.message, approval: e.needsApproval || undefined });
      throw e;
    }
  });

  /**
   * Detectar: the commands that may start the app, from the project's files; when they say
   * nothing, a small model reads the listing and the README (paid by who asked).
   */
  app.post<Params>(`${P}/detect`, async (req, reply) => {
    if (!(await guard(req as Req, reply))) return;
    const projectId = req.params.projectId;
    const signal = AbortSignal.timeout(60_000);
    const remote = await projectRemote(db, relay, projectId, signal).catch((e) => e as Error);
    if (remote instanceof Error) return reply.code(409).send({ error: remote instanceof MachineError ? `O agente não conseguiu ler a pasta: ${remote.message.slice(0, 200)}` : "O agente não respondeu." });
    if ("offline" in remote) return reply.code(409).send({ error: offlineMessage(remote) });
    let found;
    try {
      found = await runFromMachine(remote.machine, remote.cwd, (...p) => remote.path.join(...p), signal);
    } catch (e) {
      return reply.code(409).send({ error: `O agente não conseguiu ler a pasta: ${(e as Error).message.slice(0, 200)}` });
    }
    const candidates: RunCandidate[] = found.commands.map((command) => ({ command, source: "files" }));
    if (!candidates.length && haiku && found.names.size) {
      const credential = await credentials.forUser((req as Req).user.id);
      if (credential) {
        const readme = [...found.names].find((n) => /^readme(\.md|\.txt|\.rst)?$/i.test(n));
        try {
          const text = await haiku(credential.env, runPrompt(found.names, readme ? await found.read(readme) : null), credential.observe, credential.model?.((await db.tx(projectId, (c) => projectStrategy(c, projectId))).models.summary || undefined));
          const command = runFromAnswer(text);
          if (command) candidates.push({ command, source: "pilot" });
        } catch {
          /* no suggestion */
        } finally {
          await credential.dispose();
        }
      }
    }
    return { candidates };
  });
}
