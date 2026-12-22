/**
 * Each project's strategy (Configurações › Estratégia): models, effort, corrections and cut-offs, from three
 * ready-made strategies tied to the quality preset, adjustable per project. Administração › Notas mínimas keeps
 * the minimum of each review dimension for the whole server, with a reset to the original numbers.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Finding } from "@auto-pilot/protocol";
import { scoreReview } from "../src/lifecycle/scoring.js";
import {
  BALANCED_STRATEGY, DEFAULT_TUNING, effortForStep, loadTuning, modelForStep, projectStrategy, STRATEGIES, strategyFrom, tuning,
  type ModelStrategy, type Tuning,
} from "../src/tuning.js";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer } from "./helpers.js";

const pgUp = await postgresAvailable();

const step = (type: string, input: Record<string, unknown> = {}, attempt = 1) => ({ type: type as any, attempt, input });

describe("ready-made strategies", () => {
  it("go from a quick proof of concept to mission-critical software", () => {
    const { prototype: eco, standard: bal, premium: max } = STRATEGIES;
    // Looser or stricter all together: cut-offs, rounds, effort and models.
    expect(eco.cutoffs.gate).toBeLessThan(bal.cutoffs.gate);
    expect(bal.cutoffs.gate).toBeLessThan(max.cutoffs.gate);
    expect(eco.escalation.reviewRounds).toBeLessThan(bal.escalation.reviewRounds);
    expect(bal.escalation.reviewRounds).toBeLessThan(max.escalation.reviewRounds);
    expect([eco.effort, bal.effort, max.effort]).toEqual(["low", "medium", "high"]);
    expect(modelForStep(step("implement_task"), eco)).toBe("medium");
    expect(modelForStep(step("implement_task"), bal)).toBe("medium");
    expect(modelForStep(step("implement_task"), max)).toBe("strong");
    expect(effortForStep(eco)).toBe("low");
    expect(effortForStep(bal)).toBe("medium");
    // Every kind of work names its model and effort: nothing is left to the provider's default.
    for (const st of Object.values(STRATEGIES)) {
      for (const k of ["docs", "build", "review", "summary"] as const) expect(st.models[k]).not.toBe("");
      expect(st.effort).not.toBe("");
      // Two neighbouring levels at most: never the fast and the strong model in the same strategy.
      const used = new Set([...Object.values(st.models), st.escalation.model].filter(Boolean));
      expect(used.has("fast") && used.has("strong")).toBe(false);
    }
  });

  it("a strategy saved with the provider's default reads as the strategy's own level", () => {
    const old = strategyFrom({ models: { docs: "", build: "", review: "strong", auditLight: "" }, effort: "" }, "standard");
    expect(old.models).toMatchObject({ docs: "medium", build: "medium", review: "strong", auditLight: "" });
    expect(old.effort).toBe("medium");
  });

  it("a project without its own runs the one of its preset; adjustments apply over it", () => {
    expect(strategyFrom(undefined)).toEqual(BALANCED_STRATEGY);
    expect(strategyFrom(undefined, "premium")).toEqual(STRATEGIES.premium);
    expect(strategyFrom({ cutoffs: { gate: 60 } }, "standard").cutoffs).toEqual({ gate: 60, review: 80 });
    expect(strategyFrom({ models: { build: "opus; rm -rf /" } }, "standard")).toEqual(BALANCED_STRATEGY);
    // Corrections escalate: a document revised after review, a retry. Code only when a person chose it for the milestone.
    expect(modelForStep(step("implement_task", { task: { kind: "fix" } }))).toBe("medium");
    expect(modelForStep(step("implement_task", { task: { kind: "fix" }, raised: { model: "strong", effort: null } }))).toBe("strong");
    expect(effortForStep(BALANCED_STRATEGY, step("implement_task", { raised: { model: null, effort: "high" } }))).toBe("high");
    expect(effortForStep(BALANCED_STRATEGY, step("implement_task", { raised: { model: "strong", effort: null } }))).toBe("medium");
    // A strategy that has since gone above what was raised wins: raising never brings a milestone down.
    const low = step("implement_task", { task: { kind: "fix" }, raised: { model: "medium", effort: "medium" } });
    expect([modelForStep(low, STRATEGIES.premium), effortForStep(STRATEGIES.premium, low)]).toEqual(["strong", "high"]);
    expect(modelForStep(step("write_plan", { findings: [{ id: "x" }] }))).toBe("strong");
    expect(modelForStep(step("qa_gate", {}, 2))).toBe("strong");
  });
});

describe.skipIf(!pgUp)("strategy and minimums", () => {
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

  const custom = (): ModelStrategy => ({
    models: { docs: "strong", build: "medium", review: "strong", summary: "fast", auditDeep: "strong", auditLight: "" },
    effort: "medium",
    escalation: { model: "strong", reviewRounds: 5, conflictRounds: 2 },
    cutoffs: { gate: 90, review: 75 },
  });
  const changed = (): Tuning => ({ minimums: { default: 65, security: 95, spec: 85, tests: 70, testability: 80, a11y: 80 } });

  it("gives each project its own strategy, balanced to begin with", async () => {
    const a = (await admin.post("/api/projects", { key: "stra", name: "A" })).body.id;
    const b = (await admin.post("/api/projects", { key: "strb", name: "B" })).body.id;
    expect((await admin.get(`/api/projects/${a}/lifecycle`)).body.strategy).toEqual(BALANCED_STRATEGY);
    expect((await admin.patch(`/api/projects/${a}/settings`, { strategy: custom() })).status).toBe(200);
    expect(await env.db.tx(a, (c) => projectStrategy(c, a))).toEqual(custom());
    expect(await env.db.tx(b, (c) => projectStrategy(c, b))).toEqual(BALANCED_STRATEGY);
    // Only levels, never a model name; and only who manages the project.
    expect((await admin.patch(`/api/projects/${a}/settings`, { strategy: { ...custom(), models: { ...custom().models, build: "claude-opus-5-5" } } })).status).toBe(400);
    expect([403, 404]).toContain((await other.patch(`/api/projects/${a}/settings`, { strategy: BALANCED_STRATEGY })).status);
    // Another strategy brings its own values, the rigor included.
    expect((await admin.patch(`/api/projects/${a}/settings`, { preset: "premium" })).status).toBe(200);
    expect((await admin.get(`/api/projects/${a}/lifecycle`)).body.strategy).toEqual(STRATEGIES.premium);
    expect((await admin.patch(`/api/projects/${a}/settings`, { preset: "prototype", strategy: { ...STRATEGIES.prototype, effort: "medium" } })).status).toBe(200);
    expect(await env.db.tx(a, (c) => projectStrategy(c, a))).toEqual({ ...STRATEGIES.prototype, effort: "medium" });
    // A started project may come down to Econômico: it keeps its path and takes the strategy's values.
    await env.db.tx(a, (c) => c.query("UPDATE projects SET quality_preset = 'standard', engine = 'running', settings = settings - 'strategy' WHERE id = $1", [a]));
    expect((await admin.patch(`/api/projects/${a}/settings`, { preset: "prototype" })).status).toBe(200);
    const down = (await admin.get(`/api/projects/${a}/lifecycle`)).body;
    expect(down.project.quality_preset).toBe("standard");
    expect(down.strategyId).toBe("prototype");
    expect(down.strategy).toEqual(STRATEGIES.prototype);
    expect(await env.db.tx(a, (c) => projectStrategy(c, a))).toEqual(STRATEGIES.prototype);
    // And back up, to its own path's values.
    expect((await admin.patch(`/api/projects/${a}/settings`, { preset: "standard" })).status).toBe(200);
    expect((await admin.get(`/api/projects/${a}/lifecycle`)).body).toMatchObject({ strategyId: "standard", strategy: BALANCED_STRATEGY });
    // A started prototype still leaves its short path only by Passar para Equilibrado.
    await env.db.tx(a, (c) => c.query("UPDATE projects SET quality_preset = 'prototype' WHERE id = $1", [a]));
    expect((await admin.patch(`/api/projects/${a}/settings`, { preset: "premium" })).status).toBe(409);
    // The new-project form shows what each strategy asks.
    expect((await admin.get("/api/me")).body.strategies.premium.cutoffs).toEqual(STRATEGIES.premium.cutoffs);
  });

  it("keeps the minimums for administrators only", async () => {
    expect((await other.get("/api/admin/tuning")).status).toBe(403);
    expect((await other.put("/api/admin/tuning", changed())).status).toBe(403);
    expect((await other.del("/api/admin/tuning")).status).toBe(403);
    const r = await admin.get("/api/admin/tuning");
    expect(r.body.value).toEqual(DEFAULT_TUNING);
    const bad = changed();
    bad.minimums.security = 140;
    expect((await admin.put("/api/admin/tuning", bad)).status).toBe(400);
    expect((await admin.put("/api/admin/tuning", { ...changed(), cutoffs: {} })).status).toBe(400);
  });

  it("saves the minimums, applies them at once, survives a restart and resets", async () => {
    expect((await admin.put("/api/admin/tuning", changed())).status).toBe(200);
    const finding: Finding = { id: "F1", dimension: "tests", severity: "medium", title: "t", detail: "", artifact: "code" } as any;
    expect(scoreReview(["tests"], [finding, { ...finding, id: "F2" }, { ...finding, id: "F3" }, { ...finding, id: "F4" }], 50).passed).toBe(false);
    expect(scoreReview(["tests"], [finding, { ...finding, id: "F2" }, { ...finding, id: "F3" }], 50).passed).toBe(true);
    // What an older server saved there is left out.
    await env.db.pool.query(`UPDATE server_settings SET value = value || '{"models": {"docs": "strong"}, "cutoffs": {}}'::jsonb WHERE key = 'tuning'`);
    await loadTuning(env.db);
    expect(tuning()).toEqual(changed());
    expect((await admin.del("/api/admin/tuning")).body.value).toEqual(DEFAULT_TUNING);
    await loadTuning(env.db);
    expect(tuning()).toEqual(DEFAULT_TUNING);
  });
});
