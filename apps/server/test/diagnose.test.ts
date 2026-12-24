/** A milestone that keeps failing its tests: the AI finds out why and proposes the ways out; the person picks one (the screen needs PW_PATH). */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StepType } from "@auto-pilot/protocol";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { freshDatabase, postgresAvailable, projectView, startServer, until, type Client } from "./helpers.js";

const pgUp = await postgresAvailable();
const ok = (output: Record<string, unknown>) => ({ output });
const FAILED = "tests/test_versao.py::test_versao_do_marco";
const evidence = `- \`uv run pytest -q\`: ended with 1 (1 failed, 212 passed)\n\nFailures:\n- ${FAILED}: AssertionError: assert '3' == '4'\n\nEnd of the output:`;
const diagnosis = {
  cause: "O plano pede a versão 4 da classificação, mas o código e os documentos continuam na 3. As correções mudaram só o teste, e a próxima rodada voltou a cobrar o plano.",
  options: [
    { label: "Passar tudo para a versão 4", description: "Segue o plano. Os documentos já classificados são refeitos.", action: "fix", guidance: "Mude VERSAO para 4 em src/classificacao.py." },
    { label: "Manter a versão 3", description: "Nada é refeito, e o plano é corrigido.", action: "fix", guidance: "Corrija o plano e o teste para a versão 3." },
  ],
};
let passes = false;
let hold: Promise<void> | null = null;
let failDiagnosis = false;
let decided: any[] = [];
let told = "";
let afterFix: boolean[] = [];
const asked: any[] = [], fixes: any[] = [], rounds: number[] = [];

