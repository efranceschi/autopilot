/** What the AI decided in the requirements: the engine tells the writer what the person said, and the person corrects the list. Real server, agent and Postgres, faked model; the browser part needs PW_PATH. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { type Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();
const ok = (output: object) => ({ output });
const decided = [
  { text: "A lista de trocas mostra 20 por página.", quote: "mostra 20 por página" },
  { text: "O nome do cliente aceita até 80 caracteres.", quote: "até 80 caracteres" },
];
const question = "Ana pediu a troca no dia 20.\n\nAté quando Ana pode trocar?";
const writes: any[] = [], reviews: any[] = [];
const executors: Record<string, Executor> = {
  interview: async () => ok({ title: "Loja", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: async (c) => {
    const i = c.step.input as any;
    writes.push(i);
    return ok({
      title: i.kind, summary: "- **Trocas** pela página do pedido", has_ui: false, content_markdown: "# Requisitos\n\nA lista mostra 20 por página. O nome aceita até 80 caracteres.",
      ...(i.kind === "prd" ? { assumptions: { asked: 1, answers: [{ question, answer: "Até 30 dias" }], decided } } : {}),
    });
  },
  review_artifact: async (c) => (reviews.push(c.step.input), ok({ findings: [], summary: "" })),
};

describe.skipIf(!pgUp || !agentBuilt())("what the AI decided in the requirements", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>, srv: Awaited<ReturnType<typeof startServer>>, owner: Client, agent: AgentHandle, browser: any, id: string, base: string;
  const life = async () => (await owner.get(`${base}/lifecycle`)).body;
  const waiting = () => until(async () => (await life()).openCheckpoint?.stage === "prd_checkpoint", 15_000);
  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors });
    owner = srv.client();
    await owner.signup("dono@example.com");
    await owner.post("/api/me/tips", { seen: ["welcome", "preflight", "tour", "route", "first.decision"] });
    agent = await pairAgent(srv.base, (await owner.post(`/api/pairing-codes`)).body.code, mkdtempSync(join(tmpdir(), "ap-decided-")));
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
    id = (await owner.post(`/api/projects`, { key: "loja", name: "Loja" })).body.id;
    base = `/api/projects/${id}`;
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "uma loja com trocas" })).status).toBe(201);
    await waiting();
    if (process.env.PW_PATH) browser = await (await import(process.env.PW_PATH)).chromium.launch();
  });
  afterAll(async () => { await browser?.close(); agent?.stop(); await srv?.app.close(); await env?.drop(); });

  it("tells the writer what the person said, and the next steps what they answered", async () => {
    expect(writes[0].check).toEqual({ asked: 0, answers: [], decided: [], said: ["uma loja com trocas"] });
    expect(reviews[0].scope).toContain("Até quando Ana pode trocar? **Até 30 dias**");
    expect((await life()).artifacts.find((a: any) => a.kind === "prd").decided).toEqual(decided);
  });

  it("a rule taken out by hand leaves the list", async () => {
    expect((await owner.put(`${base}/artifacts/prd`, { content: "# Requisitos\n\nO nome aceita até 80 caracteres." })).status).toBe(200);
    expect((await life()).artifacts.find((a: any) => a.kind === "prd").decided).toEqual([decided[1]]);
  });

  it("the person corrects the list, and it goes back to the writer", async () => {
    const n = writes.length;
    const cp = (await life()).openCheckpoint;
    if (!browser) await owner.post(`${base}/checkpoints/${cp.id}/decide`, { decision: "request_changes", note: "até 200" });
    else {
      const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 2 });
      await ctx.addInitScript(() => localStorage.setItem("autopilot.lang", "pt-BR"));
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: new URL(srv.base).hostname, path: "/" })));
      const p = await ctx.newPage();
      await p.route("**/api/**", async (r: any) => (r.request().method() === "GET" ? r.continue() : r.fulfill({ response: await r.fetch({ headers: { ...r.request().headers(), origin: "http://127.0.0.1:0" } }) })));
      const errors: string[] = [];
      p.on("pageerror", (e: Error) => errors.push(e.message));
      await p.goto(`${srv.base}/#/p/${id}/overview`);
      const shot = async (name: string) => { if (process.env.SHOTS) await p.screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };
      await p.locator("#decisao").getByRole("button", { name: "O que a IA decidiu (1)" }).waitFor();
      await shot("01-confirmar");
      await p.locator("#decisao").getByRole("button", { name: "O que a IA decidiu (1)" }).click();
      const d = p.locator("#decidedDialog");
      expect(await d.getByRole("button", { name: "Enviar correções" }).isDisabled()).toBe(true);
      await d.getByRole("button", { name: /^Corrigir/ }).click();
      await d.locator("textarea").fill("até 200");
      await shot("02-corrigir");
      await d.getByRole("button", { name: "Enviar correções" }).click();
      await until(async () => !(await d.evaluate((e: any) => e.open)));
      expect(errors).toEqual([]);
    }
    await until(() => writes.length > n, 15_000);
    expect(writes[n].changeRequest).toContain("até 200");
    expect(writes[n].check).toMatchObject({ asked: 0, answers: [{ answer: "Até 30 dias" }], said: ["uma loja com trocas", expect.stringContaining("até 200")] });
    await waiting();
  });

  it("after the confirmation, a correction becomes a request", async () => {
    if (!browser) return;
    await owner.post(`${base}/checkpoints/${(await life()).openCheckpoint.id}/decide`, { decision: "approve" });
    const p = (await browser.contexts()[0].pages())[0];
    await p.goto(`${srv.base}/#/p/${id}/docs/prd`);
    const open = p.getByRole("button", { name: "O que a IA decidiu" });
    await open.waitFor();
    if (process.env.SHOTS) await p.screenshot({ path: join(process.env.SHOTS, "03-documento.png") });
    await open.click();
    const d = p.locator("#decidedDialog");
    await d.getByRole("button", { name: /^Corrigir/ }).first().click();
    await d.locator("textarea").first().fill("50 por página");
    await d.getByRole("button", { name: "Enviar correções" }).click();
    expect(await p.locator("#newItemDialog textarea").first().inputValue()).toContain("50 por página");
    expect(await p.locator('#newItemDialog [data-kind="change"]').getAttribute("aria-pressed")).toBe("true");
  });
});
