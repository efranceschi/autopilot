/**
 * Importar do projeto: Claude reads a project that already exists and what it finds is added to the
 * conventions, over nothing that is written; rules wait for a person. With SHOTS=<dir> (and PW_PATH),
 * the import is also asked for on the page.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const runs = vi.hoisted(() => [] as { prompt: string; tools: string[] }[]);
vi.mock("../src/runner/claude.js", async (original) => ({
  ...(await original<object>()),
  runClaude: async (_c: unknown, prompt: string, _s: unknown, o: { tools: string[] }) => (runs.push({ prompt, tools: o.tools }), { output: { notes: [] } }),
}));
const { importConventionsExecutor } = await import("../src/runner/lifecycle-executors.js");

const pgUp = await postgresAvailable();
const shots = process.env.SHOTS;
let notes: object[] = [];
let mode: "ok" | "fail" = "ok";
let hold: Promise<void> | null = null;
let input: any;
const fakes: Record<string, Executor> = {
  import_conventions: async (c) => {
    input = c.step.input;
    await hold;
    if (mode === "fail") throw new Error("Claude falhou");
    return { output: { notes } };
  },
};

describe("what Claude is asked", () => {
  const ctx = (files: string[], input: object) => ({
    step: { type: "import_conventions", input }, cwd: "/w", path: posix, signal: new AbortController().signal, emit() {},
    machine: { call: async () => ({ files }) },
  }) as any;
  it("reads the project and only adds; with nothing to read, it is not called", async () => {
    await importConventionsExecutor(ctx(["/w/src/a.ts"], { language: "pt-BR", history: "### Bugs\n- I-001" }));
    expect(runs[0]!.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(runs[0]!.prompt).toContain("never repeat or rewrite");
    expect(runs[0]!.prompt).toContain("- I-001");
    expect((await importConventionsExecutor(ctx([], { language: "pt-BR" }))).output).toEqual({ notes: [] });
    expect(runs.length).toBe(1);
  });
});

describe.skipIf(!pgUp || !agentBuilt())("importing the conventions of a project", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, reader: Client, agent: AgentHandle, id: string, base: string;
  const get = async () => (await owner.get(base)).body;
  const doc = async (s: string) => (await get()).docs.find((d: any) => d.subject === s);
  const settled = () => until(async () => { const r = await get(); return r.imported && !["queued", "dispatched", "waiting"].includes(r.imported.state) && (r.imported.state !== "succeeded" || r.imported.added) && r; }, 15000);

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: fakes, ...(shots ? { publicUrl: "http://127.0.0.1:18746" } : {}) });
    owner = srv.client();
    await owner.signup("dono@example.com");
    id = (await owner.post("/api/projects", { key: "loja", name: "Loja" })).body.id;
    base = `/api/projects/${id}/conventions`;
    reader = srv.client();
    const { userId } = await reader.signup("leitor@example.com");
    await owner.put(`/api/projects/${id}/members/${userId}`, { roles: ["viewer"] });
  }, 30000);
  afterAll(async () => {
    agent?.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("says why it cannot start, and changes nothing", async () => {
    expect((await reader.post(`${base}/import`)).status).toBe(403);
    const r = await owner.post(`${base}/import`);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.body.error).toMatch(/verifique o agente/);
    const ws = mkdtempSync(join(tmpdir(), "ap-ws-"));
    writeFileSync(join(ws, "app.js"), "1");
    agent = await pairAgent(srv.base, (await owner.post("/api/pairing-codes")).body.code, ws);
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
  }, 30000);

  it("adds what was found next to what is written, and leaves rules to a person", async () => {
    expect((await owner.put(`${base}/business`, { content: "# Negócio\n\n## Termos\n\n### Pedido\n\nEscrito por mim.\n\n## Regras do negócio\n", version: 0 })).status).toBe(200);
    notes = [
      { subject: "business", section: "Termos", title: "Pedido", text: "Outra definição." },
      { subject: "business", section: "Termos", title: "Carrinho", text: "Vale por 30 minutos (`src/cart.ts`)." },
      { subject: "code", section: "Não existe", title: "Rotas finas", text: "# A regra fica em `services/`." },
      { subject: "environment", section: "Serviços", title: "Fila", text: "Use token: ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
      { subject: "rules", title: "Valores em centavos", text: "Dinheiro é inteiro." },
      { subject: "rules", title: "Nenhum segredo no repositório", text: "Já está no padrão." },
    ];
    const before = (await doc("business")).content;
    expect((await owner.post(`${base}/import`)).status).toBe(202);
    const r = await settled();
    expect(r.imported).toEqual({ state: "succeeded", added: { notes: 3, rules: 1 } });
    expect(input).toMatchObject({ language: "pt-BR", sources: [] });
    const b = await doc("business");
    // Every line that was there still is, in the same order.
    const lines = b.content.split("\n");
    let at = -1;
    for (const l of before.split("\n").filter(Boolean)) expect((at = lines.indexOf(l, at + 1)), l).toBeGreaterThanOrEqual(0);
    expect(b.content).toMatch(/### Carrinho\n\nVale por 30 minutos.*\n\n_Origem: importado do projeto · .*_\n\n## Regras do negócio/);
    expect(b.content).not.toContain("Outra definição");
    expect(b.version).toBe(2);
    const code = (await doc("code")).content;
    expect(code).toContain("- **Erros aparecem.**");
    expect(code).toContain("### Rotas finas\n\nA regra fica");
    expect((await doc("environment")).content).not.toContain("ghp_abc");
    expect((await doc("rules")).version).toBe(0);
    expect(r.rules.map((x: any) => x.title)).toEqual(["Valores em centavos"]);
    // The version before the import is one step back.
    expect((await owner.get(`${base}/business/1`)).body.content).toBe(before);
  }, 30000);

  it("adds nothing twice, runs one at a time, and a failure leaves everything as it was", async () => {
    let free!: () => void;
    hold = new Promise((r) => (free = r));
    expect((await owner.post(`${base}/import`)).status).toBe(202);
    const again = await owner.post(`${base}/import`);
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(again.body.error).toMatch(/já está importando/);
    free();
    hold = null;
    const r = await settled();
    expect(r.imported.added).toEqual({ notes: 0, rules: 0 });
    expect((await doc("business")).version).toBe(2);
    mode = "fail";
    await owner.post(`${base}/import`);
    await until(async () => (await get()).imported.state === "failed", 15000);
    expect((await doc("business")).version).toBe(2);
    mode = "ok";
    await owner.patch(`/api/projects/${id}/settings`, { conventions: { enabled: false } });
    expect((await owner.post(`${base}/import`)).body.error).toMatch(/ligue a Torre/);
    await owner.patch(`/api/projects/${id}/settings`, { conventions: { enabled: true } });
  }, 40000);

  it("takes what Auto Pilot kept of the project's past", async () => {
    await env.db.tx(id, (c) => c.query("INSERT INTO issues(project_id, key, seq, title, kind, severity, class) VALUES ($1, 'I-001', 1, 'O total vem errado', 'bug', 'high', 'standard')", [id]));
    await env.db.tx(id, (c) => c.query("INSERT INTO checkpoints(project_id, stage, kind, summary, options, status, decision, note, decided_at) VALUES ($1, 'prd_checkpoint', 'confirm', 's', '[]', 'decided', 'confirm', 'Sem parcelamento na primeira versão', now())", [id]));
    const { projectHistory } = await import("../src/lifecycle/history.js");
    const h = await env.db.tx(id, (c) => projectHistory(c, id));
    expect(h).toContain("Sem parcelamento na primeira versão");
    expect(h).toContain("O total vem errado");
    expect(await env.db.tx(id, (c) => projectHistory(c, id, 60))).toMatch(/^.{0,60}\n?…?$/s);
  });

  it.runIf(shots)("is asked for on the page (SHOTS=<dir>)", async () => {
    notes = [
      { subject: "decisions", section: "Técnicas", title: "Preço calculado no servidor", text: "A tela só mostra. O carrinho antigo calculava nos dois lados e divergia." },
      { subject: "rules", title: "Datas em UTC no banco", text: "A conversão acontece só na tela." },
    ];
    await owner.post("/api/me/tips", { seen: ["welcome", "preflight", "tour"] });
    const { chromium } = await import(process.env.PW_PATH || "playwright");
    const browser = await chromium.launch();
    const errors: string[] = [];
    const open = async (width: number, theme: string, lang: string) => {
      const ctx = await browser.newContext({ viewport: { width, height: 960 }, deviceScaleFactor: 2, colorScheme: theme as any });
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: new URL(srv.base).hostname, path: "/" })));
      await ctx.addInitScript((l: string) => localStorage.setItem("autopilot.lang", l), lang);
      const page = await ctx.newPage();
      page.on("pageerror", (e: Error) => errors.push(e.message));
      await page.goto(`${srv.base}/#/p/${id}/conventions`);
      await page.waitForSelector(".convention-row");
      await page.waitForTimeout(400);
      return page;
    };
    const page = await open(1360, "light", "pt-BR");
    const shot = async (n: string, of = page) => { await of.waitForTimeout(300); await of.screenshot({ path: join(shots!, `${n}.png`) }); };
    await shot("20-antes");
    await shot("21-celular", await open(390, "dark", "en"));
    let free!: () => void;
    hold = new Promise((r) => (free = r));
    await page.getByRole("button", { name: "Importar do projeto" }).click();
    await page.locator("#confirmDialog[open]").waitFor();
    await shot("22-confirmar");
    await page.locator("#confirmOk").click();
    await page.getByText("O Cap. Tom está lendo o projeto").waitFor();
    await shot("23-importando");
    free();
    hold = null;
    // It shows by itself when the import ends.
    await page.locator("#newRules", { hasText: "Datas em UTC" }).waitFor({ timeout: 15000 });
    await shot("24-depois");
    await page.locator(".convention-row", { hasText: "Decisões" }).click();
    await page.locator("#conventionDialog", { hasText: "Preço calculado" }).waitFor();
    await shot("25-documento");
    await page.locator("#conventionDialog [aria-label='Fechar']").click();
    await page.getByRole("button", { name: "Aceitar todas" }).click();
    await page.locator("#newRules").waitFor({ state: "detached" });
    expect((await doc("rules")).content).toContain("### Datas em UTC no banco");
    await browser.close();
    expect(errors).toEqual([]);
  }, 90_000);
});
