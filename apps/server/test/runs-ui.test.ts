/**
 * What is running, one click away: the card of the release's tests, the "Em execução" card and the top bar's list open the
 * execution. Needs a browser: PW_PATH says where Playwright is.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor, StepContext } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();
const ok = (o: object) => ({ output: o });
let interview: () => void = () => {};
const talking = new Promise<void>((r) => (interview = r));
let replan = false, replanned: () => void = () => {};
let fixed: () => void = () => {};
const fixing = new Promise<void>((r) => (fixed = r));
const replanning = new Promise<void>((r) => (replanned = r));
let run: StepContext | null = null;
let finish: (o: { output: object }) => void = () => {};
const executors: Record<string, Executor> = {
  interview: async (c) => { c.emit("tool_use", "bash: ls"); await talking; return ok({ title: "Loja", brief_markdown: "# Brief", has_ui: false }); },
  write_artifact: async (c) => {
    if (replan) { c.emit("tool_use", "bash: ls"); await ((c.step.input as any).findings?.length ? fixing : replanning); }
    return ok({ title: "doc", content_markdown: "# doc", summary: "s", ...((c.step.input as any).kind === "prd" ? { has_ui: false } : {}) });
  },
  review_artifact: async (c) => {
    const i = c.step.input as any;
    const wrong = replan && i.target === "design" && !i.previousFindings.length;
    return ok({ findings: wrong ? [{ id: "F-1", dimension: "spec", severity: "critical", artifact: "prd", title: "falta o cancelamento" }] : [], summary: "" });
  },
  write_plan: async () => ok({ plan_markdown: "# Plano", releases: [{ title: "MVP", milestones: [{ title: "Base", tasks: [{ title: "Login" }] }, { title: "Catálogo", tasks: [{ title: "Listar produtos" }] }] }] }),
  implement_task: async (c) => ok({ summary: "feito", commit: `c-${(c.step.input as any).task.key}`, files: [] }),
  qa_gate: async (c) => {
    const i = c.step.input as any;
    const result = (tests_ok: boolean) => ok({ hard_floor: { build_ok: true, tests_ok, secrets_found: false, evidence: "" }, exit_check: { passed: true, evidence: "" }, findings: tests_ok ? [] : [{ id: "F-1", dimension: "spec", severity: "high", artifact: "code", title: "falta" }], summary: "" });
    if (i.scope !== "release") return result(true);
    if (i.round === 1) return result(false);
    c.emit("tool_use", "bash: npm run build");
    c.emit("tool_result", "ok");
    c.emit("tool_use", "bash: npm test");
    run = c;
    return new Promise((r) => (finish = () => r(result(true))));
  },
  release_review: async () => ok({ version: "0.1.0", review_markdown: "# R", summary: "" }),
  finalize_release: async () => ok({ tag: "v0.1.0", mainCommit: "abc1234" }),
};

describe.skipIf(!pgUp || !agentBuilt() || !process.env.PW_PATH)("what is running, one click away", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, agent: AgentHandle;
  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors });
    owner = srv.client();
    await owner.signup("dono@example.com");
    await owner.post("/api/me/tips", { seen: ["welcome", "preflight", "tour", "route"] });
    agent = await pairAgent(srv.base, (await owner.post(`/api/pairing-codes`)).body.code, mkdtempSync(join(tmpdir(), "ap-runs-")));
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
  });
  afterAll(async () => {
    interview();
    replanned();
    fixed();
    finish(ok({}));
    agent?.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("opens the execution from the tests' card, from the running card and from the top bar", async () => {
    const id = (await owner.post(`/api/projects`, { key: "loja", name: "Loja" })).body.id as string;
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
    expect((await owner.post(`/api/projects/${id}/lifecycle/start`, { idea: "uma loja virtual", presence: "unattended" })).status).toBe(201);

    const { chromium } = await import(process.env.PW_PATH!);
    const browser = await chromium.launch();
    const shot = async (page: any, name: string) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };
    try {
      const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 2, colorScheme: "dark" });
      await ctx.addInitScript(() => localStorage.setItem("autopilot.lang", "pt-BR"));
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: new URL(srv.base).hostname, path: "/" })));
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e: Error) => errors.push(e.message));

      // Without a board the run is on the page by itself, with nothing to open.
      await page.goto(`${srv.base}/#/p/${id}/overview`);
      await page.waitForSelector(".ov-main .now [data-visual]");
      expect(await page.getByText("Nada rodando agora").count()).toBe(0);
      interview();
      await until(async () => run, 60_000);

      // The tests' card says what they do now; next to the board the run is one line, without its console.
      await page.waitForSelector(".bcard-gate.bcard-doing .bcard-live");
      expect(await page.textContent(".bcard-gate .bcard-live")).toMatch(/Rodando os testes/);
      expect(await page.locator(".ov-main .now .now-running").count()).toBe(1);
      expect(await page.locator(".ov-main .now [data-visual]").count()).toBe(0);
      expect(await page.locator(".ov-side .now-running").count()).toBe(0);
      await shot(page, "01-quadro");
      await page.click(".bcard-gate");
      await page.waitForSelector("#stepsDialog[open] [data-visual]");
      const entries = page.locator("#stepsDialog .dialog-body > ul > li, #stepsDialog .dialog-body .list > li");
      expect(await entries.count()).toBe(2);
      expect(await entries.nth(0).textContent()).toContain("tentativa 2");
      expect(await entries.nth(1).textContent()).toContain("não passou");
      await shot(page, "02-execucao");
      await page.click("#stepsDialog .dialog-x");

      await page.click(".now-running .btn[title='Ver execução']");
      await page.waitForSelector("#stepsDialog[open] [data-visual]");
      await page.click("#stepsDialog .dialog-x");

      // The top bar lists it from any page, and a click opens it.
      await page.goto(`${srv.base}/#/projects`);
      await page.click("#liveDot");
      await page.waitForSelector("#runsPanel .notif-item");
      expect(await page.textContent("#runsPanel .notif-item")).toContain("Loja");
      expect(await page.isVisible("#runsPanel #stopAll")).toBe(true);
      await shot(page, "03-barra");
      await page.keyboard.press("Escape");
      expect(await page.isVisible("#runsPanel")).toBe(false);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.click("#liveDot");
      await page.waitForSelector("#runsPanel .notif-item");
      await shot(page, "04-celular");
      await page.click("#runsPanel .notif-item");
      await page.waitForSelector("#stepsDialog[open] [data-visual]");
      expect(await page.isVisible("#runsPanel")).toBe(false);
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  }, 120_000);

  it("shows the run, not the last release's board, while a scope change is conceived", async () => {
    const id = (await owner.get(`/api/projects`)).body[0].id as string;
    const life = async () => (await owner.get(`/api/projects/${id}/lifecycle`)).body;
    finish(ok({}));
    await until(async () => (await life()).openCheckpoint, 60_000);
    expect((await owner.post(`/api/projects/${id}/checkpoints/${(await life()).openCheckpoint.id}/decide`, { decision: "approve" })).status).toBe(200);
    await until(async () => (await life()).project.engine === "done", 60_000);
    replan = true;
    expect((await owner.post(`/api/projects/${id}/issues`, { kind: "change", title: "Vender assinaturas", description: "além de produtos" })).status).toBe(201);

    const { chromium } = await import(process.env.PW_PATH!);
    const browser = await chromium.launch();
    try {
      const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 2, colorScheme: "dark" });
      await ctx.addInitScript(() => localStorage.setItem("autopilot.lang", "pt-BR"));
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: new URL(srv.base).hostname, path: "/" })));
      const page = await ctx.newPage();
      await page.goto(`${srv.base}/#/p/${id}/overview`);
      await page.waitForSelector(".board-card");
      expect((await owner.post(`/api/projects/${id}/changes/start`)).status).toBeLessThan(300);
      await page.waitForSelector(".ov-main .now [data-visual]");
      expect((await life()).project.phase).toBe("conception");
      expect(await page.locator(".board-card").count()).toBe(0);
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "05-nova-concepcao.png") });

      // The design review sends the requirements back: both sides say so, and the item opens that run.
      replanned();
      await page.waitForSelector(".now-running:has-text('Corrigir Requisitos')", { timeout: 60_000 });
      await page.waitForSelector(".rail-stage.st-done:has-text('Arquitetura')");
      expect(await page.locator(".rail-stage.st-running .st-label").allTextContents()).toEqual(["Requisitos"]);
      expect(await page.textContent(".rail-stage.st-pending .st-label")).toBe("Revisão de design");
      expect(await page.textContent(".rwy")).toContain("Requisitos");
      expect(await page.evaluate(() => getComputedStyle(document.querySelector(".ov-side")!).scrollbarWidth)).toBe("none");
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, "06-corrigindo.png") });
      await page.click(".rail-stage.st-running .btn");
      await page.waitForSelector("#stepsDialog[open] :text('Corrigir Requisitos')");
      await page.click("#stepsDialog .dialog-x");
      fixed();

      // The new release takes the board once its plan is written.
      await page.waitForSelector(".board-card", { timeout: 60_000 });
      expect(await page.textContent(".board-card .eyebrow")).toBe("Release 2");
    } finally { await browser.close(); }
  }, 180_000);
});
