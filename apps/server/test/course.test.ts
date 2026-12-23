/** The automatic course correction of model and effort (course.ts): the ladder, what a project learns and its settings. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { afterFailedGate, afterMilestone, courseConfig, courseLevel, learn, levelOf, milestoneLevel, type CourseState } from "../src/course.js";
import { effortForStep, modelChoice, STRATEGIES } from "../src/tuning.js";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer } from "./helpers.js";

const pgUp = await postgresAvailable();
const config = courseConfig({}, "standard");

/** Feeds a run of milestones to a project at `level`. */
function run(outcomes: ("easy" | "close" | "failed")[], level = 3, state: CourseState = {}) {
  const moves: string[] = [];
  for (const o of outcomes) {
    const r = learn(state, { firstTry: o !== "failed", margin: o === "easy" ? 8 : 2 }, config, level);
    state = r.state;
    if (r.move) {
      moves.push(`${r.move.reason}:${r.move.to}`);
      level = r.move.to;
    }
  }
  return { moves, state, level };
}

describe("course rules", () => {
  it("is on by default, with the floor and ceiling of each strategy", () => {
    expect(courseConfig(undefined, "standard")).toEqual({ on: true, floor: 1, ceiling: 5, budgetUsd: 15, up: 2, down: 5, lock: null });
    expect(courseConfig({}, "prototype")).toMatchObject({ floor: 1, ceiling: 3 });
    expect(courseConfig({}, "premium")).toMatchObject({ floor: 4, ceiling: 5 });
  });

  it("starts at the step nearest to the strategy, within floor and ceiling", () => {
    expect([STRATEGIES.prototype, STRATEGIES.standard, STRATEGIES.premium].map((s) => levelOf(s.models.build, s.effort))).toEqual([1, 2, 5]);
    expect([levelOf("fast", "low"), levelOf("medium", "max"), levelOf("strong", "low"), levelOf("strong", "xhigh")]).toEqual([1, 3, 4, 5]);
    expect(courseLevel(config, {}, STRATEGIES.standard)).toBe(2);
    expect(courseLevel(config, { base: 2, level: 4 }, STRATEGIES.standard)).toBe(4);
    // The strategy changed since it was learned.
    expect(courseLevel(config, { base: 1, level: 4 }, STRATEGIES.standard)).toBe(2);
    expect(courseLevel({ ...config, ceiling: 3 }, { base: 2, level: 4 }, STRATEGIES.standard)).toBe(3);
    expect(courseLevel({ ...config, lock: 5 }, {}, STRATEGIES.standard)).toBe(5);
  });

  it("starts higher after two milestones in a row that needed to go up", () => {
    expect(run(["failed", "easy", "failed"]).moves).toEqual([]);
    expect(run(["failed", "failed"]).moves).toEqual(["learned_up:4"]);
    expect(run(["failed", "failed"], 5).moves).toEqual([]);
  });

  it("tries a step lower after five easy milestones, and waits twice as long after a test that fails", () => {
    expect(run(["easy", "easy", "easy", "easy", "close", "easy"]).moves).toEqual([]);
    expect(run(Array(5).fill("easy")).moves).toEqual(["learned_down:2"]);
    expect(run(Array(5).fill("easy"), 1).moves).toEqual([]);
    const failed = run([...Array(5).fill("easy"), "failed"]);
    expect(failed.moves).toEqual(["learned_down:2", "test_failed:3"]);
    expect(run(Array(9).fill("easy"), 3, failed.state).moves).toEqual([]);
    expect(run(Array(10).fill("easy"), 3, failed.state).moves).toEqual(["learned_down:2"]);
    // The test passed: the lower step stays.
    expect(run([...Array(5).fill("easy"), "close"])).toMatchObject({ level: 2, state: { testing: false } });
  });

  it("sets the model and effort of the code, never of documents and reviews", () => {
    const task = { type: "implement_task" as const, attempt: 1, input: { task: { kind: "fix" }, course: { level: 4, base: 2 } } };
    expect(modelChoice(task, STRATEGIES.standard)).toMatchObject({ level: "strong", from: "medium" });
    expect(effortForStep(STRATEGIES.standard, task)).toBe("medium");
    expect(effortForStep(STRATEGIES.premium, { ...task, input: { course: { level: 1, base: 5 } } })).toBe("low");
    const gate = { type: "qa_gate" as const, attempt: 1, input: { course: { level: 1, base: 2 } } };
    expect(effortForStep(STRATEGIES.standard, gate)).toBe("medium");
  });
});

