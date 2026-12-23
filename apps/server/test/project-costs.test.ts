/**
 * The project's Custos tab: what its steps spent per day, model, stage, task,
 * release, person and provider, for a period against the one before.
 */
import { mkdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { modelLabel } from "../src/usage-cost.js";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer } from "./helpers.js";

describe("model names", () => {
  it("reads the family and version in any provider's spelling", () => {
    expect(modelLabel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelLabel("databricks-claude-sonnet-4-5-20250929")).toBe("Sonnet 4.5");
    expect(modelLabel("claude-opus-5")).toBe("Opus 5");
    expect(modelLabel("claude-3-5-haiku")).toBe("Haiku 3.5");
    expect(modelLabel("claude-haiku")).toBe("Haiku");
    expect(modelLabel("gpt-5")).toBeNull();
  });
});

const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("the Custos tab", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  let adminId: string;
  let member: Client;
  let memberId: string;
  let outsider: Client;
  let pid: string;
  let machine: string;
  let releaseId: string;
  const step = (by: string, usage: object, hoursAgo = 0, stage = "build", meta: object = {}) =>
    env.db.tx(pid, (c) =>
      c.query(
        "INSERT INTO steps(project_id, machine_id, type, stage, stage_meta, created_by, usage, finished_at) VALUES ($1,$2,'echo',$3,$4,$5,$6, now() - $7::int * interval '1 hour')",
        [pid, machine, stage, JSON.stringify(meta), by, JSON.stringify(usage), hoursAgo],
      ),
    );
  const spend = (input: number, output: number, cacheRead: number, cacheWrite: number, costUsd: number) => ({ input, output, cacheRead, cacheWrite, costUsd });

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { credentialProbe: async () => ({ ok: true, message: "ok" }) });
    admin = srv.client();
    member = srv.client();
    outsider = srv.client();
    adminId = (await admin.signup("admin@example.com")).userId;
    await makeAdmin(env.db, adminId);
    memberId = (await member.signup("membro@example.com")).userId;
    await outsider.signup("fora@example.com");
    pid = (await admin.post("/api/projects", { key: "loja", name: "Loja Online" })).body.id as string;
    expect((await admin.put(`/api/projects/${pid}/members/${memberId}`, { roles: ["viewer"] })).status).toBe(200);
    machine = (await env.db.one<{ id: string }>("INSERT INTO machines(hostname, public_key, paired_by) VALUES ('m', 'k', $1) RETURNING id", [adminId]))!.id;
    await env.db.tx(pid, async (c) => {
      releaseId = (await c.query("INSERT INTO releases(project_id, seq, title, plan_version, status) VALUES ($1, 1, 'MVP', 1, 'building') RETURNING id", [pid])).rows[0].id;
      const ms = (await c.query("INSERT INTO milestones(project_id, release_id, seq, title) VALUES ($1, $2, 1, 'Base') RETURNING id", [pid, releaseId])).rows[0].id;
      await c.query("INSERT INTO tasks(project_id, milestone_id, key, seq, title, status) VALUES ($1, $2, 'T-001', 1, 'Carrinho de compras', 'doing')", [pid, ms]);
    });
    // Today: a task with two models, paid by the admin on Databricks.
    await step(adminId, {
      costUsd: 3, tokens: 0, durationMs: 60_000, provider: "databricks", payer: adminId,
      byModel: { "databricks-claude-opus-5-5": spend(1000, 500, 8000, 500, 2.5), "databricks-claude-haiku-5-5": spend(1000, 0, 0, 0, 0.5) },
    }, 1, "build", { key: "T-001", releaseId: "" });
    // Yesterday-ish: the member paid a review on the subscription.
    await step(adminId, { costUsd: 1, durationMs: 30_000, provider: "subscription", payer: memberId, byModel: { "claude-sonnet-5-5": spend(100, 100, 0, 0, 1) } }, 30, "review", { releaseId: "x" });
    // From before the measurement, 10 days ago: totals only.
    await step(adminId, { costUsd: 4, tokens: 7000, models: ["claude-sonnet-4-5"] }, 24 * 10, "requirements");
    // 20 days ago, outside a 7-day period but inside the one before for 30.
    await step(adminId, { costUsd: 2, provider: "databricks", payer: adminId, byModel: { "databricks-claude-opus-5-5": spend(10, 10, 0, 0, 2) } }, 24 * 20);
    await env.db.tx(pid, (c) => c.query("UPDATE steps SET stage_meta = jsonb_set(stage_meta, '{releaseId}', to_jsonb($2::text)) WHERE project_id = $1 AND stage_meta ? 'key'", [pid, releaseId]));
  });
  afterAll(async () => {
    await srv?.app.close().catch(() => {});
    await env?.drop();
  });

  it("adds up the period per day, model, stage, task, release, person and provider", async () => {
    const r = (await admin.get(`/api/projects/${pid}/costs?days=7&tz=UTC`)).body;
    expect(r).toMatchObject({ days: 7, unit: "day", previous: 4 });
    expect(r.total).toMatchObject({ costUsd: 4, steps: 2, input: 2100, output: 600, cacheRead: 8000, cacheWrite: 500, durationMs: 90_000 });
    expect(r.series).toHaveLength(7);
    expect(r.series.at(-1).byFamily).toMatchObject({ Opus: 2.5, Haiku: 0.5 });
    expect(r.byModel.map((m: { label: string }) => m.label)).toEqual(["Opus 5.5", "Sonnet 5.5", "Haiku 5.5"]);
    expect(r.byModel[0]).toMatchObject({ family: "Opus", input: 1000, output: 500, cacheRead: 8000, cacheWrite: 500, costUsd: 2.5, steps: 1 });
    expect(r.byStage).toEqual([
      { key: "build", stage: "build", costUsd: 3, tokens: 11_000, steps: 1, tasks: 1, durationMs: 60_000 },
      { key: "review", stage: "review", costUsd: 1, tokens: 200, steps: 1, tasks: 0, durationMs: 30_000 },
    ]);
    expect(r.byTask).toEqual([{ key: "T-001", title: "Carrinho de compras", costUsd: 3, tokens: 11_000, steps: 1, tasks: 1, durationMs: 60_000 }]);
    expect(r.byRelease[0]).toMatchObject({ id: releaseId, seq: 1, title: "MVP", costUsd: 3 });
    // A release id that is not one leaves no name, and the query does not break.
    expect(r.byRelease[1]).toMatchObject({ id: "x", seq: null, title: null });
    expect(r.byPayer.map((p: { costUsd: number; name: string }) => [p.costUsd, !!p.name])).toEqual([[3, true], [1, true]]);
    expect(r.byProvider.map((p: { provider: string }) => p.provider)).toEqual(["databricks", "subscription"]);

    const month = (await admin.get(`/api/projects/${pid}/costs?days=30&tz=America/Sao_Paulo`)).body;
    expect(month.total.costUsd).toBe(10);
    expect(month.unmeasured).toEqual({ costUsd: 4, tokens: 7000 });
    expect(month.byModel.find((m: { label: string | null; family: string | null }) => m.label === null && m.family === null)).toMatchObject({ costUsd: 4 });
    const all = (await admin.get(`/api/projects/${pid}/costs?days=0`)).body;
    expect(all).toMatchObject({ days: 0, previous: null, total: { costUsd: 10, steps: 4 } });
    expect(all.series.length).toBeGreaterThanOrEqual(20);
  });

  it("opens a row into its tasks, adding up to the row", async () => {
    const open = async (by: string, key: string, days = 7) => (await admin.get(`/api/projects/${pid}/costs/tasks?${new URLSearchParams({ by, key, days: String(days), tz: "UTC" })}`)).body;
    const task = { key: "T-001", title: "Carrinho de compras", steps: 1 };
    // Only what this model spent on the task, not the whole step.
    expect(await open("model", "Haiku 5.5")).toMatchObject({ items: [{ ...task, costUsd: 0.5 }], more: 0, rest: null });
    expect(await open("stage", "build")).toMatchObject({ items: [{ ...task, costUsd: 3 }], rest: null });
    expect(await open("release", releaseId)).toMatchObject({ items: [{ ...task, costUsd: 3 }], rest: null });
    expect(await open("payer", memberId)).toMatchObject({ items: [], rest: { costUsd: 1, steps: 1 } });
    // The step from 20 days ago had no task: it closes the list of a longer period.
    expect(await open("provider", "databricks")).toMatchObject({ items: [task], rest: null });
    expect(await open("provider", "databricks", 30)).toMatchObject({ items: [task], rest: { costUsd: 2, steps: 1 } });
    // Steps from before the measurement answer for the empty key.
    expect(await open("model", "", 0)).toMatchObject({ items: [], rest: { costUsd: 4 } });
    expect((await admin.get(`/api/projects/${pid}/costs/tasks?by=constructor`)).status).toBe(400);
  });

  it("only people who see the project see its costs", async () => {
    expect((await member.get(`/api/projects/${pid}/costs`)).status).toBe(200);
    expect((await outsider.get(`/api/projects/${pid}/costs`)).status).toBe(404);
    expect((await outsider.get(`/api/projects/${pid}/costs/tasks?by=stage&key=build`)).status).toBe(404);
    expect((await new Client(srv.base).raw("GET", `/api/projects/${pid}/costs`)).status).toBe(401);
  });

  it("screens (with SHOTS=<dir>)", async () => {
    const shots = process.env.SHOTS;
    if (!shots) return;
    mkdirSync(shots, { recursive: true });
    // A fuller month for the pictures, over many tasks.
    await env.db.tx(pid, async (c) => {
      const ms = (await c.query("SELECT id FROM milestones WHERE project_id = $1", [pid])).rows[0].id;
      for (const [i, title] of ["Login com e-mail", "Busca de produtos", "Cálculo de frete por CEP", "Pagamento com Pix", "Página do pedido", "Avisos por e-mail", "Cupom de desconto", "Painel de vendas"].entries())
        await c.query("INSERT INTO tasks(project_id, milestone_id, key, seq, title, status) VALUES ($1, $2, $3, $4, $5, 'done')", [pid, ms, `T-00${i + 2}`, i + 2, title]);
    });
    for (let d = 0; d < 30; d++) {
      const k = 0.5 + Math.abs(Math.sin(d * 1.7)) * 1.5;
      await step(adminId, { durationMs: 400_000 * k, provider: "databricks", payer: adminId, byModel: {
        "databricks-claude-opus-5-5": spend(90_000 * k, 20_000 * k, 900_000 * k, 30_000 * k, 3.3 * k),
        "databricks-claude-haiku-5-5": spend(40_000 * k, 10_000 * k, 100_000 * k, 0, 0.15 * k),
      } }, d * 24 + 2, d % 3 ? "implement" : "qa_gate", d % 3 ? { key: `T-00${1 + (d % 9)}`, releaseId } : {});
      if (d % 2) await step(adminId, { durationMs: 200_000, provider: "subscription", payer: memberId, byModel: { "claude-sonnet-5-5": spend(120_000 * k, 30_000 * k, 600_000 * k, 0, 1.2 * k) } }, d * 24 + 5, "release_review");
    }
    await admin.post("/api/me/tips", { seen: ["welcome", "preflight", "tour"] });
    const { chromium } = await import(process.env.PW_PATH || "playwright");
    const browser = await chromium.launch();
    const u = new URL(srv.base);
    const views = [
      { name: "01-claro", theme: "light", lang: "pt-BR", viewport: { width: 1440, height: 1500 } },
      { name: "02-escuro-en", theme: "dark", lang: "en", viewport: { width: 1440, height: 1500 } },
      { name: "03-celular", theme: "light", lang: "pt-BR", viewport: { width: 390, height: 1400 } },
    ];
    for (const v of views) {
      const ctx = await browser.newContext({ viewport: v.viewport, deviceScaleFactor: 2, colorScheme: v.theme as never });
      await ctx.addCookies([...admin.cookies].map(([name, value]) => ({ name, value, domain: u.hostname, path: "/" })));
      await ctx.addInitScript((lang: string) => { localStorage.setItem("autopilot.lang", lang); }, v.lang);
      const page = await ctx.newPage();
      page.on("pageerror", (e: Error) => console.log("PAGEERROR", e.message));
      await page.goto(`${srv.base}/#/p/${pid}/costs`);
      await page.locator(".costs-cols").waitFor();
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${shots}/${v.name}.png`, fullPage: true });
      await page.locator("tr.row-link").first().click();
      await page.locator("#costsTasksDialog tbody tr").first().waitFor();
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${shots}/${v.name}-tarefas.png` });
      // A task opens over the list, and closing it goes back there.
      await page.locator("#costsTasksDialog tr.row-link").first().press("Enter");
      await page.locator("#taskDialog[open]").waitFor();
      await page.keyboard.press("Escape");
      expect(await page.locator("#taskDialog[open]").count()).toBe(0);
      expect(await page.locator("#costsTasksDialog[open]").count()).toBe(1);
      await ctx.close();
    }
    await browser.close();
  }, 120_000);
});
