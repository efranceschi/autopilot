/**
 * What is running, one click away: the card of the release's tests, "Agora" and the top bar's list open the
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
let run: StepContext | null = null;
let finish: (o: { output: object }) => void = () => {};
const executors: Record<string, Executor> = {
  interview: async (c) => { c.emit("tool_use", "bash: ls"); await talking; return ok({ title: "Loja", brief_markdown: "# Brief", has_ui: false }); },
  write_artifact: async (c) => ok({ title: "doc", content_markdown: "# doc", summary: "s", ...((c.step.input as any).kind === "prd" ? { has_ui: false } : {}) }),
  review_artifact: async () => ok({ findings: [], summary: "" }),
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
    finish(ok({}));
    agent?.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("opens the execution from the tests' card, from Agora and from the top bar", async () => {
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

      // The tests' card says what they do now; there is no live panel next to the board.
      await page.waitForSelector(".bcard-gate.bcard-doing .bcard-live");
      expect(await page.textContent(".bcard-gate .bcard-live")).toMatch(/Rodando os testes/);
      expect(await page.locator(".ov-main .now").count()).toBe(0);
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
});
