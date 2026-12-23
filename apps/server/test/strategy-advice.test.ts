/**
 * Proposals to raise a project's model or effort when the first try of its work keeps failing (strategy-advice.ts):
 * only on a pattern, never on one or two failures; accepted, the strategy changes; turned down, the history starts again.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADVICE_RULES, adviseWork, announceAdvice, nextEffort, strategyAdvice, type FirstTry } from "../src/strategy-advice.js";
import { projectStrategy, STRATEGIES } from "../src/tuning.js";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer } from "./helpers.js";

const pgUp = await postgresAvailable();

/** First tries, oldest first: true passed, false failed (fixed by the correction, with the model raised, unless `fixed` and `raised` say otherwise). */
const tries = (list: boolean[], fixed = true, cause: FirstTry["cause"] = "tests", raised = true): FirstTry[] =>
  list.map((passed, i) => ({ at: new Date(2026, 0, 1 + i), passed, fixedLater: !passed && fixed, raisedModel: !passed && raised ? "strong" : null, cause: passed ? undefined : cause }));

describe("finding a pattern", () => {
  it("never proposes on one or two failures, nor on too little history", () => {
    const bal = STRATEGIES.standard;
    expect(adviseWork("build", tries([false, false]), bal)).toBeNull();
    expect(adviseWork("build", tries([false, false, false, false]), bal)).toBeNull();
    expect(adviseWork("build", tries([false, true, false, true, true, true, false, true]), bal)).toBeNull();
    expect(ADVICE_RULES.minFails).toBeGreaterThan(2);
  });

  it("proposes the stronger model of the corrections when it has been fixing the work", () => {
    const a = adviseWork("build", tries([true, false, false, false, false]), STRATEGIES.standard)!;
    expect(a).toMatchObject({ work: "build", samples: 5, fails: 4, fixed: 4, cause: "tests", change: { what: "model", from: "medium", to: "strong" } });
    expect(a.strategy.models.build).toBe("strong");
    expect(a.strategy.models.docs).toBe(STRATEGIES.standard.models.docs);
    expect(a.id).toBe("build:model:strong");
    expect([a.now, a.next]).toEqual([{ model: "medium", effort: "medium" }, { model: "strong", effort: "medium" }]);
  });

  it("looks only at the latest first tries: an old bad streak that has passed says nothing", () => {
    const list = tries([false, false, false, false, false, true, true, true, true, true, true, true]);
    expect(adviseWork("build", list, STRATEGIES.standard)).toBeNull();
  });

  it("asks for more effort when the model is already the stronger one, or the corrections do not fix it", () => {
    const failing = [false, false, false, false, true];
    expect(adviseWork("build", tries(failing), STRATEGIES.premium)!.change).toEqual({ what: "effort", from: "high", to: "xhigh" });
    expect(adviseWork("build", tries(failing, false), STRATEGIES.standard)!.change).toEqual({ what: "effort", from: "medium", to: "high" });
    expect(adviseWork("docs", tries(failing, true, undefined), STRATEGIES.prototype)!.change).toEqual({ what: "effort", from: "low", to: "medium" });
    // Fixed by the same model: nobody raised it, so there is no sign that a stronger one helps.
    expect(adviseWork("build", tries(failing, true, "tests", false), STRATEGIES.standard)!.change).toMatchObject({ what: "effort" });
    // At the top, nothing more to offer.
    expect(adviseWork("build", tries(failing), { ...STRATEGIES.premium, effort: "max" })).toBeNull();
    expect([nextEffort("low"), nextEffort(""), nextEffort("max")]).toEqual(["medium", "xhigh", null]);
  });
});

