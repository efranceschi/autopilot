/**
 * The least a request must say before it is built: what counts as said, who is asked, and that nothing is built before
 * the answers. Real server, agent and Postgres, faked model; the browser part needs PW_PATH.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { answered, AREAS, complete, judge, parseAnalyst, requirementsMarkdown } from "../src/requirements.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { type Client, freshDatabase, postgresAvailable, projectView, startServer, until } from "./helpers.js";

const claude = vi.hoisted(() => ({ runs: [] as { prompt: string; o: any }[], reply: (_p: string, _ctx: any): any => null }));
vi.mock("../src/runner/claude.js", async (original) => ({
  ...(await original<object>()),
  runClaude: async (ctx: any, prompt: string, _s: unknown, o: any) => {
    claude.runs.push({ prompt, o });
    return { output: await claude.reply(prompt, ctx), usage: { costUsd: 1, turns: 1, tokens: 10, durationMs: 1 } };
  },
}));
const { lifecycleExecutors } = await import("../src/runner/lifecycle-executors.js");

const pgUp = await postgresAvailable();
const ok = (output: object) => ({ output });
const isAnalyst = (p: string) => p.startsWith("You are the requirements analyst");
const box = (text: string, button: string) => `<div style="border:1px solid #c9ced8;border-radius:12px;padding:16px;display:grid;gap:10px"><strong>Pedido 1042</strong><span>${text}</span><span style="background:#5b47e0;color:#fff;border-radius:8px;padding:10px;text-align:center">${button}</span></div>`;
const late = {
  area: "rules",
  status: "missing",
  ask: {
    header: "Prazo para trocar",
    question: "Hoje a loja não diz até quando aceita uma troca.\n\nPor exemplo: Ana recebeu um tênis no dia 1º e pediu a troca no dia 20.\n\nAté quando Ana pode trocar?",
    options: [
      { label: "Até 7 dias", description: "Ana não consegue mais trocar no dia 20.", preview: box("O prazo acabou no dia 8.", "Falar com a loja") },
      { label: "Até 30 dias", description: "Ana troca; a loja recebe produtos mais usados.", preview: box("Você pode trocar até o dia 31.", "Pedir a troca") },
    ],
  },
};
const stock = {
  area: "exceptions",
  status: "missing",
  ask: {
    header: "Sem o número pedido",
    question: "Ana pede o número 39, mas ele acabou.\n\nO que acontece com o pedido dela?",
    options: [{ label: "Ela recebe o dinheiro", description: "Ana não espera, e a loja perde a venda." }, { label: "Ela espera chegar", description: "A venda continua, mas sem data certa." }],
  },
};
const rest = (...missing: { area: string }[]) => ({ points: [...missing, ...AREAS.filter((a) => !missing.some((m) => m.area === a)).map((area) => ({ area, status: "untouched", text: "não muda" }))] });

describe("what counts as a requirement", () => {
  const input = { language: "pt-BR", said: ["O cliente troca o produto pela página do pedido."], project: "Só o dono do pedido vê a página." };
  it("takes the person's own words, never an assumption", () => {
    const { settled, missing } = judge(input, {
      points: [
        { area: "who", status: "said", quote: "o CLIENTE  troca o produto", text: "O cliente da loja", ask: null },
        { area: "behavior", status: "said", quote: "recebe um e-mail", text: "O cliente recebe um e-mail", ask: null },
        { area: "permissions", status: "said", quote: "Só o dono do pedido", text: "O dono do pedido", ask: null },
        { area: "done", status: "said", quote: "", text: "", ask: null },
        { area: "out", status: "untouched", quote: "", text: "", ask: null },
        { ...(late as any), quote: "", text: "" },
      ],
    });
    expect(settled).toEqual([
      { area: "who", how: "said", text: "O cliente da loja" },
      { area: "permissions", how: "said", text: "O dono do pedido" },
      { area: "out", how: "na", text: "" },
    ]);
    expect(missing.map((q) => q.area)).toEqual(["behavior", "rules", "exceptions", "done"]);
    expect(missing[0]!.question).toBe("Entendi assim: O cliente recebe um e-mail\n\nÉ isso mesmo?");
    expect(missing[1]!.options.map((o) => o.label)).toEqual(["Até 7 dias", "Até 30 dias", "Não se aplica"]);
    for (const q of missing) expect(q.options.length).toBeGreaterThanOrEqual(2);
  });
  it("asks about what the analyst settled and still left open", () => {
    const { settled, missing } = judge(input, {
      points: [
        { area: "permissions", status: "untouched", quote: "", text: "Só o cliente troca; o atendente não foi citado.", open: "O atendente também pode trocar.", ask: null },
        { area: "who", status: "said", quote: "o cliente", text: "O cliente da loja", open: " ", ask: null },
        { area: "out", status: "untouched", quote: "", text: "nada", open: null, ask: null },
      ],
    });
    expect(settled.map((r) => r.area)).toEqual(["who", "out"]);
    const q = missing.find((m) => m.area === "permissions")!;
    expect(q.question).toBe("Entendi assim: Só o cliente troca; o atendente não foi citado.\n\nÉ isso mesmo?");
    expect(q.options.map((o) => o.label)).toEqual(["É isso mesmo", "O atendente também pode trocar", "Não se aplica"]);
  });
  it("asks once who else may do it", () => {
    const who = { area: "who" as const, status: "said" as const, quote: "o cliente", text: "O cliente da loja", open: "O atendente também pode trocar?", ask: null };
    const may = { area: "permissions" as const, status: "missing" as const, quote: "", text: "", ask: { header: "Quem pode", question: "O atendente também pode trocar pelo cliente?", options: [{ label: "Sim", description: "" }, { label: "Não", description: "" }] } };
    const both = judge(input, { points: [who, may] });
    expect(both.settled.map((r) => r.area)).toEqual(["who"]);
    expect(both.missing.map((m) => m.area)).toContain("permissions");
    // Nobody else asks: the question stays, and its option reads as an answer.
    const alone = judge(input, { points: [who] }).missing.find((m) => m.area === "who")!;
    expect(alone.options[1]!.label).toBe("O atendente também pode trocar");
  });
  it("does not take the question for the answer", () => {
    const point = (quote: string) => ({ points: [{ area: "rules" as const, status: "said" as const, quote, text: "7 dias", ask: null }] });
    const i = { ...input, answers: [{ question: "O prazo é de 7 dias?", answer: "Sim, sete" }] };
    expect(judge(i, point("prazo é de 7 dias")).settled).toEqual([]);
    expect(judge(i, point("sim, sete")).settled).toHaveLength(1);
  });
  it("asks a prototype for the short list only", () => {
    expect(judge({ ...input, short: true }, { points: [] }).missing.map((q) => q.area)).toEqual(["who", "behavior", "done"]);
    const three = (["who", "behavior", "done"] as const).map((area) => ({ area, how: "na" as const, text: "" }));
    expect([complete(three, true), complete(three)]).toEqual([true, false]);
  });
  it("needs every answer, and writes them down", () => {
    const { missing } = judge(input, parseAnalyst(JSON.stringify(rest(late, stock)))!);
    const [a, b] = missing.map((q) => q.question) as [string, string];
    expect(answered(missing, { [a]: "Até 7 dias" }, "pt-BR")).toBeNull();
    const r = answered(missing, { [a]: "Até 7 dias", [b]: "Não se aplica" }, "pt-BR")!;
    expect(r.map((x) => x.how)).toEqual(["answered", "na"]);
    expect(requirementsMarkdown(r, "pt-BR")).toMatch(/## Requisitos confirmados[\s\S]*\*\*Regras:\*\* .*Até quando Ana pode trocar\? \*\*Até 7 dias\*\*/);
    expect(parseAnalyst("nada")).toBeNull();
  });
});

