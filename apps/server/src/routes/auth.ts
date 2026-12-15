import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  AttemptLimiter,
  DUMMY_HASH_PROMISE,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  hashToken,
  newToken,
  verifyPassword,
} from "../auth.js";
import { requireUser, type AppContext } from "../app.js";
import { OidcProvider, type OidcIdentity } from "../oidc.js";
import { audit } from "../steps-repo.js";

const OIDC_COOKIE = "ap_oidc";

class InviteRefused extends Error {}

const Email = z.string().trim().toLowerCase().email().max(254);

const LoginBody = z.object({ email: Email, password: z.string().min(1).max(200) });

export function registerAuthRoutes({ app, db, opts }: AppContext) {
  const limiter = new AttemptLimiter();
  const secure = opts.publicUrl.startsWith("https://");
  const oidc = opts.oidc ? new OidcProvider(opts.oidc) : null;
  // Read at request time: tests learn the port only after listen().
  const redirectUri = () => new URL("/api/auth/oidc/callback", opts.publicUrl).href;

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

  // New accounts come only from the OIDC provider (see /api/auth/oidc/*).
  app.post("/api/auth/signup", async (_req, reply) =>
    reply.code(403).send({ error: "novas contas só pelo login OIDC" }),
  );

  app.get("/api/auth/config", async () => ({
    oidc: oidc ? { label: oidc.label } : null,
  }));

  const OidcStartQuery = z.object({
    invite: z.string().min(20).max(200).optional(),
    org: z.string().trim().min(1).max(120).optional(),
    login_hint: z.string().max(254).optional(),
  });

  app.get("/api/auth/oidc/start", async (req, reply) => {
    if (!oidc) return reply.code(404).send({ error: "login OIDC não configurado" });
    const q = OidcStartQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: "dados inválidos" });
    let login;
    try {
      login = await oidc.begin(redirectUri(), q.data.login_hint);
    } catch (e) {
      req.log.error(e, "OIDC discovery failed");
      return reply.code(502).send({ error: "provedor OIDC indisponível" });
    }
    await db.one("DELETE FROM oidc_logins WHERE expires_at < now()");
    await db.one(
      `INSERT INTO oidc_logins(state, nonce, code_verifier, invite_token, org_name, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + interval '10 minutes')`,
      [login.state, login.nonce, login.codeVerifier, q.data.invite ?? null, q.data.org ?? null],
    );
    // Binds the callback to this browser, so nobody can log a victim into their own account.
    reply.setCookie(OIDC_COOKIE, login.state, { httpOnly: true, sameSite: "lax", secure, path: "/api/auth/oidc", maxAge: 600 });
    return reply.redirect(login.url, 302);
  });

  app.get("/api/auth/oidc/callback", async (req, reply) => {
    const fail = (msg: string) => {
      reply.clearCookie(OIDC_COOKIE, { path: "/api/auth/oidc" });
      return reply.redirect(`/?login_error=${encodeURIComponent(msg)}`, 302);
    };
    if (!oidc) return reply.code(404).send({ error: "login OIDC não configurado" });
    const query = req.query as Record<string, unknown>;
    const state = typeof query.state === "string" ? query.state : "";
    const cookie = req.cookies[OIDC_COOKIE];
    if (!state || !cookie || cookie !== state) return fail("login expirado; tente de novo");
    const pending = await db.one<{ nonce: string; code_verifier: string; invite_token: string | null; org_name: string | null }>(
      "DELETE FROM oidc_logins WHERE state = $1 AND expires_at > now() RETURNING nonce, code_verifier, invite_token, org_name",
      [state],
    );
    if (!pending) return fail("login expirado; tente de novo");
    if (typeof query.error === "string") return fail("o provedor recusou o login");

    let id: OidcIdentity;
    try {
      id = await oidc.finish(new URL(req.url, opts.publicUrl), { state, nonce: pending.nonce, codeVerifier: pending.code_verifier });
    } catch (e) {
      req.log.warn(e, "OIDC callback failed");
      return fail("não foi possível validar o login");
    }

    const r: { userId: string } | { error: string } = await signInOidc(id, pending.invite_token, pending.org_name);
    if ("error" in r) return fail(r.error);
    reply.clearCookie(OIDC_COOKIE, { path: "/api/auth/oidc" });
    await startSession(req, reply, r.userId);
    return reply.redirect("/", 302);
  });

  /** Finds, links or (by policy) creates the account for a verified OIDC identity. */
  async function signInOidc(id: OidcIdentity, inviteToken: string | null, orgName: string | null) {
    const linked = await db.one<{ id: string; disabled: boolean }>(
      "SELECT id, disabled_at IS NOT NULL AS disabled FROM users WHERE oidc_issuer = $1 AND oidc_subject = $2",
      [id.issuer, id.subject],
    );
    if (linked) {
      if (linked.disabled) return { error: "conta desativada" };
      if (inviteToken) await db.one("SELECT accept_invite($1, $2)", [hashToken(inviteToken), linked.id]);
      return { userId: linked.id };
    }

    if (!id.email) return { error: "o provedor não informou o e-mail" };
    if (!id.emailVerified) return { error: "o provedor não confirmou o e-mail" };

    // An account from before OIDC (or one whose provider changed) with the same verified e-mail.
    const byEmail = await db.one<{ id: string; disabled: boolean; oidc_issuer: string | null }>(
      "SELECT id, disabled_at IS NOT NULL AS disabled, oidc_issuer FROM users WHERE email = $1",
      [id.email],
    );
    if (byEmail) {
      if (byEmail.disabled) return { error: "conta desativada" };
      if (byEmail.oidc_issuer) return { error: "este e-mail já está ligado a outra identidade" };
      await db.one("UPDATE users SET oidc_issuer = $1, oidc_subject = $2 WHERE id = $3", [id.issuer, id.subject, byEmail.id]);
      if (inviteToken) await db.one("SELECT accept_invite($1, $2)", [hashToken(inviteToken), byEmail.id]);
      return { userId: byEmail.id };
    }

    // A new account.
    if (!oidc!.domainAllowed(id.email)) return { error: "domínio de e-mail não permitido" };
    if (!inviteToken) {
      const policy = opts.signup ?? "first-user";
      const count = Number((await db.one<{ n: string }>("SELECT count(*) AS n FROM users"))?.n ?? 0);
      if (policy === "closed" || (policy === "first-user" && count > 0)) return { error: "acesso só por convite" };
    }
    const email = id.email;
    const name = id.name || email.split("@")[0]!;
    return db.tx(null, async (c) => {
      const user = (
        await c.query<{ id: string }>(
          "INSERT INTO users(email, name, oidc_issuer, oidc_subject) VALUES ($1, $2, $3, $4) RETURNING id",
          [email, name, id.issuer, id.subject],
        )
      ).rows[0]!;
      let orgId: string | null;
      if (inviteToken) {
        orgId = (await c.query("SELECT accept_invite($1, $2) AS org", [hashToken(inviteToken), user.id])).rows[0]?.org ?? null;
        if (!orgId) throw new InviteRefused(); // rolls the new user back
      } else {
        orgId = (await c.query("SELECT create_org($1, $2) AS org", [orgName ?? `${name} (pessoal)`, user.id])).rows[0].org;
      }
      await c.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
      await audit(c, orgId!, "user.joined", { userId: user.id, target: email, detail: { via: "oidc", invited: !!inviteToken } });
      return { userId: user.id };
    }).catch((e) => {
      if (e instanceof InviteRefused) return { error: "convite inválido, expirado ou de outro e-mail" };
      if (e?.code === "23505") return { error: "este e-mail já está cadastrado" };
      throw e;
    });
  }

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
