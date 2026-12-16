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

describe.skipIf(!pgUp)("organizations and their Claude token", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  let other: Client;
  let otherId: string;
  let third: Client;
  let thirdId: string;
  let acme: string;
  let beta: string;
  /** What "Testar" ran Claude Code with. */
  const probed: (Record<string, string> | undefined)[] = [];
  const probe: CredentialProbe = async (e) => {
    probed.push(e);
    return e?.CLAUDE_CODE_OAUTH_TOKEN === TOKEN ? { ok: true, message: "ok" } : { ok: false, message: "recusado" };
  };

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(
      env.db,
      // A credential in the server's environment is never used.
      { anthropicEnv: { PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-env", ANTHROPIC_API_KEY: "x" }, credentialProbe: probe, anthropicBaseUrl: "http://127.0.0.1:9" },
      { organization: false },
    );
    admin = srv.client();
    other = srv.client();
    third = srv.client();
    await makeAdmin(env.db, (await admin.signup("admin@example.com")).userId);
    otherId = (await other.signup("outra@example.com")).userId;
    thirdId = (await third.signup("terceira@example.com")).userId;
  });
  afterAll(async () => {
    await srv?.app.close().catch(() => {});
    await env?.drop();
  });

  it("there is no default organization; only server administrators create one", async () => {
    expect((await admin.get("/api/organizations")).body).toEqual([]);
    expect((await admin.post("/api/projects", { key: "sem-org", name: "x" })).status).toBe(409);
    expect((await other.post("/api/organizations", { name: "Minha" })).status).toBe(403);
    const a = await admin.post("/api/organizations", { name: "Acme" });
    expect(a.status).toBe(201);
    acme = a.body.id;
    beta = (await admin.post("/api/organizations", { name: "Beta" })).body.id;
    expect((await admin.post("/api/organizations", { name: "acme" })).status).toBe(409);
    expect((await admin.get("/api/organizations")).body.map((o: { name: string }) => o.name)).toEqual(["Acme", "Beta"]);
    // The old server-wide credential pages are gone.
    expect((await admin.get("/api/admin/claude-credential")).status).toBe(404);
    expect((await fetch(`${srv.base}/.well-known/openid-configuration`)).status).toBe(404);
  });

  it("an organization's administrators manage its token; nobody else sees it", async () => {
    expect((await other.get("/api/organizations")).body).toEqual([]);
    expect((await other.get(`/api/organizations/${acme}/claude-credential`)).status).toBe(404);
    expect((await other.put(`/api/organizations/${acme}/claude-credential/token`, { token: TOKEN })).status).toBe(404);
    expect((await admin.put(`/api/organizations/${acme}/admins/${otherId}`, {})).status).toBe(200);
    expect((await other.get("/api/organizations")).body).toMatchObject([{ id: acme, name: "Acme", admins: [{ id: otherId }], claudeReady: false }]);
    expect((await other.get(`/api/organizations/${beta}/claude-credential`)).status).toBe(404);
    expect((await other.get(`/api/organizations/${acme}/claude-credential`)).body).toEqual({ configured: false, source: null });
    expect((await other.post(`/api/organizations/${acme}/claude-credential/test`)).body).toMatchObject({ ok: false });

    for (const bad of ["sk-ant-api03-not-a-subscription-token-000000", "curto", `${TOKEN} extra`])
      expect((await other.put(`/api/organizations/${acme}/claude-credential/token`, { token: bad })).status).toBe(400);
    const v = await other.put(`/api/organizations/${acme}/claude-credential/token`, { token: ` ${TOKEN}\n` });
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({ configured: true, source: "oauth_token", tokenHint: "sk-ant-oat01-A…wxyz", updatedBy: expect.any(String) });
    expect(JSON.stringify(v.body)).not.toContain(TOKEN);
    expect(JSON.stringify(await env.db.one("SELECT * FROM anthropic_credential"))).not.toContain(TOKEN);
    expect((await other.post(`/api/organizations/${acme}/claude-credential/test`)).body).toEqual({ ok: true, message: "ok" });
    expect(probed.at(-1)?.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    const audit = await env.db.pool.query("SELECT detail FROM audit_log WHERE action = 'anthropic_credential.set'");
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows)).not.toContain(TOKEN);
  });

  it("a project runs with its organization's token only", async () => {
    // Two organizations: the server administrator chooses; Acme's administrator has only Acme.
    expect((await admin.post("/api/projects", { key: "x", name: "x" })).status).toBe(400);
    const inBeta = (await admin.post("/api/projects", { key: "beta-app", name: "Beta app", organizationId: beta })).body.id;
    const inAcme = await other.post("/api/projects", { key: "acme-app", name: "Acme app" });
    expect(inAcme.status).toBe(201);
    expect(inAcme.body.organization_id).toBe(acme);
    expect((await other.post("/api/projects", { key: "intrusa", name: "x", organizationId: beta })).status).toBe(403);
    expect((await third.post("/api/projects", { key: "nada", name: "x" })).status).toBe(403);

    const run = (await srv.credentials.forRun(inAcme.body.id))!;
    expect(run.env).toEqual({ PATH: "/usr/bin", ANTHROPIC_BASE_URL: "http://127.0.0.1:9", CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
    expect(await srv.credentials.forRun(inBeta)).toBeNull();
    expect((await other.get(`/api/projects/${inAcme.body.id}`)).body).toMatchObject({ organization: { id: acme, name: "Acme" }, claude_ready: true });
    expect((await other.get(`/api/projects/${inBeta}`)).status).toBe(404);

    expect((await other.del(`/api/organizations/${acme}/claude-credential`)).body).toEqual({ configured: false, source: null });
    expect(await srv.credentials.forRun(inAcme.body.id)).toBeNull();
    // An organization with projects stays.
    expect((await admin.del(`/api/organizations/${acme}`)).status).toBe(409);
  });

  it("the organization's administrator gives access to anyone, saying whether they may act", async () => {
    const pid = (await admin.get("/api/projects")).body.find((p: { key: string }) => p.key === "acme-app").id;
    expect((await third.get(`/api/projects/${pid}`)).status).toBe(404);
    expect((await other.put(`/api/projects/${pid}/members/${thirdId}`, { roles: ["viewer"] })).status).toBe(200);
    expect((await third.get(`/api/projects/${pid}`)).body.myActions).toEqual(["view"]);
    expect((await other.put(`/api/projects/${pid}/members/${thirdId}`, { roles: ["manager"] })).status).toBe(200);
    const acts = (await third.get(`/api/projects/${pid}`)).body.myActions as string[];
    expect(acts).toEqual(expect.arrayContaining(["run_steps", "approve_release", "confirm_checkpoints", "manage_project", "resume"]));
    // Acting in the project is not managing who has access to it.
    expect(acts).not.toContain("manage_people");
    expect((await third.put(`/api/projects/${pid}/members/${otherId}`, { roles: ["viewer"] })).status).toBe(403);
    expect((await third.get(`/api/projects/${pid}/people`)).status).toBe(403);
    // The organization's administrator may do everything there without a role.
    expect((await other.get(`/api/projects/${pid}`)).body.myActions).toContain("manage_people");
    // Taking the administrator out takes the access with it.
    expect((await admin.del(`/api/organizations/${acme}/admins/${otherId}`)).status).toBe(200);
    expect((await other.get(`/api/projects/${pid}`)).body.myRoles).toEqual(["manager"]);
    expect((await other.get(`/api/organizations/${acme}/claude-credential`)).status).toBe(404);
  });
});