describe("the brief of a new project", () => {
  const run = async (input: object, answers: (q: any) => string) => {
    const asked: any[] = [], written: Record<string, string> = {};
    claude.runs.length = 0;
    const ctx: any = {
      step: { id: "s", projectId: "p", type: "interview", input: { idea: "Uma loja com trocas", language: "pt-BR", autoAnswer: true, mode: "idea", ...input } },
      cwd: "/ws", path: posix, signal: new AbortController().signal, emit: () => {},
      askQuestions: async (qs: any[]) => (asked.push(...qs), { answers: Object.fromEntries(qs.map((q) => [q.question, answers(q)])) }),
      machine: { id: "m", call: async (op: string, a: any) => (op === "glob" ? { files: [], truncated: false } : ((written[a.path] = a.content), { sha256: "", size: 0 })) },
    };
    const r = await lifecycleExecutors.interview(ctx);
    return { r, asked, brief: written["/ws/docs/brief.md"]! };
  };
  it("asks a person what is missing at every autonomy level", async () => {
    claude.reply = (p) => (isAnalyst(p) ? rest(late) : { title: "Loja", brief_markdown: "# Brief\nTroca em 90 dias.", has_ui: true });
    const { r, asked, brief } = await run({ requirements: "full" }, (q) => `${q.options[1].label}\n\nThe person sent this file with the answer. Open it`);
    expect(asked.map((q) => q.header)).toEqual(["Prazo para trocar"]);
    expect(brief).toMatch(/Troca em 90 dias\.\n\n## Requisitos confirmados[\s\S]*Até 30 dias\*\*\n$/);
    expect(r.usage).toMatchObject({ costUsd: 2, tokens: 20 });
    expect(claude.runs[1]!.o.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(claude.runs[1]!.prompt).toContain("<person>\nUma loja com trocas\n</person>");
    await expect(run({ requirements: "full" }, () => "")).rejects.toThrow("faltam respostas");
  });
  it("does not take our own text for the person's, nor bothers who only maintains", async () => {
    await run({ requirements: "full", ideaIsOurs: true }, (q) => q.options[0].label);
    expect(claude.runs[1]!.prompt).toContain("<person>\n\n</person>");
    expect((await run({}, () => "x")).asked).toEqual([]);
    expect(claude.runs).toHaveLength(1);
  });
});

describe("the requirements document", () => {
  const isChecker = (p: string) => p.startsWith("You check a requirements document");
  const isEditor = (p: string) => p.startsWith("The product owner decided");
  const doc = "# Requisitos\n\n- **AC-1:** O cliente troca o produto.\n- **AC-2:** A troca vale por 7 dias.\n- **AC-3:** A lista mostra 20 por página.";
  const rules = [
    { quote: "A troca vale por 7 dias", text: "A troca vale por 7 dias.", weighs: "stops", ask: late.ask },
    { quote: "A lista mostra 20 por página.", text: "A lista mostra 20 trocas por página.", weighs: "no" },
    { quote: "O frete é grátis", text: "O frete da troca é grátis.", weighs: "money", ask: stock.ask },
  ];
  const run = async (input: object, answer: (q: any) => string) => {
    const asked: any[] = [], written: string[] = [];
    claude.runs.length = 0;
    const ctx: any = {
      step: { id: "s", projectId: "p", type: "write_artifact", input: { kind: "prd", language: "pt-BR", autoAnswer: true, sources: [{ kind: "brief", version: 1, content: "# Brief" }], ...input } },
      cwd: "/ws", path: posix, signal: new AbortController().signal, emit: () => {},
      askQuestions: async (qs: any[]) => (asked.push(...qs), { answers: Object.fromEntries(qs.map((q) => [q.question, answer(q)])) }),
      machine: { id: "m", call: async (_op: string, a: any) => (written.push(a.content), { sha256: "", size: 0 }) },
    };
    const o = (await lifecycleExecutors.write_artifact(ctx)).output as any;
    return { o, asked, written };
  };
  it("asks about what weighs at every autonomy level, lists the rest and follows the answer", async () => {
    const editor = (edits: object[]) => (p: string) => (isChecker(p) ? { rules } : isEditor(p) ? { edits, summary: "" } : { title: "Requisitos", content_markdown: doc, summary: "Trocas" });
    claude.reply = editor([{ old: "vale por 7 dias", new: "vale por 30 dias" }]);
    const check = { said: ["Uma loja com trocas"] };
    const other = await run({ check }, (q) => q.options[1].label);
    expect(other.asked.map((q) => q.header)).toEqual(["Prazo para trocar"]); // never about words the document does not have
    expect(claude.runs).toHaveLength(3);
    expect(claude.runs[2]!.prompt).toContain("The person answered: Até 30 dias");
    expect(other.o.content_markdown).toBe(doc.replace("7 dias", "30 dias")); // the rest stays letter by letter
    expect(other.o.summary).toBe("Trocas");
    expect(other.written).toEqual([`${other.o.content_markdown}\n`]);
    expect(other.o.assumptions).toEqual({ asked: 1, answers: [{ question: late.ask.question, answer: "Até 30 dias" }], decided: [{ text: rules[1]!.text, quote: rules[1]!.quote }] });
    // Kept as it is: nothing to write again.
    const same = await run({ check }, (q) => `${q.options[0].label} (${q.options[0].description})`);
    expect(claude.runs).toHaveLength(2);
    expect(same.o.content_markdown).toBe(doc);
    await expect(run({ check }, () => "")).rejects.toThrow("faltam respostas");
    // A passage that is not there, or a rule left as it was: told once, then the step fails instead of losing the answer.
    claude.reply = editor([{ old: "vale por sete dias", new: "vale por 30 dias" }]);
    await expect(run({ check }, (q) => q.options[1].label)).rejects.toThrow("não recebeu as respostas");
    expect(claude.runs).toHaveLength(4);
    expect(claude.runs[3]!.prompt).toContain("is not in the document, letter by letter: vale por sete dias");
    claude.reply = editor([]);
    await expect(run({ check }, (q) => q.options[1].label)).rejects.toThrow("não recebeu as respostas");
  });
  it("looks only at what a revision brought in, and stops asking past the limit", async () => {
    const check = { said: [], asked: 5, answers: [], decided: [{ text: "antiga", quote: "A lista mostra 20 por página." }, { text: "saiu", quote: "Trocas por carta" }] };
    claude.reply = (p) => (isChecker(p) ? { rules } : { title: "Requisitos", content_markdown: doc, summary: "" });
    const before = { kind: "prd", version: 1, content: doc.replace("- **AC-2:** A troca vale por 7 dias.\n", "- Trocas por carta\n") };
    const r = await run({ check, previous: before }, () => "x");
    expect(r.asked).toEqual([]);
    const seen = claude.runs[1]!.prompt.split("<document>\n")[1]!;
    expect(seen).toContain("AC-2");
    expect(seen).not.toMatch(/AC-1|AC-3|por carta/);
    expect(r.o.assumptions.decided.map((d: any) => d.text)).toEqual(["antiga", rules[0]!.text]);
    await run({ check, previous: { ...before, content: doc } }, () => "x");
    expect(claude.runs).toHaveLength(1); // nothing changed, nothing to check
  });
  it("leaves the other documents alone", async () => {
    claude.reply = () => ({ title: "Arquitetura", content_markdown: doc, summary: "" });
    expect((await run({ kind: "architecture" }, () => "x")).o.assumptions).toBeUndefined();
    expect(claude.runs).toHaveLength(1);
  });
});

const fakes: Record<string, Executor> = {
  interview: async () => ok({ title: "Loja", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: async (c) => ok({ title: (c.step.input as any).kind, content_markdown: "# doc", summary: "", has_ui: false }),
  review_artifact: async () => ok({ findings: [], summary: "" }),
  write_plan: async () => ok({ plan_markdown: "# Plano", releases: [{ title: "Loja", milestones: [{ title: "Loja", tasks: [{ title: "Fazer a loja" }] }] }] }),
  implement_task: async () => ok({ summary: "O valor total agora soma o frete", commit: "c1" }),
  qa_gate: async () => ok({ hard_floor: { build_ok: true, tests_ok: true, secrets_found: false, evidence: "" }, exit_check: { passed: true, evidence: "" }, findings: [], summary: "" }),
  release_review: async (c) => ok({ version: `0.${(c.step.input as any).release.seq}.0`, review_markdown: "# r", summary: "" }),
  finalize_release: async (c) => ok({ tag: `v${(c.step.input as any).version}`, mainCommit: "m" }),
};

describe.skipIf(!pgUp || !agentBuilt())("nothing is built before the answers", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>, srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, dev: Client, other: Client, agent: AgentHandle, base: string, browser: any;
  const prompts: string[] = [];
  let analyst: (p: string) => object | null = () => rest();
  const item = async (key: string, as = owner) => (await as.get(`${base}/items/${key}`)).body.issue;
  const life = () => projectView(owner, base);
  const report = async (title: string, more: object = {}, as = owner) => (await as.post(`${base}/issues`, { title, kind: "improvement", ...more })).body;
  const bell = async (as = owner) => (await as.get("/api/notifications")).body.items.filter((n: any) => n.type === "requirements").map((n: any) => n.data.key);
  const approve = async () => {
    const l = await until(async () => { const x = await life(); return x.openCheckpoint?.kind === "release" && x; }, 15000);
    expect((await owner.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "approve" })).status).toBe(200);
    await until(async () => (await life()).project.engine === "done", 15000);
  };

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: fakes, requirements: undefined, holdReleases: true, publicUrl: "http://127.0.0.1:4637", haiku: async (_e, p) => { if (!isAnalyst(p)) return null; prompts.push(p); const o = analyst(p); return o && JSON.stringify(o); } });
    owner = srv.client();
    await owner.signup("dono@example.com");
    await owner.post("/api/me/tips", { seen: ["welcome", "preflight", "tour", "route", "first.decision"] });
    const id = (await owner.post("/api/projects", { key: "loja", name: "Loja Aurora" })).body.id as string;
    base = `/api/projects/${id}`;
    dev = srv.client(); other = srv.client();
    for (const [c, email] of [[dev, "dev@example.com"], [other, "outra@example.com"]] as const) await owner.put(`${base}/members/${(await c.signup(email)).userId}`, { roles: ["developer"] });
    agent = await pairAgent(srv.base, (await owner.post("/api/pairing-codes")).body.code, mkdtempSync(join(tmpdir(), "ap-req-")));
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
    await owner.put("/api/me/claude-credential/token", { token: "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-wxyz" });
    await owner.post(`${base}/lifecycle/start`, { idea: "uma loja de calçados", presence: "unattended" });
    await until(async () => (await life()).awaitingStart, 15000);
    expect((await owner.post(`${base}/backlog/start`)).status).toBe(200);
    await approve();
    await owner.patch(`${base}/settings`, { autonomy: 2 });
    if (process.env.PW_PATH) browser = await (await import(process.env.PW_PATH)).chromium.launch();
  }, 60_000);
  afterAll(async () => { await browser?.close(); agent?.stop(); await srv?.app.close(); await env?.drop(); });

  it("a request that says enough goes on by itself; one that does not waits, out of every release", async () => {
    analyst = (p) => (p.includes("troca") ? rest(late, stock) : rest());
    const typo = await report("Corrigir o texto do rodapé");
    const swap = await report("Permitir a troca de produtos", {}, owner);
    await until(async () => !(await item(typo.key)).waits);
    await until(async () => (await item(swap.key)).waits === "answers");
    expect((await item(swap.key)).questions).toHaveLength(2);
    expect(await bell()).toEqual([swap.key]);
    expect((await owner.post(`${base}/backlog/move`, { key: swap.key, to: { newRelease: true } })).status).toBe(409);
    expect((await life()).counts).toMatchObject({ maintainableIssues: 1, openRequirements: [swap.key] });
    // Only who asked for it, or who manages the project, answers; and everything.
    const url = `${base}/issues/${swap.id}/requirements`;
    expect((await other.post(url, { answers: {} })).status).toBe(403);
    expect((await owner.post(url, { answers: { [late.ask.question]: "Até 7 dias" } })).status).toBe(400);
    const r = await owner.post(url, { answers: { [late.ask.question]: "Até 7 dias", [stock.ask.question]: "Ela recebe o dinheiro" } });
    expect(r.body).toEqual({ ok: true, opened: null });
    const done = await item(swap.key);
    expect(done.waits).toBeNull();
    expect(done.description).toMatch(/Requisitos confirmados[\s\S]*Até 7 dias/);
    expect(await bell()).toEqual([]);
    expect((await life()).counts).toMatchObject({ maintainableIssues: 2, openRequirements: [] });
    expect((await owner.post(url, { answers: {} })).status).toBe(409);
  });

  it("the interview's requirements are not asked again, unless one is missing", async () => {
    analyst = () => rest(late);
    const all = AREAS.map((area) => ({ area, how: "said", text: "ok" }));
    const n = prompts.length;
    expect((await item((await report("Já conversado", { requirements: all })).key)).waits).toBeNull();
    expect(prompts.length).toBe(n);
    const gap = await report("Conversado pela metade", { requirements: all.slice(1) });
    await until(async () => (await item(gap.key)).waits === "answers");
    await owner.patch(`${base}/issues/${gap.id}`, { reject: true });
    expect((await item(gap.key)).waits).toBeNull();
  });

  it("an analyst that cannot answer lets nothing through, and can be asked again", async () => {
    analyst = () => null;
    const x = await report("Pedido sem leitura");
    await until(() => prompts.filter((p) => p.includes("Pedido sem leitura")).length >= 2);
    expect((await item(x.key)).waits).toBe("analyst");
    analyst = () => rest();
    expect((await owner.post(`${base}/issues/${x.id}/requirements`, { again: true })).status).toBe(202);
    await until(async () => !(await item(x.key)).waits);
  });

  it("scope changes with open questions are not planned; a message goes through the same door", async () => {
    analyst = () => rest(late);
    const change = await report("Vender no atacado", { kind: "change" });
    await until(async () => (await item(change.key)).waits === "answers");
    expect((await owner.post(`${base}/changes/start`)).status).toBe(409);
    await owner.patch(`${base}/issues/${change.id}`, { reject: true });
    const said = (await owner.post(`${base}/instructions`, { text: "aceite trocas de produtos" })).body;
    expect(said).toMatchObject({ queued: true });
    await until(async () => (await item(said.issue)).waits === "answers");
  });

  it("a hotfix goes straight, and what it assumed is confirmed afterwards", async () => {
    analyst = () => rest({ area: "rules", status: "missing", ask: { header: "Total do pedido", question: "O total de Ana mostra R$ 258. O frete entra na conta?", options: [{ label: "Entra", description: "Ana vê o que vai pagar." }, { label: "Aparece separado", description: "Ana soma os dois." }] } } as any);
    const bug = await report("Total errado", { kind: "bug", severity: "critical" }, dev);
    expect((await item(bug.key)).waits).toBeNull();
    await approve();
    await until(async () => (await item(bug.key)).waits === "answers");
    expect(prompts.at(-1)).toContain("<built>\nO valor total agora soma o frete");
    expect(await bell(dev)).toContain(bug.key);
    const url = `${base}/issues/${bug.id}/requirements`, q = (await item(bug.key)).questions[0].question;
    const r = (await dev.post(url, { answers: { [q]: "Aparece separado" } })).body;
    expect(await item(r.opened)).toMatchObject({ waits: null, kind: "improvement", description: expect.stringContaining("Aparece separado") });
    expect((await item(bug.key))).toMatchObject({ waits: null, status: "done" });
  }, 40_000);

  it("while a release is planned, a request joins it only once it is answered", async () => {
    analyst = (p) => (p.includes("embrulho") ? rest(late) : rest());
    const all = AREAS.map((area) => ({ area, how: "said", text: "ok" }));
    const first = await report("Mostrar o prazo de entrega", { requirements: all });
    const { release } = (await owner.post(`${base}/backlog/move`, { key: first.key, to: { newRelease: true, title: "Entrega" } })).body;
    await until(async () => (await life()).awaitingStart?.seq === release);
    const ready = await report("Mostrar o frete", { requirements: all });
    expect(ready.status).toBe("scheduled");
    const gift = await report("Oferecer embrulho para presente");
    await until(async () => (await item(gift.key)).waits === "answers");
    expect(await item(gift.key)).toMatchObject({ status: "open", releaseSeq: null });
    // What waits for an answer is not offered with the rest when the release starts.
    const pool = (await owner.get(`${base}/backlog/plan`)).body.pool;
    expect(pool.ready).toBe(pool.items.filter((x: any) => !x.waits).length);
    expect(pool.total).toBeGreaterThan(pool.ready);
    expect((await owner.post(`${base}/issues/${gift.id}/requirements`, { answers: { [late.ask.question]: "Até 7 dias" } })).status).toBe(200);
    expect(await item(gift.key)).toMatchObject({ status: "scheduled", releaseSeq: release });
    expect((await owner.del(`${base}/backlog/releases/${release}`)).status).toBe(200);
    await until(async () => (await life()).project.engine === "done");
  });

  describe.skipIf(!process.env.PW_PATH)("on the page", () => {
    for (const [name, lang, viewport, colorScheme] of [["claro", "pt-BR", { width: 1440, height: 900 }, "light"], ["escuro", "en", { width: 390, height: 844 }, "dark"]] as const)
      it(`shows what is missing and takes the answers (${name})`, async () => {
        analyst = () => rest(late, stock);
        const x = await report("Trocar um produto pela página do pedido", { description: "O cliente pede a troca sem precisar ligar para a loja." });
        await until(async () => (await item(x.key)).waits === "answers");
        const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, colorScheme });
        await ctx.addInitScript((l: string) => { if (window === top) localStorage.setItem("autopilot.lang", l); }, lang);
        await ctx.addCookies([...owner.cookies].map(([n, value]) => ({ name: n, value, url: srv.base })));
        const p = await ctx.newPage(), errors: string[] = [];
        p.on("pageerror", (e: Error) => errors.push(e.message));
        const shot = async (what: string) => { await p.waitForTimeout(500); if (process.env.SHOTS) await p.screenshot({ path: join(process.env.SHOTS, `${name}-${what}.png`) }); };
        const t = (pt: string, en: string) => (lang === "en" ? en : pt);
        await p.goto(`${srv.base}/#${base.slice(4).replace("/projects/", "/p/")}/overview`);
        await p.locator(".now-card").waitFor();
        await shot("agora");
        await p.goto(`${srv.base}/#${base.slice(4).replace("/projects/", "/p/")}/backlog`);
        await p.locator(".pcol-pool .waits-answers").first().waitFor();
        await shot("backlog");
        await p.locator(".pcard", { hasText: x.key }).click();
        const d = p.locator("#itemDialog");
        await d.getByRole("button", { name: t("Responder", "Answer"), exact: true }).waitFor();
        await shot("pedido");
        await d.getByRole("button", { name: t("Responder", "Answer"), exact: true }).click();
        p.setDefaultTimeout(5000);
        const q = p.locator("#requirementsDialog");
        await q.getByText("Até quando Ana pode trocar?").waitFor();
        await shot("pergunta");
        await q.getByRole("radio", { name: /Até 30 dias/ }).click();
        await q.getByRole("button", { name: t("Continuar", "Continue") }).click();
        await q.getByRole("button", { name: t("Continuar", "Continue") }).click();
        await shot("conferir");
        await q.getByRole("button", { name: t("Enviar", "Send") }).click();
        await shot("pronto");
        await d.getByText(/Até 30 dias/).waitFor();
        expect(await item(x.key)).toMatchObject({ waits: null, description: expect.stringContaining("Até 30 dias") });
        expect(errors).toEqual([]);
        expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await ctx.close();
      }, 40_000);
  });
});
