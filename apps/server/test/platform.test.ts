import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { echoExecutor } from "../../agent/src/executor.js";
import { pair } from "../../agent/src/pair.js";
import { Tunnel } from "../../agent/src/tunnel.js";
import { allowRoot } from "../../agent/src/config.js";
import { canProject } from "../src/permissions.js";
import { hashPassword } from "../src/auth.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";
import { startMockIdp } from "./oidc-mock.js";

const pgUp = await postgresAvailable();

describe("permission matrix", () => {
  it("follows the specification", () => {
    expect(canProject("member", ["viewer"], "view")).toBe(true);
    expect(canProject("member", ["viewer"], "answer_questions")).toBe(false);
    expect(canProject("member", ["developer"], "run_steps")).toBe(true);
    expect(canProject("member", ["developer"], "approve_release")).toBe(false);
    expect(canProject("member", ["approver"], "approve_release")).toBe(true);
    expect(canProject("member", ["product_owner"], "approve_release")).toBe(false);
    expect(canProject("member", ["product_owner"], "confirm_checkpoints")).toBe(true);
    expect(canProject("member", [], "view")).toBe(false);
    expect(canProject("admin", [], "approve_release")).toBe(true);
  });
});

describe.skipIf(!pgUp)("platform (Postgres)", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  const tunnels: Tunnel[] = [];

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db);
  });
  afterAll(async () => {
    for (const t of tunnels) t.stop();
    await srv?.app.close();
    await env?.drop();
  });

  describe("login", () => {
    it("signs up, reads /api/me, logs out", async () => {
      const c = srv.client();
      const { orgId } = await c.signup("ana@example.com", { orgName: "Acme" });
      const me = await c.get("/api/me");
      expect(me.body.orgs).toEqual([{ id: orgId, name: "Acme", role: "owner" }]);
      await c.post("/api/auth/logout");
      expect((await c.get("/api/me")).status).toBe(401);
    });

    it("creates accounts only through OIDC", async () => {
      const r = await srv.client().post("/api/auth/signup", { email: "x@example.com", password: "correct horse battery", name: "x" });
      expect(r.status).toBe(403);
      expect((await srv.client().get("/api/auth/config")).body).toEqual({ oidc: { label: "Teste" } });
      const n = await env.db.one("SELECT count(*)::int AS n FROM users WHERE email = 'x@example.com'");
      expect(n.n).toBe(0);
    });

    it("logs the same OIDC identity back into the same account, without a password", async () => {
      const first = await srv.client().signup("carla@example.com");
      const again = srv.client();
      expect(await again.oidcLogin("carla@example.com")).toBe("/");
      expect((await again.get("/api/me")).body.user.id).toBe(first.userId);
      const row = await env.db.one("SELECT password_hash FROM users WHERE id = $1", [first.userId]);
      expect(row.password_hash).toBeNull();
      expect((await srv.client().post("/api/auth/login", { email: "carla@example.com", password: "anything at all" })).status).toBe(401);
    });

    it("refuses a callback that this browser did not start (login CSRF) and replays", async () => {
      const victim = srv.client();
      const attacker = srv.client();
      const start = await attacker.raw("GET", "/api/auth/oidc/start?login_hint=mallory@example.com");
      const atIdp = await fetch(start.headers.get("location")!, { redirect: "manual" });
      const callback = atIdp.headers.get("location")!;
      const v = await victim.raw("GET", callback);
      expect(v.headers.get("location")).toMatch(/^\/\?login_error=/);
      expect((await victim.get("/api/me")).status).toBe(401);
      // The real browser finishes once; the same callback a second time is refused.
      expect((await attacker.raw("GET", callback)).headers.get("location")).toBe("/");
      attacker.cookies.set("ap_oidc", new URL(callback).searchParams.get("state")!);
      expect((await attacker.raw("GET", callback)).headers.get("location")).toMatch(/^\/\?login_error=/);
    });

    it("refuses an e-mail the provider did not verify", async () => {
      srv.idp.identities.set("unverified@example.com", { email_verified: false });
      const end = await srv.client().oidcLogin("unverified@example.com");
      expect(decodeURIComponent(end)).toContain("não confirmou o e-mail");
      expect(await env.db.one("SELECT 1 FROM users WHERE email = 'unverified@example.com'")).toBeUndefined();
    });

    it("keeps password login for accounts made before OIDC, rate-limited, and links them by verified e-mail", async () => {
      const old = await env.db.one<{ id: string }>(
        "INSERT INTO users(email, name, password_hash) VALUES ('bruno@example.com', 'bruno', $1) RETURNING id",
        [await hashPassword("correct horse battery")],
      );
      const c = srv.client();
      expect((await c.post("/api/auth/login", { email: "bruno@example.com", password: "wrong password!" })).status).toBe(401);
      expect((await c.post("/api/auth/login", { email: "bruno@example.com", password: "correct horse battery" })).status).toBe(200);
      expect((await c.get("/api/me")).status).toBe(200);
      const g = srv.client();
      for (let i = 0; i < 10; i++) await g.post("/api/auth/login", { email: "nobody@example.com", password: "guess guess guess" });
      expect((await g.post("/api/auth/login", { email: "nobody@example.com", password: "guess guess guess" })).status).toBe(429);

      const sso = srv.client();
      expect(await sso.oidcLogin("bruno@example.com")).toBe("/");
      expect((await sso.get("/api/me")).body.user.id).toBe(old!.id);
      // A second identity with the same e-mail cannot take the account over.
      srv.idp.identities.set("bruno@example.com", { sub: "someone-else" });
      expect(decodeURIComponent(await srv.client().oidcLogin("bruno@example.com"))).toContain("outra identidade");
      srv.idp.identities.delete("bruno@example.com");
    });

    it("follows the sign-up policy and the allowed domains for new OIDC accounts", async () => {
      const closed = await startServer(env.db, { signup: "closed", oidc: srv.idp.options });
      try {
        expect(decodeURIComponent(await closed.client().oidcLogin("stranger@example.com"))).toContain("só por convite");
        // Existing accounts still get in.
        expect(await closed.client().oidcLogin("carla@example.com")).not.toContain("login_error");
      } finally {
        await closed.app.close();
      }
      const firstUser = await startServer(env.db, { signup: "first-user", oidc: srv.idp.options });
      try {
        expect(decodeURIComponent(await firstUser.client().oidcLogin("late@example.com"))).toContain("só por convite");
      } finally {
        await firstUser.app.close();
      }
      const idp = await startMockIdp();
      const domains = await startServer(env.db, { oidc: { ...idp.options, allowedDomains: ["acme.com"] } });
      try {
        expect(decodeURIComponent(await domains.client().oidcLogin("eve@gmail.com"))).toContain("domínio");
        expect(await domains.client().oidcLogin("dora@acme.com")).toBe("/");
      } finally {
        await domains.app.close();
        await idp.close();
      }
    });

    it("refuses cross-origin state changes", async () => {
      const r = await fetch(srv.base + "/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: JSON.stringify({ email: "a@b.co", password: "x" }),
      });
      expect(r.status).toBe(403);
    });
  });

  describe("isolation between organizations", () => {
    it("never shows another organization's data, through the API or the database", async () => {
      const a = srv.client();
      const { orgId: orgA } = await a.signup("owner-a@example.com", { orgName: "A" });
      const b = srv.client();
      const { orgId: orgB } = await b.signup("owner-b@example.com", { orgName: "B" });
      const proj = (await a.post(`/api/orgs/${orgA}/projects`, { key: "secret-app", name: "Secret" })).body;

      expect((await b.get(`/api/orgs/${orgA}`)).status).toBe(404);
      expect((await b.get(`/api/orgs/${orgA}/projects`)).status).toBe(404);
      expect((await b.get(`/api/orgs/${orgB}/projects/${proj.id}`)).status).toBe(404);
      expect((await b.put(`/api/orgs/${orgB}/machines/00000000-0000-0000-0000-000000000000/projects`, { projectIds: [proj.id] })).status).toBe(404);

      // Straight to the database as the app role: RLS filters by app.org_id.
      const seenByB = await env.db.tx(orgB, async (c) => (await c.query("SELECT id FROM projects")).rows);
      expect(seenByB).toEqual([]);
      const noOrg = await env.db.tx(null, async (c) => (await c.query("SELECT count(*)::int AS n FROM projects")).rows[0].n);
      expect(noOrg).toBe(0);
      await expect(
        env.db.tx(orgB, (c) => c.query("INSERT INTO projects(org_id, key, name, created_by) VALUES ($1,'x1','x',$2)", [orgA, null])),
      ).rejects.toThrow();
    });
  });

  describe("members, roles and projects", () => {
    let owner: Client;
    let orgId: string;
    let projectId: string;
    const users: Record<string, { c: Client; id: string }> = {};

    beforeAll(async () => {
      owner = srv.client();
      ({ orgId } = await owner.signup("po@example.com", { orgName: "Team" }));
      projectId = (await owner.post(`/api/orgs/${orgId}/projects`, { key: "todo", name: "Todo" })).body.id;
      for (const name of ["dev", "viewer", "approver", "outsider"]) {
        const inv = await owner.post(`/api/orgs/${orgId}/invites`, { email: `${name}@example.com` });
        expect(inv.status).toBe(201);
        const c = srv.client();
        const { userId } = await c.signup(`${name}@example.com`, { inviteToken: inv.body.token });
        users[name] = { c, id: userId };
      }
      for (const [name, role] of [["dev", "developer"], ["viewer", "viewer"], ["approver", "approver"]] as const) {
        expect((await owner.put(`/api/orgs/${orgId}/projects/${projectId}/members/${users[name]!.id}`, { roles: [role] })).status).toBe(200);
      }
    });

    it("an invite only works for its own e-mail", async () => {
      const inv = await owner.post(`/api/orgs/${orgId}/invites`, { email: "right@example.com" });
      const end = await srv.client().oidcLogin("wrong@example.com", { inviteToken: inv.body.token });
      expect(decodeURIComponent(end)).toContain("convite inválido");
      expect(await env.db.one("SELECT 1 FROM users WHERE email = 'wrong@example.com'")).toBeUndefined();
    });

    it("members only see projects they belong to", async () => {
      expect((await users.outsider!.c.get(`/api/orgs/${orgId}/projects`)).body).toEqual([]);
      expect((await users.outsider!.c.get(`/api/orgs/${orgId}/projects/${projectId}`)).status).toBe(404);
      expect((await users.viewer!.c.get(`/api/orgs/${orgId}/projects/${projectId}`)).body.myRoles).toEqual(["viewer"]);
    });

    it("only admins create projects and manage machines", async () => {
      expect((await users.dev!.c.post(`/api/orgs/${orgId}/projects`, { key: "x2", name: "x" })).status).toBe(403);
      expect((await users.dev!.c.post(`/api/orgs/${orgId}/pairing-codes`)).status).toBe(403);
      expect((await users.dev!.c.get(`/api/orgs/${orgId}/audit`)).status).toBe(403);
    });

    it("keeps at least one owner", async () => {
      const me = (await owner.get("/api/me")).body.user.id;
      expect((await owner.patch(`/api/orgs/${orgId}/members/${me}`, { role: "admin" })).status).toBe(409);
    });

    it("runs a step on the project's machine; questions follow project roles", async () => {
      const code = (await owner.post(`/api/orgs/${orgId}/pairing-codes`)).body.code;
      const cfg = allowRoot(await pair(srv.base, code), mkdtempSync(join(tmpdir(), "ap-ws-")));
      expect((await owner.put(`/api/orgs/${orgId}/machines/${cfg.agentId}/projects`, { projectIds: [projectId] })).status).toBe(200);

      const tunnel = new Tunnel({ config: cfg, executors: { echo: echoExecutor }, log: () => {}, minBackoffMs: 50 });
      tunnels.push(tunnel);
      tunnel.start();
      await until(() => srv.relay.isOnline(cfg.agentId));

      expect((await users.viewer!.c.post(`/api/orgs/${orgId}/projects/${projectId}/steps`, { type: "echo" })).status).toBe(403);
      const created = await users.dev!.c.post(`/api/orgs/${orgId}/projects/${projectId}/steps`, { type: "echo", input: { description: "tarefas" } });
      expect(created.status).toBe(201);
      const stepPath = `/api/orgs/${orgId}/projects/${projectId}/steps/${created.body.stepId}`;

      const ask = await until(async () => {
        const s = (await users.dev!.c.get(stepPath)).body;
        return s.asks.find((a: { answered: boolean }) => !a.answered);
      });
      const answer = { askId: ask.askId, answers: { "Seguimos com esta descrição?": "Sim" } };
      expect((await users.viewer!.c.post(`${stepPath}/answers`, answer)).status).toBe(403);
      expect((await users.outsider!.c.post(`${stepPath}/answers`, answer)).status).toBe(404);
      expect((await users.approver!.c.post(`${stepPath}/answers`, answer)).status).toBe(200);
      expect((await users.dev!.c.post(`${stepPath}/answers`, answer)).status).toBe(409);

      const done = await until(async () => {
        const s = (await users.viewer!.c.get(stepPath)).body;
        return s.state === "succeeded" && s;
      });
      expect(done.output).toEqual({ description: "tarefas", answer: "Sim" });

      const audit = (await owner.get(`/api/orgs/${orgId}/audit`)).body.map((e: { action: string }) => e.action);
      expect(audit).toEqual(expect.arrayContaining(["machine.paired", "step.created", "step.question_answered", "step.succeeded"]));
    });

    it("a revoked machine is disconnected and cannot come back", async () => {
      const code = (await owner.post(`/api/orgs/${orgId}/pairing-codes`)).body.code;
      const cfg = allowRoot(await pair(srv.base, code), mkdtempSync(join(tmpdir(), "ap-ws-")));
      const tunnel = new Tunnel({ config: cfg, executors: {}, log: () => {}, minBackoffMs: 50, maxBackoffMs: 100 });
      tunnels.push(tunnel);
      tunnel.start();
      await until(() => srv.relay.isOnline(cfg.agentId));
      expect((await owner.post(`/api/orgs/${orgId}/machines/${cfg.agentId}/revoke`)).status).toBe(200);
      await until(() => !srv.relay.isOnline(cfg.agentId));
      await new Promise((r) => setTimeout(r, 400));
      expect(srv.relay.isOnline(cfg.agentId)).toBe(false);
    });

    it("pairing codes are single use", async () => {
      const code = (await owner.post(`/api/orgs/${orgId}/pairing-codes`)).body.code;
      await pair(srv.base, code);
      await expect(pair(srv.base, code)).rejects.toThrow(/403/);
    });
  });
});
