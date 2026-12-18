/**
 * Each person's Claude credential: their own subscription's long-lived token,
 * kept encrypted; what each Claude run gets (its payer's); and the clear
 * failure when there is none.
 */
import { posix } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { MISSING_CREDENTIAL, REJECTED_CREDENTIAL, SecretBox, type CredentialProbe, type RunCredential } from "../src/model-provider.js";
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
    // The payer has no token: the error names them.
    const named = { ...ctx, claudeCredential: async () => ({ missing: true, name: "Ana" }) } as unknown as StepContext;
    await expect(runClaude(named, "oi", z.object({}), { tools: [], autoAnswer: true })).rejects.toThrow(/Ana precisa configurar o próprio provedor/);
  });

  it("names the errors the page links to", () => {
    expect(MISSING_CREDENTIAL).toMatch(/^Sem provedor de modelos/);
    expect(REJECTED_CREDENTIAL).toMatch(/^O provedor de modelos recusou o token/);
  });
});

const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("each person's own Claude subscription", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  let adminId: string;
  let other: Client;
  let otherId: string;
  let third: Client;
  let thirdId: string;
  /** What "Testar" ran Claude Code with. */
  const probed: (Record<string, string> | undefined)[] = [];
  const probe: CredentialProbe = async (e) => {
    probed.push(e);
    return e?.CLAUDE_CODE_OAUTH_TOKEN === TOKEN ? { ok: true, message: "ok" } : { ok: false, message: "recusado" };
  };
  const OTHER_TOKEN = "sk-ant-oat01-ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210_-abcd";
  const asRun = (r: unknown) => r as RunCredential;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, {
      // A credential in the server's environment is never used.
      anthropicEnv: { PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-env", ANTHROPIC_API_KEY: "x" },
      credentialProbe: probe,
      anthropicBaseUrl: "http://127.0.0.1:9",
    });
    admin = srv.client();
    other = srv.client();
    third = srv.client();
    adminId = (await admin.signup("admin@example.com")).userId;
    await makeAdmin(env.db, adminId);
    otherId = (await other.signup("outra@example.com")).userId;
    thirdId = (await third.signup("terceira@example.com")).userId;
  });
  afterAll(async () => {
    await srv?.app.close().catch(() => {});
    await env?.drop();
  });

  it("each person manages only their own token; organizations are gone", async () => {
    expect((await admin.get("/api/organizations")).status).toBe(404);
    expect((await admin.get("/api/admin/claude-credential")).status).toBe(404);
    expect((await fetch(`${srv.base}/.well-known/openid-configuration`)).status).toBe(404);
    expect((await other.get("/api/me/claude-credential")).body).toEqual({ configured: false, source: null });
    expect((await other.post("/api/me/claude-credential/test")).body).toMatchObject({ ok: false });
    for (const bad of ["sk-ant-api03-not-a-subscription-token-000000", "curto", `${TOKEN} extra`])
      expect((await other.put("/api/me/claude-credential/token", { token: bad })).status).toBe(400);
    const v = await other.put("/api/me/claude-credential/token", { token: ` ${TOKEN}\n` });
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({ configured: true, source: "oauth_token", tokenHint: "sk-ant-oat01-A…wxyz" });
    expect(JSON.stringify(v.body)).not.toContain(TOKEN);
    expect(JSON.stringify(await env.db.one("SELECT * FROM model_provider"))).not.toContain(TOKEN);
    expect((await other.post("/api/me/claude-credential/test")).body).toEqual({ ok: true, message: "ok" });
    expect(probed.at(-1)?.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    // Not even a server administrator sees someone else's token.
    expect((await admin.get("/api/me/claude-credential")).body).toEqual({ configured: false, source: null });
    const audit = await env.db.pool.query("SELECT detail FROM audit_log WHERE action = 'anthropic_credential.set'");
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows)).not.toContain(TOKEN);
  });

  it("a step runs with the token of whoever caused it", async () => {
    // Server administrators create projects; the creator owns it.
    expect((await other.post("/api/projects", { key: "app", name: "App" })).status).toBe(403);
    await makeAdmin(env.db, otherId);
    const p = await other.post("/api/projects", { key: "app", name: "App" });
    expect(p.status).toBe(201);
    const pid = p.body.id as string;
    // No longer an administrator: they still own the project.
    await env.db.one("UPDATE users SET is_admin = false WHERE id = $1", [otherId]);
    expect((await other.get(`/api/projects/${pid}`)).body).toMatchObject({ owner: true, claude_ready: true });
    expect((await third.put("/api/me/claude-credential/token", { token: OTHER_TOKEN })).status).toBe(200);
    const machine = (await env.db.one<{ id: string }>("INSERT INTO machines(hostname, public_key, paired_by) VALUES ('m', 'k', $1) RETURNING id", [adminId]))!.id;
    const step = (by: string | null) =>
      env.db.tx(pid, async (c) => (await c.query("INSERT INTO steps(project_id, machine_id, type, created_by) VALUES ($1,$2,'echo',$3) RETURNING id", [pid, machine, by])).rows[0].id as string);
    const mine = asRun(await srv.credentials.forStep(pid, await step(otherId)));
    expect(mine.env).toEqual({ PATH: "/usr/bin", ANTHROPIC_BASE_URL: "http://127.0.0.1:9", CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
    expect(mine.userId).toBe(otherId);
    // Someone else in the same project, at the same time: their own subscription.
    const theirs = asRun(await srv.credentials.forStep(pid, await step(thirdId)));
    expect(theirs.env!.CLAUDE_CODE_OAUTH_TOKEN).toBe(OTHER_TOKEN);
    // A step with no payer recorded: the project's latest payer.
    expect(asRun(await srv.credentials.forStep(pid, await step(null))).env!.CLAUDE_CODE_OAUTH_TOKEN).toBe(OTHER_TOKEN);
    // Someone without a token: the step says who must save theirs.
    expect(await srv.credentials.forStep(pid, await step(adminId))).toEqual({ missing: true, name: expect.any(String) });
    expect((await third.del("/api/me/claude-credential")).body).toEqual({ configured: false, source: null });
    expect(await srv.credentials.forStep(pid, await step(thirdId))).toMatchObject({ missing: true });
  });

  it("the owner gives access to anyone, saying whether they may act", async () => {
    const pid = (await other.get("/api/projects")).body.find((p: { key: string }) => p.key === "app").id;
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
    // The owner may do everything there without a role; so may a server administrator.
    await env.db.tx(pid, (c) => c.query("DELETE FROM project_memberships WHERE project_id = $1 AND user_id = $2", [pid, otherId]));
    expect((await other.get(`/api/projects/${pid}`)).body.myActions).toContain("manage_people");
    expect((await admin.get(`/api/projects/${pid}`)).body.myActions).toContain("manage_people");
  });
  it("a server administrator sets, tests and removes someone's subscription, never reading it back", async () => {
    const C = `/api/users/${thirdId}/claude-credential`;
    expect((await other.put(`${C}/token`, { token: TOKEN })).status).toBe(403);
    expect((await admin.get(C)).body).toEqual({ configured: false, source: null });
    expect((await admin.put(`${C}/token`, { token: "curto" })).status).toBe(400);
    expect((await admin.put(`/api/users/00000000-0000-4000-8000-000000000000/claude-credential/token`, { token: TOKEN })).status).toBe(404);
    const v = await admin.put(`${C}/token`, { token: TOKEN });
    expect(v.body).toMatchObject({ configured: true, tokenHint: "sk-ant-oat01-A…wxyz" });
    expect(JSON.stringify(v.body)).not.toContain(TOKEN);
    // It is that person's own subscription now: their page shows it, their steps use it.
    expect((await third.get("/api/me/claude-credential")).body).toMatchObject({ configured: true });
    expect((await admin.get("/api/me/claude-credential")).body).toMatchObject({ configured: false });
    expect((await admin.post(`${C}/test`)).body).toEqual({ ok: true, message: "ok" });
    expect(probed.at(-1)?.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    expect((await admin.get(`/api/users/${thirdId}`)).body).toMatchObject({ subscription: { configured: true } });
    expect((await admin.get(`/api/users?q=terceira`)).body.items[0]).toMatchObject({ subscription: true });
    expect((await admin.del(C)).body).toEqual({ configured: false, source: null });
    expect((await third.get("/api/me/claude-credential")).body).toEqual({ configured: false, source: null });
  });

  it("a server administrator invites guests, edits and removes people", async () => {
    expect((await other.post("/api/users/guests", { name: "X", email: "x@example.com" })).status).toBe(403);
    expect((await admin.post("/api/users/guests", { name: "", email: "nada" })).status).toBe(400);
    const made = await admin.post("/api/users/guests", { name: "Convidada", email: "convidada@fora.com" });
    expect(made.status).toBe(201);
    const id = made.body.id as string;
    const token = new URL(made.body.link).searchParams.get("senha")!;
    expect((await admin.post("/api/users/guests", { name: "Outra", email: "CONVIDADA@fora.com" })).status).toBe(409);
    expect((await admin.get(`/api/users/${id}`)).body).toMatchObject({ name: "Convidada", guest: true, signedIn: false, linkExpiresAt: expect.any(String) });

    // No password yet: nobody enters. The link says who it is for and sets the password once.
    const g = srv.client();
    expect((await g.post("/api/auth/guest/login", { email: "convidada@fora.com", password: "" })).status).toBe(401);
    expect((await g.get(`/api/auth/password-link?token=${token}`)).body).toEqual({ name: "Convidada", email: "convidada@fora.com", first: true });
    expect((await g.post("/api/auth/password-link", { token, password: "curta" })).status).toBe(400);
    expect((await g.post("/api/auth/password-link", { token, password: "uma senha boa" })).status).toBe(200);
    expect((await g.get("/api/me")).body.user).toMatchObject({ id, guest: true });
    expect((await srv.client().post("/api/auth/password-link", { token, password: "outra senha boa" })).status).toBe(404);
    // E-mail and password from now on; never through OIDC.
    const g2 = srv.client();
    expect((await g2.post("/api/auth/guest/login", { email: "convidada@fora.com", password: "errada errada" })).status).toBe(401);
    expect((await g2.post("/api/auth/guest/login", { email: "Convidada@fora.com", password: "uma senha boa" })).status).toBe(200);
    expect(decodeURIComponent(await srv.client().oidcLogin("convidada@fora.com"))).toContain("convidado");
    // OIDC accounts have no password to enter with, nor a password link.
    expect((await srv.client().post("/api/auth/guest/login", { email: "outra@example.com", password: "" })).status).toBe(401);
    expect((await admin.post(`/api/users/${otherId}/password-link`)).status).toBe(409);

    // The guest changes their password; a new link from the administrator replaces a forgotten one.
    expect((await g.put("/api/me/password", { current: "errada errada", password: "nova senha boa" })).status).toBe(403);
    expect((await g.put("/api/me/password", { current: "uma senha boa", password: "nova senha boa" })).status).toBe(200);
    expect((await g.get("/api/me")).status).toBe(200);
    expect((await g2.get("/api/me")).status).toBe(401);
    expect((await other.put("/api/me/password", { current: "", password: "nova senha boa" })).status).toBe(409);
    const again = (await admin.post(`/api/users/${id}/password-link`)).body;
    const t2 = new URL(again.link).searchParams.get("senha")!;
    expect((await srv.client().get(`/api/auth/password-link?token=${t2}`)).body.first).toBe(false);
    expect((await srv.client().post("/api/auth/password-link", { token: t2, password: "terceira senha" })).status).toBe(200);
    expect((await g.get("/api/me")).status).toBe(401);

    // Too many wrong passwords: refused for a while, even the right one.
    const b = srv.client();
    for (let i = 0; i < 5; i++) expect((await b.post("/api/auth/guest/login", { email: "convidada@fora.com", password: "chute chute" })).status).toBe(401);
    expect((await b.post("/api/auth/guest/login", { email: "convidada@fora.com", password: "terceira senha" })).status).toBe(429);

    // Name, e-mail and administrator in one go; an e-mail in use is refused.
    expect((await admin.patch(`/api/users/${id}`, { email: "outra@example.com" })).status).toBe(409);
    expect((await admin.patch(`/api/users/${id}`, { name: "Nova", email: "nova2@fora.com", isAdmin: true })).status).toBe(200);
    expect((await admin.get(`/api/users/${id}`)).body).toMatchObject({ name: "Nova", email: "nova2@fora.com", isAdmin: true, signedIn: true });
    // Nobody removes their own account; someone with a trace in a project is deactivated instead.
    expect((await admin.del(`/api/users/${adminId}`)).status).toBe(409);
    const withHistory = await admin.del(`/api/users/${otherId}`);
    expect(withHistory.status).toBe(409);
    expect(withHistory.body.error).toMatch(/desative/);
    expect((await admin.del(`/api/users/${id}`)).status).toBe(200);
    expect((await admin.get(`/api/users/${id}`)).status).toBe(404);
  });
});
