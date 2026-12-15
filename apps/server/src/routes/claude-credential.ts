import { z } from "zod";
import { requireAdmin, requireUser, type AppContext } from "../app.js";
import { WIF_AUDIENCE, WIF_SUBJECT } from "../anthropic-credential.js";
import { audit } from "../steps-repo.js";

const ApiKey = z.object({ apiKey: z.string().trim().min(20).max(500).regex(/^\S+$/) });
const Wif = z.object({
  organizationId: z.string().trim().uuid(),
  federationRuleId: z.string().trim().regex(/^fdrl_[A-Za-z0-9]+$/),
  workspaceId: z
    .string()
    .trim()
    .regex(/^(wrkspc_[A-Za-z0-9]+)?$/)
    .optional(),
  serviceAccountId: z
    .string()
    .trim()
    .regex(/^(svac_[A-Za-z0-9]+)?$/)
    .optional(),
});

/** Anthropic can fetch the issuer's discovery document only from a public https URL on port 443. */
function publicIssuer(issuer: string) {
  try {
    const u = new URL(issuer);
    if (u.protocol !== "https:" || (u.port && u.port !== "443")) return false;
    const host = u.hostname;
    if (host === "localhost" || /^[\d.]+$/.test(host) || host.includes(":") || !host.includes(".")) return false;
    return !/\.(local|internal|lan|home|corp)$/.test(host);
  } catch {
    return false;
  }
}

/**
 * The Anthropic credential of the server (administrators), its status for
 * everyone signed in, and the OIDC issuer documents Anthropic reads for WIF.
 */
export function registerClaudeCredentialRoutes({ app, db, credentials }: AppContext) {
  // ---- OIDC issuer (public: Anthropic fetches these) ----
  app.get("/.well-known/openid-configuration", async (_req, reply) => {
    reply.header("cache-control", "public, max-age=300");
    return credentials.discovery();
  });
  app.get("/.well-known/jwks.json", async (_req, reply) => {
    reply.header("cache-control", "public, max-age=300");
    return credentials.jwks();
  });

  // ---- status for every page ----
  app.get("/api/claude-credential/status", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const s = await credentials.status();
    return { configured: s.configured, source: s.source };
  });

  // ---- administration ----
  const view = async () => {
    const issuer = credentials.issuer;
    const jwks = await credentials.jwks();
    return {
      ...(await credentials.status()),
      issuer: {
        url: issuer,
        subject: WIF_SUBJECT,
        audience: WIF_AUDIENCE,
        discoveryUrl: `${issuer}/.well-known/openid-configuration`,
        jwksUrl: `${issuer}/.well-known/jwks.json`,
        /** Whether Anthropic can reach the discovery document; otherwise the issuer is registered with inline keys. */
        public: publicIssuer(issuer),
        jwks,
      },
    };
  };
  app.get("/api/admin/claude-credential", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return view();
  });

  app.put("/api/admin/claude-credential/api-key", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = ApiKey.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "chave de API inválida" });
    await credentials.saveApiKey(body.data.apiKey, req.user.id);
    await db.tx(null, (c) => audit(c, null, "anthropic_credential.set", { userId: req.user.id, detail: { kind: "api_key" } }));
    return view();
  });

  app.put("/api/admin/claude-credential/wif", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = Wif.safeParse(req.body);
    if (!body.success) {
      const field = body.error.issues[0]?.path[0];
      const names: Record<string, string> = {
        organizationId: "o ID da organização (um UUID)",
        federationRuleId: "o ID da regra de federação (fdrl_...)",
        workspaceId: "o ID do workspace (wrkspc_...)",
        serviceAccountId: "o ID da conta de serviço (svac_...)",
      };
      return reply.code(400).send({ error: `confira ${names[String(field)] ?? "os campos"}` });
    }
    await credentials.saveWif(body.data, req.user.id);
    await db.tx(null, (c) => audit(c, null, "anthropic_credential.set", { userId: req.user.id, detail: { kind: "wif", ...body.data } }));
    return view();
  });

  app.delete("/api/admin/claude-credential", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    await credentials.clear();
    await db.tx(null, (c) => audit(c, null, "anthropic_credential.removed", { userId: req.user.id }));
    return view();
  });

  app.post("/api/admin/claude-credential/test", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return credentials.test();
  });
}
