/**
 * The plan usage in the top bar: readings from the runs' rate-limit events and
 * from Anthropic's usage endpoint, and that each person sees only their own.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PlanUsage } from "../src/plan-usage.js";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer } from "./helpers.js";

const TOKEN = "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-wxyz";
const event = (info: Record<string, unknown>) => ({ type: "rate_limit_event", rate_limit_info: info, uuid: "u", session_id: "s" }) as never;

describe("plan usage readings", () => {
  it("keeps each window from the runs' rate-limit events, as percentages", () => {
    const u = new PlanUsage({ fetch: async () => new Response(null, { status: 500 }) });
    const changed: string[] = [];
    u.onChange = (o) => changed.push(o);
    expect(u.get("o")).toBeNull();
    u.observe("o", { type: "assistant" } as never);
    expect(u.get("o")).toBeNull();
    u.observe("o", event({ status: "allowed", rateLimitType: "five_hour", utilization: 0.42, resetsAt: 1_900_000_000 }));
    u.observe("o", event({ status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.81 }));
    expect(u.get("o")).toMatchObject({
      fiveHour: { utilization: 42, resetsAt: new Date(1_900_000_000_000).toISOString() },
      sevenDay: { utilization: 81, resetsAt: null },
      limited: false,
    });
    expect(changed).toEqual(["o", "o"]);
    // The same reading again changes nothing.
    u.observe("o", event({ status: "allowed", rateLimitType: "five_hour", utilization: 0.42, resetsAt: 1_900_000_000 }));
    expect(changed).toHaveLength(2);
    // A refusal: the window is full until an allowed answer comes.
    u.observe("o", event({ status: "rejected", rateLimitType: "five_hour", utilization: 0.99 }));
    expect(u.get("o")).toMatchObject({ fiveHour: { utilization: 100 }, limited: true });
    u.observe("o", event({ status: "allowed", rateLimitType: "five_hour", utilization: 0.01 }));
    expect(u.get("o")).toMatchObject({ fiveHour: { utilization: 1 }, limited: false });
    expect(u.get("other")).toBeNull();
  });

  it("asks the usage endpoint at most every few minutes, and never again after a refusal", async () => {
    let now = 1_000_000;
    const asked: { url: string; auth: string | null; beta: string | null }[] = [];
    let answer: Response = Response.json({ five_hour: { utilization: 12.5, resets_at: "2030-01-01T10:00:00Z" }, seven_day: { utilization: 30, resets_at: null } });
    const u = new PlanUsage({
      baseUrl: "https://example.test/",
      now: () => now,
      fetch: async (url, init) => {
        const hd = new Headers(init?.headers);
        asked.push({ url: String(url), auth: hd.get("authorization"), beta: hd.get("anthropic-beta") });
        return answer;
      },
    });
    await u.refresh("o", TOKEN, "hint-a");
    expect(asked).toEqual([{ url: "https://example.test/api/oauth/usage", auth: `Bearer ${TOKEN}`, beta: "oauth-2025-04-20" }]);
    expect(u.get("o")).toMatchObject({ fiveHour: { utilization: 12.5, resetsAt: "2030-01-01T10:00:00Z" }, sevenDay: { utilization: 30 } });
    await u.refresh("o", TOKEN, "hint-a");
    expect(asked).toHaveLength(1);
    now += 5 * 60_000;
    answer = new Response("{}", { status: 403 });
    await u.refresh("o", TOKEN, "hint-a");
    now += 60 * 60_000;
    await u.refresh("o", TOKEN, "hint-a");
    expect(asked).toHaveLength(2);
    // The reading stays; a new token is asked again.
    expect(u.get("o")).toMatchObject({ fiveHour: { utilization: 12.5 } });
    answer = Response.json({ five_hour: { utilization: 100, resets_at: null } });
    await u.refresh("o", TOKEN, "hint-b");
    expect(asked).toHaveLength(3);
    expect(u.get("o")).toMatchObject({ fiveHour: { utilization: 100 }, limited: true });
  });
});

const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("GET /api/plan-usage", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  let adminId: string;
  let member: Client;
  let memberId: string;
  const usage = new PlanUsage({ fetch: async () => new Response(null, { status: 403 }) });

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { planUsage: usage, credentialProbe: async () => ({ ok: true, message: "ok" }) });
    admin = srv.client();
    member = srv.client();
    adminId = (await admin.signup("admin@example.com")).userId;
    await makeAdmin(env.db, adminId);
    memberId = (await member.signup("membro@example.com")).userId;
    expect((await admin.put("/api/me/claude-credential/token", { token: TOKEN })).status).toBe(200);
  });
  afterAll(async () => {
    await srv?.app.close().catch(() => {});
    await env?.drop();
  });

  it("shows each person their own subscription only", async () => {
    expect((await admin.get("/api/plan-usage")).body).toEqual({ configured: true, usage: null, autoResume: true });
    expect((await member.get("/api/plan-usage")).body).toEqual({ configured: false, usage: null, autoResume: true });

    // A run paid by the administrator reports the plan's state; only they see it.
    const run = (await srv.credentials.forUser(adminId))!;
    run.observe!(event({ status: "allowed", rateLimitType: "five_hour", utilization: 0.37 }));
    const seen = (await admin.get("/api/plan-usage")).body;
    expect(seen).toMatchObject({ configured: true, usage: { fiveHour: { utilization: 37 }, sevenDay: null, limited: false } });
    expect(JSON.stringify(seen)).not.toContain(TOKEN);
    expect((await member.get("/api/plan-usage")).body.usage).toBeNull();
    expect((await new Client(srv.base).raw("GET", "/api/plan-usage")).status).toBe(401);
  });

  it("each person switches \"Retomar sozinho\" for their own runs", async () => {
    expect((await admin.put("/api/plan-usage/auto-resume", { on: "no" })).status).toBe(400);
    expect((await admin.put("/api/plan-usage/auto-resume", { on: false })).body).toEqual({ autoResume: false });
    expect((await admin.get("/api/plan-usage")).body).toMatchObject({ autoResume: false });
    expect((await member.get("/api/plan-usage")).body).toMatchObject({ autoResume: true });
    expect((await srv.credentials.forUser(adminId))!.autoResume).toBe(false);
    await admin.put("/api/plan-usage/auto-resume", { on: true });
    expect((await srv.credentials.forUser(adminId))!.autoResume).toBe(true);
    expect(memberId).toBeTruthy();
  });
});

describe("Claude Code's per-window readings", () => {
  it("reads every window of unifiedWindows, keyed or listed, past 100% too", () => {
    const u = new PlanUsage({ fetch: async () => new Response(null, { status: 500 }) });
    // The event names no limiting window (nothing near a limit), but carries all of them.
    u.observe("o", event({ status: "allowed", unifiedWindows: { five_hour: { utilization: 0.18, resetsAt: 1_900_000_000, status: "allowed" }, seven_day: { utilization: 0.6 }, seven_day_opus: { utilization: 0.99 } } }));
    expect(u.get("o")).toMatchObject({ fiveHour: { utilization: 18, resetsAt: new Date(1_900_000_000_000).toISOString() }, sevenDay: { utilization: 60, resetsAt: null }, limited: false });
    u.observe("o", event({ status: "allowed", unifiedWindows: [{ rateLimitType: "seven_day", utilization: 1.04, resetsAt: 1_900_100_000 }] }));
    expect(u.get("o")).toMatchObject({ fiveHour: { utilization: 18 }, sevenDay: { utilization: 100 } });
  });
});
