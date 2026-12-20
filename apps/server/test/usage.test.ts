/**
 * Tokens and money for every provider: prices per model, a run's spend per
 * model (a resumed session counts from its start), and the top bar's usage
 * button with each person's monthly reference.
 */
import { posix } from "node:path";
import { mkdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { listPrice, priceTokens, roundSpend, spendOf } from "../src/usage-cost.js";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer } from "./helpers.js";

let rounds: unknown[][] = [];
vi.mock("@anthropic-ai/claude-agent-sdk", async (orig) => {
  const real = await orig<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return {
    ...real,
    query: () => {
      const msgs = rounds.shift() ?? [];
      return (async function* () {
        for (const m of msgs) yield m;
      })();
    },
  };
});
const { runClaude } = await import("../src/runner/claude.js");
import type { StepContext } from "../src/runner/executor.js";

describe("prices", () => {
  it("reads the family and version in any provider's spelling", () => {
    expect(listPrice("claude-opus-5-5")).toEqual([4, 5, 0.2, 20]);
    expect(listPrice("databricks-claude-opus-4-5")).toEqual([5, 6.25, 0.5, 25]);
    expect(listPrice("claude-sonnet-4-5-20250929")).toEqual([3, 3.75, 0.3, 15]);
    expect(listPrice("databricks-claude-sonnet-5-5")).toEqual([2, 2.5, 0.1, 10]);
    expect(listPrice("claude-3-5-haiku")).toEqual([0.8, 1, 0.08, 4]);
    expect(listPrice("claude-haiku")).toEqual([0.1, 0.125, 0.01, 0.5]);
    expect(listPrice("gpt-5")).toBeNull();
    expect(priceTokens("claude-opus-5-5", { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 })).toBeCloseTo(29.2);
  });

  it("takes Claude Code's price when it knew the model, ours when it guessed, times the adjustment", () => {
    const s = spendOf({
      "claude-opus-5-5": { inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.5 },
      "databricks-claude-sonnet-5-5": { inputTokens: 1e6, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 9, costBasis: "unknown" },
    }, 0.5);
    expect(s["claude-opus-5-5"]).toEqual({ input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, costUsd: 0.25 });
    expect(s["databricks-claude-sonnet-5-5"]!.costUsd).toBeCloseTo(1);
  });

  it("a resumed session's count includes the earlier rounds: only what grew is new", () => {
    const a = { m: { input: 10, output: 5, cacheRead: 100, cacheWrite: 0, costUsd: 1 } };
    const b = { m: { input: 15, output: 9, cacheRead: 300, cacheWrite: 2, costUsd: 1.5 }, h: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0.1 } };
    expect(roundSpend(b, a)).toEqual({ m: { input: 5, output: 4, cacheRead: 200, cacheWrite: 2, costUsd: 0.5 }, h: b.h });
    // A count that went down started over: all of it is new.
    expect(roundSpend(a, b)).toBe(a);
    expect(roundSpend(a, undefined)).toBe(a);
  });
});

describe("a run's spend", () => {
  const init = { type: "system", subtype: "init", session_id: "sess-1", mcp_servers: [], claude_code_version: "x", model: "databricks-claude-opus-5-5", apiKeySource: "none" };
  const result = (o: Record<string, unknown>) => ({ type: "result", total_cost_usd: 0, duration_ms: 1000, num_turns: 2, is_error: false, ...o });
  const mu = (input: number, cost: number) => ({ "databricks-claude-opus-5-5": { inputTokens: input, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: cost } });
  const ctx = {
    step: { limits: { maxTurns: 5 } },
    machine: { call: async () => { throw new Error("no file"); } },
    cwd: "/w",
    path: posix,
    signal: new AbortController().signal,
    emit: () => {},
    claudeCredential: async () => ({ source: "databricks", kind: "databricks", userId: "u-1", priceFactor: 0.8, env: {}, dispose: async () => {} }),
    idle: async () => {},
  } as unknown as StepContext;

  it("prices a gateway's tokens per model and says who paid, across resumed rounds", async () => {
    rounds = [
      [init, result({ subtype: "error_max_turns", is_error: true, modelUsage: mu(1000, 1) })],
      [init, result({ subtype: "success", structured_output: { ok: true }, modelUsage: mu(3000, 3) })],
    ];
    const out = await runClaude(ctx, "faça", z.object({ ok: z.boolean() }), { tools: [], autoAnswer: true });
    expect(out.usage).toMatchObject({
      provider: "databricks",
      payer: "u-1",
      tokens: 3000,
      byModel: { "databricks-claude-opus-5-5": { input: 3000, costUsd: expect.closeTo(2.4, 5) } },
    });
    expect(out.usage.costUsd).toBeCloseTo(2.4);
  });
});

