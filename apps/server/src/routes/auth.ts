import type { FastifyReply, FastifyRequest } from "fastify";
import { STRATEGIES } from "../tuning.js";
import { KINDS } from "../model-provider.js";
import { z } from "zod";
import { LoginThrottle, PASSWORD_MAX, PASSWORD_MIN, SESSION_COOKIE, SESSION_TTL_MS, hashPassword, hashToken, newToken, verifyPassword } from "../auth.js";
import { authModeOf, requireUser, type AppContext } from "../app.js";
import { OidcProvider, type OidcIdentity } from "../oidc.js";
import { audit } from "../steps-repo.js";
import type { Db } from "../db/db.js";

const OIDC_COOKIE = "ap_oidc";

class InviteRefused extends Error {}

/** Signs the person in on this browser: a new session and its cookie. */
export async function startSessionFor(db: Db, secure: boolean, req: FastifyRequest, reply: FastifyReply, userId: string) {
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


export function registerAuthRoutes({ app, db, opts }: AppContext) {
  const secure = opts.publicUrl.startsWith("https://");
  const mode = authModeOf(opts);
  const oidc = mode === "oidc" && opts.oidc ? new OidcProvider(opts.oidc) : null;
  /** Who may enter with e-mail and password: everyone in "password" mode, only guests with OIDC. */
  const passwordsFor = mode === "password" ? "true" : "u.guest";
  // Read at request time: tests learn the port only after listen().
  const redirectUri = () => new URL("/api/auth/oidc/callback", opts.publicUrl).href;

  const startSession = (req: FastifyRequest, reply: FastifyReply, userId: string) => startSessionFor(db, secure, req, reply, userId);

  // No open sign-up: OIDC (by policy), the first account, invites and administrators make accounts.
  for (const path of ["/api/auth/signup", "/api/auth/login"]) {
    app.post(path, async (_req, reply) => reply.code(403).send({ error: mode === "oidc" ? "entre pelo login OIDC" : "entre com e-mail e senha" }));
  }

  const noAccounts = async () => !(await db.one("SELECT 1 FROM users LIMIT 1"));

  app.get("/api/auth/config", async () => ({
    mode,
    oidc: oidc ? { label: oidc.label } : null,
    // With passwords, an empty server asks for its first (administrator) account.
    setup: mode === "password" && (await noAccounts()),
    // Sign-in with a fingerprint or face (passkeys), for those who registered one.
    passkeys: mode !== "none",
  }));

  // ---- guests: e-mail and a password they chose through their link ----
  const throttle = new LoginThrottle();
  const Password = z.string().min(PASSWORD_MIN).max(PASSWORD_MAX);
  const BAD_PASSWORD = `a senha precisa ter de ${PASSWORD_MIN} a ${PASSWORD_MAX} caracteres`;

  app.post("/api/auth/guest/login", async (req, reply) => {
    if (mode === "none") return reply.code(404).send({ error: "este servidor não usa login" });
    const body = z.object({ email: z.string().trim().max(254), password: z.string().max(PASSWORD_MAX) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const key = body.data.email.toLowerCase();
    if (throttle.blocked(key)) return reply.code(429).send({ error: "muitas tentativas; espere 15 minutos" });
    const u = await db.one<{ id: string; password_hash: string | null }>(
      `SELECT id, password_hash FROM users u WHERE email = $1 AND ${passwordsFor} AND disabled_at IS NULL`,
      [body.data.email],
    );
    // Same work whether or not the account exists.
    if (!(await verifyPassword(body.data.password, u?.password_hash)) || !u) {
      throttle.fail(key);
      return reply.code(401).send({ error: "e-mail ou senha incorretos" });
    }
    throttle.clear(key);
    await startSession(req, reply, u.id);
    return { ok: true };
  });

  /** The open link of a guest (invitation or new password): who it is for. */
  async function openLink(token: string) {
    return db.one<{ id: string; user_id: string; name: string; email: string; first: boolean }>(
      `SELECT l.id, l.user_id, u.name, u.email, u.password_hash IS NULL AS first
         FROM password_links l JOIN users u ON u.id = l.user_id
        WHERE l.token_hash = $1 AND l.used_at IS NULL AND l.expires_at > now() AND ${passwordsFor} AND u.disabled_at IS NULL`,
      [hashToken(token)],
    );
  }
  const LinkToken = z.string().min(20).max(200);

  app.get("/api/auth/password-link", async (req, reply) => {
    const q = z.object({ token: LinkToken }).safeParse(req.query);
    const link = q.success ? await openLink(q.data.token) : undefined;
    if (!link) return reply.code(404).send({ error: "link inválido ou expirado; peça um novo ao administrador" });
    return { name: link.name, email: link.email, first: link.first };
  });

  /** Sets the guest's password, ends their other sessions and signs them in. */
  app.post("/api/auth/password-link", async (req, reply) => {
    const body = z.object({ token: LinkToken, password: z.string().max(PASSWORD_MAX) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    if (!Password.safeParse(body.data.password).success) return reply.code(400).send({ error: BAD_PASSWORD });
    const link = await openLink(body.data.token);
    if (!link) return reply.code(404).send({ error: "link inválido ou expirado; peça um novo ao administrador" });
    const hash = await hashPassword(body.data.password);
    const used = await db.tx(null, async (c) => {
      const r = await c.query("UPDATE password_links SET used_at = now() WHERE id = $1 AND used_at IS NULL", [link.id]);
      if (!r.rowCount) return false;
      await c.query("UPDATE users SET password_hash = $2 WHERE id = $1", [link.user_id, hash]);
      await c.query("DELETE FROM sessions WHERE user_id = $1", [link.user_id]);
      await audit(c, null, link.first ? "guest.joined" : "guest.password_set", { userId: link.user_id, target: link.email });
      return true;
    });
    if (!used) return reply.code(404).send({ error: "link inválido ou expirado; peça um novo ao administrador" });
    throttle.clear(link.email.toLowerCase());
    await startSession(req, reply, link.user_id);
    return { ok: true };
  });

  /** A guest changes their own password, knowing the current one. */
  app.put("/api/me/password", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (mode === "none") return reply.code(409).send({ error: "este servidor não usa login" });
    if (mode === "oidc" && !req.user.guest) return reply.code(409).send({ error: "a sua senha é a do login único (SSO)" });
    const body = z.object({ current: z.string().max(PASSWORD_MAX), password: z.string().max(PASSWORD_MAX) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    if (!Password.safeParse(body.data.password).success) return reply.code(400).send({ error: BAD_PASSWORD });
    const u = await db.one<{ password_hash: string | null }>("SELECT password_hash FROM users WHERE id = $1", [req.user.id]);
    if (!(await verifyPassword(body.data.current, u?.password_hash))) return reply.code(403).send({ error: "a senha atual não confere" });
    const hash = await hashPassword(body.data.password);
    const keep = hashToken(req.cookies[SESSION_COOKIE] ?? "");
    await db.tx(null, async (c) => {
      await c.query("UPDATE users SET password_hash = $2 WHERE id = $1", [req.user!.id, hash]);
      // Other browsers signed in with the old password leave.
      await c.query("DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2", [req.user!.id, keep]);
      await audit(c, null, "guest.password_changed", { userId: req.user!.id, target: req.user!.email });
    });
    return { ok: true };
  });

  // ---- "password" mode: the first account, and accounts made from a project invite ----
  const Name = z.string().trim().min(1).max(120);
  const Email = z.string().trim().toLowerCase().email().max(254);

  /** Creates a password account (joining the invite's project, if any); the very first account administers the server. */
  async function createPasswordAccount(email: string, name: string, password: string, inviteToken: string | null) {
    const hash = await hashPassword(password);
    return db
      .tx(null, async (c) => {
        await c.query("SELECT pg_advisory_xact_lock(4243)");
        const first = !(await c.query("SELECT 1 FROM users LIMIT 1")).rowCount;
        if (!first && !inviteToken) return { error: "a conta de administrador já foi criada; entre com e-mail e senha" };
        const user = (
          await c.query<{ id: string; is_admin: boolean }>(
            "INSERT INTO users(email, name, password_hash, is_admin) VALUES ($1, $2, $3, $4) RETURNING id, is_admin",
            [email, name, hash, first],
          )
        ).rows[0]!;
        let projectId: string | null = null;
        if (inviteToken) {
          projectId = (await c.query("SELECT accept_invite($1, $2) AS project", [hashToken(inviteToken), user.id])).rows[0]?.project ?? null;
          if (!projectId) throw new InviteRefused(); // rolls the new user back
        }
        await audit(c, projectId, "user.joined", { userId: user.id, target: email, detail: { via: "password", invited: !!inviteToken, admin: user.is_admin } });
        return { userId: user.id };
      })
      .catch((e) => {
        if (e instanceof InviteRefused) return { error: "convite inválido, expirado ou de outro e-mail" };
        if (e?.code === "23505") return { error: "este e-mail já está cadastrado; entre com e-mail e senha" };
        throw e;
      });
  }

  app.post("/api/auth/setup", async (req, reply) => {
    if (mode !== "password") return reply.code(404).send({ error: "este servidor não usa contas com senha" });
    const body = z.object({ name: Name, email: Email, password: z.string().max(PASSWORD_MAX) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "informe nome e um e-mail válido" });
    if (!Password.safeParse(body.data.password).success) return reply.code(400).send({ error: BAD_PASSWORD });
    const r = await createPasswordAccount(body.data.email, body.data.name, body.data.password, null);
    if ("error" in r) return reply.code(409).send({ error: r.error });
    await startSession(req, reply, r.userId);
    return { ok: true };
  });

  /** A project invite, for the sign-in page: the invited e-mail and whether it already has an account. */
  app.get("/api/auth/invite", async (req, reply) => {
    if (mode !== "password") return reply.code(404).send({ error: "este servidor não usa contas com senha" });
    const q = z.object({ token: LinkToken }).safeParse(req.query);
    const inv = q.success
      ? await db.one<{ email: string; has_account: boolean }>("SELECT email, has_account FROM invite_email($1)", [hashToken(q.data.token)])
      : undefined;
    if (!inv) return reply.code(404).send({ error: "convite inválido ou expirado; peça um novo a quem convidou" });
    return { email: inv.email, hasAccount: inv.has_account };
  });

  /** Someone invited to a project creates their account (the invited e-mail, a name and a password) and joins it. */
  app.post("/api/auth/invite", async (req, reply) => {
    if (mode !== "password") return reply.code(404).send({ error: "este servidor não usa contas com senha" });
    const body = z.object({ token: LinkToken, name: Name, password: z.string().max(PASSWORD_MAX) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    if (!Password.safeParse(body.data.password).success) return reply.code(400).send({ error: BAD_PASSWORD });
    const inv = await db.one<{ email: string }>("SELECT email FROM invite_email($1)", [hashToken(body.data.token)]);
    if (!inv) return reply.code(404).send({ error: "convite inválido ou expirado; peça um novo a quem convidou" });
    const r = await createPasswordAccount(inv.email, body.data.name, body.data.password, body.data.token);
    if ("error" in r) return reply.code(409).send({ error: r.error });
    await startSession(req, reply, r.userId);
    return { ok: true };
  });

  const OidcStartQuery = z.object({
    invite: z.string().min(20).max(200).optional(),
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
      `INSERT INTO oidc_logins(state, nonce, code_verifier, invite_token, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '10 minutes')`,
      [login.state, login.nonce, login.codeVerifier, q.data.invite ?? null],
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
    const pending = await db.one<{ nonce: string; code_verifier: string; invite_token: string | null }>(
      "DELETE FROM oidc_logins WHERE state = $1 AND expires_at > now() RETURNING nonce, code_verifier, invite_token",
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

    const r: { userId: string } | { error: string } = await signInOidc(id, pending.invite_token);
    if ("error" in r) return fail(r.error);
    reply.clearCookie(OIDC_COOKIE, { path: "/api/auth/oidc" });
    await startSession(req, reply, r.userId);
    return reply.redirect("/", 302);
  });

  /** Finds, links or (by policy) creates the account for a verified OIDC identity. */
  async function signInOidc(id: OidcIdentity, inviteToken: string | null) {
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

    // An account from before OIDC with the same verified e-mail: from now on it enters only through OIDC.
    const byEmail = await db.one<{ id: string; disabled: boolean; oidc_issuer: string | null; guest: boolean }>(
      "SELECT id, disabled_at IS NOT NULL AS disabled, oidc_issuer, guest FROM users WHERE email = $1",
      [id.email],
    );
    if (byEmail) {
      if (byEmail.disabled) return { error: "conta desativada" };
      if (byEmail.guest) return { error: "esta conta é de convidado: entre com e-mail e senha" };
      if (byEmail.oidc_issuer) return { error: "este e-mail já está ligado a outra identidade" };
      // A password from "password" mode stops working: OIDC accounts never have one.
      await db.one("UPDATE users SET oidc_issuer = $1, oidc_subject = $2, password_hash = NULL WHERE id = $3", [id.issuer, id.subject, byEmail.id]);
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
      // The very first account administers the server.
      await c.query("SELECT pg_advisory_xact_lock(4243)");
      const user = (
        await c.query<{ id: string; is_admin: boolean }>(
          `INSERT INTO users(email, name, oidc_issuer, oidc_subject, is_admin)
           VALUES ($1, $2, $3, $4, NOT EXISTS (SELECT 1 FROM users)) RETURNING id, is_admin`,
          [email, name, id.issuer, id.subject],
        )
      ).rows[0]!;
      let projectId: string | null = null;
      if (inviteToken) {
        projectId = (await c.query("SELECT accept_invite($1, $2) AS project", [hashToken(inviteToken), user.id])).rows[0]?.project ?? null;
        if (!projectId) throw new InviteRefused(); // rolls the new user back
      }
      await audit(c, projectId, "user.joined", {
        userId: user.id,
        target: email,
        detail: { via: "oidc", invited: !!inviteToken, admin: user.is_admin },
      });
      return { userId: user.id };
    }).catch((e) => {
      if (e instanceof InviteRefused) return { error: "convite inválido, expirado ou de outro e-mail" };
      if (e?.code === "23505") return { error: "este e-mail já está cadastrado" };
      throw e;
    });
  }

  app.post("/api/auth/logout", async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) await db.one("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/api/me", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    // The cut-offs in force name the quality levels on the new-project form.
    // tips: the first-time tips this person has already seen; provider: whether their model provider is saved
    // (the pre-flight checklist on an empty Painel).
    // models: the real model behind each level for this person's provider, so the pages name what runs.
    const me = await db.one<{ tips: Record<string, string>; provider: boolean; passkeys: number; models: Record<string, string> | null }>(
      `SELECT tips, EXISTS (SELECT 1 FROM model_provider WHERE user_id = $1) AS provider,
              (SELECT json_build_object('strong', model_strong, 'medium', model_medium, 'fast', model_fast)
                 FROM model_provider WHERE user_id = $1 LIMIT 1) AS models,
              (SELECT count(*)::int FROM passkeys WHERE user_id = $1) AS passkeys FROM users WHERE id = $1`,
      [req.user.id],
    );
    return { user: req.user, auth: mode, strategies: STRATEGIES, tips: me?.tips ?? {}, provider: me?.provider ?? false, passkeys: me?.passkeys ?? 0, models: me?.models ?? KINDS.subscription.models };
  });

  /** Marks first-time tips as seen ({ seen: [...] }) or shows them all again ({ reset: true }). */
  app.post("/api/me/tips", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const body = z.object({ seen: z.array(z.string().regex(/^[a-z0-9_.-]{1,40}$/)).max(20).optional(), reset: z.boolean().optional() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const now = new Date().toISOString();
    const add = Object.fromEntries((body.data.seen ?? []).map((k) => [k, now]));
    const row = await db.one<{ tips: Record<string, string> }>(
      body.data.reset
        ? "UPDATE users SET tips = '{}'::jsonb WHERE id = $1 RETURNING tips"
        : "UPDATE users SET tips = $2::jsonb || tips WHERE id = $1 RETURNING tips",
      body.data.reset ? [req.user.id] : [req.user.id, JSON.stringify(add)],
    );
    return { tips: row?.tips ?? {} };
  });

  app.post("/api/invites/accept", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const token = z.object({ token: z.string().min(20).max(200) }).safeParse(req.body);
    if (!token.success) return reply.code(400).send({ error: "dados inválidos" });
    const project = (await db.one<{ project: string | null }>("SELECT accept_invite($1, $2) AS project", [hashToken(token.data.token), req.user.id]))
      ?.project;
    if (!project) return reply.code(403).send({ error: "convite inválido, expirado ou de outro e-mail" });
    return { projectId: project };
  });
}
