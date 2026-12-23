/**
 * Calibration when a milestone closes (calibration.ts): up after milestones that needed a raise, down after a run of
 * easy ones, back when the first milestone after going down fails.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { calibrate, type ClosedMilestone } from "../src/calibration.js";
import { projectStrategy, STRATEGIES } from "../src/tuning.js";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer } from "./helpers.js";

const pgUp = await postgresAvailable();
const ms = (o: Partial<ClosedMilestone> = {}): ClosedMilestone => ({ passed: true, firstTry: true, margin: 8, raisedModel: null, raisedEffort: null, ...o });
const raised = (o: Partial<ClosedMilestone>) => ms({ firstTry: false, margin: -6, ...o });
const five = (o: Partial<ClosedMilestone> = {}) => Array.from({ length: 5 }, () => ms(o));
const bal = STRATEGIES.standard;

describe("calibration rules", () => {
  it("goes up when the last two milestones passed only after a raise", () => {
    expect(calibrate([raised({ raisedModel: "strong" })], bal)).toBeNull();
    expect(calibrate([raised({ raisedModel: "strong" }), raised({ raisedModel: "strong" })], bal)).toMatchObject({ id: "up:model:strong", from: "medium", milestones: 2 });
    expect(calibrate([raised({ raisedEffort: "xhigh" }), raised({ raisedEffort: "high" })], bal)).toMatchObject({ move: "up", what: "effort", to: "high" });
    // Not in a row, different remedies, accepted without passing, or fixed without a raise: no sign.
    expect(calibrate([raised({ raisedModel: "strong" }), ms(), raised({ raisedModel: "strong" })], bal)).toBeNull();
    expect(calibrate([raised({ raisedModel: "strong" }), raised({ raisedEffort: "high" })], bal)).toBeNull();
    expect(calibrate([raised({ raisedModel: "strong" }), raised({ raisedModel: "strong", passed: false })], bal)).toBeNull();
    expect(calibrate([raised({}), raised({})], bal)).toBeNull();
  });

  it("goes down after five easy milestones, effort before model", () => {
    expect(calibrate(five().slice(1), bal)).toBeNull();
    expect(calibrate(five(), bal)).toMatchObject({ id: "down:effort:low", from: "medium", milestones: 5 });
    expect(calibrate([...five().slice(1), ms({ margin: 2 })], bal)).toBeNull();
    const low = { ...STRATEGIES.premium, effort: "low" as const };
    expect(calibrate(five(), low)).toMatchObject({ id: "down:model:medium", from: "strong" });
    // Never the fast model beside the strong one, nor a level that proved too low.
    expect(calibrate(five(), { ...bal, effort: "low" })).toBeNull();
    expect(calibrate(five(), STRATEGIES.prototype)).toMatchObject({ id: "down:model:fast" });
    expect(calibrate(five(), low, { tooLow: ["model:medium"] })).toBeNull();
  });

  it("goes back when the first milestone after going down fails its first try", () => {
    const lowered = { what: "effort" as const, from: "medium", to: "low" };
    const s = { ...bal, effort: "low" as const };
    expect(calibrate([raised({})], s, { lowered })).toMatchObject({ id: "back:effort:medium", from: "low", to: "medium" });
    expect(calibrate([ms(), raised({})], s, { lowered })).toBeNull();
    expect(calibrate([], s, { lowered })).toBeNull();
  });
});

describe.skipIf(!pgUp)("calibration in a project", () => {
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

  const close = (id: string, passes: boolean[], kind = "normal") =>
    env.db.tx(id, async (c) => {
      const r = (await c.query("INSERT INTO releases(project_id, seq, title, plan_version) SELECT $1, coalesce(max(seq), 0) + 1, 'R', 1 FROM releases WHERE project_id = $1 RETURNING id", [id])).rows[0].id;
      for (const [i, ok] of passes.entries()) {
        const m = (await c.query("INSERT INTO milestones(project_id, release_id, seq, title, kind, status, started_at, closed_at) VALUES ($1, $2, $3, 'M', $4, 'closed', clock_timestamp(), clock_timestamp()) RETURNING id", [id, r, i + 1, kind])).rows[0].id;
        for (const [round, passed] of (ok ? [true] : [false, true]).entries())
          await c.query("INSERT INTO gates(project_id, milestone_id, round, hard_floor, exit_check, findings, scores, overall, cutoff, passed) VALUES ($1, $2, $3, '{}', '{}', '[]', '{}', $4, 85, $5)", [id, m, round + 1, passed ? 95 : 70, passed]);
      }
    });
  const offer = async (id: string) => (await admin.get(`/api/projects/${id}/lifecycle`)).body.calibration;
  const answer = (id: string, offerId: string, accept: boolean, who = admin) => who.post(`/api/projects/${id}/calibration`, { id: offerId, accept });

  it("goes down, comes back after a failure and does not try that level again", async () => {
    const id = (await admin.post("/api/projects", { key: "cal", name: "Cal" })).body.id as string;
    // With the automatic adjustment off, the project only proposes.
    await admin.put(`/api/projects/${id}/course`, { on: false });
    await close(id, [true, true, true, true]);
    await close(id, [true, true, true, true, true], "quality");
    expect(await offer(id)).toBeNull();
    await close(id, [true]);
    expect(await offer(id)).toMatchObject({ id: "down:effort:low" });
    expect([403, 404]).toContain((await answer(id, "down:effort:low", true, other)).status);
    expect((await answer(id, "up:model:strong", true)).status).toBe(409);
    expect((await answer(id, "down:effort:low", true)).status).toBe(200);
    expect((await env.db.tx(id, (c) => projectStrategy(c, id))).effort).toBe("low");
    expect(await offer(id)).toBeNull();
    await close(id, [false]);
    expect(await offer(id)).toMatchObject({ id: "back:effort:medium" });
    expect((await answer(id, "back:effort:medium", true)).status).toBe(200);
    expect(await env.db.tx(id, (c) => projectStrategy(c, id))).toEqual(STRATEGIES.standard);
    await close(id, [true, true, true, true, true]);
    expect(await offer(id)).toBeNull();
  });

  it("turned down, it comes back only after as many new milestones", async () => {
    const id = (await admin.post("/api/projects", { key: "cal2", name: "Cal2" })).body.id as string;
    // With the automatic adjustment off, the project only proposes.
    await admin.put(`/api/projects/${id}/course`, { on: false });
    await close(id, [true, true, true, true, true]);
    expect((await answer(id, "down:effort:low", false)).status).toBe(200);
    expect(await env.db.tx(id, (c) => projectStrategy(c, id))).toEqual(STRATEGIES.standard);
    await close(id, [true, true, true, true]);
    expect(await offer(id)).toBeNull();
    await close(id, [true]);
    expect(await offer(id)).toMatchObject({ id: "down:effort:low" });
  });
});
