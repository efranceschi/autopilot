/**
 * The Prompt tab of the project's panel, in a real browser: the message shows as soon as it is
 * sent, the answer follows it there, and the conversation is back after a reload and after
 * leaving the project. Needs Playwright (PW_PATH=<its index.mjs>); SHOTS=<dir> takes screenshots.
 */
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();

const answers = new Map<string, () => void>();
const pilotChat: Executor = async (c) => {
  c.emit("tool_use", "bash[Roda os testes]: npm test");
  await new Promise<void>((resolve) => { answers.set((c.step.input as any).text, resolve); });
  c.emit("tool_result", "ok");
  return { output: { answer_markdown: (c.step.input as any).text === "Rode os testes" ? "Os **42 testes** passaram." : "Falta só a tela de **login**." } };
};

describe.skipIf(!pgUp || !agentBuilt() || !process.env.PW_PATH)("the Prompt tab", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  let agent: AgentHandle;
  let id: string;
  let browser: any;

  beforeAll(async () => {
    env = await freshDatabase();
    // A browser sends its Origin: the server has to know its own address before it starts.
    const port = await new Promise<number>((resolve) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as any; s.close(() => resolve(port)); }); });
    srv = await startServer(env.db, { publicUrl: `http://127.0.0.1:${port}`, executors: { pilot_chat: pilotChat } });
    owner = srv.client();
    await owner.signup("dono@example.com");
    await owner.post("/api/me/tips", { seen: ["welcome", "preflight", "tour"] });
    id = (await owner.post(`/api/projects`, { key: "prompt", name: "Prompt" })).body.id;
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    agent = await pairAgent(srv.base, code, realpathSync(mkdtempSync(join(tmpdir(), "ap-prompt-"))));
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
    await env.db.tx(id, (c) => c.query("UPDATE projects SET engine = 'running', idea = 'x', lifecycle_started_at = now() WHERE id = $1", [id]));
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
    const { chromium } = await import(process.env.PW_PATH!);
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
    agent?.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("shows the message, the answer, and the conversation again later", { timeout: 90_000 }, async () => {
    const u = new URL(srv.base);
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "dark" });
    await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: u.hostname, path: "/" })));
    await ctx.addInitScript(() => localStorage.setItem("autopilot.lang", "pt-BR"));
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    const shot = async (name: string) => {
      if (!process.env.SHOTS) return;
      mkdirSync(process.env.SHOTS, { recursive: true });
      await page.waitForTimeout(500);
      await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
    };
    const log = page.locator("#appDock .prompt-log");
    const mine = log.locator(".pilot-me", { hasText: "Rode os testes" });
    const reply = log.locator(".pilot-it .md-box", { hasText: "42 testes" });

    await page.goto(`${srv.base}/#/p/${id}`);
    await page.locator("#appDock .dock-tab", { hasText: "Prompt" }).click();
    const box = page.locator("#appDock .prompt-form textarea");
    // An example from the introduction goes to this tab's own field.
    await log.locator(".chip-example").first().click();
    expect(await box.inputValue()).toBe("O que mudou hoje?");
    await box.fill("Rode os testes");
    await box.press("Enter");
    await mine.waitFor({ timeout: 10_000 });
    await log.locator(".pilot-status").waitFor({ timeout: 10_000 });
    expect(await box.inputValue()).toBe("");
    await until(async () => answers.has("Rode os testes"));
    // Taken: a thumbs-up on the message.
    await mine.locator(".pilot-react", { hasText: "👍" }).waitFor({ timeout: 10_000 });
    expect(await mine.locator(".avatar").innerText()).not.toBe("");
    await shot("01-enviada");
    // With the chat's places taken, the next message is seen (eyes) and taken when one frees up.
    const say = async (t: string) => { await box.fill(t); await box.press("Enter"); await log.locator(".pilot-me", { hasText: t }).waitFor({ timeout: 10_000 }); };
    await say("O que mudou hoje?");
    await until(async () => answers.has("O que mudou hoje?"));
    await say("E o que falta?");
    const third = log.locator(".pilot-me", { hasText: "E o que falta?" });
    await third.locator(".pilot-react", { hasText: "👀" }).waitFor({ timeout: 10_000 });
    await shot("03-fila");
    answers.get("O que mudou hoje?")!();
    await third.locator(".pilot-react", { hasText: "👍" }).waitFor({ timeout: 10_000 });
    await until(async () => answers.has("E o que falta?"));
    answers.get("E o que falta?")!();
    answers.get("Rode os testes")!();
    // The person still has the cursor in the box when the answer comes.
    await reply.waitFor({ timeout: 10_000 });
    await shot("02-resposta");

    // The tab was left open: a reload brings the conversation without a click.
    await page.reload();
    await mine.waitFor({ timeout: 10_000 });
    await reply.waitFor({ timeout: 10_000 });

    // Closed and opened again, and after a visit to another page.
    await page.locator('#appDock button[aria-label="Fechar o painel"]').click();
    await page.locator('#appDock button[aria-label="Abrir o painel"]').click();
    await reply.waitFor({ timeout: 10_000 });
    await page.evaluate(() => { location.hash = "#/projects"; });
    await page.locator("#appDock").waitFor({ state: "hidden" });
    await page.evaluate((p: string) => { location.hash = `#/p/${p}`; }, id);
    await reply.waitFor({ timeout: 10_000 });
    expect(await mine.count()).toBe(1);

    await page.locator('#appDock button[aria-label="Nova conversa"]').click();
    await mine.waitFor({ state: "detached", timeout: 10_000 });
    expect(errors).toEqual([]);
    await ctx.close();
  });

  it("changes height by its top edge, and maximizes", { timeout: 60_000 }, async () => {
    const open = async (options: object) => {
      const ctx = await browser.newContext(options);
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: new URL(srv.base).hostname, path: "/" })));
      await ctx.addInitScript(() => { localStorage.setItem("autopilot.lang", "pt-BR"); localStorage.setItem("autopilot.dockTab", "prompt"); localStorage.setItem("autopilot.appConsole", "1"); });
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e: Error) => errors.push(e.message));
      await page.goto(`${srv.base}/#/p/${id}`);
      await page.locator("#appDock .prompt-form").waitFor({ timeout: 10_000 });
      const shot = async (name: string) => {
        if (!process.env.SHOTS) return;
        mkdirSync(process.env.SHOTS, { recursive: true });
        await page.waitForTimeout(500);
        await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
      };
      return { ctx, page, errors, shot };
    };
    const { ctx, page, errors, shot } = await open({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "light" });
    const edge = page.locator("#appDock .dock-edge");
    const top = async () => Math.round((await page.locator("#appDock").boundingBox()).y);
    const height = () => page.evaluate(() => (document.querySelector("#appDock .app-dock-body") as any).clientHeight);
    const drag = async (y: number) => {
      const b = await edge.boundingBox();
      await page.mouse.move(700, b.y + 6);
      await page.mouse.down();
      await page.mouse.move(700, y, { steps: 6 });
      await page.mouse.up();
    };
    const button = (name: string) => page.locator(`#appDock button[aria-label="${name}"]`);

    await drag(300);
    const tall = await height();
    expect(Math.abs((await top()) - 300)).toBeLessThan(8);
    await shot("04-arrastado");
    // The form stays in view, and the height is still there after a reload.
    const form = await page.locator("#appDock .prompt-form").boundingBox();
    expect(form.y + form.height).toBeLessThanOrEqual(900);
    await page.reload();
    await page.locator("#appDock .prompt-form").waitFor({ timeout: 10_000 });
    expect(await height()).toBe(tall);

    // Maximized: right under the top bar, whose menus open over it.
    await button("Maximizar o painel").click();
    expect(await top()).toBe(56);
    await shot("05-maximizado");
    await page.locator("#userBtn").click();
    expect(await page.evaluate(() => { const r = document.querySelector("#userMenu")!.getBoundingClientRect(); return !!document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)!.closest("#userMenu"); })).toBe(true);
    await page.keyboard.press("Escape");
    for (const tab of ["Terminal", "Prompt"]) {
      await page.locator("#appDock .dock-tab", { hasText: tab }).click();
      const f = await page.locator("#appDock form:visible").boundingBox();
      expect(Math.round(f.y + f.height)).toBe(900);
    }
    await button("Restaurar o painel").click();
    expect(await height()).toBe(tall);
    await edge.dblclick({ position: { x: 700, y: 7 } });
    expect(await top()).toBe(56);
    await edge.dblclick({ position: { x: 700, y: 7 } });
    expect(await height()).toBe(tall);

    // Dragged down it closes, and opens again as it was.
    await drag(895);
    expect(await height()).toBe(0);
    await button("Abrir o painel").click();
    expect(await height()).toBe(tall);
    await edge.focus();
    await page.keyboard.press("ArrowDown");
    expect(await height()).toBe(tall - 40);
    // A window made smaller never pushes the panel past the top bar.
    await page.setViewportSize({ width: 1440, height: 400 });
    expect(await top()).toBeGreaterThanOrEqual(56);
    // Another page shows itself, not the maximized panel.
    await button("Maximizar o painel").click();
    await page.evaluate((p: string) => { location.hash = `#/p/${p}/backlog`; }, id);
    await button("Maximizar o painel").waitFor({ timeout: 10_000 });
    expect(errors).toEqual([]);
    await ctx.close();

    // On a phone the edge does not drag; the button maximizes.
    const phone = await open({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: "dark", isMobile: true, hasTouch: true });
    expect(await phone.page.locator("#appDock .dock-edge").isVisible()).toBe(false);
    await phone.page.locator('#appDock button[aria-label="Maximizar o painel"]').tap();
    expect(Math.round((await phone.page.locator("#appDock").boundingBox()).y)).toBe(56);
    await phone.shot("06-celular");
    expect(phone.errors).toEqual([]);
    await phone.ctx.close();
  });

  it("is the only tab for who runs steps without managing the project", { timeout: 60_000 }, async () => {
    const dev = srv.client();
    const { userId } = await dev.signup("dev@example.com");
    await dev.post("/api/me/tips", { seen: ["welcome", "preflight", "tour"] });
    expect((await owner.put(`/api/projects/${id}/members/${userId}`, { roles: ["developer"] })).status).toBeLessThan(300);
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addCookies([...dev.cookies].map(([name, value]) => ({ name, value, domain: new URL(srv.base).hostname, path: "/" })));
    await ctx.addInitScript(() => localStorage.setItem("autopilot.lang", "pt-BR"));
    const page = await ctx.newPage();
    await page.goto(`${srv.base}/#/p/${id}`);
    const tabs = page.locator("#appDock .dock-tab:visible");
    await tabs.first().waitFor({ timeout: 10_000 });
    expect(await tabs.allInnerTexts()).toEqual(["Prompt"]);
    await tabs.first().click();
    await page.locator("#appDock .prompt-form textarea").fill("Quem sou eu?");
    await page.locator("#appDock .prompt-form textarea").press("Enter");
    await page.locator("#appDock .pilot-me", { hasText: "Quem sou eu?" }).waitFor({ timeout: 10_000 });
    await until(async () => answers.has("Quem sou eu?"));
    answers.get("Quem sou eu?")!();
    await page.locator("#appDock .pilot-it .md-box").waitFor({ timeout: 10_000 });
    await ctx.close();
  });
});