describe.skipIf(!pgUp)("course in a project", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { anthropicEnv: {} });
    admin = srv.client();
    await makeAdmin(env.db, (await admin.signup("admin@example.com")).userId);
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  const project = async (key: string) => (await admin.post("/api/projects", { key, name: key })).body.id as string;
  const milestone = (id: string, seq: number) =>
    env.db.tx(id, async (c) => {
      const r = (await c.query("INSERT INTO releases(project_id, seq, title, plan_version) VALUES ($1, $2, 'R', 1) RETURNING id", [id, seq])).rows[0].id;
      return (await c.query("INSERT INTO milestones(project_id, release_id, seq, title, kind, status, started_at) VALUES ($1, $2, 1, 'M', 'normal', 'active', clock_timestamp()) RETURNING id", [id, r])).rows[0].id as string;
    });
  const gate = (id: string, ms: string, round: number, passed: boolean) =>
    env.db.tx(id, (c) => c.query("INSERT INTO gates(project_id, milestone_id, round, hard_floor, exit_check, findings, scores, overall, cutoff, passed) VALUES ($1, $2, $3, '{}', '{}', '[]', '{}', 95, 85, $4)", [id, ms, round, passed]));

  it("locks at the current step until released, and refuses a floor above the ceiling", async () => {
    const id = await project("lock");
    const url = `/api/projects/${id}/course`;
    expect((await admin.put(url, { floor: 4, ceiling: 2 })).status).toBe(400);
    expect((await admin.put(url, { locked: true })).body).toMatchObject({ lock: 2, level: 2 });
    const ms = await milestone(id, 1);
    expect(await env.db.tx(id, (c) => milestoneLevel(c, id, ms))).toEqual({ level: 2, base: 2 });
    expect(await env.db.tx(id, (c) => afterFailedGate(c, id, ms, { round: 1, outOfRounds: false }))).toBe(false);
    const out = (await admin.put(url, { locked: false })).body;
    expect(out.lock).toBeNull();
    expect(out.changes.map((c: any) => c.reason)).toEqual(["unlocked", "locked"]);
    const other = srv.client();
    await other.signup("dev@example.com");
    expect([403, 404]).toContain((await other.put(url, { on: false })).status);
  });

  it("gives no last attempt above the cost limit", async () => {
    const id = await project("limit");
    const ms = await milestone(id, 1);
    await env.db.tx(id, (c) => milestoneLevel(c, id, ms));
    const machine = (await env.db.pool.query("INSERT INTO machines(hostname, public_key) VALUES ('m', 'k') RETURNING id")).rows[0].id;
    await env.db.tx(id, (c) => c.query("INSERT INTO steps(project_id, machine_id, type, input, stage, stage_meta, usage) VALUES ($1, $2, 'qa_gate', '{}', 'qa_gate', $3, $4)", [id, machine, JSON.stringify({ milestoneId: ms }), JSON.stringify({ costUsd: 40 })]));
    const out = () => env.db.tx(id, (c) => afterFailedGate(c, id, ms, { round: 2, outOfRounds: true }));
    expect(await out()).toBe(false);
    await admin.put(`/api/projects/${id}/course`, { budgetUsd: 25 });
    expect(await out()).toBe(true);
    // Only once per milestone.
    expect(await out()).toBe(false);
  });

  it("learns from the milestones that close and keeps a record", async () => {
    const id = await project("learn");
    for (let i = 1; i <= 5; i++) {
      const ms = await milestone(id, i);
      await env.db.tx(id, (c) => milestoneLevel(c, id, ms));
      await gate(id, ms, 1, true);
      await env.db.tx(id, (c) => afterMilestone(c, id, ms));
    }
    const report = (await admin.get(`/api/projects/${id}/course`)).body;
    expect(report.level).toBe(1);
    expect(report.changes).toMatchObject([{ from: 2, to: 1, reason: "learned_down" }]);
    expect(report.milestones).toHaveLength(5);
  });
});
