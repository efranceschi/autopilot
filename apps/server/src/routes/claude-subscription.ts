import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireUser, type AppContext } from "../app.js";
import { BAD_OAUTH_TOKEN, KINDS, OAUTH_TOKEN, ProviderInput, ProviderInputError, type TestStep } from "../model-provider.js";
import { audit } from "../steps-repo.js";

export const BAD_TOKEN = BAD_OAUTH_TOKEN;
export const Token = z.object({ token: z.string().trim().max(500).regex(OAUTH_TOKEN) });

/**
 * Each person's own model provider (their Claude subscription, a Claude API
 * key or a gateway): what their steps run with. The person sets it here;
 * server administrators may also set, test or remove it for them
 * (routes/admin.ts). Nobody ever reads the token back.
 */
export function registerClaudeSubscriptionRoutes({ app, db, credentials }: AppContext) {
  const C = "/api/me/claude-credential";

  app.get(C, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    return credentials.status(req.user.id);
  });

  app.get("/api/model-provider-kinds", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    return Object.entries(KINDS).map(([kind, k]) => ({ kind, ...k }));
  });

  app.put(C, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const saved = await saveProvider(credentials, req.user.id, req.body, req.user.id, reply);
    if (!saved) return;
    await db.tx(null, (c) => audit(c, null, "anthropic_credential.set", { userId: req.user.id, target: req.user.id, detail: { kind: saved.kind } }));
    return credentials.status(req.user.id);
  });

  // A gateway's price against the list price, for the cost estimates (Databricks, LiteLLM...).
  app.put(`${C}/price-adjust`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const body = z.object({ pct: z.number().int().min(-100).max(1000) }).strict().safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "use um número inteiro entre -100 e 1000" });
    await credentials.setPriceAdjust(req.user.id, body.data.pct);
    await db.tx(null, (c) => audit(c, null, "anthropic_credential.price_adjust", { userId: req.user.id, target: req.user.id, detail: { pct: body.data.pct } }));
    return credentials.status(req.user.id);
  });

  app.put(`${C}/token`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const body = Token.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: BAD_TOKEN });
    await credentials.saveToken(req.user.id, body.data.token);
    await db.tx(null, (c) => audit(c, null, "anthropic_credential.set", { userId: req.user.id, target: req.user.id, detail: { kind: "oauth_token" } }));
    return credentials.status(req.user.id);
  });

  app.delete(C, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    await credentials.clear(req.user.id);
    await db.tx(null, (c) => audit(c, null, "anthropic_credential.removed", { userId: req.user.id, target: req.user.id }));
    return credentials.status(req.user.id);
  });

  // Databricks sign-in with OAuth: start gives the Databricks page to open; finish takes the address the browser landed on.
  const SignInStart = z.object({ baseUrl: z.string().trim().max(500), models: ProviderInput.shape.models }).strict();
  app.post(`${C}/oauth/start`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const body = SignInStart.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? "dados inválidos" });
    try {
      return await credentials.startSignIn(req.user.id, body.data);
    } catch (e) {
      if (!(e instanceof ProviderInputError)) throw e;
      return reply.code(400).send({ error: e.message });
    }
  });

  app.post(`${C}/oauth/finish`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const body = z.object({ address: z.string().trim().min(1).max(8000) }).strict().safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "Cole o endereço que apareceu no navegador." });
    try {
      await credentials.finishSignIn(req.user.id, body.data.address);
    } catch (e) {
      if (!(e instanceof ProviderInputError)) throw e;
      return reply.code(400).send({ error: e.message });
    }
    await db.tx(null, (c) => audit(c, null, "anthropic_credential.set", { userId: req.user.id, target: req.user.id, detail: { kind: "databricks", auth: "oauth" } }));
    return credentials.status(req.user.id);
  });

  // Sair: leaves the Databricks sign-in, so a new one starts from nothing.
  app.post(`${C}/oauth/sign-out`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    if (!(await credentials.signOut(req.user.id))) return reply.code(409).send({ error: "O provedor não está conectado com login do Databricks." });
    await db.tx(null, (c) => audit(c, null, "anthropic_credential.signed_out", { userId: req.user.id, target: req.user.id }));
    return credentials.status(req.user.id);
  });

  // How the sign-in is going, for the page waiting on this machine to catch it.
  app.get(`${C}/oauth/status`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    return credentials.signInStatus(req.user.id);
  });

  app.get(`${C}/models`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    return credentials.listModels(req.user.id);
  });

  app.post(`${C}/test`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    return testProvider(credentials, req.user.id, req, reply);
  });

  // The provider refused (a budget ran out) and the person's steps paused: they go on now.
  app.post(`${C}/resume`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    await credentials.resume(req.user.id);
    await db.tx(null, (c) => audit(c, null, "anthropic_credential.resumed", { userId: req.user.id, target: req.user.id }));
    return credentials.status(req.user.id);
  });
}

/**
 * Testar. A page asking for application/x-ndjson gets each check as a line
 * while it runs ({step}), then the result ({result}); others get the result.
 */
export async function testProvider(credentials: AppContext["credentials"], userId: string, req: FastifyRequest, reply: FastifyReply) {
  if (!String(req.headers.accept ?? "").includes("application/x-ndjson")) return credentials.test(userId);
  reply.hijack();
  const out = reply.raw;
  out.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
  const line = (v: unknown) => out.write(`${JSON.stringify(v)}\n`);
  try {
    const result = await credentials.test(userId, (step: TestStep) => line({ step }));
    line({ result });
  } catch (e) {
    line({ result: { ok: false, message: (e as Error).message } });
  }
  out.end();
}

/** Validates and saves a provider; answers 400 with the reason and returns null when it is off. */
export async function saveProvider(credentials: AppContext["credentials"], userId: string, body: unknown, by: string, reply: FastifyReply) {
  const input = ProviderInput.safeParse(body);
  if (!input.success) {
    reply.code(400).send({ error: input.error.issues[0]?.message ?? "dados inválidos" });
    return null;
  }
  try {
    await credentials.save(userId, input.data, by);
  } catch (e) {
    if (!(e instanceof ProviderInputError)) throw e;
    reply.code(400).send({ error: e.message });
    return null;
  }
  return input.data;
}