const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("the usage button", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  let adminId: string;
  let member: Client;
  let memberId: string;
  let pid: string;
  let machine: string;
  const step = (by: string, usage: object, ago = 0, stage = "build") =>
    env.db.tx(pid, (c) =>
      c.query("INSERT INTO steps(project_id, machine_id, type, stage, created_by, usage, finished_at) VALUES ($1,$2,'echo',$3,$4,$5, now() - $6::int * interval '1 hour')", [
        pid, machine, stage, by, JSON.stringify(usage), ago,
      ]),
    );

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { credentialProbe: async () => ({ ok: true, message: "ok" }) });
    admin = srv.client();
    member = srv.client();
    adminId = (await admin.signup("admin@example.com")).userId;
    await makeAdmin(env.db, adminId);
    memberId = (await member.signup("membro@example.com")).userId;
    pid = (await admin.post("/api/projects", { key: "uso", name: "Uso" })).body.id as string;
    machine = (await env.db.one<{ id: string }>("INSERT INTO machines(hostname, public_key, paired_by) VALUES ('m', 'k', $1) RETURNING id", [adminId]))!.id;
    const opus = { input: 1000, output: 1000, cacheRead: 8000, cacheWrite: 0, costUsd: 2 };
    await step(adminId, { costUsd: 2, tokens: 10_000, provider: "databricks", payer: adminId, byModel: { "databricks-claude-opus-5-5": opus } });
    await step(adminId, { costUsd: 0.5, tokens: 500, provider: "subscription", payer: adminId, byModel: { "claude-haiku-5-5": { input: 500, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.5 } } }, 30);
    // From before the measurement: totals only.
    await step(adminId, { costUsd: 0, tokens: 7000, models: ["claude-sonnet-5-5"] }, 24 * 5);
    // The member paid this one.
    await step(adminId, { costUsd: 9, tokens: 100, provider: "litellm", payer: memberId, byModel: { "claude-sonnet-5-5": { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 9 } } });
  });
  afterAll(async () => {
    await srv?.app.close().catch(() => {});
    await env?.drop();
  });

  it("shows today's spend, per provider, project and model, and only the steps the person paid", async () => {
    const r = (await admin.get("/api/usage?days=1&tz=UTC")).body;
    expect(r.today).toEqual({ costUsd: 2, tokens: 10_000 });
    expect(r.total).toEqual({ costUsd: 2, tokens: 10_000, cacheRead: 8000 });
    expect(r.byProvider).toEqual([{ provider: "databricks", label: "Databricks", estimated: true, costUsd: 2, tokens: 10_000 }]);
    expect(r.byProject).toEqual([{ id: pid, name: "Uso", costUsd: 2, tokens: 10_000 }]);
    expect(r.byModel).toEqual([{ family: "Opus", costUsd: 2, tokens: 10_000 }]);
    expect(r.daily).toHaveLength(7);
    expect(r.daily.at(-1)).toMatchObject({ costUsd: 2 });
    expect(r.month).toMatchObject({ limitUsd: null });

    const week = (await admin.get("/api/usage?days=7&tz=America/Sao_Paulo")).body;
    expect(week.total.costUsd).toBe(2.5);
    expect(week.total.tokens).toBe(17_500);
    expect(week.byProvider.map((x: { provider: string | null }) => x.provider)).toEqual(["databricks", "subscription", null]);
    expect(week.byModel.map((x: { family: string }) => x.family)).toEqual(["Opus", "Haiku", "Sonnet"]);

    const theirs = (await member.get("/api/usage?days=1")).body;
    expect(theirs.total.costUsd).toBe(9);
    expect(theirs.canSeeEveryone).toBe(false);
    // Only administrators see everyone's.
    expect((await member.get("/api/usage?days=1&who=all")).body.everyone).toBe(false);
    const all = (await admin.get("/api/usage?days=1&who=all")).body;
    expect(all).toMatchObject({ everyone: true, total: { costUsd: 11 } });
    expect((await new Client(srv.base).raw("GET", "/api/usage")).status).toBe(401);
  });

  it("each person sets a monthly reference and sees how much of it is used", async () => {
    expect((await member.put("/api/me/usage-limit", { limitUsd: -1 })).status).toBe(400);
    expect((await member.put("/api/me/usage-limit", { limitUsd: 1500 })).body).toEqual({ limitUsd: 1500 });
    expect((await member.get("/api/usage")).body.month).toEqual({ costUsd: 9, limitUsd: 1500 });
    expect((await admin.get("/api/usage")).body.month.limitUsd).toBeNull();
    expect((await member.put("/api/me/usage-limit", { limitUsd: null })).body).toEqual({ limitUsd: null });
  });

  it("a gateway's price adjustment is kept and reaches its runs", async () => {
    expect((await member.put("/api/me/claude-credential", { kind: "litellm", token: "sk-litellm-1", baseUrl: "https://gw.example.com" })).status).toBe(200);
    expect((await member.put("/api/me/claude-credential/price-adjust", { pct: 5000 })).status).toBe(400);
    expect((await member.put("/api/me/claude-credential/price-adjust", { pct: -25 })).body).toMatchObject({ priceAdjustPct: -25 });
    expect((await srv.credentials.forUser(memberId))!.priceFactor).toBe(0.75);
  });

  it("the project's budget counts every provider's money", async () => {
    const spent = await env.db.tx(pid, async (c) => Number((await c.query("SELECT sum(cost_usd) AS n FROM step_costs WHERE project_id = $1", [pid])).rows[0].n));
    expect(spent).toBe(11.5);
  });

  it("screens (with SHOTS=<dir>)", async () => {
    const shots = process.env.SHOTS;
    if (!shots) return;
    mkdirSync(shots, { recursive: true });
    // A fuller week for the pictures: two projects, three providers, a reference.
    const pid2 = (await admin.post("/api/projects", { key: "loja", name: "Loja Online" })).body.id as string;
    await env.db.tx(pid2, (c) => c.query("INSERT INTO machine_projects(machine_id, project_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [machine, pid2]).catch(() => {}));
    const m = (input: number, cr: number, cost: number) => ({ input, output: Math.round(input / 4), cacheRead: cr, cacheWrite: Math.round(input / 3), costUsd: cost });
    for (let d = 0; d < 7; d++) {
      const k = [0.6, 1.1, 0.4, 1.6, 2, 1.3, 0.7][6 - d]!;
      await step(adminId, { costUsd: 4 * k, provider: "databricks", payer: adminId, byModel: { "databricks-claude-opus-5-5": m(90_000 * k, 900_000 * k, 3.3 * k), "databricks-claude-haiku-5-5": m(40_000 * k, 100_000 * k, 0.1 * k) } }, d * 24 + 1);
      await env.db.tx(pid2, (c) => c.query("INSERT INTO steps(project_id, machine_id, type, stage, created_by, usage, finished_at) VALUES ($1,$2,'echo','build',$3,$4, now() - $5::int * interval '1 hour')", [
        pid2, machine, adminId, JSON.stringify({ costUsd: 2 * k, provider: "subscription", payer: adminId, byModel: { "claude-sonnet-5-5": m(120_000 * k, 1_000_000 * k, 2 * k) } }), d * 24 + 2,
      ]));
    }
    await admin.put("/api/me/usage-limit", { limitUsd: 1500 });
    await admin.post("/api/me/tips", { seen: ["welcome", "preflight", "tour"] });
    const { chromium } = await import(process.env.PW_PATH || "playwright");
    const browser = await chromium.launch();
    const u = new URL(srv.base);
    const views = [
      { name: "01-claro", theme: "light", lang: "pt-BR", viewport: { width: 1280, height: 900 } },
      { name: "02-escuro", theme: "dark", lang: "pt-BR", viewport: { width: 1280, height: 900 } },
      { name: "03-ingles", theme: "dark", lang: "en", viewport: { width: 1280, height: 900 } },
      { name: "04-celular", theme: "light", lang: "pt-BR", viewport: { width: 390, height: 800 } },
    ];
    for (const v of views) {
      const ctx = await browser.newContext({ viewport: v.viewport, deviceScaleFactor: 2, colorScheme: v.theme as never });
      await ctx.addCookies([...admin.cookies].map(([name, value]) => ({ name, value, domain: u.hostname, path: "/" })));
      await ctx.addInitScript((lang: string) => localStorage.setItem("autopilot.lang", lang), v.lang);
      const page = await ctx.newPage();
      page.on("pageerror", (e: Error) => console.log("PAGEERROR", e.message));
      await page.goto(`${srv.base}/#/`);
      await page.waitForSelector("#usage:not([hidden])");
      await page.screenshot({ path: `${shots}/${v.name}-barra.png`, clip: { x: 0, y: 0, width: v.viewport.width, height: 64 } });
      await page.keyboard.press("Escape");
      await page.click("#usageBtn");
      await page.locator(".usage-list").first().waitFor();
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${shots}/${v.name}-painel.png` });
      await ctx.close();
    }
    await browser.close();
  }, 120_000);
});
