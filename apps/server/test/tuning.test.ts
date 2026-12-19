/**
 * Administração › Modelos e notas: models per kind of work, escalation and
 * cut-offs, saved for the whole server and reset to the original numbers.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Finding } from "@auto-pilot/protocol";
import { cutoffs, scoreReview } from "../src/lifecycle/scoring.js";
import { DEFAULT_TUNING, effortForStep, loadTuning, modelForStep, tuning, type Tuning } from "../src/tuning.js";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer } from "./helpers.js";

const pgUp = await postgresAvailable();

const step = (type: string, input: Record<string, unknown> = {}, attempt = 1) => ({ type: type as any, attempt, input });

describe("tuning defaults", () => {
  it("keeps the original numbers and leaves the model to Claude Code", () => {
    expect(cutoffs("standard")).toEqual({ gate: 85, review: 80 });
    expect(tuning().escalation.reviewRounds).toBe(3);
    expect(modelForStep(step("implement_task"))).toBeUndefined();
    expect(tuning().models.summary).toBe("fast");
  });
});

describe.skipIf(!pgUp)("tuning settings", () => {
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

  const changed = (): Tuning => ({
    models: { docs: "strong", build: "medium", review: "strong", summary: "fast", auditDeep: "strong", auditLight: "" },
    escalation: { model: "strong", reviewRounds: 5, conflictRounds: 2 },
    levels: {
      prototype: { model: "fast", effort: "low", escalation: "medium" },
      standard: { model: "", effort: "", escalation: "" },
      premium: { model: "", effort: "high", escalation: "" },
    },
    cutoffs: { prototype: { gate: 60, review: 60 }, standard: { gate: 90, review: 75 }, premium: { gate: 95, review: 90 } },
    minimums: { default: 65, security: 95, spec: 85, tests: 70, testability: 80, a11y: 80 },
  });

  it("is for administrators only", async () => {
    expect((await other.get("/api/admin/tuning")).status).toBe(403);
    expect((await other.put("/api/admin/tuning", changed())).status).toBe(403);
    expect((await other.del("/api/admin/tuning")).status).toBe(403);
  });

  it("starts at the defaults", async () => {
    const r = await admin.get("/api/admin/tuning");
    expect(r.status).toBe(200);
    expect(r.body.value).toEqual(DEFAULT_TUNING);
    expect(r.body.defaults).toEqual(DEFAULT_TUNING);
  });

  it("refuses values out of range", async () => {
    const bad = changed();
    bad.cutoffs.standard.gate = 140;
    expect((await admin.put("/api/admin/tuning", bad)).status).toBe(400);
    const zero = changed();
    zero.escalation.reviewRounds = 0;
    expect((await admin.put("/api/admin/tuning", zero)).status).toBe(400);
    const model = changed();
    (model.models as Record<string, string>).build = "opus; rm -rf /";
    expect((await admin.put("/api/admin/tuning", model)).status).toBe(400);
    (model.models as Record<string, string>).build = "claude-opus-5-5";
    expect((await admin.put("/api/admin/tuning", model)).status).toBe(400);
  });

  it("saves, applies at once and survives a restart", async () => {
    const r = await admin.put("/api/admin/tuning", changed());
    expect(r.status).toBe(200);
    expect(cutoffs("standard")).toEqual({ gate: 90, review: 75 });
    expect(modelForStep(step("write_artifact"))).toBe("strong");
    expect(modelForStep(step("implement_task", { task: { kind: "feature" } }))).toBe("medium");
    expect(modelForStep(step("qa_gate"))).toBe("strong");
    // Corrections escalate: a fix task, a document revised after review, a retry.
    expect(modelForStep(step("implement_task", { task: { kind: "fix" } }))).toBe("strong");
    expect(modelForStep(step("write_plan", { findings: [{ id: "x" }] }))).toBe("strong");
    expect(modelForStep(step("qa_gate", {}, 2))).toBe("strong");
    // A project's quality level wins over the strategy, with its own effort and escalation.
    const proto = { preset: "prototype", task: { kind: "feature" } };
    expect(modelForStep(step("implement_task", proto))).toBe("fast");
    expect(modelForStep(step("write_plan", { preset: "prototype" }))).toBe("fast");
    expect(modelForStep(step("implement_task", { ...proto, task: { kind: "fix" } }))).toBe("medium");
    expect(effortForStep(step("implement_task", proto))).toBe("low");
    expect(effortForStep(step("implement_task", { preset: "premium", task: { kind: "feature" } }))).toBe("high");
    expect(modelForStep(step("implement_task", { preset: "premium", task: { kind: "feature" } }))).toBe("medium");
    expect(effortForStep(step("implement_task", { task: { kind: "feature" } }))).toBeUndefined();
    // The new minimums count in the score.
    const finding: Finding = { id: "F1", dimension: "tests", severity: "medium", title: "t", detail: "", artifact: "code" } as any;
    expect(scoreReview(["tests"], [finding, { ...finding, id: "F2" }, { ...finding, id: "F3" }, { ...finding, id: "F4" }], 50).passed).toBe(false);
    expect(scoreReview(["tests"], [finding, { ...finding, id: "F2" }, { ...finding, id: "F3" }], 50).passed).toBe(true);
    // The new-project form names the levels with the cut-offs in force.
    expect((await admin.get("/api/me")).body.cutoffs.standard.review).toBe(75);

    await loadTuning(env.db);
    expect(tuning()).toEqual(changed());
  });

  it("reads model names saved before the levels as their levels", async () => {
    await env.db.pool.query(
      `UPDATE server_settings SET value = jsonb_set(jsonb_set(jsonb_set(value, '{models,docs}', '"claude-fable-5-2"'), '{models,build}', '"claude-sonnet-5-5[1m]"'), '{escalation,model}', '"claude-haiku-5-5"') WHERE key = 'tuning'`,
    );
    await loadTuning(env.db);
    expect(tuning().models).toMatchObject({ docs: "strong", build: "medium" });
    expect(tuning().escalation.model).toBe("fast");
  });

  it("resets to the original numbers", async () => {
    const r = await admin.del("/api/admin/tuning");
    expect(r.status).toBe(200);
    expect(r.body.value).toEqual(DEFAULT_TUNING);
    await loadTuning(env.db);
    expect(tuning()).toEqual(DEFAULT_TUNING);
    expect(modelForStep(step("implement_task", { task: { kind: "fix" } }))).toBeUndefined();
    // Out of the box a prototype runs on the mid model thinking little, and a failed try goes to the strong one.
    expect(modelForStep(step("implement_task", { preset: "prototype", task: { kind: "feature" } }))).toBe("medium");
    expect(effortForStep(step("implement_task", { preset: "prototype", task: { kind: "feature" } }))).toBe("low");
    expect(modelForStep(step("implement_task", { preset: "prototype", task: { kind: "feature" } }, 2))).toBe("strong");
  });

  it("keeps a level saved without a field at its default", async () => {
    await admin.put("/api/admin/tuning", changed());
    await env.db.pool.query(`UPDATE server_settings SET value = value #- '{levels,prototype,effort}' WHERE key = 'tuning'`);
    await loadTuning(env.db);
    expect(tuning().levels.prototype).toEqual({ model: "fast", effort: "low", escalation: "medium" });
    await env.db.pool.query(`UPDATE server_settings SET value = value - 'levels' WHERE key = 'tuning'`);
    await loadTuning(env.db);
    expect(tuning().levels).toEqual(DEFAULT_TUNING.levels);
    await admin.del("/api/admin/tuning");
    await loadTuning(env.db);
  });
});
