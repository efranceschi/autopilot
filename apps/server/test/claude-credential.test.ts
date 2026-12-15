/**
 * The server's Claude credential: a subscription's long-lived token, kept
 * encrypted; what each Claude run gets; and the clear failure when there is none.
 */
import { posix } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { MISSING_CREDENTIAL, REJECTED_CREDENTIAL, SecretBox, type CredentialProbe } from "../src/anthropic-credential.js";
import { credentialRejected, runClaude } from "../src/runner/claude.js";
import type { StepContext } from "../src/runner/executor.js";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer } from "./helpers.js";

const TOKEN = "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-wxyz";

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

  it("names the errors the page links to", () => {
    expect(MISSING_CREDENTIAL).toMatch(/^Sem credencial da Anthropic/);
    expect(REJECTED_CREDENTIAL).toMatch(/^A API da Anthropic recusou a credencial/);
  });
});

const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("Claude subscription token", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  let other: Client;
  /** What "Testar" ran Claude Code with. */
  const probed: (Record<string, string> | undefined)[] = [];
  const probe: CredentialProbe = async (e) => {
    probed.push(e);
    return e?.CLAUDE_CODE_OAUTH_TOKEN === TOKEN ? { ok: true, message: "ok" } : { ok: false, message: "recusado" };
  };

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { anthropicEnv: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "" }, credentialProbe: probe, anthropicBaseUrl: "http://127.0.0.1:9" });
    admin = srv.client();
    other = srv.client();
    await makeAdmin(env.db, (await admin.signup("admin@example.com")).userId);
    await other.signup("outra@example.com");
  });
  afterAll(async () => {
    await srv?.app.close().catch(() => {});
    await env?.drop();
  });

  it("starts without a credential; only administrators see or change it", async () => {
    expect((await other.get("/api/claude-credential/status")).body).toEqual({ configured: false, source: null });
    for (const [m, p] of [["get", "/api/admin/claude-credential"], ["post", "/api/admin/claude-credential/test"], ["del", "/api/admin/claude-credential"]] as const)
      expect((await (other[m] as (p: string) => Promise<{ status: number }>)(p)).status).toBe(403);
    expect((await other.put("/api/admin/claude-credential/token", { token: TOKEN })).status).toBe(403);
    expect((await admin.get("/api/admin/claude-credential")).body).toEqual({ configured: false, source: null });
    expect(await srv.credentials.forRun()).toBeNull();
    expect((await admin.post("/api/admin/claude-credential/test")).body).toMatchObject({ ok: false });
    // Federation and API keys are gone, and so is the OIDC issuer.
    expect((await admin.put("/api/admin/claude-credential/api-key", { apiKey: "sk-ant-api03-x".padEnd(40, "x") })).status).toBe(404);
    expect((await fetch(`${srv.base}/.well-known/openid-configuration`)).status).toBe(404);
  });

  it("keeps the token encrypted, gives it to runs and tests it with Claude Code", async () => {
    for (const bad of ["sk-ant-api03-not-a-subscription-token-000000", "curto", `${TOKEN} extra`])
      expect((await admin.put("/api/admin/claude-credential/token", { token: bad })).status).toBe(400);
    const v = await admin.put("/api/admin/claude-credential/token", { token: ` ${TOKEN}\n` });
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({ configured: true, source: "oauth_token", tokenHint: "sk-ant-oat01-A…wxyz", updatedBy: expect.any(String) });
    expect(JSON.stringify(v.body)).not.toContain(TOKEN);
    expect(JSON.stringify(await env.db.one("SELECT * FROM anthropic_credential"))).not.toContain(TOKEN);
    expect((await other.get("/api/claude-credential/status")).body).toEqual({ configured: true, source: "oauth_token" });

    const run = (await srv.credentials.forRun())!;
    expect(run.source).toBe("oauth_token");
    // The token replaces any credential of the server's environment.
    expect(run.env).toEqual({ PATH: "/usr/bin", ANTHROPIC_BASE_URL: "http://127.0.0.1:9", CLAUDE_CODE_OAUTH_TOKEN: TOKEN });

    expect((await admin.post("/api/admin/claude-credential/test")).body).toEqual({ ok: true, message: "ok" });
    expect(probed.at(-1)?.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);

    const audit = await env.db.pool.query("SELECT detail FROM audit_log WHERE action = 'anthropic_credential.set'");
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows)).not.toContain(TOKEN);
  });

  it("removing the token falls back to the server's environment, if it has one", async () => {
    expect((await admin.del("/api/admin/claude-credential")).body).toEqual({ configured: false, source: null });
    expect(await srv.credentials.forRun()).toBeNull();
    const withEnv = await startServer(env.db, { anthropicEnv: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-env" } });
    try {
      const run = await withEnv.credentials.forRun();
      expect(run?.source).toBe("env");
      expect(run?.env).toBeUndefined();
      expect(await withEnv.credentials.status()).toEqual({ configured: true, source: "env" });
    } finally {
      await withEnv.app.close();
    }
  });
});
