import { createServer, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

export interface MockIdentity {
  sub?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
}

/**
 * A minimal OpenID Connect provider for tests. The authorize endpoint signs in
 * whoever `login_hint` names, at once, unless `identities` overrides the claims.
 */
export async function startMockIdp() {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map<string, { claims: MockIdentity; nonce: string; challenge: string; clientId: string; redirectUri: string }>();
  const identities = new Map<string, MockIdentity>();
  const clientId = "autopilot-test";
  const clientSecret = "test-secret";
  let issuer = "";

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, issuer);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/.well-known/openid-configuration") {
      return json(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
      });
    }
    if (url.pathname === "/jwks") return json(200, { keys: [jwk] });
    if (url.pathname === "/authorize") {
      const p = url.searchParams;
      const hint = p.get("login_hint") ?? "anon@example.com";
      const claims = { sub: `sub-${hint}`, email: hint, email_verified: true, name: hint.split("@")[0], ...identities.get(hint) };
      const code = randomBytes(16).toString("base64url");
      codes.set(code, {
        claims,
        nonce: p.get("nonce")!,
        challenge: p.get("code_challenge")!,
        clientId: p.get("client_id")!,
        redirectUri: p.get("redirect_uri")!,
      });
      const back = new URL(p.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", p.get("state")!);
      back.searchParams.set("iss", issuer);
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const form = new URLSearchParams(raw);
      const auth = Buffer.from((req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString();
      // client_secret_post (openid-client's default) or client_secret_basic.
      const [id, secret] = auth ? auth.split(":").map(decodeURIComponent) : [form.get("client_id"), form.get("client_secret")];
      const c = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (!c || id !== clientId || secret !== clientSecret || c.challenge !== challenge || c.redirectUri !== form.get("redirect_uri")) {
        return json(400, { error: "invalid_grant" });
      }
      const idToken = await new SignJWT({ ...c.claims, nonce: c.nonce })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(issuer)
        .setAudience(clientId)
        .setSubject(c.claims.sub!)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
      return json(200, { access_token: randomBytes(16).toString("hex"), token_type: "Bearer", expires_in: 300, id_token: idToken });
    }
    json(404, { error: "not found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  issuer = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  return {
    issuer,
    identities,
    options: { issuer, clientId, clientSecret, allowInsecure: true, label: "Teste" },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
