import { z } from "zod";
import { requireAdmin, requireUser, type AppContext } from "../app.js";
import { OAUTH_TOKEN } from "../anthropic-credential.js";
import { audit } from "../steps-repo.js";

const Token = z.object({ token: z.string().trim().max(500).regex(OAUTH_TOKEN) });

/** The server's Claude subscription token (administrators) and its status for everyone signed in. */
export function registerClaudeCredentialRoutes({ app, db, credentials }: AppContext) {
  app.get("/api/claude-credential/status", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const s = await credentials.status();
    return { configured: s.configured, source: s.source };
  });

  app.get("/api/admin/claude-credential", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return credentials.status();
  });

  app.put("/api/admin/claude-credential/token", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = Token.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "token inválido: cole a linha sk-ant-oat01-... que o claude setup-token mostra" });
    await credentials.saveToken(body.data.token, req.user.id);
    await db.tx(null, (c) => audit(c, null, "anthropic_credential.set", { userId: req.user.id, detail: { kind: "oauth_token" } }));
    return credentials.status();
  });

  app.delete("/api/admin/claude-credential", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    await credentials.clear();
    await db.tx(null, (c) => audit(c, null, "anthropic_credential.removed", { userId: req.user.id }));
    return credentials.status();
  });

  app.post("/api/admin/claude-credential/test", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return credentials.test();
  });
}
