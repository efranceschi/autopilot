import { z } from "zod";
import { requireUser, type AppContext } from "../app.js";
import { OAUTH_TOKEN } from "../anthropic-credential.js";
import { audit } from "../steps-repo.js";

export const BAD_TOKEN = "token inválido: cole a linha sk-ant-oat01-... que o claude setup-token mostra";
export const Token = z.object({ token: z.string().trim().max(500).regex(OAUTH_TOKEN) });

/**
 * Each person's own Claude subscription: the long-lived token their steps run
 * with. The person sets it here; server administrators may also set, test or
 * remove it for them (routes/admin.ts). Nobody ever reads the token back.
 */
export function registerClaudeSubscriptionRoutes({ app, db, credentials }: AppContext) {
  const C = "/api/me/claude-credential";

  app.get(C, async (req, reply) => {
    if (!requireUser(req, reply)) return;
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

  app.post(`${C}/test`, async (req, reply) => {
    if (!requireUser(req, reply)) return;
    return credentials.test(req.user.id);
  });
}
