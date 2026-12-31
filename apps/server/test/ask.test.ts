/**
 * What the AI asks a person and how they answer: context, effects and drawings, their own words with files, and what
 * was understood of them. Real server, agent and Postgres; the browser part needs PW_PATH.
 */
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Question } from "@auto-pilot/protocol";
import { readable, safeName } from "../src/ask-files.js";
import { parseReply } from "../src/intake.js";
import { SKETCH_CHARS } from "../src/runner/asking.js";
import type { Executor } from "../src/runner/executor.js";
import { toQuestions } from "../src/runner/permissions.js";
import { parseUnderstood } from "../src/understanding.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { freshDatabase, postgresAvailable, startServer, until, type Client } from "./helpers.js";

const pgUp = await postgresAvailable();
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const phone = (button: string, note: string) =>
  `<div style="border:1px solid #c9ced8;border-radius:14px;padding:16px;display:grid;gap:12px"><strong style="font-size:18px">Pedido 1042</strong><div style="display:flex;gap:12px;align-items:center"><svg width="44" height="44" viewBox="0 0 44 44"><rect width="44" height="44" rx="8" fill="#E8F0FC"/><path d="M8 28v-9c4 3 7 2 9-2l8 7c3 2 7 2 11 3v4H8z" fill="#1F5FBF"/></svg><span>Tênis azul, 38<br>R$ 240,00</span></div><span style="color:#16794a">Pago</span><span style="background:#5b47e0;color:#fff;border-radius:8px;padding:10px;text-align:center">${button}</span><small>${note}</small></div>`;
const paid: Question = {
  header: "Cancelar pedido pago", multiSelect: false,
  question: "Hoje quem ainda não pagou cancela sozinho. Para quem já pagou, nada foi combinado.\n\nPor exemplo: Ana pagou R$ 240 num tênis e, dez minutos depois, viu que errou o número. A loja ainda não separou o produto.\n\nO que Ana deve ver na tela do pedido?",
  options: [
    { label: "Ela cancela sozinha", description: "Ana resolve na hora. A loja devolve o dinheiro sem poder recusar.", preview: phone("Cancelar pedido", "O dinheiro volta em até 7 dias.") + `<script>parent.hacked = 1</script><a href="https://example.com">x</a>` },
    { label: "A loja aprova", description: "A loja evita abuso. Ana espera, e alguém precisa responder todo dia.", preview: phone("Pedir cancelamento", "A loja responde em até 1 dia.") },
    { label: "Só falando com a loja", description: "Nada novo para construir. Ana depende do atendimento.", preview: phone("Falar com a loja", "De segunda a sexta.") },
  ],
};
const mail: Question = {
  header: "Aviso por e-mail", multiSelect: false,
  question: "Depois do cancelamento, Ana pode receber um e-mail com o valor devolvido. Ele chega?",
  options: [{ label: "Sim", description: "Ana guarda a prova." }, { label: "Não", description: "Ana confere no app." }],
};

