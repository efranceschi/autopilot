/**
 * Sign-in with a fingerprint, face or the device's PIN (passkeys, WebAuthn). A signed-in person
 * registers the passkey of a device; afterwards that device signs in with it, in any sign-in mode
 * but "none". The passkey stands for the account it was made in: a disabled account cannot use it.
 */
import { randomBytes } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { authModeOf, requireUser, type AppContext } from "../app.js";
import { audit } from "../steps-repo.js";
import { startSessionFor } from "./auth.js";

const CHALLENGE_COOKIE = "ap_webauthn";
const CHALLENGE_MS = 5 * 60_000;
const MAX_PER_USER = 20;

/** "iPhone", "Android", "Mac"...: the name a new passkey gets, from the browser that made it. */
export function deviceName(ua: string) {
  const s = ua || "";
  if (/iPhone/i.test(s)) return "iPhone";
  if (/iPad/i.test(s)) return "iPad";
  if (/Android/i.test(s)) return "Android";
  if (/CrOS/i.test(s)) return "Chromebook";
  if (/Macintosh|Mac OS X/i.test(s)) return "Mac";
  if (/Windows/i.test(s)) return "Windows";
  if (/Linux/i.test(s)) return "Linux";
  return "Passkey";
}

export function registerPasskeyRoutes({ app, db, opts }: AppContext) {
  const mode = authModeOf(opts);
  // Read at request time: tests learn the port only after listen().
  const site = () => {
    const u = new URL(opts.publicUrl);
    return { rpID: u.hostname, origin: u.origin, secure: u.protocol === "https:" };
  };

  /** Challenges waiting for the browser's answer, by the id in this browser's cookie. */
  const challenges = new Map<string, { challenge: string; userId: string | null; until: number }>();
  const remember = (reply: FastifyReply, challenge: string, userId: string | null) => {
    const now = Date.now();
    for (const [k, v] of challenges) if (v.until < now) challenges.delete(k);
    const id = randomBytes(18).toString("base64url");
    challenges.set(id, { challenge, userId, until: now + CHALLENGE_MS });
    reply.setCookie(CHALLENGE_COOKIE, id, { httpOnly: true, sameSite: "strict", secure: site().secure, path: "/api", maxAge: CHALLENGE_MS / 1000 });
  };
  /** The challenge this browser was given (once: it is forgotten as it is read). */
  const take = (req: FastifyRequest, reply: FastifyReply) => {
    const id = req.cookies[CHALLENGE_COOKIE] ?? "";
    const c = challenges.get(id);
    challenges.delete(id);
    reply.clearCookie(CHALLENGE_COOKIE, { path: "/api" });
    return c && c.until > Date.now() ? c : null;
  };
  const off = (reply: FastifyReply) => reply.code(404).send({ error: "este servidor não usa login" });

  // ---- the person's passkeys ----
  app.get("/api/me/passkeys", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const rows = (
      await db.pool.query(
        `SELECT id, name, created_at AS "createdAt", last_used_at AS "lastUsedAt" FROM passkeys WHERE user_id = $1 ORDER BY created_at`,
        [req.user.id],
      )
    ).rows;
    return { passkeys: rows };
  });

  app.post("/api/me/passkeys/options", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (mode === "none") return off(reply);
    const mine = (await db.pool.query<{ id: string; transports: string[] }>("SELECT id, transports FROM passkeys WHERE user_id = $1", [req.user.id])).rows;
    if (mine.length >= MAX_PER_USER) return reply.code(409).send({ error: `no máximo ${MAX_PER_USER} digitais por pessoa; remova uma antes` });
    const options = await generateRegistrationOptions({
      rpName: "Auto Pilot",
      rpID: site().rpID,
      userName: req.user.email || req.user.name,
      userDisplayName: req.user.name,
      userID: new TextEncoder().encode(req.user.id),
      attestationType: "none",
      // The same device twice is refused by the browser itself.
      excludeCredentials: mine.map((p) => ({ id: p.id, transports: p.transports })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    remember(reply, options.challenge, req.user.id);
    return options;
  });

  app.post("/api/me/passkeys", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (mode === "none") return off(reply);
    const body = z.object({ response: z.record(z.string(), z.unknown()) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const c = take(req, reply);
    if (!c || c.userId !== req.user.id) return reply.code(400).send({ error: "o cadastro expirou; tente de novo" });
    const { rpID, origin } = site();
    let info;
    try {
      const r = await verifyRegistrationResponse({
        response: body.data.response as unknown as RegistrationResponseJSON,
        expectedChallenge: c.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
      });
      if (!r.verified) throw new Error("not verified");
      info = r.registrationInfo;
    } catch (e) {
      req.log.warn(e, "passkey registration refused");
      return reply.code(400).send({ error: "não foi possível cadastrar a digital" });
    }
    const name = deviceName(req.headers["user-agent"] ?? "");
    const saved = await db.one<{ id: string }>(
      `INSERT INTO passkeys(id, user_id, public_key, counter, transports, name) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [info.credential.id, req.user.id, Buffer.from(info.credential.publicKey), info.credential.counter, info.credential.transports ?? [], name],
    );
    if (!saved) return reply.code(409).send({ error: "esta digital já está cadastrada" });
    await db.tx(null, (c) => audit(c, null, "passkey.added", { userId: req.user!.id, target: req.user!.email, detail: { name } }));
    return { id: saved.id, name };
  });

  app.delete("/api/me/passkeys/:id", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const { id } = req.params as { id: string };
    const r = await db.pool.query("DELETE FROM passkeys WHERE id = $1 AND user_id = $2", [id, req.user.id]);
    if (!r.rowCount) return reply.code(404).send({ error: "digital não encontrada" });
    await db.tx(null, (c) => audit(c, null, "passkey.removed", { userId: req.user!.id, target: req.user!.email }));
    return { ok: true };
  });

  // ---- signing in with a passkey ----
  app.post("/api/auth/passkey/options", async (_req, reply) => {
    if (mode === "none") return off(reply);
    // No account named: the device offers the passkeys it holds for this site.
    const options = await generateAuthenticationOptions({ rpID: site().rpID, userVerification: "required" });
    remember(reply, options.challenge, null);
    return options;
  });

  app.post("/api/auth/passkey", async (req, reply) => {
    if (mode === "none") return off(reply);
    const body = z.object({ response: z.object({ id: z.string().min(1).max(1024) }).passthrough() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const c = take(req, reply);
    if (!c) return reply.code(400).send({ error: "o login expirou; tente de novo" });
    const refused = () => reply.code(401).send({ error: "digital não reconhecida; entre de outro jeito e cadastre a digital de novo" });
    const pk = await db.one<{ id: string; user_id: string; public_key: Buffer; counter: string; transports: string[] }>(
      `SELECT p.id, p.user_id, p.public_key, p.counter, p.transports FROM passkeys p JOIN users u ON u.id = p.user_id
        WHERE p.id = $1 AND u.disabled_at IS NULL`,
      [body.data.response.id],
    );
    if (!pk) return refused();
    const { rpID, origin } = site();
    let newCounter: number;
    try {
      const r = await verifyAuthenticationResponse({
        response: body.data.response as unknown as AuthenticationResponseJSON,
        expectedChallenge: c.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: { id: pk.id, publicKey: new Uint8Array(pk.public_key), counter: Number(pk.counter), transports: pk.transports as never },
      });
      if (!r.verified) throw new Error("not verified");
      newCounter = r.authenticationInfo.newCounter;
    } catch (e) {
      req.log.warn(e, "passkey sign-in refused");
      return refused();
    }
    await db.pool.query("UPDATE passkeys SET counter = $2, last_used_at = now() WHERE id = $1", [pk.id, newCounter]);
    await startSessionFor(db, site().secure, req, reply, pk.user_id);
    return { ok: true };
  });
}
