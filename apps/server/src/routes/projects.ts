import { NEW_PROJECT_ISOLATION } from "../isolation.js";
import { ruleFor, sameRule, siteRules, type AllowRule } from "../allow-rules.js";
import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireAdmin, requireUser, type AppContext, type SessionUser } from "../app.js";
import { ASK_FILE_BYTES, ASK_FILES_MAX, AskFileError, askFiles, keepAskFile, readable, type AskFile } from "../ask-files.js";
import { projectStrategy } from "../tuning.js";
import { understand } from "../understanding.js";
import { EngineError } from "../lifecycle/engine.js";
import { STAGES } from "../lifecycle/flow.js";
import type { Client, Db } from "../db/db.js";
import { hashToken, newToken } from "../auth.js";
import { canProject, policyOf, projectActions, type ProjectAction, type ProjectRole } from "../permissions.js";
import { EVENT_TAIL_LIST, FINAL_STATES, audit, loadStep as loadStepRow } from "../steps-repo.js";
import { PEOPLE_PAGE, likeAny } from "./search.js";
import { conflictMessage, folderConflict, normalizeFolder } from "../project-folder.js";

const Uuid = z.string().uuid();
const ProjectRoleZ = z.enum(["manager", "product_owner", "approver", "developer", "viewer"]);

export type Req = FastifyRequest & { user: SessionUser };

async function rolesIn(c: Client, projectId: string, userId: string) {
  return (await c.query("SELECT role FROM project_memberships WHERE project_id = $1 AND user_id = $2", [projectId, userId])).rows.map(
    (r) => r.role as ProjectRole,
  );
}

/**
 * Loads a project and checks an action on it. Answers 404 when the user may
 * not even view it, so project names do not leak; 403 when they may view it
 * but not do this.
 */
export async function projectAccess(db: Db, req: Req, reply: FastifyReply, projectId: string, action: ProjectAction) {
  if (!Uuid.safeParse(projectId).success) {
    void reply.code(404).send({ error: "projeto não encontrado" });
    return null;
  }
  const r = await db.tx(projectId, async (c) => {
    const p = (
      await c.query(
        `SELECT p.id, p.key, p.name, p.description, p.created_at, p.archived_at, p.settings,
                p.created_by = $2 AS owner,
                EXISTS (SELECT 1 FROM model_provider ac WHERE ac.user_id = $2) AS claude_ready
           FROM projects p WHERE p.id = $1`,
        [projectId, req.user.id],
      )
    ).rows[0];
    if (!p) return null;
    const { settings, ...project } = p;
    // Server administrators and the project's owner (who created it) may do everything in it.
    const admin = req.user.isAdmin || p.owner === true;
    return { project, admin, roles: await rolesIn(c, projectId, req.user.id), policy: policyOf(settings) };
  });
  if (!r || !canProject(r.admin, r.roles, "view")) {
    void reply.code(404).send({ error: "projeto não encontrado" });
    return null;
  }
  if (!canProject(r.admin, r.roles, action, r.policy)) {
    void reply.code(403).send({ error: "sem permissão" });
    return null;
  }
  return r;
}

