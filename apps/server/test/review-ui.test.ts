/** The decisions of a document review in a real browser (needs PW_PATH): one question at a time, then the answers together. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import type { StepType } from "@auto-pilot/protocol";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { freshDatabase, postgresAvailable, startServer, until, type Client } from "./helpers.js";

const pgUp = await postgresAvailable();
const ok = (output: Record<string, unknown>) => ({ output });

const link = {
  id: "F-1", dimension: "consistency", severity: "high", artifact: "ux", section: "4.7.6 Esqueci a senha", title: "UX diz que pedir novo link invalida o anterior", detail: "O PRD (`AC-55`) diz que o link anterior **continua válido**.",
  area: "Acesso à conta", feature: "Esqueci a senha", question: "Quem pede um segundo link de senha ainda pode usar o primeiro?",
  scene: [{ when: "10:00", what: "Ana pede um link para trocar a senha. O e-mail demora." }, { when: "10:05", what: "Ela pede outro." }, { when: "10:06", what: "O primeiro e-mail chega, e ela clica nele." }],
  options: [{ label: "Sim, os dois funcionam", description: "Valem até a senha ser trocada. Ana entra sem esperar." }, { label: "Não, só o mais novo", description: "Ana vê um erro se clicar no e-mail antigo." }],
};
const limit = {
  ...link, id: "F-2", section: "", title: "O limite por conta sumiu da UX", detail: "", question: "A tela avisa quando uma conta já recebeu links demais?", scene: [],
  options: [{ label: "Não, a mensagem é a de sempre", description: "Ninguém descobre se aquele e-mail tem conta." }, { label: "Sim, avisa e pede para esperar", description: "Mais claro, mas revela que a conta existe." }],
};
const alone = { id: "F-3", dimension: "spec", severity: "high", artifact: "ui", title: "Falta o estado vazio da lista" };
const revisions: any[] = [];

const executors: Partial<Record<StepType, Executor>> = {
  interview: async () => ok({ title: "Viagem", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: async (c) => {
    const i = c.step.input as any;
    if (i.previous) revisions.push(i);
    return ok({ title: "doc", content_markdown: "# doc", summary: "s", ...(i.kind === "prd" ? { has_ui: true } : {}) });
  },
  review_artifact: async (c) => {
    const i = c.step.input as any;
    if (i.target === "prd" && c.step.projectId === "antigo") return ok({ findings: [{ ...alone, artifact: "prd", dimension: "clarity", title: "PRD v12 contra ADR-13", suggestion: "Seguir a ADR-13" }], summary: "" });
    return ok({ findings: i.target === "design" && i.round === 1 ? [link, limit, alone] : [], summary: "" });
  },
  write_plan: async () => ok({ plan_markdown: "# Plano", releases: [{ title: "MVP", milestones: [{ title: "Base", tasks: [{ title: "Login" }] }] }] }),
};

describe.skipIf(!pgUp || !agentBuilt() || !process.env.PW_PATH)("the decisions of a review, one at a time", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, agent: AgentHandle, browser: any;
  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors, haiku: async (_env, prompt) => (prompt.includes('"scene"') ? '```json\n{"area":"Conta","feature":"Entrar","question":"Quem erra a senha espera para tentar de novo?","scene":[]}\n```' : "Resumo.") });
    owner = srv.client();
    await owner.signup("dono@example.com");
    await owner.post("/api/me/tips", { seen: ["welcome", "preflight", "tour", "route", "first.decision"] });
    await owner.put("/api/me/claude-credential/token", { token: "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-wxyz" });
    agent = await pairAgent(srv.base, (await owner.post(`/api/pairing-codes`)).body.code, mkdtempSync(join(tmpdir(), "ap-review-")));
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
    const { chromium } = await import(process.env.PW_PATH!);
    browser = await chromium.launch();
  });
  afterAll(async () => { await browser?.close(); agent?.stop(); await srv?.app.close(); await env?.drop(); });

  /** Starts a project and stops at its review decision, approving what comes before. */
  async function open(key: string, name: string) {
    const id = (await owner.post(`/api/projects`, { key, name })).body.id as string;
    const all = (await owner.get(`/api/projects`)).body.map((p: any) => p.id);
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: all });
    expect((await owner.post(`/api/projects/${id}/lifecycle/start`, { idea: "um roteiro de viagens" })).status).toBe(201);
    const life = async () => (await owner.get(`/api/projects/${id}/lifecycle`)).body;
    await until(async () => {
      const cp = (await life()).openCheckpoint;
      if (cp?.kind === "rounds_exhausted") return true;
      if (cp) await owner.post(`/api/projects/${id}/checkpoints/${cp.id}/decide`, { decision: "approve" });
      return false;
    }, 15_000);
    return { id, life };
  }
  async function page(id: string, lang: string, viewport: { width: number; height: number }, colorScheme: string) {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, colorScheme });
    await ctx.addInitScript((l: string) => localStorage.setItem("autopilot.lang", l), lang);
    await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: new URL(srv.base).hostname, path: "/" })));
    const p = await ctx.newPage();
    // The test server's public address is not the one the browser sees.
    await p.route("**/api/**", async (r: any) => (r.request().method() === "GET" ? r.continue() : r.fulfill({ response: await r.fetch({ headers: { ...r.request().headers(), origin: "http://127.0.0.1:0" } }) })));
    const errors: string[] = [];
    p.on("pageerror", (e: Error) => errors.push(e.message));
    await p.goto(`${srv.base}/#/p/${id}/overview`);
    await p.waitForSelector("#decisao h2");
    return { p, errors };
  }
  const shot = async (p: any, name: string) => { if (process.env.SHOTS) await p.locator("#decisao").screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };

  it("asks one at a time, shows the answers together and sends them to the author", async () => {
    const { id, life } = await open("viagem", "Viagem");
    const { p, errors } = await page(id, "pt-BR", { width: 1360, height: 1000 }, "dark");
    const text = () => p.locator("#decisao").innerText();
    const button = (name: string) => p.locator("#decisao").getByRole("button", { name, exact: true });
    expect(await text()).toMatch(/Acesso à conta › Esqueci a senha\s+1 de 2/);
    expect(await text()).not.toMatch(/AC-55|links demais|Falta o estado/);
    await shot(p, "01-primeira");
    await button("Mais opções").click();
    await shot(p, "02-menu");
    await p.keyboard.press("Escape");
    await button("Continuar").click();
    expect(await p.textContent("#cpTitle")).toBe(limit.question);
    // Their own words are needed before going on, and stay when the page redraws.
    await p.getByRole("radio", { name: "De outro jeito" }).click();
    expect(await button("Continuar").isDisabled()).toBe(true);
    await p.fill("#decisao textarea", "Avisar só por e-mail");
    await shot(p, "03-outra");
    await button("Continuar").click();
    expect(await text()).toMatch(/Posso corrigir assim[\s\S]*Sim, os dois funcionam[\s\S]*Avisar só por e-mail[\s\S]*Mais 1 ponto/);
    await shot(p, "04-resumo");
    await button(`Mudar: ${link.question}`).click();
    await p.getByRole("radio", { name: /Não, só o mais novo/ }).click();
    await button("Salvar").click();
    await button("Corrigir e continuar").click();
    await until(async () => (await life()).openCheckpoint?.kind === "confirm", 20_000);
    const ux = revisions.find((r) => r.kind === "ux");
    expect(ux.findings.map((f: any) => f.note)).toEqual(["Não, só o mais novo: Ana vê um erro se clicar no e-mail antigo.", "Avisar só por e-mail"]);
    expect(errors).toEqual([]);
  }, 90_000);

  it("turns a finding without a question into one, on a phone and in English", async () => {
    const { id, life } = await open("antigo", "Antigo");
    const { p, errors } = await page(id, "en", { width: 390, height: 844 }, "light");
    await p.getByText("Quem erra a senha espera para tentar de novo?").waitFor();
    const text = await p.locator("#decisao").innerText();
    expect(text).toMatch(/Account › Sign in/);
    expect(text).not.toMatch(/1 of 1|PRD v12/);
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await shot(p, "05-celular-en");
    // Only one: answering it is already the end. Going on without fixing asks once more.
    await p.getByRole("button", { name: "More options" }).click();
    await p.getByRole("menuitem", { name: "Go on without fixing anything" }).click();
    await p.click("#confirmOk");
    await until(async () => (await life()).openCheckpoint?.stage !== "prd_review", 20_000);
    expect(errors).toEqual([]);
  }, 90_000);
});
