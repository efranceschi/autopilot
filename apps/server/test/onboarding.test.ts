/**
 * First steps: the tips each person has seen (welcome, pre-flight checklist...) are kept on their account,
 * and /api/me says whether their model provider is saved, which the pre-flight checklist shows.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, freshDatabase, postgresAvailable, startServer } from "./helpers.js";

const TOKEN = "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-wxyz";
const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("first-time tips", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let one: Client;
  let two: Client;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { credentialProbe: async () => ({ ok: true, message: "ok" }) });
    one = srv.client();
    two = srv.client();
    await one.signup("um@example.com");
    await two.signup("dois@example.com");
  });
  afterAll(async () => {
    await srv?.app.close().catch(() => {});
    await env?.drop();
  });

  it("starts with nothing seen and no provider", async () => {
    expect((await one.get("/api/me")).body).toMatchObject({ tips: {}, provider: false });
  });

  it("keeps what each person saw, apart from the others", async () => {
    const r = await one.post("/api/me/tips", { seen: ["welcome", "route"] });
    expect(r.status).toBe(200);
    expect(Object.keys(r.body.tips).sort()).toEqual(["route", "welcome"]);
    expect(Object.keys((await one.get("/api/me")).body.tips).sort()).toEqual(["route", "welcome"]);
    expect((await two.get("/api/me")).body.tips).toEqual({});
    // Seeing a tip again keeps the first time.
    const first = r.body.tips.welcome;
    expect((await one.post("/api/me/tips", { seen: ["welcome"] })).body.tips.welcome).toBe(first);
  });

  it("shows everything again on reset and refuses odd names", async () => {
    expect((await one.post("/api/me/tips", { reset: true })).body.tips).toEqual({});
    expect((await one.post("/api/me/tips", { seen: ["Não vale!"] })).status).toBe(400);
    expect((await new Client(srv.base).raw("POST", "/api/me/tips", { seen: ["welcome"] })).status).toBe(401);
  });

  it("says when the person's provider is saved", async () => {
    expect((await one.put("/api/me/claude-credential/token", { token: TOKEN })).status).toBe(200);
    expect((await one.get("/api/me")).body.provider).toBe(true);
    expect((await two.get("/api/me")).body.provider).toBe(false);
  });
});
