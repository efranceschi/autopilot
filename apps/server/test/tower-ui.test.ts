/**
 * The side menu as tall as the window, the Painel as a control tower (one strip per project) and the index of
 * Administração. Needs a browser: PW_PATH says where Playwright is, SHOTS where the screenshots go.
 */
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer } from "./helpers.js";

const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("control tower", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, machineId: string;
  const ids: Record<string, string> = {};
  const project = async (key: string, name: string, set: { engine?: string; phase?: string; note?: string; paused?: boolean }) => {
    const id = (ids[key] = (await owner.post("/api/projects", { key, name })).body.id as string);
    await env.db.tx(id, (c) => c.query("UPDATE projects SET engine = $2, phase = $3, engine_note = $4, settings = settings || $5, lifecycle_started_at = now() - interval '2 days' WHERE id = $1",
      [id, set.engine ?? "idle", set.phase ?? "conception", set.note ?? null, JSON.stringify(set.paused ? { paused: { now: true } } : {})]));
    return id;
  };
  const step = (id: string, type: string, state = "dispatched") => env.db.tx(id, async (c) =>
    (await c.query("INSERT INTO steps(project_id, machine_id, type, state) VALUES ($1, $2, $3, $4) RETURNING id", [id, machineId, type, state])).rows[0].id as string);
  const ask = (id: string, stepId: string, askId: string, question: string) => env.db.tx(id, (c) =>
    c.query("INSERT INTO step_asks(project_id, step_id, ask_id, kind, payload) VALUES ($1, $2, $3, 'question', $4)",
      [id, stepId, askId, JSON.stringify({ questions: [{ question, header: "Pagamento", options: [{ label: "Pix", description: "" }, { label: "Cartão", description: "" }] }] })]));

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db);
    owner = srv.client();
    await makeAdmin(env.db, (await owner.signup("dono@example.com")).userId);
    await owner.post("/api/me/tips", { seen: ["welcome", "preflight", "tour", "route"] });
    machineId = (await env.db.pool.query("INSERT INTO machines(hostname, public_key) VALUES ('oficina', 'x') RETURNING id")).rows[0].id;
    const shop = await project("loja", "Loja Virtual", { engine: "waiting", phase: "construction" });
    await ask(shop, await step(shop, "interview", "waiting"), "q1", "Como o cliente paga?");
    await ask(shop, await step(shop, "write_plan", "waiting"), "q1", "Quantas releases?");
    await project("clinica", "Agenda da Clínica", { engine: "blocked", phase: "quality", note: "permissão negada" });
    await project("frota", "Controle de Frota", { engine: "running", phase: "construction", paused: true });
    await step(await project("blog", "Blog da Empresa", { engine: "running", phase: "planning" }), "write_plan");
    await project("site", "Site Institucional", { engine: "done", phase: "stable" });
    await project("novo", "Ideia nova", {});
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  it("lists every project, the ones with something going on first", async () => {
    const d = (await owner.get("/api/dashboard")).body;
    expect(d.projects).toHaveLength(6);
    expect(d.projects.slice(-2).map((p: any) => p.name)).not.toContain("Loja Virtual");
    expect(d.totals.quietProjects).toBe(3);
  });

  it.skipIf(!process.env.PW_PATH)("shows bays, answers in the strip and keeps the menu whole", { timeout: 120_000 }, async () => {
    const { chromium } = await import(process.env.PW_PATH!);
    const browser = await chromium.launch();
    const errors: string[] = [];
    const open = async (o: { width: number; height: number; theme?: string; lang?: string }) => {
      const ctx = await browser.newContext({ viewport: { width: o.width, height: o.height }, deviceScaleFactor: 2, colorScheme: o.theme ?? "light" });
      await ctx.addInitScript((lang: string) => localStorage.setItem("autopilot.lang", lang), o.lang ?? "pt-BR");
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: new URL(srv.base).hostname, path: "/" })));
      const page = await ctx.newPage();
      page.on("pageerror", (e: Error) => errors.push(e.message));
      return page;
    };
    const shot = async (page: any, name: string) => { if (process.env.SHOTS) { await page.waitForTimeout(450); await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); } };
    const wide = (page: any) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    try {
      const page = await open({ width: 1440, height: 900 });
      await page.goto(`${srv.base}/`);
      await page.waitForSelector(".fstrip");
      const bays = await page.locator(".bay").evaluateAll((els: Element[]) => els.map((e) => [e.querySelector("h2")!.textContent, [...e.querySelectorAll(".fstrip-name strong")].map((x) => x.textContent)]));
      expect(bays).toEqual([
        ["Precisa de você1", ["Loja Virtual"]],
        ["Parados2", expect.arrayContaining(["Agenda da Clínica", "Controle de Frota"])],
        ["Em andamento1", ["Blog da Empresa"]],
        ["No ar1", ["Site Institucional"]],
        ["Não iniciados1", ["Ideia nova"]],
      ]);
      // The menu: the whole height, the logo is the way to the Painel, Administração at the bottom.
      expect(await page.locator("#side").boundingBox()).toMatchObject({ x: 0, y: 0, height: 900 });
      expect(await page.locator("#side a[href='#/']").getAttribute("aria-current")).toBe("page");
      const admin = (await page.locator(".side-foot .side-link").boundingBox())!;
      expect(admin.y + admin.height).toBeGreaterThan(880);
      expect(await page.locator("#localnav .side-link").count()).toBe(6);
      expect(await page.locator("#userMenu a[href='#/settings']").count()).toBe(0);
      expect(await wide(page)).toBe(0);
      await shot(page, "01-painel");

      // A gauge shows only its bay; again, all of them.
      await page.click("[data-gauge=stop]");
      expect(await page.locator(".bay").count()).toBe(1);
      await page.click("[data-gauge=stop]");

      // The strip that waits opens its answer under it, one question at a time.
      await page.click(`[data-strip="${ids.loja}"]`);
      await page.waitForSelector(".fstrip-pane :text('Como o cliente paga?')");
      expect(page.url()).toContain(`#/inbox/${ids.loja}/question/`);
      expect(await page.locator(".fstrip-tabs .chip").count()).toBe(2);
      await shot(page, "02-resposta");
      await page.keyboard.press("j");
      await page.waitForSelector(".fstrip-pane :text('Quantas releases?')");
      // Answered somewhere else: the next question of the project takes its place.
      await env.db.tx(ids.loja!, (c) => c.query("UPDATE step_asks SET answer = '{}', answered_at = now() WHERE payload::text LIKE '%Quantas%'"));
      await page.evaluate("loadDashboard()");
      await page.waitForSelector(".fstrip-pane :text('Como o cliente paga?')");
      await page.click(`[data-strip="${ids.loja}"]`);
      await page.waitForSelector(".fstrip-pane", { state: "detached" });

      // Administração: an index with the value of each setting, then the setting with the way back.
      await page.click(".side-foot .side-link");
      await page.waitForSelector(".adm-row:has-text('Agentes') .adm-bad:has-text('1 de 1 offline')");
      expect(await page.locator("#runway").isHidden()).toBe(true);
      await shot(page, "03-administracao");
      await page.click(".adm-row:has-text('Agentes')");
      await page.waitForSelector("#view h1:has-text('Agentes')");
      await page.waitForSelector(":text('oficina')");
      await shot(page, "04-agentes");
      await page.click(".adm-back");
      await page.waitForSelector(".adm-groups");

      // A project: its sections in the same menu, the timeline alone on the left.
      await page.goto(`${srv.base}/#/p/${ids.clinica}/overview`);
      await page.waitForSelector(".ov-side .rail");
      expect(await page.locator(".ov-side .now-card, .ov-side .ov-tools").count()).toBe(0);
      expect(await page.locator(".ov-main .now-danger").count()).toBe(1);
      expect(await page.locator("#localnav [aria-current=page]").textContent()).toContain("Visão geral");
      await shot(page, "05-projeto-parado");
      await page.goto(`${srv.base}/#/p/${ids.blog}/overview`);
      await page.waitForSelector(".ov-main .now-running");
      await shot(page, "06-projeto-rodando");
      await page.click("#side a[href='#/']");
      await page.waitForSelector(".tower");
      await page.click("#navToggle");
      await page.waitForFunction(() => document.getElementById("side")!.offsetWidth === 72);
      await shot(page, "07-menu-recolhido");

      const dark = await open({ width: 1440, height: 900, theme: "dark", lang: "en" });
      await dark.goto(`${srv.base}/`);
      await dark.waitForSelector(".fstrip");
      expect(await dark.locator("#main").textContent()).not.toMatch(/você|Parados|Não /);
      await shot(dark, "08-escuro");
      await dark.goto(`${srv.base}/#/settings`);
      await dark.waitForSelector(".adm-bad:has-text('1 of 1 offline')");
      await shot(dark, "09-escuro-administracao");

      const phone = await open({ width: 390, height: 844 });
      await phone.goto(`${srv.base}/`);
      await phone.waitForSelector(".fstrip");
      expect(await wide(phone)).toBe(0);
      await shot(phone, "10-celular");
      await phone.click("#menuBtn");
      await phone.waitForSelector("#side[data-open=true]");
      await shot(phone, "11-celular-menu");
      await phone.click("#side [data-nav=settings]");
      await phone.waitForSelector(".adm-row");
      expect(await phone.locator("#side").getAttribute("data-open")).toBe("false");
      expect(await wide(phone)).toBe(0);
      await phone.goto(`${srv.base}/#/p/${ids.clinica}/overview`);
      await phone.waitForSelector(".ov-side .rail");
      expect(await wide(phone)).toBe(0);
      await shot(phone, "12-celular-projeto");
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });
});