describe("the pieces of a question and its answer", () => {
  it("keeps a drawing whole or leaves it out", () => {
    const q = (preview: unknown) => toQuestions({ questions: [{ question: "a?", header: "x", options: [{ label: "1", preview }, { label: "2" }] }] })[0]!.options[0];
    expect(q("<b>oi</b>")).toEqual({ label: "1", description: "", preview: "<b>oi</b>" });
    for (const bad of ["", 3, "x".repeat(SKETCH_CHARS + 1)]) expect(q(bad)).toEqual({ label: "1", description: "" });
    const r = parseReply(JSON.stringify({ questions: [{ question: "Serve?", options: [{ label: "a", preview: "x".repeat(SKETCH_CHARS + 1) }, { label: "b", preview: "<i>b</i>" }] }] })) as any;
    expect(r.questions[0].options.map((o: any) => o.preview)).toEqual([undefined, "<i>b</i>"]);
  });
  it("takes pictures and what has text, under a harmless name", async () => {
    expect(safeName("../../.ssh/chave do João?.txt")).toBe("chave-do-João_.txt");
    expect(safeName("...")).toBe("arquivo");
    expect(await readable("foto.txt", PNG)).toMatchObject({ name: "foto.png", mime: "image/png" });
    expect(await readable("regras.md", Buffer.from("Até 7 dias"))).toMatchObject({ name: "regras.md", mime: "text/plain" });
    expect((await readable("falsa.png", Buffer.from("texto"))).name).toBe("falsa.png.txt");
    await expect(readable("planilha.xlsx", Buffer.from("PK\u0003\u0004\0\0"))).rejects.toThrow("Use uma imagem");
    await expect(readable("quebrado.pdf", Buffer.from("%PDF-1.4 nada"))).rejects.toThrow("PDF");
    const pdf = "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 100]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n4 0 obj<</Length 44>>stream\nBT /F1 12 Tf 10 50 Td (Troca em 7 dias) Tj ET\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>";
    const read = await readable("politica.pdf", Buffer.from(pdf));
    expect(read.name).toBe("politica.pdf.txt");
    expect(read.data.toString()).toContain("Troca em 7 dias");
  });
  it("reads what was understood, or nothing", () => {
    expect(parseUnderstood('ok ```{"points":[{"about":"Quem","text":"Ana"}],"doubt":null}```')).toEqual({ points: [{ about: "Quem", text: "Ana" }], doubt: null });
    for (const bad of [null, "não sei", '{"points":[]}', "{"]) expect(parseUnderstood(bad)).toBeNull();
  });
});