describe.skipIf(!pgUp)("proposals in a project", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  let other: Client;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { anthropicEnv: {} });
    admin = srv.client();
    await makeAdmin(env.db, (await admin.signup("admin@example.com")).userId);
    other = srv.client();
    await other.signup("dev@example.com");
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  /** Milestones whose first gate passed or not; a failed one passes on round 2 (the stronger model fixed it). */
  async function gates(projectId: string, results: boolean[]) {
    await env.db.tx(projectId, async (c) => {
      let r = (await c.query("SELECT id FROM releases WHERE project_id = $1 AND seq = 1", [projectId])).rows[0]?.id;
      if (!r) r = (await c.query("INSERT INTO releases(project_id, seq, title, plan_version) VALUES ($1, 1, 'R1', 1) RETURNING id", [projectId])).rows[0].id;
      for (const passed of results) {
        const seq = (await c.query("SELECT coalesce(max(seq), 0) + 1 AS n FROM milestones WHERE release_id = $1", [r])).rows[0].n;
        const ms = (await c.query("INSERT INTO milestones(project_id, release_id, seq, title, raised_model) VALUES ($1, $2, $3, 'M', $4) RETURNING id", [projectId, r, seq, passed ? null : "strong"])).rows[0].id;
        const add = (round: number, ok: boolean) =>
          c.query(
            `INSERT INTO gates(project_id, milestone_id, round, hard_floor, exit_check, findings, scores, overall, cutoff, passed)
             VALUES ($1, $2, $3, $4, '{}', '[]', '{}', 90, 85, $5)`,
            [projectId, ms, round, JSON.stringify({ build_ok: true, tests_ok: ok, secrets_found: false }), ok],
          );
        await add(1, passed);
        if (!passed) await add(2, true);
      }
    });
  }

  it("offers the change after a pattern, announces it once and applies it when accepted", async () => {
    const id = (await admin.post("/api/projects", { key: "adv", name: "Adv" })).body.id as string;
    // With the automatic adjustment off, the project only proposes.
    await admin.put(`/api/projects/${id}/course`, { on: false });
    await gates(id, [true, false, false]);
    expect((await admin.get(`/api/projects/${id}/lifecycle`)).body.advice).toEqual([]);
    await gates(id, [false, false]);
    const advice = (await admin.get(`/api/projects/${id}/lifecycle`)).body.advice;
    expect(advice).toEqual([expect.objectContaining({ id: "build:model:strong", samples: 5, fails: 4, fixed: 4, cause: "tests" })]);
    expect(advice[0].strategy).toBeUndefined();

    // News once, however many gates follow.
    const say = (c: any) => announceAdvice(c, id, (action, detail) => c.query("INSERT INTO audit_log(project_id, action, detail) VALUES ($1, $2, $3)", [id, action, JSON.stringify(detail)]).then(() => {}));
    await env.db.tx(id, say);
    await env.db.tx(id, say);
    const news = await env.db.tx(id, (c) => c.query("SELECT detail FROM audit_log WHERE project_id = $1 AND action = 'strategy.advice'", [id]));
    expect(news.rows.map((r) => r.detail.id)).toEqual(["build:model:strong"]);

    // Only who manages the project answers it.
    expect([403, 404]).toContain((await other.post(`/api/projects/${id}/advice`, { id: "build:model:strong", accept: true })).status);
    expect((await admin.post(`/api/projects/${id}/advice`, { id: "build:model:nope", accept: true })).status).toBe(409);
    expect((await admin.post(`/api/projects/${id}/advice`, { id: "build:model:strong", accept: true })).status).toBe(200);
    expect((await env.db.tx(id, (c) => projectStrategy(c, id))).models.build).toBe("strong");
    // The history starts again under the new strategy.
    expect(await env.db.tx(id, (c) => strategyAdvice(c, id))).toEqual([]);
  });

  it("turned down, it comes back only on new history", async () => {
    const id = (await admin.post("/api/projects", { key: "adv2", name: "Adv2" })).body.id as string;
    // With the automatic adjustment off, the project only proposes.
    await admin.put(`/api/projects/${id}/course`, { on: false });
    await gates(id, [false, false, false, false, false]);
    expect((await env.db.tx(id, (c) => strategyAdvice(c, id))).map((a) => a.id)).toEqual(["build:model:strong"]);
    expect((await admin.post(`/api/projects/${id}/advice`, { id: "build:model:strong", accept: false })).status).toBe(200);
    expect(await env.db.tx(id, (c) => projectStrategy(c, id))).toEqual(STRATEGIES.standard);
    expect(await env.db.tx(id, (c) => strategyAdvice(c, id))).toEqual([]);
    await new Promise((r) => setTimeout(r, 10));
    await gates(id, [false, false, false, false, true]);
    expect((await env.db.tx(id, (c) => strategyAdvice(c, id))).map((a) => a.id)).toEqual(["build:model:strong"]);
  });
});
