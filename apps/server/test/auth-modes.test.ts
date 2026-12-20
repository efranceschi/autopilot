import { request } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isLoopback } from "../src/app.js";
import { freshDatabase, postgresAvailable, startServer } from "./helpers.js";

const pgUp = await postgresAvailable();

describe("isLoopback", () => {
  it("knows this machine's names and addresses", () => {
    for (const h of ["localhost", "127.0.0.1", "127.1.2.3", "::1", "[::1]", "::ffff:127.0.0.1"]) expect(isLoopback(h)).toBe(true);
    for (const h of ["0.0.0.0", "10.0.0.1", "example.com", "localhost.example.com", "", undefined]) expect(isLoopback(h)).toBe(false);
  });
});

describe.skipIf(!pgUp)("sign-in with e-mail and password for everyone (AUTOPILOT_AUTH=password)", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { auth: "password" });
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  it("asks for the first account, makes it the administrator, then never again", async () => {
    const c = srv.client();
    expect((await c.get("/api/auth/config")).body).toEqual({ mode: "password", oidc: null, setup: true, passkeys: true });
    // OIDC is off even with a provider configured.
    expect((await c.raw("GET", "/api/auth/oidc/start")).status).toBe(404);
    expect((await c.post("/api/auth/setup", { name: "Ana", email: "ana@example.com", password: "curta" })).status).toBe(400);
    expect((await c.post("/api/auth/setup", { name: "Ana", email: "Ana@Example.com", password: "uma senha boa" })).status).toBe(200);
    expect((await c.get("/api/me")).body).toMatchObject({ user: { email: "ana@example.com", isAdmin: true, guest: false }, auth: "password" });
    const late = srv.client();
    expect((await late.get("/api/auth/config")).body.setup).toBe(false);
    expect((await late.post("/api/auth/setup", { name: "Eva", email: "eva@example.com", password: "uma senha boa" })).status).toBe(409);

    await c.post("/api/auth/logout");
    expect((await c.post("/api/auth/guest/login", { email: "ana@example.com", password: "errada errada" })).status).toBe(401);
    expect((await c.post("/api/auth/guest/login", { email: "ana@example.com", password: "uma senha boa" })).status).toBe(200);
    expect((await c.put("/api/me/password", { current: "uma senha boa", password: "outra senha boa" })).status).toBe(200);
  });

  it("people the administrator adds are not guests, and set their password through the link", async () => {
    const admin = srv.client();
    await admin.post("/api/auth/guest/login", { email: "ana@example.com", password: "outra senha boa" });
    const made = await admin.post("/api/users/guests", { name: "Bruno", email: "bruno@example.com" });
    expect(made.status).toBe(201);
    expect((await admin.get(`/api/users/${made.body.id}`)).body).toMatchObject({ guest: false, signedIn: false });
    const token = new URL(made.body.link).searchParams.get("senha")!;
    const b = srv.client();
    expect((await b.post("/api/auth/password-link", { token, password: "senha do bruno" })).status).toBe(200);
    expect((await b.get("/api/me")).body.user).toMatchObject({ email: "bruno@example.com", guest: false });
    // A new password link works for anyone here, not just guests.
    expect((await admin.post(`/api/users/${made.body.id}/password-link`)).status).toBe(200);
  });

  it("someone invited to a project creates the account from the invite, with the invited e-mail", async () => {
    const admin = srv.client();
    await admin.post("/api/auth/guest/login", { email: "ana@example.com", password: "outra senha boa" });
    const projectId = (await admin.post("/api/projects", { key: "todo", name: "Todo" })).body.id;
    const inv = await admin.post(`/api/projects/${projectId}/invites`, { email: "carla@example.com", roles: ["developer"] });
    expect(inv.body.added).toBe(false);
    const c = srv.client();
    expect((await c.get(`/api/auth/invite?token=${inv.body.token}`)).body).toEqual({ email: "carla@example.com", hasAccount: false });
    expect((await c.get(`/api/auth/invite?token=${"x".repeat(43)}`)).status).toBe(404);
    expect((await c.post("/api/auth/invite", { token: inv.body.token, name: "Carla", password: "senha da carla" })).status).toBe(200);
    expect((await c.get("/api/me")).body.user).toMatchObject({ email: "carla@example.com", isAdmin: false });
    expect((await c.get(`/api/projects/${projectId}`)).status).toBe(200);
    // Used: neither the page nor a second account can take it again.
    expect((await srv.client().get(`/api/auth/invite?token=${inv.body.token}`)).status).toBe(404);
    expect((await srv.client().post("/api/auth/invite", { token: inv.body.token, name: "X", password: "outra senha" })).status).toBe(404);
  });
});

/** A GET with a chosen Host header (fetch would not send it). */
function getWithHost(base: string, path: string, host: string) {
  return new Promise<number>((resolve, reject) => {
    const u = new URL(path, base);
    request({ hostname: u.hostname, port: u.port, path: u.pathname, headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    })
      .on("error", reject)
      .end();
  });
}

describe.skipIf(!pgUp)("no sign-in on localhost (AUTOPILOT_AUTH=none)", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { auth: "none" });
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  it("every request is the same local administrator, made on first use", async () => {
    const a = await srv.client().get("/api/me");
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ user: { email: "local@localhost", name: "Admin", isAdmin: true }, auth: "none" });
    const b = await srv.client().get("/api/me");
    expect(b.body.user.id).toBe(a.body.user.id);
    expect(Number((await env.db.one<{ n: string }>("SELECT count(*) AS n FROM users"))!.n)).toBe(1);
    expect((await srv.client().post("/api/projects", { key: "todo", name: "Todo" })).status).toBe(201);
  });

  it("has nothing to sign in to and nobody to invite", async () => {
    const c = srv.client();
    expect((await c.post("/api/auth/guest/login", { email: "local@localhost", password: "qualquer coisa" })).status).toBe(404);
    expect((await c.post("/api/users/guests", { name: "X", email: "x@example.com" })).status).toBe(409);
    expect((await c.raw("GET", "/api/auth/oidc/start")).status).toBe(404);
  });

  it("refuses a request that names the server by another host (DNS rebinding)", async () => {
    expect(await getWithHost(srv.base, "/api/me", "evil.example.com")).toBe(403);
    expect(await getWithHost(srv.base, "/api/me", new URL(srv.base).host)).toBe(200);
  });
});