describe.skipIf(!pgUp || !agentBuilt())("answering a question", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, stranger: Client, agent: AgentHandle, machineId: string;
  const dir = mkdtempSync(join(tmpdir(), "ap-ask-"));
  const got: Record<string, string>[] = [];
  const prompts: { prompt: string; pictures: number }[] = [];
  let asks: Question[] = [paid];
  const echo: Executor = async (ctx) => { const { answers } = await ctx.askQuestions(asks); got.push(answers); return { output: {} }; };
  const understood = { points: [{ about: "Quem cancela", text: "O cliente, sozinho, até a loja separar o produto" }, { about: "Motivo", text: "A tela pergunta por que ele desistiu" }], doubt: { question: "Responder o motivo é obrigatório?", options: ["Sim, sempre", "Não, pode pular"] } };

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { publicUrl: "http://127.0.0.1:4611", executors: { echo }, haiku: async (_e, prompt, _o, _m, limits) => { prompts.push({ prompt, pictures: limits?.pictures?.length ?? 0 }); return prompt.includes('"points"') ? JSON.stringify(understood) : prompt.includes("still have a question") ? "Aí vira devolução." : "A diferença é quem dá a última palavra."; } });
    owner = srv.client(); stranger = srv.client();
    await owner.signup("dono@example.com"); await stranger.signup("fora@example.com");
    await owner.post("/api/me/tips", { seen: ["welcome", "preflight", "tour", "route", "first.decision"] });
    await owner.put("/api/me/claude-credential/token", { token: "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-wxyz" });
    agent = await pairAgent(srv.base, (await owner.post("/api/pairing-codes")).body.code, dir);
    machineId = agent.agentId;
    agent.start();
    await until(() => srv.relay.isOnline(machineId));
  });
  afterAll(async () => { agent?.stop(); await srv?.app.close(); await env?.drop(); });

  async function ask(key: string, questions: Question[]) {
    asks = questions;
    const id = (await owner.post("/api/projects", { key, name: "Loja Aurora" })).body.id as string;
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: (await owner.get("/api/projects")).body.map((p: any) => p.id) });
    const r = await owner.post(`/api/projects/${id}/steps`, { machineId, type: "echo", input: {} });
    expect(r.status).toBeLessThan(300);
    const step = `/api/projects/${id}/steps/${r.body.stepId}`;
    const open = await until(async () => (await owner.get(step)).body.asks.find((a: any) => !a.answered));
    return { id, step, askId: open.askId as string, open };
  }

  it("puts the files where the AI opens them and tells it so", async () => {
    const { id, step, askId, open } = await ask("arquivos", [paid]);
    expect(open.questions[0].options[0].preview).toContain("Cancelar pedido");
    const files = `${step}/asks/${askId}/files`;
    const up = async (name: string, data: Buffer, as = owner) => as.post(files, { name, data: data.toString("base64") });
    expect((await up("x.png", PNG, stranger)).status).toBe(404);
    expect((await up("planilha.xls", Buffer.from([0xd0, 0xcf, 0, 0]))).status).toBe(400);
    const pic = (await up("rascunho.png", PNG)).body, note = (await up("regras.txt", Buffer.from("Até 7 dias"))).body;
    expect([pic.image, note.image]).toEqual([true, false]);
    expect((await owner.raw("GET", `${files}/${pic.id}`)).headers.get("content-type")).toBe("image/png");
    expect((await stranger.raw("GET", `${files}/${pic.id}`)).status).toBe(404);

    const u = await owner.post(`${step}/asks/${askId}/understood`, { question: paid.question, answer: "Cancela sozinho", files: [pic.id, note.id] });
    expect(u.body.understood).toEqual(understood);
    expect(prompts.at(-1)).toMatchObject({ pictures: 1 });
    expect(prompts.at(-1)!.prompt).toContain("Até 7 dias");
    expect((await owner.post(`/api/projects/${id}/summary/ask/question`, { ref: `${step.split("/").pop()}/${askId}`, question: "E se já foi enviado?" })).body.text).toBe("Aí vira devolução.");

    expect((await owner.post(`${step}/answers`, { askId, answers: { [paid.question]: "x" }, files: { [paid.question]: ["00000000-0000-4000-8000-000000000000"] } })).status).toBe(400);
    expect((await owner.post(`${step}/answers`, { askId, answers: { [paid.question]: "Cancela sozinho" }, files: { [paid.question]: [pic.id, note.id] } })).status).toBe(200);
    const answer = await until(() => got.at(-1)?.[paid.question]);
    const paths = [...answer.matchAll(/^- (.+)$/gm)].map((m) => m[1]!);
    expect(answer).toMatch(/^Cancela sozinho\n\nThe person sent these files/);
    expect(paths.map((p) => p.replace(/^.*\.autopilot[\\/]anexos[\\/]\w{8}-/, ""))).toEqual(["rascunho.png", "regras.txt"]);
    expect(readFileSync(paths[0]!).equals(PNG)).toBe(true);
    // What people see keeps their words apart from the files.
    const kept = (await owner.get(step)).body.asks[0].answer;
    expect(kept.answers[paid.question]).toBe("Cancela sozinho");
    expect(kept.files[paid.question]).toHaveLength(2);
    expect((await up("tarde.txt", Buffer.from("x"))).status).toBe(409);
  }, 30_000);

  describe.skipIf(!process.env.PW_PATH)("on the page", () => {
    let browser: any;
    beforeAll(async () => { const { chromium } = await import(process.env.PW_PATH!); browser = await chromium.launch(); });
    afterAll(() => browser?.close());
    async function page(id: string, lang: string, viewport: { width: number; height: number }, colorScheme: string) {
      const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, colorScheme });
      await ctx.addInitScript((l: string) => { if (window === top) localStorage.setItem("autopilot.lang", l); }, lang);
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: srv.base })));
      const p = await ctx.newPage(), errors: string[] = [];
      p.on("pageerror", (e: Error) => errors.push(e.message));
      await p.goto(`${srv.base}/#/p/${id}/overview`);
      await p.waitForSelector(".ask-title");
      const c = p.locator(".card-attention").filter({ has: p.locator(".ask-title") });
      const shot = async (name: string, all = false) => { if (process.env.SHOTS) await (all ? p : c).screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };
      return { p, c, errors, shot };
    }

    it("asks with context and drawings, says back the person's own words and sends them", async () => {
      const { id } = await ask("tela", [paid, mail]);
      const { p, c, errors, shot } = await page(id, "pt-BR", { width: 1440, height: 1000 }, "light");
      expect(await c.innerText()).toMatch(/1 de 2[\s\S]*Cancelar pedido pago[\s\S]*Ana pagou[\s\S]*O que Ana deve ver na tela do pedido\?[\s\S]*Recomendado/);
      await shot("1-pergunta");
      await c.getByRole("button", { name: "Ver o desenho de cada opção" }).or(c.getByRole("button", { name: "Espiar" })).first().click();
      await p.waitForSelector("#sketchDialog[open]");
      expect(await p.locator("#sketchDialog iframe").count()).toBe(3);
      await p.waitForTimeout(300);
      await shot("2-espiar", true);
      expect(await p.evaluate(() => (window as any).hacked)).toBeUndefined();
      expect(await p.locator("#sketchDialog iframe").first().getAttribute("srcdoc")).not.toMatch(/<script|example\.com/);
      await p.locator("#sketchDialog").getByRole("button", { name: "Escolher esta" }).first().click();
      expect(await c.getByRole("radio", { name: /A loja aprova/ }).getAttribute("aria-checked")).toBe("true");

      await c.getByRole("radio", { name: "Responder do meu jeito" }).click();
      const go = c.getByRole("button", { name: "Continuar" });
      expect(await go.isDisabled()).toBe(true);
      await c.locator("textarea").fill("O cliente pode cancelar sozinho até a loja separar o produto. Depois disso, só falando com a gente.\n\nQuero saber por que ele desistiu.");
      await c.locator("input[type=file]").setInputFiles([{ name: "rascunho.png", mimeType: "image/png", buffer: PNG }, { name: "politica.txt", mimeType: "text/plain", buffer: Buffer.from("7 dias") }]);
      await c.locator(".answer-file").nth(1).waitFor();
      await until(async () => !(await go.isDisabled()));
      await shot("3-resposta");
      await go.click();
      expect(await c.locator(".ask-title").innerText()).toBe("Aviso por e-mail");
      await go.click();
      await c.getByText("Quem cancela").waitFor();
      const send = c.getByRole("button", { name: "Enviar" });
      expect(await send.isDisabled()).toBe(true);
      await c.getByRole("radio", { name: "Não, pode pular" }).click();
      await shot("4-entendi");
      // What was understood stays while the other answer changes; new words are read again.
      await c.getByRole("button", { name: /^Mudar: Aviso/ }).click();
      await c.getByRole("radio", { name: /^Não/ }).click();
      await c.getByRole("button", { name: "Salvar" }).click();
      await send.click();
      const all = await until(() => (got.at(-1)?.[mail.question] ? got.at(-1) : undefined));
      expect(all[mail.question]).toBe("Não");
      expect(all[paid.question]).toMatch(/^O cliente pode cancelar[\s\S]*Confirmei este entendimento:\n- Quem cancela: [\s\S]*Responder o motivo é obrigatório\? Não, pode pular[\s\S]*rascunho\.webp\n- .*politica\.txt$/);
      await p.waitForSelector(".ask-title", { state: "detached" });
      expect(errors).toEqual([]);
    }, 60_000);

    it("goes in one click with an option, on a phone and in English", async () => {
      const { id } = await ask("fone", [paid]);
      const before = got.length;
      const { p, c, errors, shot } = await page(id, "en", { width: 390, height: 844 }, "dark");
      expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await shot("5-celular");
      await c.getByRole("button", { name: "I don't understand" }).click();
      await p.getByText("última palavra").waitFor();
      await p.getByPlaceholder("Still unsure? Ask").fill("E se já foi enviado?");
      await p.locator("#explainDialog form button").click();
      await p.getByText("Aí vira devolução.").waitFor();
      await shot("6-explicar", true);
      await p.keyboard.press("Escape");
      await c.getByRole("button", { name: "Send" }).click();
      expect(await until(() => got.length > before && got.at(-1)![paid.question])).toBe("Ela cancela sozinha");
      expect(errors).toEqual([]);
    }, 60_000);
  });
});
