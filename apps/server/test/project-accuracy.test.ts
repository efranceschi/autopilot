/** The project's Assertividade tab: the five indicators, the release a bug came from and who may correct what. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { originPrompt } from "../src/issue-origin.js";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();
const ago = (days: number) => new Date(Date.now() - days * 86_400_000 - 60_000);

describe.skipIf(!pgUp)("the Assertividade tab", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  let outsider: Client;
  let adminId: string;
  let pid: string;
  let base: string;
  let reply: string | null = null;
  const prompts: string[] = [];
  const get = async (days: number, as = admin) => as.get(`${base}/accuracy?days=${days}&tz=UTC`);
  const item = async (key: string) => (await admin.get(`${base}/items/${key}`)).body;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { credentialProbe: async () => ({ ok: true, message: "ok" }), haiku: async (_e, prompt) => (prompts.push(prompt), reply) });
    admin = srv.client();
    outsider = srv.client();
    adminId = (await admin.signup("admin@example.com")).userId;
    await makeAdmin(env.db, adminId);
    await outsider.signup("fora@example.com");
    await admin.put("/api/me/claude-credential/token", { token: "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-wxyz" });
    pid = (await admin.post("/api/projects", { key: "loja", name: "Loja" })).body.id;
    base = `/api/projects/${pid}`;
    const machine = (await env.db.one<{ id: string }>("INSERT INTO machines(hostname, public_key, paired_by) VALUES ('m', 'k', $1) RETURNING id", [adminId]))!.id;
    await env.db.tx(pid, async (c) => {
      await c.query("UPDATE projects SET engine = 'done' WHERE id = $1", [pid]);
      const ms: string[] = [];
      const rel: string[] = [];
      for (const [seq, days] of [[1, 40], [2, 3]] as const) {
        rel.push((await c.query("INSERT INTO releases(project_id, seq, title, plan_version, status, released_at) VALUES ($1, $2, $3, 1, 'released', $4) RETURNING id", [pid, seq, `Release ${seq}`, ago(days)])).rows[0].id);
        ms.push((await c.query("INSERT INTO milestones(project_id, release_id, seq, title, status) VALUES ($1, $2, 1, 'Base', 'closed') RETURNING id", [pid, rel.at(-1)])).rows[0].id);
      }
      const gate = (m: string, round: number, passed: boolean, days: number) =>
        c.query("INSERT INTO gates(project_id, milestone_id, round, passed, overall, cutoff, hard_floor, exit_check, scores, findings, created_at) VALUES ($1,$2,$3,$4,80,80,'{}','{}','{}','[]',$5)", [pid, m, round, passed, ago(days)]);
      await gate(ms[0]!, 1, true, 41);
      await gate(ms[1]!, 1, false, 5);
      await gate(ms[1]!, 2, true, 4); // only the first round counts
      const issue = (await c.query("INSERT INTO issues(project_id, key, seq, title, kind, class) VALUES ($1, 'I-001', 1, 'pedido antigo', 'improvement', 'standard') RETURNING id", [pid])).rows[0].id;
      for (const [key, seq, m, kind, iss] of [["T-001", 1, 1, "feature", null], ["T-002", 2, 1, "fix", null], ["T-003", 3, 1, "fix", issue], ["T-004", 4, 1, "feature", null]] as const)
        await c.query("INSERT INTO tasks(project_id, milestone_id, key, seq, title, status, kind, issue_id, done_at) VALUES ($1,$2,$3,$4,$5,'done',$6,$7,$8)", [pid, ms[m], key, seq, `tarefa ${key}`, kind, iss, ago(5)]);
      for (const [key, usd] of [["T-001", 3], ["T-002", 1]] as const)
        await c.query("INSERT INTO steps(project_id, machine_id, type, stage, stage_meta, state, usage, finished_at) VALUES ($1,$2,'echo','implement',$3,'succeeded',$4,$5)", [pid, machine, JSON.stringify({ key }), JSON.stringify({ costUsd: usd }), ago(5)]);
      const decided = (stage: string, kind: string, decision: string, days: number, policy = false) =>
        c.query("INSERT INTO checkpoints(project_id, stage, kind, summary, options, status, decision, decided_by, decided_by_policy, decided_at) VALUES ($1,$2,$3,'','[]','decided',$4,$5,$6,$7)", [pid, stage, kind, decision, policy ? null : adminId, policy, ago(days)]);
      await decided("prd_checkpoint", "confirm", "request_changes", 6);
      await decided("prd_checkpoint", "confirm", "approve", 5);
      await decided(`release:${rel[1]}`, "release", "reject", 4);
      await decided(`release:${rel[1]}`, "release", "approve", 3); // accepted, but not at first
      await decided("release:politica", "release", "approve", 3, true); // nobody judged it
      await c.query("INSERT INTO audit_log(project_id, action, detail, at) VALUES ($1, 'project.settings', '{\"preset\":\"premium\"}', $2)", [pid, ago(2)]);
      await c.query("INSERT INTO audit_log(project_id, action, detail, at) VALUES ($1, 'project.settings', '{\"parallel\":3}', $2)", [pid, ago(1)]);
    });
    await env.db.tx(null, (c) => c.query("INSERT INTO audit_log(action, at) VALUES ('server.update_started', $1)", [ago(1)]));
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  it("counts each indicator, against the period before, with the changes marked", async () => {
    const r = await get(30);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      unit: "week",
      total: { first: { ok: 0, n: 1 }, rework: { ok: 1, n: 4 }, release: { ok: 0, n: 1 }, request: { ok: 1, n: 2 }, escaped: { n: 0 }, costUsd: 4 },
      previous: { first: { ok: 1, n: 1 }, rework: { n: 0 } },
      reworkUsd: 1,
    });
    const week = await get(7);
    expect(week.body.unit).toBe("day");
    expect(week.body.series).toHaveLength(7);
    expect(week.body.marks).toEqual([
      { key: ago(2).toISOString().slice(0, 10), strategy: true, version: false },
      { key: ago(1).toISOString().slice(0, 10), strategy: false, version: true },
    ]);
    expect((await get(0)).body).toMatchObject({ previous: null, total: { first: { ok: 1, n: 2 } } });
  });

  it("suggests the release a bug came from, and a person confirms it", async () => {
    reply = '```json\n{"release": 1}\n```';
    const bug = await admin.post(`${base}/issues`, { title: "Login não abre", kind: "bug", severity: "low" });
    expect(bug.status).toBe(201);
    const key = bug.body.key;
    await until(async () => (await item(key)).issue.originSeq === 1, 5000);
    expect(prompts.at(-1)).toContain("tarefa T-001");
    expect(await item(key)).toMatchObject({ issue: { originConfirmed: false }, releases: [{ seq: 2 }, { seq: 1 }] });
    expect((await get(7)).body).toMatchObject({ total: { escaped: { n: 1 } }, bugs: [{ key, release: 1, confirmed: false }] });

    expect((await outsider.put(`${base}/issues/${key}/origin`, { release: 2 })).status).toBe(404);
    expect((await admin.put(`${base}/issues/${key}/origin`, { release: 9 })).status).toBe(404);
    expect((await admin.put(`${base}/issues/${key}/origin`, { release: 2 })).status).toBe(200);
    expect((await get(7)).body.bugs).toMatchObject([{ release: 2, confirmed: true }]);
    expect((await admin.put(`${base}/issues/${key}/origin`, { release: null })).status).toBe(200);
    expect((await get(7)).body.bugs).toMatchObject([{ release: null, confirmed: true }]);
  });

  it("without an answer from the model the last release is suggested, and other requests have none", async () => {
    reply = null;
    const bug = (await admin.post(`${base}/issues`, { title: "Total errado", kind: "bug", severity: "low" })).body;
    expect((await item(bug.key)).issue).toMatchObject({ originSeq: 2, originConfirmed: false });
    const idea = (await admin.post(`${base}/issues`, { title: "Filtro novo", kind: "improvement" })).body;
    expect(await item(idea.key)).toMatchObject({ issue: { originSeq: null }, releases: [] });
    expect((await admin.put(`${base}/issues/${idea.key}/origin`, { release: 1 })).status).toBe(404);
  });

  it("counts the questions a person answered, those that took the suggestion and the usual wait", async () => {
    const before = (await get(7)).body;
    expect(before).toMatchObject({ total: { asked: { ok: 0, n: 0 } }, askedWaitMs: null });
    const q = (question: string, header = "") => ({ question, header, options: [{ label: "Sim", description: "fica assim" }, { label: "Não" }] });
    await env.db.tx(pid, async (c) => {
      const step = (await c.query("SELECT id FROM steps WHERE project_id = $1 LIMIT 1", [pid])).rows[0].id;
      const ask = (id: string, questions: object[], answers: object, minutes: number, by: string | null, policy = false, kind = "question") =>
        c.query("INSERT INTO step_asks(project_id, step_id, ask_id, kind, payload, answer, answered_by, created_at, answered_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
          pid, step, id, kind, JSON.stringify({ questions, policy }), JSON.stringify({ answers }), by, new Date(ago(1).getTime() - minutes * 60_000), ago(1)]);
      await ask("a", [q("Q1"), q("Q2")], { Q1: "Sim", Q2: "Do meu jeito" }, 10, adminId);
      await ask("b", [q("Q3")], { Q3: "Não" }, 600, adminId);
      await ask("politica", [q("Q4")], { Q4: "Sim" }, 0, null, true); // the AI answered for the person
      await ask("longo", [q("Q5", "Passo longo")], { Q5: "Sim" }, 1, adminId); // not about the product
      await ask("permissao", [], {}, 1, adminId, false, "permission");
    });
    // "Novo pedido": the page tells how the interview went.
    const body = { title: "Trocar produto", kind: "improvement" };
    expect((await admin.post(`${base}/issues`, { ...body, asked: { n: 2, suggested: 3 } })).status).toBe(400);
    const issue = (await admin.post(`${base}/issues`, { ...body, asked: { n: 3, suggested: 2 } })).body;
    expect((await get(7)).body).toMatchObject({ total: { asked: { ok: 3, n: 6 } }, askedWaitMs: 600_000 });
    // The requirements of a request that came without the interview.
    const missing = { settled: [], missing: [{ ...q("Até quando troca?"), area: "rules" }, { ...q("Quem troca?"), area: "who" }], at: new Date(Date.now() - 30 * 60_000) };
    await env.db.tx(pid, (c) => c.query("UPDATE issues SET requirements = NULL, missing = $2 WHERE id = $1", [issue.id, JSON.stringify(missing)]));
    expect((await admin.post(`${base}/issues/${issue.id}/requirements`, { answers: { "Até quando troca?": "Sim (fica assim)", "Quem troca?": "Só o dono" } })).status).toBe(200);
    const after = (await get(7)).body;
    expect(after.total.asked).toEqual({ ok: 4, n: 8 });
    expect(after.askedWaitMs).toBeGreaterThanOrEqual(30 * 60_000);
    expect(after.askedWaitMs).toBeLessThan(31 * 60_000);
    expect(after.total.request).toEqual({ ok: before.total.request.ok + 1, n: before.total.request.n + 1 }); // only the AI's own answer
  });

  it("is only for who sees the project", async () => {
    expect((await get(7, outsider)).status).toBe(404);
  });

  it("tells the model what each release delivered", () => {
    const p = originPrompt({ key: "I-1", title: "x", description: "" }, [{ seq: 4, title: "Busca", goal: "achar", tasks: [{ title: "Filtro", summary: "por\npreço" }] }]);
    expect(p).toContain('<release number="4">\nBusca. achar\n- Filtro: por preço\n</release>');
  });
});
