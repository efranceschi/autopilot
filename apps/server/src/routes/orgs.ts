import { randomBytes } from "node:crypto";
import { z } from "zod";
import { PairRequest } from "@auto-pilot/protocol";
import { hashToken, newToken } from "../auth.js";
import { requireOrg, type AppContext } from "../app.js";
import { canOrg } from "../permissions.js";
import { audit } from "../steps-repo.js";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const Uuid = z.string().uuid();

export function registerOrgRoutes({ app, db, relay, opts }: AppContext) {
  const P = "/api/orgs/:orgId";

  app.get(P, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    return db.tx(req.org.orgId, async (c) => ({
      ...(await c.query("SELECT id, name, created_at FROM organizations")).rows[0],
      role: req.org.role,
    }));
  });

  // ---- members and invites ----
  app.get(`${P}/members`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    return db.tx(req.org.orgId, async (c) =>
      (
        await c.query(
          `SELECT u.id, u.email, u.name, m.role FROM org_memberships m JOIN users u ON u.id = m.user_id ORDER BY u.name`,
        )
      ).rows,
    );
  });

  app.post(`${P}/invites`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    if (!canOrg(req.org.role, "manage_members")) return reply.code(403).send({ error: "sem permissão" });
    const body = z
      .object({ email: z.string().trim().toLowerCase().email(), role: z.enum(["admin", "member"]).default("member") })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const token = newToken();
    await db.tx(req.org.orgId, async (c) => {
      await c.query(
        "INSERT INTO invites(org_id, email, org_role, token_hash, invited_by, expires_at) VALUES ($1,$2,$3,$4,$5, now() + interval '7 days')",
        [req.org.orgId, body.data.email, body.data.role, hashToken(token), req.user.id],
      );
      await audit(c, req.org.orgId, "invite.created", { userId: req.user.id, target: body.data.email, detail: { role: body.data.role } });
    });
    // Sending e-mail comes later; the admin shares the link for now.
    return reply.code(201).send({ inviteUrl: `${opts.publicUrl}/?invite=${token}`, token });
  });

  app.patch<{ Params: { orgId: string; userId: string } }>(`${P}/members/:userId`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    if (!canOrg(req.org.role, "manage_members")) return reply.code(403).send({ error: "sem permissão" });
    const body = z.object({ role: z.enum(["owner", "admin", "member"]) }).safeParse(req.body);
    if (!body.success || !Uuid.safeParse(req.params.userId).success) return reply.code(400).send({ error: "dados inválidos" });
    if (body.data.role === "owner" && req.org.role !== "owner") return reply.code(403).send({ error: "só um dono pode nomear outro dono" });
    const result = await db.tx(req.org.orgId, async (c) => {
      const cur = (await c.query("SELECT role FROM org_memberships WHERE user_id = $1", [req.params.userId])).rows[0];
      if (!cur) return "not_found";
      if (cur.role === "owner" && req.org.role !== "owner") return "forbidden";
      if (cur.role === "owner" && body.data.role !== "owner") {
        const owners = (await c.query("SELECT count(*)::int AS n FROM org_memberships WHERE role = 'owner'")).rows[0].n;
        if (owners <= 1) return "last_owner";
      }
      await c.query("UPDATE org_memberships SET role = $2 WHERE user_id = $1", [req.params.userId, body.data.role]);
      await audit(c, req.org.orgId, "member.role_changed", { userId: req.user.id, target: req.params.userId, detail: { role: body.data.role } });
      return "ok";
    });
    if (result === "not_found") return reply.code(404).send({ error: "membro não encontrado" });
    if (result === "forbidden") return reply.code(403).send({ error: "só um dono pode alterar outro dono" });
    if (result === "last_owner") return reply.code(409).send({ error: "a organização precisa de pelo menos um dono" });
    return { ok: true };
  });

  app.delete<{ Params: { orgId: string; userId: string } }>(`${P}/members/:userId`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    if (!canOrg(req.org.role, "manage_members")) return reply.code(403).send({ error: "sem permissão" });
    if (!Uuid.safeParse(req.params.userId).success) return reply.code(400).send({ error: "dados inválidos" });
    const result = await db.tx(req.org.orgId, async (c) => {
      const cur = (await c.query("SELECT role FROM org_memberships WHERE user_id = $1", [req.params.userId])).rows[0];
      if (!cur) return "not_found";
      if (cur.role === "owner") return "owner";
      await c.query("DELETE FROM project_memberships WHERE user_id = $1", [req.params.userId]);
      await c.query("DELETE FROM org_memberships WHERE user_id = $1", [req.params.userId]);
      await audit(c, req.org.orgId, "member.removed", { userId: req.user.id, target: req.params.userId });
      return "ok";
    });
    if (result === "not_found") return reply.code(404).send({ error: "membro não encontrado" });
    if (result === "owner") return reply.code(409).send({ error: "rebaixe o dono antes de removê-lo" });
    return { ok: true };
  });

  // ---- machines ----
  app.post(`${P}/pairing-codes`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    if (!canOrg(req.org.role, "manage_machines")) return reply.code(403).send({ error: "sem permissão" });
    let code = "";
    for (const b of randomBytes(8)) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
    const row = await db.tx(req.org.orgId, async (c) => {
      const r = await c.query(
        "INSERT INTO pairing_codes(code, org_id, created_by, expires_at) VALUES ($1,$2,$3, now() + interval '10 minutes') RETURNING code, expires_at",
        [code, req.org.orgId, req.user.id],
      );
      await audit(c, req.org.orgId, "machine.pairing_code_created", { userId: req.user.id });
      return r.rows[0];
    });
    return reply.code(201).send({ code: row.code, expiresAt: row.expires_at, serverUrl: opts.publicUrl });
  });

  app.get(`${P}/machines`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    const rows = await db.tx(req.org.orgId, async (c) =>
      (
        await c.query(
          `SELECT m.id, m.hostname, m.paired_at, m.revoked_at, m.last_seen, m.info,
                  coalesce(array_agg(mp.project_id) FILTER (WHERE mp.project_id IS NOT NULL), '{}') AS project_ids
             FROM machines m LEFT JOIN machine_projects mp ON mp.machine_id = m.id
            GROUP BY m.id ORDER BY m.hostname`,
        )
      ).rows,
    );
    return rows.map((m) => ({ ...m, online: relay.isOnline(m.id) }));
  });

  app.post<{ Params: { orgId: string; machineId: string } }>(`${P}/machines/:machineId/revoke`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    if (!canOrg(req.org.role, "manage_machines")) return reply.code(403).send({ error: "sem permissão" });
    if (!Uuid.safeParse(req.params.machineId).success) return reply.code(400).send({ error: "dados inválidos" });
    const n = await db.tx(req.org.orgId, async (c) => {
      const r = await c.query("UPDATE machines SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [req.params.machineId]);
      if (r.rowCount) await audit(c, req.org.orgId, "machine.revoked", { userId: req.user.id, target: req.params.machineId });
      return r.rowCount;
    });
    if (!n) return reply.code(404).send({ error: "máquina não encontrada" });
    relay.disconnect(req.params.machineId);
    return { ok: true };
  });

  app.put<{ Params: { orgId: string; machineId: string } }>(`${P}/machines/:machineId/projects`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    if (!canOrg(req.org.role, "manage_machines")) return reply.code(403).send({ error: "sem permissão" });
    const body = z.object({ projectIds: z.array(Uuid).max(500) }).safeParse(req.body);
    if (!body.success || !Uuid.safeParse(req.params.machineId).success) return reply.code(400).send({ error: "dados inválidos" });
    const ok = await db.tx(req.org.orgId, async (c) => {
      // RLS hides other orgs' machines and projects, so foreign ids simply do not match.
      const m = await c.query("SELECT 1 FROM machines WHERE id = $1", [req.params.machineId]);
      if (!m.rowCount) return false;
      const found = await c.query("SELECT count(*)::int AS n FROM projects WHERE id = ANY($1)", [body.data.projectIds]);
      if (found.rows[0].n !== new Set(body.data.projectIds).size) return false;
      await c.query("DELETE FROM machine_projects WHERE machine_id = $1", [req.params.machineId]);
      for (const pid of new Set(body.data.projectIds)) {
        await c.query("INSERT INTO machine_projects(org_id, machine_id, project_id) VALUES ($1,$2,$3)", [req.org.orgId, req.params.machineId, pid]);
      }
      await audit(c, req.org.orgId, "machine.projects_set", { userId: req.user.id, target: req.params.machineId, detail: { projectIds: body.data.projectIds } });
      return true;
    });
    if (!ok) return reply.code(404).send({ error: "máquina ou projeto não encontrado" });
    return { ok: true };
  });

  app.get(`${P}/audit`, async (req, reply) => {
    if (!requireOrg(req, reply)) return;
    if (!canOrg(req.org.role, "view_audit")) return reply.code(403).send({ error: "sem permissão" });
    return db.tx(req.org.orgId, async (c) => (await c.query("SELECT * FROM audit_log ORDER BY id DESC LIMIT 200")).rows);
  });

  // ---- pairing (called by the agent, authorized by the one-time code) ----
  app.post("/api/agents/pair", async (req, reply) => {
    const body = PairRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "invalid request" });
    const r = await db.one<{ machine_id: string; org_id: string }>("SELECT * FROM pair_machine($1, $2, $3)", [
      body.data.code,
      body.data.publicKey,
      body.data.hostname,
    ]);
    if (!r) return reply.code(403).send({ error: "invalid or expired code" });
    await db.tx(r.org_id, (c) => audit(c, r.org_id, "machine.paired", { machineId: r.machine_id, detail: { hostname: body.data.hostname } }));
    return { agentId: r.machine_id, wsUrl: opts.publicUrl.replace(/^http/, "ws") + "/v1/agent", serverKey: relay.serverKey };
  });
}
