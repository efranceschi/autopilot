/** Any item of a project by its code, with no agent at all: the server's own records answer. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, freshDatabase, postgresAvailable, startServer } from "./helpers.js";

const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("items by code", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, outsider: Client;
  let id: string, base: string, gate: string;
  const doc = (kind: string, version: number, content: string) =>
    env.db.tx(id, (c) => c.query("INSERT INTO artifacts(project_id, kind, version, title, content) VALUES ($1, $2, $3, $2, $4)", [id, kind, version, content]));

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db);
    owner = srv.client();
    const { userId } = await owner.signup("dono@example.com");
    outsider = srv.client();
    await outsider.signup("fora@example.com");
    id = (await owner.post(`/api/projects`, { key: "loja", name: "Loja" })).body.id;
    base = `/api/projects/${id}/items`;
    await doc("architecture", 1, "### ADR-001 Usar Postgres\n\nAntigo.");
    await doc("prd", 1, "- US-1: Comprar\n  - AC-1: paga com cartão");
    await env.db.tx(id, async (c) => {
      const r = (await c.query("INSERT INTO releases(project_id, seq, title, goal, plan_version, status) VALUES ($1, 1, 'Loja', 'vender', 1, 'building') RETURNING id", [id])).rows[0].id;
      const ms = async (seq: number, title: string, kind: string, label: string | null) =>
        (await c.query("INSERT INTO milestones(project_id, release_id, seq, title, exit_check, kind, label) VALUES ($1, $2, $3, $4, 'AC-1 passa', $5, $6) RETURNING id", [id, r, seq, title, kind, label])).rows[0].id;
      const m1 = await ms(1, "Carrinho", "normal", "M1.1");
      await ms(2, "Qualidade", "quality", null);
      await ms(3, "Pagamento", "normal", null);
      gate = m1;
      await c.query(`INSERT INTO gates(project_id, milestone_id, round, hard_floor, exit_check, findings, scores, overall, cutoff, passed)
        VALUES ($1, $2, 1, '{}', '{}', '[{"id":"t1","title":"Sem teste"}]', '[]', 60, 80, false)`, [id, m1]);
      const issue = (await c.query("INSERT INTO issues(project_id, key, seq, title, description, kind, class, reported_by) VALUES ($1, 'I-001', 1, 'Total errado', 'Ver **ADR-001**', 'bug', 'standard', $2) RETURNING id", [id, userId])).rows[0].id;
      const t = (await c.query("INSERT INTO tasks(project_id, milestone_id, key, seq, title, description, issue_id) VALUES ($1, $2, 'T-001', 1, 'Somar itens', 'detalhe', $3) RETURNING id", [id, m1, issue])).rows[0].id;
      await c.query("UPDATE issues SET task_id = $2, release_id = $3 WHERE id = $1", [issue, t, r]);
    });
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  it("lists what the documents define and the milestones' codes", async () => {
    const r = await owner.get(base);
    expect(r.status).toBe(200);
    expect(r.body.items).toEqual([
      { key: "AC-1", type: "criterion", title: "paga com cartão", doc: "prd" },
      { key: "ADR-001", type: "adr", title: "Usar Postgres", doc: "architecture" },
      { key: "US-1", type: "story", title: "Comprar", doc: "prd" },
    ]);
    // Also the ones that have not started, which have no label yet.
    expect(r.body.milestones).toEqual(["M1.1", "Q1", "M1.2"]);
  });

  it("opens each type", async () => {
    expect((await owner.get(`${base}/ADR-001`)).body).toEqual({ key: "ADR-001", type: "adr", title: "Usar Postgres", doc: "architecture", content: "Antigo." });
    expect((await owner.get(`${base}/T-001`)).body).toMatchObject({ type: "task", task: { key: "T-001", description: "detalhe", issueKey: "I-001", milestone: "Carrinho" } });
    expect((await owner.get(`${base}/I-001`)).body).toMatchObject({ type: "issue", issue: { description: "Ver **ADR-001**", taskKey: "T-001", releaseSeq: 1, kind: "bug" } });
    expect((await owner.get(`${base}/R1`)).body).toMatchObject({ type: "release", release: { title: "Loja", milestones: [{ code: "M1.1" }, { code: "Q1" }, { code: "M1.2" }] } });
    const m = (await owner.get(`${base}/M1.1`)).body;
    expect(m).toMatchObject({ type: "milestone", milestone: { title: "Carrinho", exitCheck: "AC-1 passa", tasks: [{ key: "T-001" }] } });
    expect(m.milestone.id).toBeUndefined();
    expect((await owner.get(`${base}/M1.2`)).body.milestone.title).toBe("Pagamento");
  });

  it("follows a new version of the document", async () => {
    await doc("architecture", 2, "### ADR-001 Usar SQLite\n\nNovo.");
    expect((await owner.get(`${base}/ADR-001`)).body).toMatchObject({ title: "Usar SQLite", content: "Novo." });
  });

  it("shows what a round of a milestone's tests found", async () => {
    const url = `/api/projects/${id}/gates/${gate}`;
    expect((await owner.get(`${url}/1`)).body).toMatchObject({ round: 1, passed: false, findings: [{ title: "Sem teste" }] });
    for (const x of [`${url}/2`, `${url}/x`, `/api/projects/${id}/gates/nada/1`]) expect((await owner.get(x)).status).toBe(404);
    expect((await outsider.get(`${url}/1`)).status).toBe(404);
  });

  it("says when there is no such item, and hides the project from others", async () => {
    for (const k of ["ADR-999", "T-999", "I-999", "R9", "M9.9", "x"]) expect((await owner.get(`${base}/${k}`)).status).toBe(404);
    expect((await outsider.get(base)).status).toBe(404);
    expect((await outsider.get(`${base}/ADR-001`)).status).toBe(404);
  });
});
