/** "Novo pedido": the interview before a request enters the backlog (the model is faked). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { intakePrompt, parseReply } from "../src/intake.js";
import { freshDatabase, postgresAvailable, startServer, type Client } from "./helpers.js";

const pgUp = await postgresAvailable();

const QUESTIONS = {
  questions: [
    { question: "Onde fica o filtro?", options: [{ label: "Na busca", description: "Ao lado do campo" }, { label: "Na lista", description: "" }], recommended: 1 },
    { question: "Qual a faixa?", options: [{ label: "Livre" }, { label: "Faixas fixas" }], recommended: 7 },
  ],
};
const DRAFT = { draft: { title: "Filtro por preço", kind: "improvement", severity: "high", description: "## Contexto\nFiltrar a busca por preço.\n\n## Critérios de aceite\n- [ ] filtra" } };

describe("parseReply", () => {
  it("reads JSON with prose or a fence around it, and refuses anything else", () => {
    expect(parseReply("```json\n" + JSON.stringify(QUESTIONS) + "\n```")).toMatchObject({ questions: [{ question: "Onde fica o filtro?" }, {}] });
    expect(parseReply(JSON.stringify(DRAFT))).toMatchObject({ draft: { title: "Filtro por preço" } });
    expect(parseReply("não sei")).toBeNull();
    expect(parseReply('{"questions": []}')).toBeNull();
  });
});

describe("intakePrompt", () => {
  it("keeps the type the person picked", () => {
    const base = { text: "quero filtrar a busca", answers: [], round: 0 };
    expect(intakePrompt(base, "Project: Loja", false)).not.toContain('"kind" is');
    expect(intakePrompt({ ...base, kind: "improvement" }, "Project: Loja", false)).toContain('"kind" is "improvement"');
  });
});

describe.skipIf(!pgUp)("issue interview", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  const prompts: string[] = [];
  let answer: (prompt: string) => string | null = () => null;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, {
      haiku: async (envVars, prompt) => {
        if (!envVars?.CLAUDE_CODE_OAUTH_TOKEN) return null;
        prompts.push(prompt);
        return answer(prompt);
      },
    });
    owner = srv.client();
    await owner.signup("dono@example.com");
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  it("asks first, never skips the questions, then writes the card", async () => {
    const id = (await owner.post(`/api/projects`, { key: "loja", name: "Loja" })).body.id as string;
    const url = `/api/projects/${id}/issues/interview`;
    const text = "quero filtrar a busca por preço";
    // Without a model provider there is no interview, so no request.
    expect((await owner.post(url, { text })).status).toBe(409);
    expect((await owner.put("/api/me/claude-credential/token", { token: "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-wxyz" })).status).toBe(200);
    expect((await owner.post(url, { text: "curto" })).status).toBe(400);

    // A card on the first round is refused: the questions always come first.
    answer = () => JSON.stringify(DRAFT);
    expect((await owner.post(url, { text })).status).toBe(502);

    answer = () => JSON.stringify(QUESTIONS);
    const r1 = await owner.post(url, { text, language: "pt-BR" });
    expect(r1.status).toBe(200);
    expect(r1.body.questions).toHaveLength(2);
    expect(r1.body.questions[1].recommended).toBe(1); // clamped to the options it has
    expect(prompts.at(-1)).toContain("<request>\nquero filtrar a busca por preço");
    expect(prompts.at(-1)).toContain("Project: Loja");

    const analyst = (p: string) => p.startsWith("You are the requirements analyst");
    const areas = ["who", "behavior", "rules", "exceptions", "permissions", "out", "done"];
    answer = (p) => (analyst(p) ? JSON.stringify({ points: areas.map((area) => ({ area, status: "untouched", text: "não muda" })) }) : p.includes("<interview>") ? JSON.stringify(DRAFT) : null);
    const answers = [{ question: "Onde fica o filtro?", answer: "Na lista" }, { question: "Qual a faixa?", answer: "Livre" }];
    const r2 = await owner.post(url, { text, answers, round: 1 });
    expect(r2.status).toBe(200);
    expect(r2.body.draft).toMatchObject({ title: "Filtro por preço", kind: "improvement", severity: null });
    expect(r2.body.requirements).toHaveLength(7);
    expect(prompts.at(-2)).toContain("Q: Onde fica o filtro?\nA: Na lista");
    expect(prompts.at(-1)).toContain("Question: Onde fica o filtro?\nThe person answered: Na lista");
    // The type the person picked wins over the model's.
    const r3 = await owner.post(url, { text, answers, round: 1, kind: "change" });
    expect(r3.body.draft).toMatchObject({ kind: "change", severity: null });

    // What the analyst finds missing is asked before the person sees the card; the answers settle it.
    const written = answer;
    const charge = { area: "rules", status: "missing", ask: { header: "Faixa", question: "Ana digita 100 a 50. O que acontece?", options: [{ label: "Inverte", description: "Mostra de 50 a 100." }, { label: "Avisa", description: "" }] } };
    answer = (p) => (analyst(p) ? JSON.stringify({ points: [charge, { area: "who", status: "said", quote: "quero filtrar", text: "quem busca" }, { area: "behavior", status: "said", quote: "inventado", text: "Some o que está fora" }, ...areas.slice(3).map((area) => ({ area, status: "untouched" }))] }) : written(p));
    const r4 = await owner.post(url, { text, answers, round: 3 });
    expect(r4.body.questions.map((q: any) => q.area)).toEqual(["behavior", "rules"]);
    expect(r4.body.questions[0].question).toContain("Entendi assim: Some o que está fora");
    expect(r4.body.questions[1].options.map((o: any) => o.label)).toEqual(["Inverte", "Avisa", "Não se aplica"]);
    const more = [...answers, { question: r4.body.questions[0].question, answer: "É isso mesmo", area: "behavior" }, { question: charge.ask.question, answer: "Inverte (Mostra de 50 a 100.)", area: "rules" }];
    const n = prompts.length;
    const r5 = await owner.post(url, { text, answers: more, round: 4, met: r4.body.met });
    expect(prompts.length).toBe(n + 1);
    expect(r5.body.requirements).toHaveLength(7);
    expect(r5.body.requirements.find((r: any) => r.area === "rules")).toEqual({ area: "rules", how: "answered", text: "Ana digita 100 a 50. O que acontece? **Inverte (Mostra de 50 a 100.)**" });
    // An analyst that does not answer lets nothing through.
    answer = (p) => (analyst(p) ? "não sei" : written(p));
    expect((await owner.post(url, { text, answers, round: 1 })).status).toBe(502);

    // On the last round only a card is accepted.
    answer = () => JSON.stringify(QUESTIONS);
    expect((await owner.post(url, { text, answers, round: 3 })).status).toBe(502);
  });
});
