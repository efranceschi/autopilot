import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  AttemptLimiter,
  DUMMY_HASH_PROMISE,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  hashPassword,
  hashToken,
  newToken,
  verifyPassword,
} from "../auth.js";
import { requireUser, type AppContext } from "../app.js";

const Email = z.string().trim().toLowerCase().email().max(254);
const Password = z.string().min(12, "a senha precisa ter pelo menos 12 caracteres").max(200);

const SignupBody = z.object({
  email: Email,
  password: Password,
  name: z.string().trim().min(1).max(120),
  orgName: z.string().trim().min(1).max(120).optional(),
  inviteToken: z.string().min(20).max(200).optional(),
});
const LoginBody = z.object({ email: Email, password: z.string().min(1).max(200) });

export function registerAuthRoutes({ app, db, opts }: AppContext) {
  const limiter = new AttemptLimiter();
  const secure = opts.publicUrl.startsWith("https://");

  async function startSession(req: FastifyRequest, reply: FastifyReply, userId: string) {
    const token = newToken();
    await db.one(
      "INSERT INTO sessions(user_id, token_hash, expires_at, ip, user_agent) VALUES ($1, $2, now() + $3::interval, $4, $5)",
      [userId, hashToken(token), `${SESSION_TTL_MS / 1000} seconds`, req.ip, (req.headers["user-agent"] ?? "").slice(0, 300)],
    );
    reply.setCookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      secure,
      path: "/",
      maxAge: SESSION_TTL_MS / 1000,
    });
  }

  app.post("/api/auth/signup", async (req, reply) => {
    const body = SignupBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "dados inválidos" });
    const { email, password, name, orgName, inviteToken } = body.data;

    if (!inviteToken) {
      const policy = opts.signup ?? "first-user";
      const count = Number((await db.one<{ n: string }>("SELECT count(*) AS n FROM users"))?.n ?? 0);
      if (policy === "closed" || (policy === "first-user" && count > 0)) {
        return reply.code(403).send({ error: "cadastro só por convite" });
      }
    }

    const exists = await db.one("SELECT 1 FROM users WHERE email = $1", [email]);
    if (exists) return reply.code(409).send({ error: "e-mail já cadastrado" });
    const user = await db.one<{ id: string }>(
      "INSERT INTO users(email, name, password_hash) VALUES ($1, $2, $3) RETURNING id",
      [email, name, await hashPassword(password)],
    );
    let orgId: string | null = null;
    if (inviteToken) {
      orgId = (await db.one<{ org: string | null }>("SELECT accept_invite($1, $2) AS org", [hashToken(inviteToken), user!.id]))?.org ?? null;
      if (!orgId) {
        await db.one("DELETE FROM users WHERE id = $1", [user!.id]);
        return reply.code(403).send({ error: "convite inválido, expirado ou de outro e-mail" });
      }
    } else {
      orgId = (await db.one<{ org: string }>("SELECT create_org($1, $2) AS org", [orgName ?? `${name} (pessoal)`, user!.id]))!.org;
    }
    await startSession(req, reply, user!.id);
    return reply.code(201).send({ userId: user!.id, orgId });
  });

  app.post("/api/auth/login", async (req, reply) => {
    const body = LoginBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const key = `${body.data.email}|${req.ip}`;
    if (!limiter.allowed(key)) return reply.code(429).send({ error: "muitas tentativas; tente de novo em alguns minutos" });
    const u = await db.one<{ id: string; password_hash: string }>(
      "SELECT id, password_hash FROM users WHERE email = $1 AND disabled_at IS NULL",
      [body.data.email],
    );
    const ok = await verifyPassword(body.data.password, u?.password_hash ?? (await DUMMY_HASH_PROMISE));
    if (!u || !ok) {
      limiter.fail(key);
      return reply.code(401).send({ error: "e-mail ou senha incorretos" });
    }
    limiter.reset(key);
    await startSession(req, reply, u.id);
    return { userId: u.id };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) await db.one("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/api/me", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const orgs = (await db.pool.query("SELECT org_id AS id, name, role FROM user_orgs($1)", [req.user.id])).rows;
    return { user: req.user, orgs };
  });

  app.post("/api/invites/accept", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const token = z.object({ token: z.string().min(20).max(200) }).safeParse(req.body);
    if (!token.success) return reply.code(400).send({ error: "dados inválidos" });
    const org = (await db.one<{ org: string | null }>("SELECT accept_invite($1, $2) AS org", [hashToken(token.data.token), req.user.id]))?.org;
    if (!org) return reply.code(403).send({ error: "convite inválido, expirado ou de outro e-mail" });
    return { orgId: org };
  });
}
