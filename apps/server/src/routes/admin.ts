import { randomBytes } from "node:crypto";
import { z } from "zod";
import { PairRequest } from "@auto-pilot/protocol";
import { requireAdmin, type AppContext } from "../app.js";
import { installCommands } from "./agent-install.js";
import { audit } from "../steps-repo.js";
import { MachineError } from "../runner/machine.js";
import type { FastifyReply } from "fastify";
import { likeAny } from "./search.js";
import { MAX_PARALLEL_LIMIT } from "../server-settings.js";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const Uuid = z.string().uuid();
/** Accounts per page on the people page. */
const USERS_PAGE = 50;

/**
 * Server administration: people, machines and the audit log. Only server
 * administrators reach these routes; projects have their own (routes/projects.ts).
 */
export function registerAdminRoutes({ app, db, relay, opts, agentUpdates, serverSettings, tlsIdentity }: AppContext) {
  // ---- execution ----
  /** How many tasks run at once on the whole server; each one is a Claude Code run. */
  app.get("/api/admin/execution", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return { maxParallel: serverSettings.maxParallel, running: relay.slots.busy, limit: MAX_PARALLEL_LIMIT };
  });

  app.put("/api/admin/execution", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = z.object({ maxParallel: z.number().int().min(1).max(MAX_PARALLEL_LIMIT) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: `informe um número de 1 a ${MAX_PARALLEL_LIMIT}` });
    const before = serverSettings.maxParallel;
    await serverSettings.setMaxParallel(body.data.maxParallel);
    await db.tx(null, (c) => audit(c, null, "server.max_parallel", { userId: req.user!.id, detail: { from: before, to: body.data.maxParallel } }));
    return { maxParallel: serverSettings.maxParallel, running: relay.slots.busy, limit: MAX_PARALLEL_LIMIT };
  });

  // ---- people ----
  /** The server's accounts, a page at a time: by name or e-mail, and only administrators or only disabled ones. */
  app.get<{ Querystring: Record<string, string> }>("/api/users", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const q = z
      .object({
        q: z.string().trim().max(120).optional(),
        filter: z.enum(["admins", "disabled"]).optional(),
        offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
      })
      .safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: "consulta inválida" });
    const { q: text = "", filter, offset = 0 } = q.data;
    const where = `(name ILIKE $1 OR email ILIKE $1)${filter === "admins" ? " AND is_admin" : filter === "disabled" ? " AND disabled_at IS NOT NULL" : ""}`;
    const args = [likeAny(text)];
    const items = (
      await db.pool.query(
        `SELECT id, email, name, is_admin AS "isAdmin", disabled_at IS NOT NULL AS disabled, created_at
           FROM users WHERE ${where} ORDER BY name, email LIMIT ${USERS_PAGE} OFFSET $2`,
        [...args, offset],
      )
    ).rows;
    const counts = (
      await db.pool.query(
        `SELECT count(*)::int AS "all", count(*) FILTER (WHERE is_admin)::int AS admins, count(*) FILTER (WHERE disabled_at IS NOT NULL)::int AS disabled
           FROM users WHERE name ILIKE $1 OR email ILIKE $1`,
        args,
      )
    ).rows[0] as { all: number; admins: number; disabled: number };
    const total = filter === "admins" ? counts.admins : filter === "disabled" ? counts.disabled : counts.all;
    return { items, total, offset, limit: USERS_PAGE, counts };
  });

  app.patch<{ Params: { userId: string } }>("/api/users/:userId", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = z.object({ isAdmin: z.boolean().optional(), disabled: z.boolean().optional() }).safeParse(req.body);
    if (!body.success || !Uuid.safeParse(req.params.userId).success) return reply.code(400).send({ error: "dados inválidos" });
    const target = req.params.userId;
    if (target === req.user.id && (body.data.isAdmin === false || body.data.disabled === true)) {
      return reply.code(409).send({ error: "peça a outro administrador para mudar o seu acesso" });
    }
    const result = await db.tx(null, async (c) => {
      // Serializes concurrent changes, so the server never ends up without an administrator.
      await c.query("SELECT pg_advisory_xact_lock(4243)");
      const cur = (await c.query("SELECT is_admin FROM users WHERE id = $1", [target])).rows[0];
      if (!cur) return "not_found";
      const losesAdmin = cur.is_admin && (body.data.isAdmin === false || body.data.disabled === true);
      if (losesAdmin) {
        const n = (await c.query("SELECT count(*)::int AS n FROM users WHERE is_admin AND disabled_at IS NULL")).rows[0].n;
        if (n <= 1) return "last_admin";
      }
      if (body.data.isAdmin !== undefined) await c.query("UPDATE users SET is_admin = $2 WHERE id = $1", [target, body.data.isAdmin]);
      if (body.data.disabled !== undefined) {
        await c.query("UPDATE users SET disabled_at = CASE WHEN $2 THEN coalesce(disabled_at, now()) END WHERE id = $1", [target, body.data.disabled]);
        if (body.data.disabled) await c.query("DELETE FROM sessions WHERE user_id = $1", [target]);
      }
      await audit(c, null, "user.changed", { userId: req.user.id, target, detail: body.data });
      return "ok";
    });
    if (result === "not_found") return reply.code(404).send({ error: "pessoa não encontrada" });
    if (result === "last_admin") return reply.code(409).send({ error: "o servidor precisa de pelo menos um administrador" });
    return { ok: true };
  });

  // ---- machines ----
  app.post("/api/pairing-codes", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    let code = "";
    for (const b of randomBytes(8)) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
    const row = await db.tx(null, async (c) => {
      const r = await c.query(
        "INSERT INTO pairing_codes(code, created_by, expires_at) VALUES ($1,$2, now() + interval '10 minutes') RETURNING code, expires_at",
        [code, req.user.id],
      );
      await audit(c, null, "machine.pairing_code_created", { userId: req.user.id });
      return r.rows[0];
    });
    return reply.code(201).send({ code: row.code, expiresAt: row.expires_at, serverUrl: opts.publicUrl, install: installCommands(opts.publicUrl, row.code, await tlsIdentity.get()) });
  });

  app.get("/api/machines", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const rows = (
      await db.pool.query(
        `SELECT m.id, m.hostname, m.paired_at, m.revoked_at, m.last_seen, m.info,
                m.update_requested_at, m.update_error,
                coalesce(array_agg(mp.project_id) FILTER (WHERE mp.project_id IS NOT NULL), '{}') AS project_ids,
                coalesce(jsonb_object_agg(mp.project_id, mp.path) FILTER (WHERE mp.project_id IS NOT NULL), '{}') AS project_paths,
                coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'key', p.key, 'name', p.name, 'path', mp.path) ORDER BY p.key)
                         FILTER (WHERE p.id IS NOT NULL), '[]') AS projects
           FROM machines m LEFT JOIN machine_projects mp ON mp.machine_id = m.id
           LEFT JOIN user_projects($1) p ON p.id = mp.project_id
          WHERE m.removed_at IS NULL
          GROUP BY m.id ORDER BY m.hostname`,
        [req.user.id],
      )
    ).rows;
    const latest = agentUpdates.version();
    const activity = relay.activityByMachine();
    return rows.map(({ update_requested_at, update_error, ...m }) => ({
      ...m,
      online: relay.isOnline(m.id),
      // Executions in progress there now (and in line for a place on the server).
      running: activity.get(m.id)?.running ?? 0,
      waiting: activity.get(m.id)?.waiting ?? 0,
      agentVersion: m.info?.agentVersion ?? null,
      latestVersion: latest,
      // Not on the version this server hands out (unknown until the agent connects once).
      outdated: Boolean(m.info?.agentVersion) && m.info.agentVersion !== latest,
      update: update_requested_at ? { state: "pending", since: update_requested_at } : update_error ? { state: "failed", error: update_error } : null,
    }));
  });

  /**
   * Asks agents to update themselves to the version this server hands out:
   * one (`/api/machines/:id/update`) or every outdated one (`/api/machines/update`).
   * Offline or busy agents take it when they connect or are free.
   */
  app.post("/api/machines/update", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return { requested: await agentUpdates.request(null, req.user.id) };
  });
  app.post<{ Params: { machineId: string } }>("/api/machines/:machineId/update", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!Uuid.safeParse(req.params.machineId).success) return reply.code(400).send({ error: "dados inválidos" });
    const n = await agentUpdates.request([req.params.machineId], req.user.id);
    if (!n) return reply.code(409).send({ error: "este agente já está na versão atual" });
    return { requested: n };
  });
  app.delete<{ Params: { machineId: string } }>("/api/machines/:machineId/update", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!Uuid.safeParse(req.params.machineId).success) return reply.code(400).send({ error: "dados inválidos" });
    await agentUpdates.cancel(req.params.machineId, req.user.id);
    return { ok: true };
  });

  /**
   * Folders on an agent, for choosing a project's folder: lists the subfolders
   * of `path` (relative to the agent's first allowed folder, or absolute inside
   * an allowed one) and, with create, makes it. The agent itself checks the path.
   */
  const FolderQuery = z.object({
    path: z
      .string()
      .trim()
      .max(1024)
      .refine((v) => !v.includes("\0") && !v.split(/[\\/]/).includes(".."), "a pasta não pode ter '..'")
      .default(""),
  });
  const folders = async (machineId: string, path: string, create: boolean, reply: FastifyReply) => {
    if (!relay.isOnline(machineId)) return reply.code(409).send({ error: "o agente está offline", offline: true });
    try {
      return await relay.call(machineId, null, "folders", { path, create }, { signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/unknown operation/.test(msg)) {
        return reply.code(409).send({ error: "o agente é de uma versão antiga: rode autopilot-agent update na máquina", outdated: true });
      }
      return reply.code(e instanceof MachineError && e.denied ? 403 : 502).send({ error: msg === "cancelled" ? "o agente não respondeu" : msg });
    }
  };
  app.get<{ Params: { machineId: string }; Querystring: { path?: string } }>("/api/machines/:machineId/folders", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const q = FolderQuery.safeParse(req.query ?? {});
    if (!q.success || !Uuid.safeParse(req.params.machineId).success) return reply.code(400).send({ error: q.success ? "dados inválidos" : (q.error.issues[0]?.message ?? "dados inválidos") });
    return folders(req.params.machineId, q.data.path, false, reply);
  });
  app.post<{ Params: { machineId: string } }>("/api/machines/:machineId/folders", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const q = FolderQuery.safeParse(req.body ?? {});
    if (!q.success || !q.data.path || !Uuid.safeParse(req.params.machineId).success) return reply.code(400).send({ error: q.success ? "informe a pasta" : (q.error.issues[0]?.message ?? "dados inválidos") });
    const r = await folders(req.params.machineId, q.data.path, true, reply);
    if (r && "created" in r && r.created) {
      await db.tx(null, (c) => audit(c, null, "machine.folder_created", { userId: req.user.id, target: req.params.machineId, detail: { path: r.path } }));
    }
    return r;
  });

  app.post<{ Params: { machineId: string } }>("/api/machines/:machineId/revoke", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!Uuid.safeParse(req.params.machineId).success) return reply.code(400).send({ error: "dados inválidos" });
    const n = await db.tx(null, async (c) => {
      const r = await c.query("UPDATE machines SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [req.params.machineId]);
      if (r.rowCount) await audit(c, null, "machine.revoked", { userId: req.user.id, target: req.params.machineId });
      return r.rowCount;
    });
    if (!n) return reply.code(404).send({ error: "máquina não encontrada" });
    relay.disconnect(req.params.machineId);
    return { ok: true };
  });

  /** Removes a machine from the list: revokes it, disconnects it and takes it off its projects. Its history stays. */
  app.delete<{ Params: { machineId: string } }>("/api/machines/:machineId", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!Uuid.safeParse(req.params.machineId).success) return reply.code(400).send({ error: "dados inválidos" });
    const n = await db.tx(null, async (c) => {
      const r = await c.query(
        "UPDATE machines SET revoked_at = coalesce(revoked_at, now()), removed_at = now() WHERE id = $1 AND removed_at IS NULL",
        [req.params.machineId],
      );
      if (!r.rowCount) return 0;
      await c.query("DELETE FROM machine_projects WHERE machine_id = $1", [req.params.machineId]);
      await audit(c, null, "machine.removed", { userId: req.user.id, target: req.params.machineId });
      return r.rowCount;
    });
    if (!n) return reply.code(404).send({ error: "máquina não encontrada" });
    relay.disconnect(req.params.machineId);
    return { ok: true };
  });

  app.put<{ Params: { machineId: string } }>("/api/machines/:machineId/projects", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = z.object({ projectIds: z.array(Uuid).max(500) }).safeParse(req.body);
    if (!body.success || !Uuid.safeParse(req.params.machineId).success) return reply.code(400).send({ error: "dados inválidos" });
    const ids = [...new Set(body.data.projectIds)];
    const ok = await db.tx(null, async (c) => {
      const m = await c.query("SELECT 1 FROM machines WHERE id = $1 AND removed_at IS NULL", [req.params.machineId]);
      if (!m.rowCount) return false;
      const found = await c.query("SELECT count(*)::int AS n FROM user_projects($1) WHERE id = ANY($2)", [req.user.id, ids]);
      if (found.rows[0].n !== ids.length) return false;
      await c.query("DELETE FROM machine_projects WHERE machine_id = $1", [req.params.machineId]);
      for (const pid of ids) {
        await c.query("INSERT INTO machine_projects(machine_id, project_id) VALUES ($1,$2)", [req.params.machineId, pid]);
      }
      await audit(c, null, "machine.projects_set", { userId: req.user.id, target: req.params.machineId, detail: { projectIds: ids } });
      return true;
    });
    if (!ok) return reply.code(404).send({ error: "máquina ou projeto não encontrado" });
    return { ok: true };
  });

  app.get("/api/audit", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return (await db.pool.query("SELECT * FROM audit_log ORDER BY id DESC LIMIT 200")).rows;
  });

  // ---- pairing (called by the agent, authorized by the one-time code) ----
  app.post("/api/agents/pair", async (req, reply) => {
    const body = PairRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "invalid request" });
    const r = await db.one<{ machine_id: string | null }>("SELECT pair_machine($1, $2, $3) AS machine_id", [
      body.data.code,
      body.data.publicKey,
      body.data.hostname,
    ]);
    if (!r?.machine_id) return reply.code(403).send({ error: "invalid or expired code" });
    const machineId = r.machine_id;
    await db.tx(null, (c) => audit(c, null, "machine.paired", { machineId, detail: { hostname: body.data.hostname } }));
    return { agentId: machineId, wsUrl: opts.publicUrl.replace(/^http/, "ws") + "/v1/agent", serverKey: relay.serverKey };
  });

  // The key of the certificate served now, signed with the key agents pinned at
  // pairing: an agent learns a changed certificate from it (it checks that the
  // key is the one of its own connection). Public, like the pairing above.
  app.get("/api/agents/tls-trust", async (_req, reply) => {
    const st = await tlsIdentity.statement();
    if (!st) return reply.code(404).send({ error: "this server is not reached over https" });
    return reply.header("cache-control", "no-store").send(st);
  });
}