const executors: Partial<Record<StepType, Executor>> = {
  interview: async () => ok({ title: "Acervo", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: async (c) => ok({ title: "doc", content_markdown: "# doc", summary: "s", ...((c.step.input as any).kind === "prd" ? { has_ui: false } : {}) }),
  review_artifact: async () => ok({ findings: [], summary: "" }),
  write_plan: async () => ok({ plan_markdown: "# Plano", releases: [{ title: "MVP", milestones: [{ title: "Classificação de documentos", tasks: [{ title: "Classificar" }] }] }] }),
  implement_task: async (c) => {
    const t = (c.step.input as any).task;
    if (t.kind === "fix") fixes.push(t);
    return ok({ summary: `fez ${t.title}`, files: [] });
  },
  qa_gate: async (c) => {
    rounds.push((c.step.input as any).round);
    afterFix.push((c.step.input as any).afterSuiteFix);
    decided = (c.step.input as any).decisions;
    return ok({ hard_floor: { build_ok: true, tests_ok: passes, secrets_found: false, evidence: passes ? "" : evidence }, exit_check: { passed: passes, evidence: "" }, findings: [], summary: "", suite_failed: !passes, deferred: passes ? [] : ["tests"] });
  },
  diagnose_gate: async (c) => {
    asked.push(c.step.input);
    if (hold) await hold;
    if (c.signal.aborted) throw new Error("cancelado");
    if (failDiagnosis) throw new Error("não deu");
    return ok(diagnosis);
  },
  pilot_chat: async (c) => { told = (c.step.input as any).status; return ok({ answer_markdown: "Feito." }); },
  release_review: async () => ok({ version: "0.1.0", review_markdown: "# R", summary: "" }),
};

describe.skipIf(!pgUp || !agentBuilt())("a milestone that keeps failing its tests", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, agent: AgentHandle;
  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors, haiku: async () => "Resumo." });
    owner = srv.client();
    await owner.signup("dono@example.com");
    await owner.post("/api/me/tips", { seen: ["welcome", "preflight", "tour", "route", "first.decision"] });
    await owner.put("/api/me/claude-credential/token", { token: "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-wxyz" });
    agent = await pairAgent(srv.base, (await owner.post(`/api/pairing-codes`)).body.code, mkdtempSync(join(tmpdir(), "ap-diagnose-")));
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
  });
  afterAll(async () => { agent?.stop(); await srv?.app.close(); await env?.drop(); });

  /** Starts a project and stops where its milestone ran out of rounds. */
  async function open(key: string) {
    passes = false;
    asked.length = fixes.length = rounds.length = afterFix.length = 0;
    const id = (await owner.post(`/api/projects`, { key, name: key })).body.id as string;
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: (await owner.get(`/api/projects`)).body.map((p: any) => p.id) });
    await owner.post(`/api/projects/${id}/lifecycle/start`, { idea: "um acervo de documentos" });
    const life = () => projectView(owner, `/api/projects/${id}`);
    const gate = () => until(async () => {
      const v = await life(), cp = v.openCheckpoint;
      if (cp?.kind === "rounds_exhausted") return v;
      if (cp) await owner.post(`/api/projects/${id}/checkpoints/${cp.id}/decide`, { decision: "approve" });
      return false;
    }, 15_000);
    const done = async () => { await gate(); return until(async () => { const v = await life(); return v.openCheckpoint?.diagnosis?.state === "done" && v; }, 15_000); };
    const decide = (cp: string, body: object) => owner.post(`/api/projects/${id}/checkpoints/${cp}/decide`, body);
    return { id, life, gate, done, decide };
  }

  it("investigates by itself, and the way out chosen reaches the correction", async () => {
    const p = await open("acervo");
    const cp = (await p.done()).openCheckpoint;
    expect(cp.diagnosis).toMatchObject({ state: "done", ...diagnosis });
    expect(cp.review.failures).toEqual([`${FAILED}: AssertionError: assert '3' == '4'`]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ milestone: { label: "M1.1" }, releaseBranch: "release/R1", round: rounds.at(-1) });
    expect(asked[0].evidence).toContain(FAILED);
    expect(asked[0].tried.length).toBe(fixes.length);
    expect((await p.decide(cp.id, { decision: "guide" })).status).toBe(400);
    expect((await p.decide(cp.id, { decision: "guide", note: "x".repeat(4001) })).status).toBe(400);
    passes = true;
    expect((await p.decide(cp.id, { decision: "guide", note: "Mude VERSAO para 4" })).status).toBe(200);
    await until(async () => (await p.life()).gates.at(-1)?.passed, 15_000);
    expect(fixes.at(-1).description).toMatch(/^Decisão de quem cuida do projeto[^\n]*\nMude VERSAO para 4\n\n[\s\S]*test_versao_do_marco/);
    // The next gate knows it, so it does not ask for the opposite.
    expect(decided).toEqual([{ question: expect.stringContaining("M1.1"), answer: "Mude VERSAO para 4" }]);
  }, 60_000);

  it("tests again without a correction, as a round of its own, also after a stop", async () => {
    const p = await open("refaz");
    let cp = (await p.done()).openCheckpoint;
    const before = fixes.length, last = rounds.at(-1)!;
    expect((await p.decide(cp.id, { decision: "rerun" })).status).toBe(200);
    const again = async (n: number) => (await until(async () => { const v = await p.life(); return v.openCheckpoint?.review?.round === n && v; }, 15_000)).openCheckpoint;
    cp = await again(last + 1);
    // Still failing: a new decision, with a diagnosis of its own.
    await until(() => asked.length === 2, 15_000);
    expect((await p.decide(cp.id, { decision: "stop" })).status).toBe(200);
    expect((await p.life()).project.engine).toBe("blocked");
    passes = true;
    await owner.post(`/api/projects/${p.id}/lifecycle/resume`);
    await until(async () => (await p.life()).gates.at(-1)?.passed, 15_000);
    expect(rounds.slice(-2)).toEqual([last + 1, last + 2]);
    expect(fixes.length).toBe(before);
  }, 60_000);

  it("a decision is worth one try: failing again, it comes straight back with a new investigation", async () => {
    const p = await open("umavez");
    const cp = (await p.done()).openCheckpoint;
    const last = rounds.at(-1)!;
    // A strategy with rounds and levels to spare changes nothing.
    await env.db.tx(p.id, (c) => c.query("UPDATE projects SET quality_preset = 'premium' WHERE id = $1", [p.id]));
    expect((await p.decide(cp.id, { decision: "guide", note: "Mude VERSAO para 4" })).status).toBe(200);
    const next = (await until(async () => { const v = await p.life(); return v.openCheckpoint && v.openCheckpoint.id !== cp.id && v.openCheckpoint.diagnosis?.state === "done" && v; }, 15_000)).openCheckpoint;
    expect(next.review.round).toBe(last + 1);
    expect(rounds.at(-1)).toBe(last + 1);
    expect(asked.length).toBe(2);
    expect(asked[1].decisions[0].answer).toBe("Mude VERSAO para 4");
    // The failed run of the correction itself may stand for the gate's; the very first gate had no correction before.
    expect([afterFix[0], afterFix.at(-1)]).toEqual([false, true]);

    // Stopped to be put right by hand: Cap. Tom knows where the code is, and his answer does not start the tests.
    await p.decide(next.id, { decision: "stop" });
    await owner.post(`/api/projects/${p.id}/chat`, { text: "Corrija a versão", language: "pt-BR" });
    await until(() => told !== "", 15_000);
    expect(told).toMatch(/did not pass round \d+[\s\S]*release\/R1[\s\S]*test_versao_do_marco/);
    await new Promise((r) => setTimeout(r, 800));
    expect((await p.life()).project.engine).toBe("blocked");
    expect(rounds.at(-1)).toBe(last + 1);
    passes = true;
    await owner.post(`/api/projects/${p.id}/lifecycle/resume`);
    await until(async () => (await p.life()).gates.at(-1)?.passed, 15_000);
    expect(afterFix.at(-1)).toBe(false);
  }, 60_000);

  it("can be decided before the diagnosis comes, and asked again when it failed", async () => {
    failDiagnosis = true;
    const p = await open("falhou");
    await p.gate();
    const cp = (await until(async () => { const v = await p.life(); return v.openCheckpoint?.diagnosis?.state === "failed" && v; }, 15_000)).openCheckpoint;
    failDiagnosis = false;
    let free!: () => void;
    hold = new Promise((r) => (free = r));
    const url = `/api/projects/${p.id}/checkpoints/${cp.id}/diagnose`;
    expect((await owner.post(url)).status).toBe(200);
    expect((await owner.post(url)).status).toBe(409);
    expect((await p.life()).openCheckpoint.diagnosis.state).toBe("running");
    expect((await p.decide(cp.id, { decision: "accept" })).status).toBe(200);
    const state = async () => (await env.db.tx(p.id, (c) => c.query("SELECT state FROM steps WHERE stage = 'diagnose_gate' ORDER BY created_at DESC LIMIT 1"))).rows[0].state;
    free();
    hold = null;
    await until(async () => (await state()) === "cancelled", 15_000);
  }, 60_000);

  it.skipIf(!process.env.PW_PATH)("shows the cause and the ways out on the card", async () => {
    let free!: () => void;
    hold = new Promise((r) => (free = r));
    const p = await open("tela");
    await p.gate();
    const { chromium } = await import(process.env.PW_PATH!);
    const browser = await chromium.launch();
    try {
      const page = async (lang: string, width: number, colorScheme: string) => {
        const ctx = await browser.newContext({ viewport: { width, height: 1000 }, deviceScaleFactor: 2, colorScheme });
        await ctx.addInitScript((l: string) => localStorage.setItem("autopilot.lang", l), lang);
        await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: new URL(srv.base).hostname, path: "/" })));
        const x = await ctx.newPage();
        await x.route("**/api/**", async (r: any) => (r.request().method() === "GET" ? r.continue() : r.fulfill({ response: await r.fetch({ headers: { ...r.request().headers(), origin: "http://127.0.0.1:0" } }) })));
        await x.goto(`${srv.base}/#/p/${p.id}/overview`);
        await x.waitForSelector("#decisao h2");
        return x;
      };
      const shot = async (x: any, name: string) => { if (process.env.SHOTS) await x.locator("#decisao").screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };
      const x = await page("pt-BR", 1360, "dark");
      const errors: string[] = [];
      x.on("pageerror", (e: Error) => errors.push(e.message));
      const go = x.locator("#decisao").getByRole("button", { name: "Continuar", exact: true });
      await x.getByText("Investigando por que não passou…").waitFor();
      await shot(x, "01-investigando");
      // Words written while it investigates stay when the answer comes (the page waits for the person to leave the box).
      await x.getByRole("radio", { name: "Dizer como corrigir" }).click();
      expect(await go.isDisabled()).toBe(true);
      await x.fill("#decisao textarea", "Usar a versão 4");
      free();
      hold = null;
      await x.locator("#cpTitle").click();
      await x.getByText("Passar tudo para a versão 4").waitFor();
      expect(await x.inputValue("#decisao textarea")).toBe("Usar a versão 4");
      await x.getByRole("radio", { name: /Passar tudo/ }).click();
      await shot(x, "02-saidas");
      const en = await page("en", 390, "light");
      expect(await en.locator("#decisao").innerText()).toMatch(/didn't pass its tests[\s\S]*1 test failed[\s\S]*How to go on\?[\s\S]*Recommended[\s\S]*I fixed it: test again[\s\S]*Say how to fix it/);
      expect(await en.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await shot(en, "03-celular-en");
      passes = true;
      await go.click();
      await until(async () => (await p.life()).gates.at(-1)?.passed, 15_000);
      expect(fixes.at(-1).description).toContain("Mude VERSAO para 4 em src/classificacao.py.");
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  }, 90_000);
});
