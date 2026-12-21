import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentBuilt, pairAgent, pairOnly, type AgentHandle } from "./agent.js";
import { canProject } from "../src/permissions.js";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer, until } from "./helpers.js";
import { startMockIdp } from "./oidc-mock.js";

const pgUp = await postgresAvailable();

describe("permission matrix", () => {
  it("follows the specification", () => {
    expect(canProject(false, ["viewer"], "view")).toBe(true);
    expect(canProject(false, ["viewer"], "answer_questions")).toBe(false);
    expect(canProject(false, ["developer"], "run_steps")).toBe(true);
    expect(canProject(false, ["developer"], "approve_release")).toBe(false);
    expect(canProject(false, ["approver"], "approve_release")).toBe(true);
    expect(canProject(false, ["product_owner"], "approve_release")).toBe(false);
    expect(canProject(false, ["product_owner"], "confirm_checkpoints")).toBe(true);
    expect(canProject(false, [], "view")).toBe(false);
    expect(canProject(true, [], "approve_release")).toBe(true);
  });
});

describe.skipIf(!pgUp || !agentBuilt())("platform (Postgres)", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  const tunnels: AgentHandle[] = [];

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
    it("signs up, reads /api/me, logs out; the first account administers the server", async () => {
      const c = srv.client();
      const { userId } = await c.signup("ana@example.com");
      const me = await c.get("/api/me");
      expect(me.body).toEqual({ user: { id: userId, email: "ana@example.com", name: expect.any(String), isAdmin: true, guest: false }, auth: "oidc", strategies: expect.any(Object), tips: {}, provider: false, passkeys: 0, models: { strong: "claude-opus-5-5", medium: "claude-sonnet-5-5", fast: "claude-haiku-5-5" } });
      // Besides the account: the cut-offs in force (they name the quality levels on the new-project form),
      // the tips already seen and whether a model provider is saved (the pre-flight checklist),
      // how many passkeys they registered (the installed app offers one) and the real model of each level.
      expect(Object.keys(me.body)).toEqual(["user", "auth", "strategies", "tips", "provider", "passkeys", "models"]);
      await c.post("/api/auth/logout");
      expect((await c.get("/api/me")).status).toBe(401);
      // Later accounts are not administrators and start with no projects.
      const later = srv.client();
      expect((await later.signup("beto@example.com")).isAdmin).toBe(false);
      expect((await later.get("/api/projects")).body).toEqual([]);
    });

    it("creates accounts only through OIDC", async () => {
      const r = await srv.client().post("/api/auth/signup", { email: "x@example.com", password: "correct horse battery", name: "x" });
      expect(r.status).toBe(403);
      expect((await srv.client().get("/api/auth/config")).body).toEqual({ mode: "oidc", oidc: { label: "Teste" }, setup: false, passkeys: true });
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
      expect((await srv.client().post("/api/auth/login", { email: "carla@example.com", password: "anything at all" })).status).toBe(403);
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

    it("refuses password login even for accounts made before OIDC, and links them by verified e-mail", async () => {
      const old = await env.db.one<{ id: string }>(
        "INSERT INTO users(email, name, password_hash) VALUES ('bruno@example.com', 'bruno', 'scrypt$32768$8$1$c2FsdA$aGFzaA') RETURNING id",
      );
      const c = srv.client();
      expect((await c.post("/api/auth/login", { email: "bruno@example.com", password: "correct horse battery" })).status).toBe(403);
      expect((await c.get("/api/me")).status).toBe(401);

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
      const r = await fetch(srv.base + "/api/auth/logout", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: "{}",
      });
      expect(r.status).toBe(403);
    });
  });

  describe("isolation between projects", () => {
    it("never shows another project's data, through the API or the database", async () => {
      const a = srv.client();
      const { userId: aId } = await a.signup("owner-a@example.com");
      await makeAdmin(env.db, aId);
      const projA = (await a.post("/api/projects", { key: "secret-app", name: "Secret" })).body;
      const projB = (await a.post("/api/projects", { key: "other-app", name: "Other" })).body;
      const b = srv.client();
      const { userId: bId } = await b.signup("member-b@example.com");
      expect((await a.post(`/api/projects/${projB.id}/invites`, { email: "member-b@example.com", roles: ["product_owner"] })).body.added).toBe(true);

      expect((await b.get("/api/projects")).body.map((p: { id: string }) => p.id)).toEqual([projB.id]);
      expect((await b.get(`/api/projects/${projA.id}`)).status).toBe(404);
      expect((await b.get(`/api/projects/${projA.id}/lifecycle`)).status).toBe(404);
      expect((await b.post(`/api/projects/${projA.id}/invites`, { email: "x@example.com" })).status).toBe(404);
      expect((await b.put(`/api/projects/${projA.id}/members/${bId}`, { roles: ["viewer"] })).status).toBe(404);
      // The people picker: administrators see the server's people (and who is already in); a product owner does not,
      // and never for another project.
      const people = (await a.get(`/api/projects/${projB.id}/people`)).body;
      expect(people.find((x: any) => x.id === aId)).toMatchObject({ email: "owner-a@example.com", member: true });
      expect(people.find((x: any) => x.id === bId)).toMatchObject({ member: true });
      // Searched on the server by name or e-mail.
      expect((await a.get(`/api/projects/${projB.id}/people?q=owner-a`)).body.map((x: any) => x.id)).toEqual([aId]);
      expect((await a.get(`/api/projects/${projB.id}/people?q=${encodeURIComponent("%")}`)).body).toEqual([]);
      expect((await b.get(`/api/projects/${projB.id}/people`)).status).toBe(403);
      expect((await b.get(`/api/projects/${projA.id}/people`)).status).toBe(404);
      expect((await b.put(`/api/machines/00000000-0000-0000-0000-000000000000/projects`, { projectIds: [projA.id] })).status).toBe(403);

      // Straight to the database as the app role: RLS filters by app.project_id.
      const seenFromB = await env.db.tx(projB.id, async (c) => (await c.query("SELECT id FROM projects")).rows);
      expect(seenFromB).toEqual([{ id: projB.id }]);
      const membersSeen = await env.db.tx(projB.id, async (c) => (await c.query("SELECT DISTINCT project_id FROM project_memberships")).rows);
      expect(membersSeen).toEqual([{ project_id: projB.id }]);
      const noProject = await env.db.tx(null, async (c) => (await c.query("SELECT count(*)::int AS n FROM projects")).rows[0].n);
      expect(noProject).toBe(0);
      await expect(
        env.db.tx(projB.id, (c) => c.query("INSERT INTO project_memberships(project_id, user_id, role) VALUES ($1,$2,'viewer')", [projA.id, bId])),
      ).rejects.toThrow();
    });
  });

  describe("members, roles and projects", () => {
    let owner: Client;
    let ownerId: string;
    let projectId: string;
    const users: Record<string, { c: Client; id: string }> = {};

    beforeAll(async () => {
      owner = srv.client();
      ({ userId: ownerId } = await owner.signup("po@example.com"));
      await makeAdmin(env.db, ownerId);
      projectId = (await owner.post("/api/projects", { key: "todo", name: "Todo" })).body.id;
      for (const [name, role] of [["dev", "developer"], ["viewer", "viewer"], ["approver", "approver"]] as const) {
        const inv = await owner.post(`/api/projects/${projectId}/invites`, { email: `${name}@example.com`, roles: [role] });
        expect(inv.status).toBe(201);
        expect(inv.body.added).toBe(false);
        const c = srv.client();
        const { userId } = await c.signup(`${name}@example.com`, { inviteToken: inv.body.token });
        users[name] = { c, id: userId };
      }
      const outsider = srv.client();
      users.outsider = { c: outsider, id: (await outsider.signup("outsider@example.com")).userId };
      // Roles can also be set directly once the person has an account.
      expect((await owner.put(`/api/projects/${projectId}/members/${users.viewer!.id}`, { roles: ["viewer"] })).status).toBe(200);
    });

    it("an invite only works for its own e-mail", async () => {
      const inv = await owner.post(`/api/projects/${projectId}/invites`, { email: "right@example.com" });
      const end = await srv.client().oidcLogin("wrong@example.com", { inviteToken: inv.body.token });
      expect(decodeURIComponent(end)).toContain("convite inválido");
      expect(await env.db.one("SELECT 1 FROM users WHERE email = 'wrong@example.com'")).toBeUndefined();
    });

    it("members only see projects they belong to", async () => {
      expect((await users.outsider!.c.get("/api/projects")).body).toEqual([]);
      expect((await users.outsider!.c.get(`/api/projects/${projectId}`)).status).toBe(404);
      expect((await users.viewer!.c.get(`/api/projects/${projectId}`)).body.myRoles).toEqual(["viewer"]);
      const listed = (await users.dev!.c.get("/api/projects")).body;
      expect(listed.map((p: { key: string; my_roles: string[] }) => [p.key, p.my_roles])).toEqual([["todo", ["developer"]]]);
      // The list carries each project's state, so the page never loads a lifecycle per card.
      expect(listed[0]).toMatchObject({ phase: "conception", engine: "idle", decision: null });
    });

    it("only administrators invite people to a project", async () => {
      expect((await users.dev!.c.post(`/api/projects/${projectId}/invites`, { email: "z@example.com" })).status).toBe(403);
      expect((await users.outsider!.c.post(`/api/projects/${projectId}/invites`, { email: "z@example.com" })).status).toBe(404);
    });

    it("only administrators create projects, manage machines and people, and read the audit log", async () => {
      expect((await users.dev!.c.post("/api/projects", { key: "x2", name: "x" })).status).toBe(403);
      expect((await users.dev!.c.post("/api/pairing-codes")).status).toBe(403);
      expect((await users.dev!.c.get("/api/machines")).status).toBe(403);
      expect((await users.dev!.c.get("/api/audit")).status).toBe(403);
      expect((await users.dev!.c.get("/api/users")).status).toBe(403);
      expect((await users.dev!.c.patch(`/api/users/${users.dev!.id}`, { isAdmin: true })).status).toBe(403);
    });

    it("promotes and demotes administrators, but never leaves the server without one", async () => {
      const page = (await owner.get("/api/users")).body;
      const people = page.items as { email: string; isAdmin: boolean }[];
      expect(people.find((p) => p.email === "dev@example.com")?.isAdmin).toBe(false);
      expect(page.total).toBe(page.counts.all);
      // Searched by name or e-mail, and only the administrators.
      expect((await owner.get("/api/users?q=dev%40")).body.items.map((p: any) => p.email)).toEqual(["dev@example.com"]);
      expect((await owner.get("/api/users?filter=admins")).body.items.every((p: any) => p.isAdmin)).toBe(true);
      expect((await owner.get("/api/users?filter=nope")).status).toBe(400);
      expect((await owner.patch(`/api/users/${ownerId}`, { isAdmin: false })).status).toBe(409);
      expect((await owner.patch(`/api/users/${users.approver!.id}`, { isAdmin: true })).status).toBe(200);
      expect((await users.approver!.c.get("/api/me")).body.user.isAdmin).toBe(true);
      expect((await users.approver!.c.get("/api/audit")).status).toBe(200);
      expect((await owner.patch(`/api/users/${users.approver!.id}`, { isAdmin: false })).status).toBe(200);
      expect((await users.approver!.c.get("/api/audit")).status).toBe(403);
    });

    it("a disabled person is signed out and cannot sign back in", async () => {
      const c = srv.client();
      const { userId } = await c.signup("leaving@example.com");
      expect((await owner.patch(`/api/users/${userId}`, { disabled: true })).status).toBe(200);
      expect((await c.get("/api/me")).status).toBe(401);
      expect(decodeURIComponent(await srv.client().oidcLogin("leaving@example.com"))).toContain("conta desativada");
    });

    it("runs a step on the project's agent, in the project's folder; questions follow project roles", async () => {
      const code = (await owner.post(`/api/pairing-codes`)).body.code;
      const root = realpathSync(mkdtempSync(join(tmpdir(), "ap-ws-")));
      const cfg = await pairAgent(srv.base, code, root);
      // The project chooses its agent and its folder there; only administrators do it.
      const agentPath = `/api/projects/${projectId}/agent`;
      expect((await users.dev!.c.put(agentPath, { machineId: cfg.agentId, path: "clientes/loja" })).status).toBe(403);
      expect((await owner.put(agentPath, { machineId: cfg.agentId, path: "../fora" })).status).toBe(400);
      // A folder of its own: never the whole shared folder.
      for (const path of [null, "", ".", "/"]) expect((await owner.put(agentPath, { machineId: cfg.agentId, path })).status).toBe(400);
      expect((await owner.put(agentPath, { machineId: cfg.agentId, path: " clientes/loja " })).status).toBe(200);
      expect((await users.viewer!.c.get(agentPath)).body.agent).toMatchObject({ id: cfg.agentId, path: "clientes/loja" });
      const listed = (await owner.get(`/api/machines`)).body.find((m: { id: string }) => m.id === cfg.agentId);
      expect(listed.project_ids).toEqual([projectId]);
      expect(listed.projects).toEqual([{ id: projectId, key: "todo", name: "Todo", path: "clientes/loja" }]);
      expect(listed.project_paths).toEqual({ [projectId]: "clientes/loja" });
      // The projects list shows each project's agent and whether it is connected.
      const agentOf = async () => (await users.viewer!.c.get(`/api/projects`)).body.find((p: { id: string }) => p.id === projectId).agent;
      expect(await agentOf()).toMatchObject({ id: cfg.agentId, online: false });

      const tunnel = cfg;
      tunnels.push(tunnel);
      tunnel.start();
      await until(() => srv.relay.isOnline(cfg.agentId));
      expect(await agentOf()).toMatchObject({ id: cfg.agentId, online: true });

      // Another project on the same agent never takes this one's folder, nor a folder inside or around it.
      const other = (await owner.post("/api/projects", { key: "vizinho", name: "Vizinho" })).body;
      const otherPath = `/api/projects/${other.id}/agent`;
      expect((await owner.put(otherPath, { machineId: cfg.agentId, path: root })).body.error).toMatch(/pasta liberada/);
      expect((await owner.put(otherPath, { machineId: cfg.agentId, path: join(root, "clientes", "loja") })).body.error).toBe("a pasta já é do projeto Todo");
      expect((await owner.put(otherPath, { machineId: cfg.agentId, path: "clientes/loja/api" })).body.error).toBe("a pasta está dentro da pasta do projeto Todo");
      expect((await owner.put(otherPath, { machineId: cfg.agentId, path: "clientes", check: true })).body.error).toBe("a pasta contém a pasta do projeto Todo");
      expect((await owner.put(otherPath, { machineId: cfg.agentId, path: "clientes/vizinho" })).status).toBe(200);
      // A new project comes with its agent and folder: checked first, then created with both.
      const fresh = { key: "praca", name: "Praça", machineId: cfg.agentId };
      expect((await owner.post("/api/projects", { ...fresh, path: "clientes/loja/x", check: true })).body.error).toBe("a pasta está dentro da pasta do projeto Todo");
      expect((await owner.post("/api/projects", { ...fresh, key: "todo", path: "praca", check: true })).status).toBe(409);
      expect((await owner.post("/api/projects", { ...fresh, path: "praca", check: true })).body).toEqual({ ok: true });
      expect((await owner.get("/api/projects")).body.some((p: { key: string }) => p.key === "praca")).toBe(false);
      const praca = (await owner.post("/api/projects", { ...fresh, path: " praca/ " })).body;
      expect((await owner.get(`/api/projects/${praca.id}/agent`)).body.agent).toMatchObject({ id: cfg.agentId, path: "praca" });
      expect((await owner.post("/api/projects", { ...fresh, key: "praca2", path: "praca" })).body.error).toBe("a pasta já é do projeto Praça");
      expect((await owner.req("DELETE", `/api/projects/${praca.id}`)).status).toBeLessThan(300);
      // An older project left on the whole shared folder does not start, nor go on, until it has a folder.
      await env.db.pool.query("UPDATE machine_projects SET path = NULL WHERE project_id = $1", [other.id]);
      const start = await owner.post(`/api/projects/${other.id}/lifecycle/start`, { idea: "um site da vizinhança" });
      expect(start.status).toBe(409);
      expect(start.body).toMatchObject({ noFolder: true, error: expect.stringMatching(/pasta própria/) });
      expect((await owner.post(`/api/projects/${other.id}/lifecycle/resume`)).body.noFolder).toBe(true);
      expect((await owner.put(otherPath, { machineId: null })).status).toBe(200);

      // Choosing the folder: the agent's folders are suggested, a new one is created only when asked.
      const folders = `/api/machines/${cfg.agentId}/folders`;
      mkdirSync(join(root, "existente"));
      expect((await users.dev!.c.get(folders)).status).toBe(403);
      expect((await owner.get(folders)).body).toMatchObject({ root, exists: true, folders: ["existente"] });
      expect((await owner.get(`${folders}?path=nova`)).body).toMatchObject({ exists: false, folders: [] });
      expect(existsSync(join(root, "nova"))).toBe(false);
      expect((await owner.get(`${folders}?path=/etc`)).status).toBe(403);
      expect((await owner.get(`${folders}?path=../fora`)).status).toBe(400);
      expect((await users.dev!.c.post(folders, { path: "nova" })).status).toBe(403);
      expect((await owner.post(folders, { path: "nova/app" })).body).toMatchObject({ exists: true, created: true, path: join(root, "nova", "app") });
      expect(existsSync(join(root, "nova", "app"))).toBe(true);

      expect((await users.viewer!.c.post(`/api/projects/${projectId}/steps`, { type: "echo" })).status).toBe(403);
      const created = await users.dev!.c.post(`/api/projects/${projectId}/steps`, { type: "echo", input: { description: "tarefas" } });
      expect(created.status).toBe(201);
      const stepPath = `/api/projects/${projectId}/steps/${created.body.stepId}`;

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

      // A long log comes as its latest lines; older ones by page; lists carry only a few.
      const before = done.eventCount as number;
      await env.db.tx(projectId, (c) =>
        c.query(
          `INSERT INTO step_events(project_id, step_id, seq, kind, text)
             SELECT $1, $2, $3 + g, 'log', 'linha ' || g FROM generate_series(1, 1000) g`,
          [projectId, created.body.stepId, 100000],
        ),
      );
      const long = (await users.viewer!.c.get(stepPath)).body;
      expect(long.eventCount).toBe(before + 1000);
      expect(long.events.length).toBe(300);
      expect(long.events.at(-1).text).toBe("linha 1000");
      const older = (await users.viewer!.c.get(`${stepPath}/events?before=${long.events[0].seq}&limit=500`)).body.events;
      expect(older.length).toBe(500);
      expect(older.at(-1).seq).toBe(long.events[0].seq - 1);
      expect((await users.outsider!.c.get(`${stepPath}/events?before=1`)).status).toBe(404);
      const inList = (await users.viewer!.c.get(`/api/projects/${projectId}/steps?limit=5`)).body.items.find((x: any) => x.stepId === created.body.stepId);
      expect(inList.events.length).toBe(30);
      expect(existsSync(join(root, "clientes", "loja"))).toBe(true);
      expect(existsSync(join(root, "todo"))).toBe(false);

      const audit = (await owner.get(`/api/audit`)).body.map((e: { action: string }) => e.action);
      expect(audit).toEqual(expect.arrayContaining(["machine.paired", "machine.folder_created", "step.created", "step.question_answered", "step.succeeded"]));
    });

    it("a revoked machine is disconnected and cannot come back", async () => {
      const code = (await owner.post(`/api/pairing-codes`)).body.code;
      const cfg = await pairAgent(srv.base, code, mkdtempSync(join(tmpdir(), "ap-ws-")));
      const tunnel = cfg;
      tunnels.push(tunnel);
      tunnel.start();
      await until(() => srv.relay.isOnline(cfg.agentId));
      expect((await owner.post(`/api/machines/${cfg.agentId}/revoke`)).status).toBe(200);
      await until(() => !srv.relay.isOnline(cfg.agentId));
      await new Promise((r) => setTimeout(r, 400));
      expect(srv.relay.isOnline(cfg.agentId)).toBe(false);
    });

    it("an administrator removes a machine: it leaves the list, is disconnected and loses its projects", async () => {
      const code = (await owner.post(`/api/pairing-codes`)).body.code;
      const cfg = await pairAgent(srv.base, code, mkdtempSync(join(tmpdir(), "ap-ws-")));
      tunnels.push(cfg);
      expect((await owner.put(`/api/machines/${cfg.agentId}/projects`, { projectIds: [projectId] })).status).toBe(200);
      cfg.start();
      await until(() => srv.relay.isOnline(cfg.agentId));
      expect((await users.dev!.c.req("DELETE", `/api/machines/${cfg.agentId}`)).status).toBe(403);
      expect((await owner.req("DELETE", `/api/machines/${cfg.agentId}`)).status).toBe(200);
      await until(() => !srv.relay.isOnline(cfg.agentId));
      const list = (await owner.get(`/api/machines`)).body;
      expect(list.map((m: { id: string }) => m.id)).not.toContain(cfg.agentId);
      expect((await owner.put(`/api/machines/${cfg.agentId}/projects`, { projectIds: [] })).status).toBe(404);
      expect((await owner.req("DELETE", `/api/machines/${cfg.agentId}`)).status).toBe(404);
      await new Promise((r) => setTimeout(r, 400));
      expect(srv.relay.isOnline(cfg.agentId)).toBe(false);
      const audit = (await owner.get(`/api/audit`)).body.map((e: { action: string }) => e.action);
      expect(audit).toContain("machine.removed");
    });

    it("pairing codes are single use", async () => {
      const code = (await owner.post(`/api/pairing-codes`)).body.code;
      await pairOnly(srv.base, code);
      await expect(pairOnly(srv.base, code)).rejects.toThrow(/403/);
    });
  });
});
