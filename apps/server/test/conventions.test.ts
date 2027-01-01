/**
 * The project's conventions (Torre de Comando): standard documents from the start, on by default; steps get the
 * rules and the list of subjects, note facts by themselves and propose rules, which hold only after a person accepts.
 * With SHOTS=<dir> (and PW_PATH), also uses the Convenções page in a browser and takes screenshots of it.
 */
import { join, posix } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { conventionMemory, conventionsPrompt, hasNotes, loadConventions, standardDoc, SUBJECTS, type Note } from "../src/conventions.js";
import { systemPrompt } from "../src/runner/claude.js";
import { makeCanUseTool } from "../src/runner/permissions.js";
import { remoteTools, RunState } from "../src/runner/remote-tools.js";
import { freshDatabase, postgresAvailable, startServer, until, type Client } from "./helpers.js";

const pgUp = await postgresAvailable();
const shots = process.env.SHOTS;

describe("the standard documents", () => {
  it("come with general good practice under every heading, in the project's language", () => {
    for (const s of SUBJECTS)
      for (const l of ["pt-BR", "en"]) {
        const doc = standardDoc(s, l);
        expect(hasNotes(doc), `${s} ${l}`).toBe(true);
        for (const part of doc.split(/^## /m).slice(doc.includes("\n## ") ? 1 : 0)) expect(part, `${s} ${l}`).toMatch(/^- \*\*.+\*\* ./m);
      }
    expect(standardDoc("decisions", "pt-BR")).toContain("# Decisões\n\n> O que foi decidido");
    expect(standardDoc("decisions", "en")).toContain("## Technical");
    expect(standardDoc("rules", "pt-BR").length).toBeLessThan(1500);
    // Headings alone are an empty document.
    expect(hasNotes("# Código\n\n> Padrões.\n\n## Nomes\n")).toBe(false);
  });
});

describe.skipIf(!pgUp)("the project's conventions", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, viewer: Client, viewerId: string;
  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, shots ? { publicUrl: "http://127.0.0.1:18744" } : {});
    owner = srv.client();
    await owner.signup("dono@example.com");
    viewer = srv.client();
    viewerId = (await viewer.signup("leitor@example.com")).userId;
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  const project = async (key: string) => {
    const id = (await owner.post("/api/projects", { key, name: key })).body.id as string;
    await owner.put(`/api/projects/${id}/members/${viewerId}`, { roles: ["viewer"] });
    const base = `/api/projects/${id}/conventions`;
    const task = conventionMemory(env.db, id, { type: "implement_task", input: { task: { key: "T-041" } } });
    const doc = async (s: string) => (await owner.get(base)).body.docs.find((d: any) => d.subject === s);
    return { id, base, task, note: (n: Partial<Note>) => task.note!({ subject: "pitfalls", title: "Um título", text: "Um texto.", ...n }), doc };
  };

  it("start filled in and on: every step gets the rules, and knows what is only the standard text", async () => {
    const p = await project("inicio");
    const r = (await owner.get(p.base)).body;
    expect(r.enabled).toBe(true);
    expect(r.imported).toBeNull();
    expect(r.docs.map((d: any) => [d.subject, d.version, d.empty])).toEqual(SUBJECTS.map((s) => [s, 0, false]));
    const reads = (await conventionMemory(env.db, p.id, { type: "qa_gate", input: {} }).prompt())!;
    expect(reads).toContain("- **Só o que foi pedido.**");
    expect(reads).toMatch(/- code: Código\..*still the standard text/);
    expect(reads).not.toContain("note_convention");
    expect(await p.task.prompt()).toContain("note_convention");
    // What the standard text already says is not noted again.
    expect((await p.note({ subject: "business", title: "Dinheiro", text: "Valor exato." })).kept).toBe(false);
    // Emptied by a person: nothing to tell.
    expect((await owner.put(`${p.base}/code`, { content: "# Código\n", version: 0 })).status).toBe(200);
    expect(await p.task.prompt()).not.toContain("- code:");
  });

  it("take a fact at once, with its origin, under its section, and only once", async () => {
    const p = await project("fatos");
    expect(await p.note({ subject: "environment", section: "comandos", title: "O banco sobe antes", text: "# Suba o banco.\nTOKEN=abc123" })).toEqual({ kept: true, answer: "Noted." });
    const d = await p.doc("environment");
    expect(d).toMatchObject({ version: 1, empty: false, by: null });
    expect(d.content).toMatch(/## Comandos\n\n- \*\*Os comandos do projeto\..*\n\n### O banco sobe antes\n\nSuba o banco\.\nTOKEN=•••\n\n_Origem: T-041 · \d{4}-\d\d-\d\d_\n\n## Testes/);
    // Said again, in this subject or in another, it is not kept twice; corrected, it takes the old one's place.
    expect((await p.note({ subject: "pitfalls", title: "o banco  sobe ANTES" })).kept).toBe(false);
    expect((await p.note({ subject: "environment", replaces: "O banco sobe antes", title: "O banco sobe sozinho", text: "Desde a T-040." })).kept).toBe(true);
    const c = (await p.doc("environment")).content;
    expect(c).not.toContain("O banco sobe antes");
    expect(c).toContain("### O banco sobe sozinho");
    expect(c.indexOf("O banco sobe sozinho")).toBeLessThan(c.indexOf("## Testes"));
    // The subject and the titles of its notes are announced, the text is not sent; the step opens it.
    const told = (await conventionMemory(env.db, p.id, { type: "qa_gate", input: {} }).prompt())!;
    expect(told).toMatch(/- environment: Ambiente\.[^(]*$/m);
    expect(told).toContain("  - O banco sobe sozinho");
    expect(told).not.toContain("Desde a T-040.");
    expect(told).not.toContain("note_convention");
    expect(await p.task.read(["environment"])).toContain("sobe sozinho");
  });

  it("keep notes of tasks side by side", async () => {
    const p = await project("paralelo");
    const all = await Promise.all([1, 2, 3, 4].map((i) => p.note({ title: `Nota ${i}` })));
    expect(all.every((x) => x.kept)).toBe(true);
    const c = (await p.doc("pitfalls")).content;
    for (const i of [1, 2, 3, 4]) expect(c).toContain(`### Nota ${i}`);
  });

  it("do not let a step change what a person wrote", async () => {
    const p = await project("pessoa");
    expect((await owner.put(`${p.base}/business`, { content: "# Negócio\n\n### Prazo\n\nDez minutos.\n", version: 0 })).status).toBe(200);
    expect(await p.note({ subject: "business", replaces: "Prazo", title: "Prazo", text: "Vinte minutos." })).toMatchObject({ kept: false });
    expect((await p.doc("business")).content).toContain("Dez minutos.");
  });

  it("hold a rule only after a person accepts it", async () => {
    const p = await project("regras");
    expect((await p.note({ subject: "rules", title: "Valores em centavos", text: "Dinheiro é inteiro." })).kept).toBe(true);
    expect((await p.note({ subject: "rules", title: "Sem abreviações", text: "Nomes por extenso." })).kept).toBe(true);
    expect((await p.note({ subject: "rules", title: "valores em centavos", text: "De novo." })).kept).toBe(false);
    expect(await p.task.prompt()).not.toContain("centavos");
    expect((await owner.get(`/api/projects/${p.id}/lifecycle`)).body.counts.newRules).toBe(2);
    const [a, b] = (await owner.get(p.base)).body.rules;
    expect((await viewer.post(`${p.base}/rules/${a.id}`, { accept: true })).status).toBe(403);
    expect((await owner.post(`${p.base}/rules/${a.id}`, { accept: true })).status).toBe(200);
    expect((await owner.post(`${p.base}/rules/${a.id}`, { accept: true })).status).toBe(409);
    expect((await owner.post(`${p.base}/rules/${b.id}`, { accept: false })).status).toBe(200);
    // In force everywhere, whole; the one turned down does not come back.
    for (const type of ["write_artifact", "qa_gate", "implement_task"]) expect(await conventionMemory(env.db, p.id, { type, input: {} }).prompt()).toContain("### Valores em centavos\n\nDinheiro é inteiro.");
    expect(await p.note({ subject: "rules", title: "Sem abreviações", text: "Outra vez." })).toMatchObject({ kept: false });
    expect((await owner.get(p.base)).body.rules).toEqual([]);
  });

  it("save a person's text over the version they saw, and give back the one before", async () => {
    const p = await project("edicao");
    expect((await viewer.put(`${p.base}/code`, { content: "x", version: 0 })).status).toBe(403);
    expect((await owner.put(`${p.base}/code`, { content: "# Código\n\nPrimeiro.\n", version: 0 })).status).toBe(200);
    expect((await owner.put(`${p.base}/code`, { content: "Outro.", version: 0 })).status).toBe(409);
    expect((await owner.put(`${p.base}/nada`, { content: "x", version: 0 })).status).toBe(404);
    expect(await p.doc("code")).toMatchObject({ version: 1, by: expect.any(String) });
    expect((await owner.get(`${p.base}/code/0`)).body.content).toBe(standardDoc("code", "pt-BR"));
    expect((await owner.get(`${p.base}/code/7`)).status).toBe(404);
  });

  it("are out of every step while turned off, and come back as they were", async () => {
    const p = await project("desligado");
    await p.note({ title: "Guardada" });
    const set = (enabled: boolean) => owner.patch(`/api/projects/${p.id}/settings`, { conventions: { enabled } });
    expect((await set(false)).status).toBe(200);
    expect(await p.task.prompt()).toBeNull();
    expect((await p.note({ title: "Outra" })).kept).toBe(false);
    expect((await set(true)).status).toBe(200);
    expect(await p.task.prompt()).toContain("- pitfalls");
    expect(await p.task.read(["pitfalls"])).toContain("Guardada");
  });

  it("belong to one project", async () => {
    const a = await project("um"), b = await project("dois");
    await a.note({ title: "Só do um" });
    expect((await b.doc("pitfalls")).content).not.toContain("Só do um");
    const other = srv.client();
    await other.signup("fora@example.com");
    expect((await other.get(a.base)).status).toBeGreaterThanOrEqual(403);
  });

  it("reach Claude: the text in the system prompt, and tools allowed without asking", async () => {
    const p = await project("ferramentas");
    const ctxOf = (conventions: any, ownTools?: "strict") => ({ step: { stepId: "s", attempt: 1, projectId: "p", type: "implement_task", input: {}, limits: {} }, machine: {}, path: posix, cwd: "/w", signal: new AbortController().signal, emit() {}, askPermission: async () => false, conventions, ownTools }) as any;
    const named = (ctx: any) => (remoteTools(ctx, new RunState("/w"), ["Read"]).tools as any[]).map((t) => t.name);
    for (const own of [undefined, "strict"] as const) {
      expect(named(ctxOf(p.task, own))).toEqual(expect.arrayContaining(["read_conventions", "note_convention"]));
      expect(named(ctxOf(conventionMemory(env.db, p.id, { type: "qa_gate", input: {} }), own))).not.toContain("note_convention");
      expect(named(ctxOf(undefined, own))).not.toContain("read_conventions");
    }
    const tools = remoteTools(ctxOf(p.task), new RunState("/w"), ["Read"]).tools as any[];
    const call = (name: string, a: unknown) => tools.find((t) => t.name === name).handler(a, {});
    expect((await call("note_convention", { subject: "quality", title: "Teste com nome", text: "O gate devolve." })).content[0].text).toBe("Noted.");
    expect((await call("note_convention", { subject: "quality", title: "Teste com nome", text: "De novo." })).isError).toBe(true);
    expect((await call("read_conventions", { subjects: ["quality"] })).content[0].text).toContain("O gate devolve.");
    const can = makeCanUseTool(ctxOf(p.task), new RunState("/w"), {});
    expect((await can("mcp__maquina__note_convention", {}, {} as any))!.behavior).toBe("allow");
    // After the cached part, so a note does not undo the cache of the documents.
    const k = await env.db.tx(p.id, (c) => loadConventions(c, p.id));
    const sys = systemPrompt("/w", "posix", "", false, undefined, "DOCS", conventionsPrompt(k, true));
    expect(sys[0]).toContain("DOCS");
    expect(sys[0]).not.toContain("Conventions of this project");
    expect(sys.at(-1)).toContain("Conventions of this project");
  });

  it("show a step the titles of what the project noted, never the standard ones nor too many", () => {
    const doc = (subject: "business" | "code", extra: string) => ({ subject, title: subject, about: "", version: extra ? 1 : 0, content: `${standardDoc(subject, "pt-BR")}${extra}`, empty: false, updatedAt: null, by: null });
    const of = (business: string) => conventionsPrompt({ enabled: true, language: "pt-BR", docs: [{ ...doc("code", ""), subject: "rules", content: "", empty: true }, doc("business", business), doc("code", "")] }, false);
    const text = of("\n### Fração de centavo é do cliente\n\nSobe.\n\n_Origem: T-004 · 2026-11-03_\n");
    expect(text).toContain("- business: business. \n  - Fração de centavo é do cliente\n- code: code.");
    expect(text).not.toContain("Sobe.");
    expect(text.match(/^  - /gm)).toHaveLength(1);
    const many = of(Array.from({ length: 35 }, (_, i) => `\n### Nota ${i}\n\nx\n\n_Origem: T-1 · 2026-${i < 5 ? "01" : "02"}-01_\n`).join(""));
    expect(many).toContain("  - … and 5 more");
    expect(many).not.toContain("  - Nota 4\n");
    expect(many).toContain("  - Nota 34\n");
  });

  it.runIf(shots)("are read, edited, accepted and turned off on the page (SHOTS=<dir>)", async () => {
    const p = await project("bora-jogar");
    await p.note({ title: "Reserva duplicada em horário de pico", text: "Duas pessoas reservavam a mesma quadra. A trava no banco resolveu; conferir só na tela não basta." });
    await p.note({ subject: "decisions", section: "Produto", title: "Pagamento só no local", text: "O pagamento no app ficou para depois, para lançar antes." });
    await p.note({ subject: "rules", title: "Valores sempre em centavos", text: "Dinheiro é um número inteiro de centavos em todo o sistema, para não perder arredondamento." });
    await p.note({ subject: "rules", title: "Datas no fuso da quadra", text: "O horário mostrado é o da cidade da quadra, não o de quem reserva." });
    await owner.post("/api/me/tips", { seen: ["welcome", "preflight", "tour"] });
    const { chromium } = await import(process.env.PW_PATH || "playwright");
    const browser = await chromium.launch();
    const u = new URL(srv.base), errors: string[] = [];
    const open = async (theme: string, lang: string, viewport: { width: number; height: number }) => {
      const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, colorScheme: theme as any });
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: u.hostname, path: "/" })));
      await ctx.addInitScript((l: string) => localStorage.setItem("autopilot.lang", l), lang);
      const page = await ctx.newPage();
      page.on("pageerror", (e: Error) => errors.push(e.message));
      await page.goto(`${srv.base}/#/p/${p.id}/conventions`);
      await page.waitForSelector(".convention-row");
      return page;
    };
    const page = await open("light", "pt-BR", { width: 1360, height: 960 });
    const shot = async (n: string, of = page) => { await of.waitForTimeout(400); await of.screenshot({ path: join(shots!, `${n}.png`) }); };
    await shot("01-convencoes");
    await shot("02-escuro", await open("dark", "en", { width: 1360, height: 960 }));
    await shot("03-celular", await open("light", "pt-BR", { width: 390, height: 844 }));
    await page.locator("[aria-label='Aceitar a regra Valores sempre em centavos']").click();
    await until(async () => (await page.locator(".convention-rule").count()) === 1);
    await page.locator("[aria-label='Recusar a regra Datas no fuso da quadra']").click();
    await page.locator("#newRules").waitFor({ state: "detached" });
    await page.locator(".convention-row", { hasText: "Armadilhas" }).click();
    await page.locator("#conventionDialog", { hasText: "Reserva duplicada" }).waitFor();
    await shot("04-documento");
    await page.locator("#conventionDialog [aria-label='Editar']").click();
    await page.locator("#conventionDialog .cm-content").click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("Uma linha minha.");
    await shot("05-editar");
    // Closing with changes asks first.
    await page.locator("#conventionDialog [aria-label='Fechar']").click();
    await page.locator("#confirmDialog[open], dialog[open] #confirmOk").first().waitFor();
    await page.keyboard.press("Escape");
    expect(await page.locator("#conventionDialog").isVisible()).toBe(true);
    await page.locator("#conventionDialog .dialog-actions .btn-primary").click();
    await until(async () => (await p.doc("pitfalls")).content.includes("Uma linha minha."));
    await page.locator("label.check", { hasText: "Torre de Comando" }).click();
    await until(async () => !(await owner.get(p.base)).body.enabled);
    await browser.close();
    expect(errors).toEqual([]);
  }, 90_000);
});
