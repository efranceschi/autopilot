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

    answer = (p) => (p.includes("<interview>") ? JSON.stringify(DRAFT) : null);
    const answers = [{ question: "Onde fica o filtro?", answer: "Na lista" }, { question: "Qual a faixa?", answer: "Livre" }];
    const r2 = await owner.post(url, { text, answers, round: 1 });
    expect(r2.status).toBe(200);
    expect(r2.body.draft).toMatchObject({ title: "Filtro por preço", kind: "improvement", severity: null });
    expect(prompts.at(-1)).toContain("Q: Onde fica o filtro?\nA: Na lista");
    // The type the person picked wins over the model's.
    const r3 = await owner.post(url, { text, answers, round: 1, kind: "change" });
    expect(r3.body.draft).toMatchObject({ kind: "change", severity: null });

    // On the last round only a card is accepted.
    answer = () => JSON.stringify(QUESTIONS);
    expect((await owner.post(url, { text, answers, round: 3 })).status).toBe(502);
  });
});
