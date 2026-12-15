/**
 * The server's Anthropic credential: an API key kept encrypted, or Workload
 * Identity Federation with Auto Pilot as the OIDC issuer; what each Claude run
 * gets; and the clear failure when there is none.
 */
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { createLocalJWKSet, jwtVerify } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { MISSING_CREDENTIAL, REJECTED_CREDENTIAL, SecretBox, WIF_AUDIENCE, WIF_SUBJECT } from "../src/anthropic-credential.js";
import { credentialRejected, runClaude } from "../src/runner/claude.js";
import type { StepContext } from "../src/runner/executor.js";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer } from "./helpers.js";

const GOOD_KEY = "sk-ant-api03-good-key-0123456789abcdef";
const ORG = "6c2c5b8e-4d1f-4a37-9a51-1f0e3b0d2c11";

describe("secret box", () => {
  it("round-trips and refuses a tampered secret", () => {
    const box = new SecretBox(Buffer.alloc(32, 7));
    const sealed = box.seal("segredo");
    expect(sealed).not.toContain("segredo");
    expect(box.open(sealed)).toBe("segredo");
    const raw = Buffer.from(sealed.slice(3), "base64");
    raw[raw.length - 1]! ^= 1;
    expect(() => box.open(`v1:${raw.toString("base64")}`)).toThrow();
    expect(() => new SecretBox(Buffer.alloc(16))).toThrow();
  });
});

describe("credential errors", () => {
  it("recognises Claude Code's ways of saying the credential was refused", () => {
    expect(credentialRejected("Claude run ended with error_during_execution: Invalid API key · Please run /login")).toBe(true);
    expect(credentialRejected("Not logged in · Please run /login")).toBe(true);
    expect(credentialRejected("structured output invalid: expected string")).toBe(false);
  });

  it("a run without a credential fails before Claude Code starts, saying what to do", async () => {
    const ctx = { claudeCredential: async () => null, signal: new AbortController().signal, emit: () => {}, cwd: "/w", path: posix } as unknown as StepContext;
    await expect(runClaude(ctx, "oi", z.object({}), { tools: [], autoAnswer: true })).rejects.toThrow(MISSING_CREDENTIAL);
  });
});