export function registerProjectRoutes({ app, db, relay, engine, opts, haiku, credentials }: AppContext) {
  /** A step as the pages see it: with where it stands now, if it waits. */
  const loadStep = async (c: Client, stepId: string, tail?: number) => {
    const st = await loadStepRow(c, stepId, tail);
    return st && { ...st, live: relay.liveInfo(st.stepId, st.machineId) };
  };
  const P = "/api/projects";

  const access = (req: Req, reply: FastifyReply, projectId: string, action: ProjectAction) =>
    projectAccess(db, req, reply, projectId, action);

  app.get(P, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    // Every project for an administrator; otherwise only those where the user has a role.
    const projects = (await db.pool.query("SELECT * FROM user_projects($1)", [req.user.id])).rows as { id: string }[];
    if (!projects.length) return projects;
    // Each project's agent and whether it is connected now (a project runs on one agent).
    const agents = (
      await db.pool.query<{ project_id: string; id: string; hostname: string; lastSeen: Date | null }>(
        `SELECT DISTINCT ON (mp.project_id) mp.project_id, m.id, m.hostname, m.last_seen AS "lastSeen"
           FROM machine_projects mp JOIN machines m ON m.id = mp.machine_id
          WHERE mp.project_id = ANY($1::uuid[]) AND m.revoked_at IS NULL AND m.removed_at IS NULL
          ORDER BY mp.project_id, m.hostname`,
        [projects.map((p) => p.id)],
      )
    ).rows;
    const byProject = new Map(agents.map(({ project_id, ...a }) => [project_id, { ...a, online: relay.isOnline(a.id) }]));
    // Phase, engine state and the open decision, so the list never loads each project's lifecycle.
    const heads = new Map(
      (await db.pool.query("SELECT * FROM user_project_heads($1)", [req.user.id])).rows.map((h) => [
        h.id as string,
        {
          phase: h.phase as string,
          engine: h.engine as string,
          engineNote: h.engine_note as string | null,
          decision: h.decision as string | null,
          running: h.running as number,
          queued: h.queued as number,
          lastActivity: h.last_activity as Date,
        },
      ]),
    );
    return projects.map((p) => ({ ...p, ...(heads.get(p.id) ?? {}), agent: byProject.get(p.id) ?? null }));
  });

  /**
   * Why `path` on this agent cannot be a project's folder, or null when it can: each project has a folder
   * of its own on the agent, not the shared folder and not another project's (`projectId` is the project
   * itself, left out of the comparison; null for one not created yet).
   */
  async function folderProblem(userId: string, machineId: string, path: string | null, projectId: string | null): Promise<string | null> {
    if (!path) return conflictMessage({ reason: "root" });
    let root: string | null = null;
    if (relay.isOnline(machineId)) {
      try {
        root = (await relay.call(machineId, null, "folders", { path: "" }, { signal: AbortSignal.timeout(15_000) })).root || null;
      } catch {
        root = null; // an old or busy agent: relative paths are still compared
      }
    }
    const others = await db.tx(null, async (c) =>
      (
        await c.query<{ name: string; path: string | null }>(
          `SELECT p.name, mp.path FROM machine_projects mp JOIN user_projects($3) p ON p.id = mp.project_id
            WHERE mp.machine_id = $1 AND mp.project_id IS DISTINCT FROM $2::uuid`,
          [machineId, projectId, userId],
        )
      ).rows,
    );
    const conflict = folderConflict(path, root, others);
    return conflict ? conflictMessage(conflict) : null;
  }

  /** Server administrators create projects; the creator owns it (may do everything in it, gives access to it). */
  // The agent and its folder come with the project (the new-project form asks for both); `check` only validates.
  app.post(P, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = z
      .object({
        key: z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/, "use letras minúsculas, números e hífen"),
        name: z.string().trim().min(1).max(120),
        description: z.string().max(5000).default(""),
        machineId: Uuid.optional(),
        path: z
          .string()
          .trim()
          .max(1024)
          .refine((v) => !v.includes("\0") && !v.split(/[\\/]/).includes(".."), "a pasta não pode ter '..'")
          .optional(),
        check: z.boolean().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "dados inválidos" });
    const { machineId } = body.data;
    const path = body.data.path ? normalizeFolder(body.data.path) || null : null;
    // Only administrators get here, and they see every project but archived ones (those still answer 409 below).
    const taken = async () =>
      ((await db.tx(null, async (c) => (await c.query("SELECT 1 FROM user_projects($1) WHERE key = $2", [req.user.id, body.data.key])).rowCount)) ?? 0) > 0;
    if (body.data.check && (await taken())) return reply.code(409).send({ error: "já existe um projeto com essa chave" });
    if (machineId) {
      const why = await folderProblem(req.user.id, machineId, path, null);
      if (why) return reply.code(400).send({ error: why });
    }
    if (body.data.check) return { ok: true };
    try {
      const id = randomUUID();
      const p = await db.tx(id, async (c) => {
        if (machineId) {
          const m = await c.query("SELECT 1 FROM machines WHERE id = $1 AND removed_at IS NULL AND revoked_at IS NULL", [machineId]);
          if (!m.rowCount) return null;
        }
        const row = (
          await c.query(
            "INSERT INTO projects(id, key, name, description, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, key, name, description, created_at",
            [id, body.data.key, body.data.name, body.data.description, req.user.id],
          )
        ).rows[0];
        await c.query("UPDATE projects SET settings = settings || $2::jsonb WHERE id = $1", [id, JSON.stringify({ isolation: NEW_PROJECT_ISOLATION })]);
        await c.query("INSERT INTO project_memberships(project_id, user_id, role) VALUES ($1,$2,'manager')", [id, req.user.id]);
        await audit(c, id, "project.created", { userId: req.user.id, target: row.id, detail: { key: row.key } });
        if (machineId) {
          await c.query("INSERT INTO machine_projects(machine_id, project_id, path) VALUES ($1,$2,$3)", [machineId, id, path]);
          await audit(c, id, "project.agent_set", { userId: req.user.id, target: machineId, detail: { path } });
        }
        return row;
      });
      if (!p) return reply.code(404).send({ error: "agente não encontrado" });
      return reply.code(201).send(p);
    } catch (e) {
      if ((e as { code?: string }).code === "23505") return reply.code(409).send({ error: "já existe um projeto com essa chave" });
      throw e;
    }
  });

  app.get<{ Params: { projectId: string } }>(`${P}/:projectId`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const r = await access(req, reply, req.params.projectId, "view");
    if (!r) return;
    return { ...r.project, myRoles: r.roles, myActions: projectActions(r.admin, r.roles, r.policy) };
  });

  /** Deletes a project and all its records. The code in the agents' folders stays. */
  app.delete<{ Params: { projectId: string } }>(`${P}/:projectId`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const r = await access(req, reply, req.params.projectId, "manage_project");
    if (!r) return;
    const { id, key, name } = r.project as { id: string; key: string; name: string };
    relay.stopProject(id, req.user.name || req.user.email);
    await db.tx(id, async (c) => {
      await c.query("DELETE FROM projects WHERE id = $1", [id]);
      await audit(c, null, "project.deleted", { userId: req.user.id, target: id, detail: { key, name } });
    });
    return { ok: true };
  });

  app.get<{ Params: { projectId: string } }>(`${P}/:projectId/members`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (!(await access(req, reply, req.params.projectId, "view"))) return;
    return db.tx(req.params.projectId, async (c) =>
      (
        await c.query(
          `SELECT u.id, u.name, u.email, array_agg(pm.role::text ORDER BY pm.role) AS roles
             FROM project_memberships pm JOIN users u ON u.id = pm.user_id
            WHERE pm.project_id = $1 GROUP BY u.id ORDER BY u.name`,
          [req.params.projectId],
        )
      ).rows,
    );
  });

  /**
   * The server's people that can be given access to this project (accounts that are not disabled), for the
   * "add a person" picker. Only who manages the project sees it; the e-mail helps tell namesakes apart.
   */
  app.get<{ Params: { projectId: string }; Querystring: { q?: string } }>(`${P}/:projectId/people`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (!(await access(req, reply, req.params.projectId, "manage_people"))) return;
    // Searched as the person types (by name or e-mail), a few at a time: servers can have thousands of accounts.
    return db.tx(req.params.projectId, async (c) =>
      (
        await c.query(
          `SELECT * FROM (
             SELECT u.id, u.name, u.email, EXISTS (SELECT 1 FROM project_memberships pm WHERE pm.project_id = $1 AND pm.user_id = u.id) AS member
               FROM users u WHERE u.disabled_at IS NULL AND (u.name ILIKE $2 OR u.email ILIKE $2)) x
            ORDER BY member, name, email LIMIT ${PEOPLE_PAGE}`,
          [req.params.projectId, likeAny(String(req.query.q ?? "").trim().slice(0, 120))],
        )
      ).rows,
    );
  });

  /** Sets all of a user's roles in the project (empty list removes them). */
  app.put<{ Params: { projectId: string; userId: string } }>(`${P}/:projectId/members/:userId`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (!(await access(req, reply, req.params.projectId, "manage_people"))) return;
    const body = z.object({ roles: z.array(ProjectRoleZ).max(5) }).safeParse(req.body);
    if (!body.success || !Uuid.safeParse(req.params.userId).success) return reply.code(400).send({ error: "dados inválidos" });
    const ok = await db.tx(req.params.projectId, async (c) => {
      const user = await c.query("SELECT 1 FROM users WHERE id = $1", [req.params.userId]);
      if (!user.rowCount) return false;
      await c.query("DELETE FROM project_memberships WHERE project_id = $1 AND user_id = $2", [req.params.projectId, req.params.userId]);
      for (const role of new Set(body.data.roles)) {
        await c.query("INSERT INTO project_memberships(project_id, user_id, role) VALUES ($1,$2,$3)", [
          req.params.projectId,
          req.params.userId,
          role,
        ]);
      }
      await audit(c, req.params.projectId, "project.member_roles_set", {
        userId: req.user.id,
        target: req.params.projectId,
        detail: { member: req.params.userId, roles: body.data.roles },
      });
      return true;
    });
    if (!ok) return reply.code(404).send({ error: "pessoa não encontrada" });
    return { ok: true };
  });

  /**
   * Brings a person into the project by e-mail. Someone who already has an
   * account gets the roles at once; anyone else gets a one-time invite link,
   * valid for 7 days and only for that e-mail.
   */
  app.post<{ Params: { projectId: string } }>(`${P}/:projectId/invites`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (!(await access(req, reply, req.params.projectId, "manage_people"))) return;
    const body = z
      .object({ email: z.string().trim().toLowerCase().email(), roles: z.array(ProjectRoleZ).min(1).max(4).default(["viewer"]) })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const roles = [...new Set(body.data.roles)];
    const projectId = req.params.projectId;
    const existing = await db.one<{ id: string }>("SELECT id FROM users WHERE email = $1", [body.data.email]);
    if (existing) {
      await db.tx(projectId, async (c) => {
        for (const role of roles) {
          await c.query("INSERT INTO project_memberships(project_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [
            projectId,
            existing.id,
            role,
          ]);
        }
        await audit(c, projectId, "project.member_added", { userId: req.user.id, target: projectId, detail: { member: existing.id, roles } });
      });
      return reply.code(201).send({ added: true, userId: existing.id });
    }
    const token = newToken();
    await db.tx(projectId, async (c) => {
      await c.query(
        "INSERT INTO invites(project_id, email, roles, token_hash, invited_by, expires_at) VALUES ($1,$2,$3,$4,$5, now() + interval '7 days')",
        [projectId, body.data.email, roles, hashToken(token), req.user.id],
      );
      await audit(c, projectId, "invite.created", { userId: req.user.id, target: body.data.email, detail: { roles } });
    });
    // Sending e-mail comes later; the product owner shares the link for now.
    return reply.code(201).send({ added: false, inviteUrl: `${opts.publicUrl}/?invite=${token}`, token });
  });

  // ---- steps ----
  app.post<{ Params: { projectId: string } }>(`${P}/:projectId/steps`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (!(await access(req, reply, req.params.projectId, "run_steps"))) return;
    const body = z
      .object({ type: z.enum(["echo", "write_prd"]), input: z.record(z.string(), z.string().max(20_000)).default({}), machineId: Uuid.optional() })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const step = await db.tx(req.params.projectId, async (c) => {
      const machines = (
        await c.query(
          `SELECT m.id FROM machine_projects mp JOIN machines m ON m.id = mp.machine_id
            WHERE mp.project_id = $1 AND m.revoked_at IS NULL`,
          [req.params.projectId],
        )
      ).rows.map((r) => r.id as string);
      const machineId = body.data.machineId ?? machines.find((id) => relay.isOnline(id)) ?? machines[0];
      if (!machineId || !machines.includes(machineId)) return null;
      const id = (
        await c.query(
          "INSERT INTO steps(project_id, machine_id, type, input, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id",
          [req.params.projectId, machineId, body.data.type, JSON.stringify(body.data.input), req.user.id],
        )
      ).rows[0].id as string;
      await audit(c, req.params.projectId, "step.created", { userId: req.user.id, target: id, detail: { type: body.data.type, machineId } });
      return id;
    });
    if (!step) return reply.code(409).send({ error: "nenhuma máquina atribuída a este projeto" });
    await relay.dispatch(req.params.projectId, step);
    return reply.code(201).send(await db.tx(req.params.projectId, (c) => loadStep(c, step)));
  });

  // A project can have thousands of steps. Without paging parameters this returns the 50 most recent (an array, as before).
  // With ?limit and/or ?offset it returns one page and the total: { items, total, offset, limit }. The first page also
  // carries the steps still in flight that are older than it ("active"), so a waiting question or a running step is never
  // hidden behind the page boundary.
  // Filters narrow the list to the steps of one item: a lifecycle stage ("avulso" for steps sent by hand), a task (by key)
  // or a release (by id). The page shows each item's own execution instead of one long list of every step.
  const StepPage = z.object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
    stage: z.string().min(1).max(120).optional(),
    task: z.string().min(1).max(60).optional(),
    release: Uuid.optional(),
    milestone: Uuid.optional(),
  });
  app.get<{ Params: { projectId: string }; Querystring: Record<string, string> }>(`${P}/:projectId/steps`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (!(await access(req, reply, req.params.projectId, "view"))) return;
    const q = StepPage.safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "paginação inválida" });
    const { stage, task, release, milestone } = q.data;
    const filtered = stage !== undefined || task !== undefined || release !== undefined || milestone !== undefined;
    const paged = filtered || q.data.limit !== undefined || q.data.offset !== undefined;
    const limit = q.data.limit ?? 50;
    const offset = q.data.offset ?? 0;
    const where = ["project_id = $1"];
    const args: unknown[] = [req.params.projectId];
    if (stage === "avulso") where.push("stage IS NULL");
    else if (stage !== undefined) {
      // A document's stage also has the fixes that a review asked for.
      const def = STAGES.find((s) => s.key === stage);
      const own = `stage = $${args.push(stage)}`;
      where.push(def?.kind === "produce" ? `(${own} OR stage_meta->>'revise' = $${args.push(def.doc)})` : own);
    }
    if (task !== undefined) where.push(`stage_meta->>'key' = $${args.push(task)}`);
    if (release !== undefined) where.push(`stage_meta->>'releaseId' = $${args.push(release)}`);
    if (milestone !== undefined) where.push(`stage_meta->>'milestoneId' = $${args.push(milestone)}`);
    const cond = where.join(" AND ");
    return db.tx(req.params.projectId, async (c) => {
      const ids = (
        await c.query(`SELECT id FROM steps WHERE ${cond} ORDER BY created_at DESC, id DESC LIMIT $${args.length + 1} OFFSET $${args.length + 2}`, [...args, limit, offset])
      ).rows;
      // One client runs one query at a time: load the steps in sequence.
      const items = [];
      for (const r of ids) items.push(await loadStep(c, r.id, EVENT_TAIL_LIST));
      if (!paged) return items;
      const total = (await c.query(`SELECT count(*)::int AS n FROM steps WHERE ${cond}`, args)).rows[0].n as number;
      const active = [];
      if (offset === 0 && !filtered) {
        const older = (
          await c.query(
            "SELECT id FROM steps WHERE project_id = $1 AND state IN ('queued', 'dispatched', 'waiting') AND NOT (id = ANY($2::uuid[])) ORDER BY created_at DESC LIMIT 100",
            [req.params.projectId, ids.map((r) => r.id)],
          )
        ).rows;
        for (const r of older) active.push(await loadStep(c, r.id, EVENT_TAIL_LIST));
      }
      return { items, active, total, offset, limit };
    });
  });

  const stepOf = async (req: Req, reply: FastifyReply, projectId: string, stepId: string, action: ProjectAction) => {
    if (!(await access(req, reply, projectId, action))) return null;
    const s = Uuid.safeParse(stepId).success ? await db.tx(projectId, (c) => loadStep(c, stepId)) : null;
    if (!s || s.projectId !== projectId) {
      void reply.code(404).send({ error: "passo não encontrado" });
      return null;
    }
    return s;
  };

  type StepParams = { Params: { projectId: string; stepId: string } };

  app.get<StepParams>(`${P}/:projectId/steps/:stepId`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    return (await stepOf(req, reply, req.params.projectId, req.params.stepId, "view")) ?? undefined;
  });

  /** Older lines of a step's log, a page at a time: those before line `before`, oldest first. */
  app.get<StepParams & { Querystring: { before?: string; limit?: string } }>(`${P}/:projectId/steps/:stepId/events`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (!(await access(req, reply, req.params.projectId, "view"))) return;
    const before = Number(req.query.before);
    const limit = Math.min(Math.max(Number(req.query.limit) || 1000, 1), 5000);
    if (!Uuid.safeParse(req.params.stepId).success || !Number.isInteger(before)) return reply.code(400).send({ error: "consulta inválida" });
    return db.tx(req.params.projectId, async (c) => {
      const events = (
        await c.query(
          `SELECT * FROM (SELECT seq, kind, text, at FROM step_events WHERE project_id = $1 AND step_id = $2 AND seq < $3 ORDER BY seq DESC LIMIT $4) e ORDER BY seq`,
          [req.params.projectId, req.params.stepId, before, limit],
        )
      ).rows;
      return { events };
    });
  });

  app.post<StepParams>(`${P}/:projectId/steps/:stepId/answers`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const body = z
      .object({
        askId: z.string().min(1).max(128),
        answers: z.record(z.string(), z.string().max(12_000)).default({}),
        // The files sent with each answer (…/asks/:askId/files), by question.
        files: z.record(z.string(), z.array(z.uuid()).max(ASK_FILES_MAX)).default({}),
        allow: z.boolean().optional(),
        // "Permitir sempre": also leave a rule on the project for this kind of request.
        remember: z.enum(["exact", "prefix", "site"]).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const s = await stepOf(req, reply, req.params.projectId, req.params.stepId, "view");
    if (!s) return;
    const ask = s.asks.find((a) => a.askId === body.data.askId);
    if (!ask) return reply.code(404).send({ error: "pergunta não encontrada" });
    // Questions: anyone who may answer questions. Tool permissions: only who may authorize sensitive actions.
    const needed: ProjectAction = ask.kind === "permission" ? "authorize_sensitive" : "answer_questions";
    if (!(await access(req, reply, req.params.projectId, needed))) return;
    const sent: Record<string, AskFile[]> = {};
    for (const [question, ids] of Object.entries(body.data.files)) {
      const list = await db.tx(s.projectId, (c) => askFiles(c, s.stepId, ask.askId, ids));
      if (!list) return reply.code(400).send({ error: "arquivo não encontrado" });
      if (list.length) sent[question] = list;
    }
    let ok: boolean;
    try {
      ok = await relay.answer(s.projectId, s.stepId, body.data.askId, body.data.answers, body.data.allow, req.user.id, sent);
    } catch (e) {
      if (!(e instanceof AskFileError)) throw e;
      return reply.code(e.status).send({ error: e.message });
    }
    if (ok && body.data.allow && body.data.remember && ask.kind === "permission" && (ask.risk?.level ?? "high") !== "high") {
      const added = body.data.remember === "site" ? siteRules(ask.risk?.sites ?? []) : [ruleFor(ask.tool ?? "", ask.detail ?? "", body.data.remember)];
      await db.tx(s.projectId, async (c) => {
        const cur = (await c.query("SELECT settings->'allowRules' AS r FROM projects WHERE id = $1 FOR UPDATE", [s.projectId])).rows[0]?.r;
        const list: AllowRule[] = Array.isArray(cur) ? cur : [];
        const fresh = added.filter((rule) => !list.some((r) => sameRule(r, rule)));
        if (!fresh.length) return;
        await c.query("UPDATE projects SET settings = jsonb_set(settings, '{allowRules}', $2::jsonb) WHERE id = $1", [s.projectId, JSON.stringify([...list, ...fresh].slice(-100))]);
        for (const rule of fresh) await audit(c, s.projectId, "permission.rule_added", { userId: req.user!.id, target: s.projectId, detail: rule });
      });
    }
    if (!ok) {
      // The page gets the step as it is now, so a request no one waits for anymore disappears.
      const now = await stepOf(req, reply, req.params.projectId, req.params.stepId, "view");
      if (!now) return;
      const gone = now.asks.find((a) => a.askId === body.data.askId)?.answered;
      return reply.code(409).send({ error: gone ? "Este pedido não está mais pendente." : "O agente está offline. Tente de novo quando ele voltar.", step: now });
    }
    return db.tx(s.projectId, (c) => loadStep(c, s.stepId));
  });

  // ---- what a person sends with an answer, and what the AI understood of it ----
  type AskParams = { Params: { projectId: string; stepId: string; askId: string } };
  /** The open question and its step, for who may answer it. */
  const openAsk = async (req: Req, reply: FastifyReply, p: AskParams["Params"]) => {
    const s = await stepOf(req, reply, p.projectId, p.stepId, "answer_questions");
    if (!s) return null;
    const ask = s.asks.find((a) => a.askId === p.askId && a.kind === "question");
    if (ask && !ask.answered) return { s, ask };
    void reply.code(ask ? 409 : 404).send({ error: ask ? "Este pedido não está mais pendente." : "pergunta não encontrada" });
    return null;
  };

  app.post<AskParams>(`${P}/:projectId/steps/:stepId/asks/:askId/files`, { bodyLimit: Math.ceil(ASK_FILE_BYTES * 1.4) + 1000 }, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const open = await openAsk(req, reply, req.params);
    if (!open) return;
    const body = z.object({ name: z.string().min(1).max(300), data: z.string() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    try {
      const file = await readable(body.data.name, Buffer.from(body.data.data, "base64"));
      const kept = await db.tx(open.s.projectId, (c) => keepAskFile(c, { projectId: open.s.projectId, stepId: open.s.stepId, askId: open.ask.askId, userId: req.user!.id }, file));
      return reply.code(201).send({ id: kept.id, name: body.data.name, image: file.mime.startsWith("image/") });
    } catch (e) {
      if (!(e instanceof AskFileError)) throw e;
      return reply.code(e.status).send({ error: e.message });
    }
  });

  app.get<{ Params: AskParams["Params"] & { fileId: string } }>(`${P}/:projectId/steps/:stepId/asks/:askId/files/:fileId`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const { projectId, stepId, askId, fileId } = req.params;
    if (!(await access(req, reply, projectId, "view"))) return;
    const ok = Uuid.safeParse(stepId).success && Uuid.safeParse(fileId).success;
    const f = ok ? (await db.tx(projectId, (c) => askFiles(c, stepId, askId, [fileId])))?.[0] : null;
    if (!f || !f.mime.startsWith("image/")) return reply.code(404).send({ error: "não encontrado" });
    // Someone else's file: shown as a picture and nothing more.
    return reply
      .headers({ "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff", "cache-control": "private, max-age=86400, immutable" })
      .type(f.mime)
      .send(f.data);
  });

  app.post<AskParams>(`${P}/:projectId/steps/:stepId/asks/:askId/understood`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const open = await openAsk(req, reply, req.params);
    if (!open) return;
    const body = z.object({ question: z.string().min(1).max(20_000), answer: z.string().max(5000).default(""), files: z.array(z.uuid()).max(ASK_FILES_MAX).default([]) }).safeParse(req.body);
    if (!body.success || !open.ask.questions.some((q: { question: string }) => q.question === body.data.question)) return reply.code(400).send({ error: "dados inválidos" });
    const { projectId, stepId } = open.s;
    const found = await db.tx(projectId, async (c) => ({
      files: await askFiles(c, stepId, open.ask.askId, body.data.files),
      language: (await c.query("SELECT language FROM projects WHERE id = $1", [projectId])).rows[0].language as string,
      model: (await projectStrategy(c, projectId)).models.summary || undefined,
    }));
    if (!found.files) return reply.code(400).send({ error: "arquivo não encontrado" });
    if (!haiku) return { understood: null };
    return { understood: await understand(credentials, haiku, req.user.id, found.model, { language: found.language, question: body.data.question, answer: body.data.answer, files: found.files }) };
  });

  // Runs a step that failed, timed out or was cancelled again. A step of the
  // lifecycle is the stage's to repeat: it resumes the blocked project (the
  // same as "Continuar"). A step sent by hand runs again as a new attempt.
  app.post<StepParams>(`${P}/:projectId/steps/:stepId/retry`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const s = await stepOf(req, reply, req.params.projectId, req.params.stepId, "run_steps");
    if (!s) return;
    if (!FINAL_STATES.includes(s.state) || s.state === "succeeded") return reply.code(409).send({ error: "só um passo que falhou, esgotou o tempo ou foi cancelado roda de novo" });
    if (s.stage) {
      if (!(await access(req, reply, s.projectId, "manage_project"))) return;
      try {
        await engine.resume(s.projectId, req.user.id);
      } catch (e) {
        if (e instanceof EngineError) return reply.code(409).send({ error: "o ciclo de vida já seguiu adiante: esta etapa não está parada" });
        throw e;
      }
      return { resumed: true };
    }
    const id = await db.tx(s.projectId, async (c) => {
      const machines = (
        await c.query(
          `SELECT m.id FROM machine_projects mp JOIN machines m ON m.id = mp.machine_id
            WHERE mp.project_id = $1 AND m.revoked_at IS NULL`,
          [s.projectId],
        )
      ).rows.map((r) => r.id as string);
      const machineId = machines.includes(s.machineId) ? s.machineId : (machines.find((m) => relay.isOnline(m)) ?? machines[0]);
      if (!machineId) return null;
      const newId = (
        await c.query(
          "INSERT INTO steps(project_id, machine_id, type, input, attempt, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
          [s.projectId, machineId, s.type, JSON.stringify(s.input ?? {}), s.attempt + 1, req.user.id],
        )
      ).rows[0].id as string;
      await audit(c, s.projectId, "step.retried", { userId: req.user.id, target: newId, detail: { from: s.stepId, attempt: s.attempt + 1 } });
      return newId;
    });
    if (!id) return reply.code(409).send({ error: "nenhuma máquina atribuída a este projeto" });
    await relay.dispatch(s.projectId, id);
    return reply.code(201).send(await db.tx(s.projectId, (c) => loadStep(c, id)));
  });

  // A queued step goes to another machine of the project (its machine is away or gone).
  app.post<StepParams>(`${P}/:projectId/steps/:stepId/reassign`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const body = z.object({ machineId: Uuid }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const s = await stepOf(req, reply, req.params.projectId, req.params.stepId, "run_steps");
    if (!s) return;
    if (s.state !== "queued") return reply.code(409).send({ error: "só um passo na fila de uma máquina muda de máquina" });
    const moved = await db.tx(s.projectId, async (c) => {
      const ok = await c.query(
        `SELECT 1 FROM machine_projects mp JOIN machines m ON m.id = mp.machine_id
          WHERE mp.project_id = $1 AND m.id = $2 AND m.revoked_at IS NULL`,
        [s.projectId, body.data.machineId],
      );
      if (!ok.rowCount) return "machine";
      const r = await c.query("UPDATE steps SET machine_id = $2 WHERE id = $1 AND state = 'queued'", [s.stepId, body.data.machineId]);
      if (!r.rowCount) return "state";
      await audit(c, s.projectId, "step.reassigned", { userId: req.user.id, target: s.stepId, detail: { from: s.machineId, to: body.data.machineId } });
      return "ok";
    });
    if (moved === "machine") return reply.code(409).send({ error: "essa máquina não está atribuída a este projeto" });
    if (moved === "state") return reply.code(409).send({ error: "o passo já saiu da fila" });
    await relay.dispatch(s.projectId, s.stepId);
    return db.tx(s.projectId, (c) => loadStep(c, s.stepId));
  });

  // Moves a waiting step ahead of the others (latest choice first).
  app.post<StepParams>(`${P}/:projectId/steps/:stepId/prioritize`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const s = await stepOf(req, reply, req.params.projectId, req.params.stepId, "run_steps");
    if (!s) return;
    if (s.state !== "queued" && !s.live.line) return reply.code(409).send({ error: "só um passo esperando na fila pode ser priorizado" });
    const priority = Math.floor(Date.now() / 1000);
    await db.tx(s.projectId, async (c) => {
      await c.query("UPDATE steps SET priority = $2 WHERE id = $1", [s.stepId, priority]);
      await audit(c, s.projectId, "step.prioritized", { userId: req.user.id, target: s.stepId });
    });
    relay.prioritize(s.stepId, priority);
    return db.tx(s.projectId, (c) => loadStep(c, s.stepId));
  });

  // The project's agent and its folder there. A project runs on one agent; an agent may hold many projects.
  app.get<{ Params: { projectId: string } }>(`${P}/:projectId/agent`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (!(await access(req, reply, req.params.projectId, "view"))) return;
    const row = await db.tx(req.params.projectId, async (c) =>
      (
        await c.query(
          `SELECT m.id, m.hostname, m.last_seen AS "lastSeen", mp.path FROM machine_projects mp JOIN machines m ON m.id = mp.machine_id
            WHERE mp.project_id = $1 AND m.revoked_at IS NULL ORDER BY m.hostname LIMIT 1`,
          [req.params.projectId],
        )
      ).rows[0],
    );
    return { agent: row ? { ...row, online: relay.isOnline(row.id) } : null };
  });

  // Agents are the server's machines: only an administrator chooses which one runs a project.
  app.put<{ Params: { projectId: string } }>(`${P}/:projectId/agent`, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = z
      .object({
        machineId: z.string().uuid().nullable(),
        /** Only checks the folder, before the page asks to create it on the agent. */
        check: z.boolean().optional(),
        path: z
          .string()
          .trim()
          .max(1024)
          .refine((v) => !v.includes("\0") && !v.split(/[\\/]/).includes(".."), "a pasta não pode ter '..'")
          .nullable()
          .optional(),
      })
      .safeParse(req.body);
    if (!body.success || !z.string().uuid().safeParse(req.params.projectId).success) {
      return reply.code(400).send({ error: body.success ? "dados inválidos" : (body.error.issues[0]?.message ?? "dados inválidos") });
    }
    const { machineId } = body.data;
    const path = body.data.path ? normalizeFolder(body.data.path) || null : null;
    if (machineId) {
      const why = await folderProblem(req.user.id, machineId, path, req.params.projectId);
      if (why) return reply.code(400).send({ error: why });
    }
    if (body.data.check) return { ok: true };
    const ok = await db.tx(null, async (c) => {
      const p = await c.query("SELECT 1 FROM user_projects($1) WHERE id = $2", [req.user.id, req.params.projectId]);
      if (!p.rowCount) return false;
      if (machineId) {
        const m = await c.query("SELECT 1 FROM machines WHERE id = $1 AND removed_at IS NULL AND revoked_at IS NULL", [machineId]);
        if (!m.rowCount) return false;
      }
      await c.query("DELETE FROM machine_projects WHERE project_id = $1", [req.params.projectId]);
      if (machineId) await c.query("INSERT INTO machine_projects(machine_id, project_id, path) VALUES ($1,$2,$3)", [machineId, req.params.projectId, path]);
      await audit(c, req.params.projectId, "project.agent_set", { userId: req.user.id, target: machineId ?? undefined, detail: { path } });
      return true;
    });
    if (!ok) return reply.code(404).send({ error: "projeto ou agente não encontrado" });
    return { ok: true };
  });

  // The machines of the project, for moving a step (any member may see them).
  app.get<{ Params: { projectId: string } }>(`${P}/:projectId/machines`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (!(await access(req, reply, req.params.projectId, "view"))) return;
    const rows = await db.tx(req.params.projectId, async (c) =>
      (
        await c.query(
          `SELECT m.id, m.hostname, m.last_seen AS "lastSeen" FROM machine_projects mp JOIN machines m ON m.id = mp.machine_id
            WHERE mp.project_id = $1 AND m.revoked_at IS NULL ORDER BY m.hostname`,
          [req.params.projectId],
        )
      ).rows,
    );
    return rows.map((m) => ({ ...m, online: relay.isOnline(m.id) }));
  });

  app.post<StepParams>(`${P}/:projectId/steps/:stepId/cancel`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const s = await stepOf(req, reply, req.params.projectId, req.params.stepId, "run_steps");
    if (!s) return;
    await relay.cancel(s.projectId, s.stepId, req.user.name || req.user.email);
    await db.tx(s.projectId, (c) => audit(c, s.projectId, "step.cancel_requested", { userId: req.user.id, target: s.stepId }));
    return { ok: true };
  });
}