const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("Anthropic credential", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let api: Server;
  let apiUrl: string;
  let admin: Client;
  let other: Client;
  /** What the fake Anthropic API saw. */
  const seen: { exchanges: Record<string, string>[]; jtis: string[]; auth: string[] } = { exchanges: [], jtis: [], auth: [] };

  beforeAll(async () => {
    env = await freshDatabase();
    // A fake Anthropic API: the token exchange checks the identity token against the server's own JWKS.
    api = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", async () => {
        const send = (status: number, j: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(j));
        };
        if (req.method === "POST" && req.url === "/v1/oauth/token") {
          const b = JSON.parse(body);
          seen.exchanges.push(b);
          try {
            const jwks = (await (await fetch(`${srv.base}/.well-known/jwks.json`)).json()) as { keys: never[] };
            const { payload } = await jwtVerify(b.assertion, createLocalJWKSet(jwks), { issuer: srv.base, audience: WIF_AUDIENCE, subject: WIF_SUBJECT, algorithms: ["ES256"] });
            if (seen.jtis.includes(String(payload.jti))) return send(400, { error: "invalid_grant", error_description: "jti_reused" });
            seen.jtis.push(String(payload.jti));
          } catch (e) {
            return send(400, { error: "invalid_grant", error_description: (e as Error).message });
          }
          if (b.federation_rule_id !== "fdrl_01good") return send(400, { error: "invalid_grant", error_description: "no rule matched" });
          return send(200, { access_token: "sk-ant-oat01-federated", token_type: "Bearer", expires_in: 1800, scope: "workspace:developer" });
        }
        if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
          const auth = String(req.headers["x-api-key"] ?? req.headers.authorization ?? "");
          seen.auth.push(auth);
          // The SDK sends an API key as a bearer token too.
          if (auth === GOOD_KEY || auth === `Bearer ${GOOD_KEY}` || auth === "Bearer sk-ant-oat01-federated")
            return send(200, { data: [{ type: "model", id: "claude-opus-5-5", display_name: "Claude Opus 5.5", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: "claude-opus-5-5", last_id: "claude-opus-5-5" });
          return send(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
        }
        send(404, {});
      });
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    const a = api.address();
    apiUrl = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
    srv = await startServer(env.db, { anthropicBaseUrl: apiUrl, anthropicEnv: { PATH: "/usr/bin" } });
    admin = srv.client();
    other = srv.client();
    await makeAdmin(env.db, (await admin.signup("admin@example.com")).userId);
    await other.signup("outra@example.com");
  });
  afterAll(async () => {
    await srv?.app.close().catch(() => {});
    api?.close();
    await env?.drop();
  });

  it("starts without a credential; only administrators see or change it", async () => {
    expect((await other.get("/api/claude-credential/status")).body).toEqual({ configured: false, source: null });
    for (const [m, p] of [["get", "/api/admin/claude-credential"], ["post", "/api/admin/claude-credential/test"], ["del", "/api/admin/claude-credential"]] as const)
      expect((await (other[m] as (p: string) => Promise<{ status: number }>)(p)).status).toBe(403);
    expect((await other.put("/api/admin/claude-credential/api-key", { apiKey: GOOD_KEY })).status).toBe(403);
    const v = await admin.get("/api/admin/claude-credential");
    expect(v.body).toMatchObject({ configured: false, source: null, issuer: { url: srv.base, subject: WIF_SUBJECT, audience: WIF_AUDIENCE, public: false } });
    expect(v.body.issuer.jwks.keys[0]).toMatchObject({ kty: "EC", crv: "P-256", alg: "ES256" });
    expect(v.body.issuer.jwks.keys[0].d).toBeUndefined();
    expect((await srv.credentials.forRun(mkdtempSync(join(tmpdir(), "ap-cred-"))))).toBeNull();
  });

  it("keeps an API key encrypted and tests it", async () => {
    expect((await admin.put("/api/admin/claude-credential/api-key", { apiKey: "curta" })).status).toBe(400);
    const v = await admin.put("/api/admin/claude-credential/api-key", { apiKey: GOOD_KEY });
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({ configured: true, source: "api_key", apiKeyHint: "sk-ant-…cdef", updatedBy: expect.any(String) });
    expect(JSON.stringify(v.body)).not.toContain(GOOD_KEY);
    const row = await env.db.one("SELECT * FROM anthropic_credential");
    expect(JSON.stringify(row)).not.toContain(GOOD_KEY);
    expect((await other.get("/api/claude-credential/status")).body).toEqual({ configured: true, source: "api_key" });

    const t = await admin.post("/api/admin/claude-credential/test");
    expect(t.body).toMatchObject({ ok: true });
    expect(t.body.message).toContain("claude-opus-5-5");

    const dir = mkdtempSync(join(tmpdir(), "ap-cred-"));
    const run = (await srv.credentials.forRun(dir))!;
    expect(run.source).toBe("api_key");
    expect(run.env).toMatchObject({ ANTHROPIC_API_KEY: GOOD_KEY, ANTHROPIC_BASE_URL: apiUrl, PATH: "/usr/bin" });

    await admin.put("/api/admin/claude-credential/api-key", { apiKey: "sk-ant-api03-wrong-key-0000000000000" });
    const bad = await admin.post("/api/admin/claude-credential/test");
    expect(bad.body).toMatchObject({ ok: false, message: expect.stringContaining("401") });
    const audit = await env.db.pool.query("SELECT detail FROM audit_log WHERE action = 'anthropic_credential.set'");
    expect(audit.rows.length).toBe(2);
    expect(JSON.stringify(audit.rows)).not.toContain("sk-ant-api03");
  });

  it("publishes the OIDC issuer documents", async () => {
    const d = await (await fetch(`${srv.base}/.well-known/openid-configuration`)).json();
    expect(d).toMatchObject({ issuer: srv.base, jwks_uri: `${srv.base}/.well-known/jwks.json`, id_token_signing_alg_values_supported: ["ES256"] });
    const j = (await (await fetch(d.jwks_uri)).json()) as { keys: { kid: string }[] };
    expect(j.keys).toHaveLength(1);
    // One key, kept across calls and restarts of the process (it lives in the database).
    expect((await admin.get("/api/admin/claude-credential")).body.issuer.jwks.keys[0].kid).toBe(j.keys[0]!.kid);
  });

  it("federates: checks the IDs, exchanges a single-use token and gives runs a rotating token file", async () => {
    expect((await admin.put("/api/admin/claude-credential/wif", { organizationId: "x", federationRuleId: "fdrl_01good" })).status).toBe(400);
    const bad = await admin.put("/api/admin/claude-credential/wif", { organizationId: ORG, federationRuleId: "regra" });
    expect(bad.body.error).toContain("regra de federação");

    const v = await admin.put("/api/admin/claude-credential/wif", { organizationId: ORG, federationRuleId: "fdrl_01good", workspaceId: "wrkspc_01abc", serviceAccountId: "" });
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({ configured: true, source: "wif", wif: { organizationId: ORG, federationRuleId: "fdrl_01good", workspaceId: "wrkspc_01abc" } });
    expect(v.body.wif.serviceAccountId).toBeUndefined();
    expect(v.body.apiKeyHint).toBeUndefined();
    expect((await env.db.one("SELECT api_key_enc FROM anthropic_credential")).api_key_enc).toBeNull();

    const t = await admin.post("/api/admin/claude-credential/test");
    expect(t.body).toMatchObject({ ok: true });
    expect(t.body.message).toContain("workspace:developer");
    expect(seen.exchanges.at(-1)).toMatchObject({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", federation_rule_id: "fdrl_01good", organization_id: ORG, workspace_id: "wrkspc_01abc" });
    expect(seen.auth.at(-1)).toBe("Bearer sk-ant-oat01-federated");
    // Every test signs a new token: a second test is not a replay.
    expect((await admin.post("/api/admin/claude-credential/test")).body.ok).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "ap-cred-"));
    const run = (await srv.credentials.forRun(dir))!;
    expect(run.source).toBe("wif");
    expect(run.env).toMatchObject({ ANTHROPIC_FEDERATION_RULE_ID: "fdrl_01good", ANTHROPIC_ORGANIZATION_ID: ORG, ANTHROPIC_WORKSPACE_ID: "wrkspc_01abc", ANTHROPIC_BASE_URL: apiUrl });
    expect(run.env!.ANTHROPIC_API_KEY).toBeUndefined();
    const file = run.env!.ANTHROPIC_IDENTITY_TOKEN_FILE!;
    expect(file.startsWith(dir)).toBe(true);
    const jwks = createLocalJWKSet((await (await fetch(`${srv.base}/.well-known/jwks.json`)).json()) as never);
    const { payload } = await jwtVerify(readFileSync(file, "utf8"), jwks, { issuer: srv.base, audience: WIF_AUDIENCE, subject: WIF_SUBJECT });
    expect(payload.exp! - payload.iat!).toBe(15 * 60);
    await run.dispose();
    expect(existsSync(file)).toBe(false);
    rmSync(dir, { recursive: true, force: true });

    await admin.put("/api/admin/claude-credential/wif", { organizationId: ORG, federationRuleId: "fdrl_01other" });
    const refused = await admin.post("/api/admin/claude-credential/test");
    expect(refused.body).toMatchObject({ ok: false, detail: expect.stringContaining("no rule matched") });
  });

  it("removing the credential falls back to the server's environment, if it has one", async () => {
    expect((await admin.del("/api/admin/claude-credential")).body).toMatchObject({ configured: false, source: null });
    expect((await other.get("/api/claude-credential/status")).body).toEqual({ configured: false, source: null });
    const withEnv = await startServer(env.db, { anthropicEnv: { ANTHROPIC_API_KEY: "sk-ant-env" } });
    try {
      const run = await withEnv.credentials.forRun(mkdtempSync(join(tmpdir(), "ap-cred-")));
      expect(run?.source).toBe("env");
      expect(run?.env).toBeUndefined();
      expect(await withEnv.credentials.status()).toEqual({ configured: true, source: "env" });
    } finally {
      await withEnv.app.close();
    }
  });
});

it("names the credential errors the page links to", () => {
  expect(MISSING_CREDENTIAL).toMatch(/^Sem credencial da Anthropic/);
  expect(REJECTED_CREDENTIAL).toMatch(/^A API da Anthropic recusou a credencial/);
});
