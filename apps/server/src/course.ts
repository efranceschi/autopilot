/**
 * Automatic course correction: each project climbs and descends a five-step ladder of model and effort for its
 * code, without asking (Configurações › Ajuste automático; on by default). Documents and reviews keep the strategy's choice.
 *
 * - A failed gate: the milestone's corrections go one step up, to the project's ceiling.
 * - Rounds run out: one last attempt a step above, once per milestone, when it is expected to cost within the limit.
 *   After that the person decides, as without the adjustment.
 * - `up` milestones in a row that needed to go up: the next one starts a step higher.
 * - `down` milestones in a row passed on the first try with room to spare: the next one tries a step lower, down to
 *   the floor. If it fails its first try, back up, and the next test asks for twice as many milestones.
 *
 * A lock keeps everything at one step. Every change goes to course_changes.
 */
import { LADDER, projectStrategy, type ModelStrategy, type Preset } from "./tuning.js";

export const TOP = LADDER.length;

type Queryable = { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> };

/** Points above the gate's cut-off that count as room to spare. */
export const COURSE_MARGIN = 5;
const DEFAULTS = { budgetUsd: 15, up: 2, down: 5 };
/** Floor and ceiling of each strategy. */
const BOUNDS: Record<Preset, { floor: number; ceiling: number }> = {
  prototype: { floor: 1, ceiling: 3 },
  standard: { floor: 1, ceiling: 5 },
  premium: { floor: 4, ceiling: 5 },
};

export interface CourseConfig {
  on: boolean;
  floor: number;
  ceiling: number;
  budgetUsd: number;
  up: number;
  down: number;
  /** The step everything is locked at, or null. */
  lock: number | null;
}

/** What the project has learned (settings.courseState). Holds only while the strategy's own step is `base`. */
export interface CourseState {
  base?: number;
  level?: number;
  /** Milestones in a row that needed to go up. */
  ups?: number;
  /** Milestones in a row passed first try with room to spare. */
  easy?: number;
  /** The step below is being tried by the next milestone. */
  testing?: boolean;
  /** How many times `down` the next test needs: doubles after each failed test. */
  backoff?: number;
}

export type CourseReason = "gate_failed" | "last_attempt" | "learned_up" | "learned_down" | "test_failed" | "locked" | "unlocked";

const int = (v: unknown, min: number, max: number, fallback: number) => (Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : fallback);
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

export function courseConfig(saved: unknown, preset: unknown): CourseConfig {
  const s = (saved && typeof saved === "object" ? saved : {}) as Record<string, unknown>;
  const bounds = BOUNDS[preset as Preset] ?? BOUNDS.standard;
  const floor = int(s.floor, 1, TOP, bounds.floor);
  return {
    on: s.on !== false,
    floor,
    ceiling: Math.max(floor, int(s.ceiling, 1, TOP, bounds.ceiling)),
    budgetUsd: typeof s.budgetUsd === "number" && s.budgetUsd >= 0 ? s.budgetUsd : DEFAULTS.budgetUsd,
    up: int(s.up, 1, 20, DEFAULTS.up),
    down: int(s.down, 1, 50, DEFAULTS.down),
    lock: int(s.lock, 1, TOP, 0) || null,
  };
}

/** The step of the ladder nearest to a model and effort. */
export function levelOf(model: string, effort: string) {
  const e = effort === "low" ? 0 : effort === "medium" ? 1 : 2;
  if (model !== "strong") return e + 1;
  return e < 2 ? 4 : 5;
}

/** The step the project's next code runs at. */
export function courseLevel(config: CourseConfig, state: CourseState, strategy: ModelStrategy) {
  if (config.lock) return config.lock;
  const base = levelOf(strategy.models.build, strategy.effort);
  return clamp(state.base === base && state.level ? state.level : base, config.floor, config.ceiling);
}

/** How a milestone closed, as its first gate saw it. */
export interface Outcome {
  firstTry: boolean;
  /** Points of the first gate above its cut-off. */
  margin: number;
}

/** What a closed milestone teaches: the new state and, when the project's step changes, the change. */
export function learn(state: CourseState, outcome: Outcome, config: CourseConfig, level: number): { state: CourseState; move: { to: number; reason: CourseReason } | null } {
  let { ups = 0, easy = 0, testing = false, backoff = 1 } = state;
  const done = (to: number, reason: CourseReason | null) => ({
    state: { ...state, level: to, ups, easy, testing, backoff },
    move: reason && to !== level ? { to, reason } : null,
  });
  if (testing) {
    testing = false;
    if (!outcome.firstTry) {
      backoff = Math.min(backoff * 2, 16);
      ups = 0;
      easy = 0;
      return done(Math.min(config.ceiling, level + 1), "test_failed");
    }
  }
  if (!outcome.firstTry) {
    easy = 0;
    ups += 1;
    if (ups < config.up) return done(level, null);
    ups = 0;
    return done(Math.min(config.ceiling, level + 1), "learned_up");
  }
  ups = 0;
  easy = outcome.margin >= COURSE_MARGIN ? easy + 1 : 0;
  if (easy < config.down * backoff) return done(level, null);
  easy = 0;
  const to = Math.max(config.floor, level - 1);
  testing = to < level;
  return done(to, "learned_down");
}

export interface Course {
  config: CourseConfig;
  state: CourseState;
  strategy: ModelStrategy;
  /** The strategy's own step. */
  base: number;
  level: number;
}

export async function loadCourse(c: Queryable, projectId: string): Promise<Course> {
  const row = (await c.query("SELECT settings, CASE WHEN settings ? 'economy' THEN 'prototype' ELSE quality_preset::text END AS preset FROM projects WHERE id = $1", [projectId])).rows[0];
  const strategy = await projectStrategy(c, projectId);
  const config = courseConfig(row?.settings?.course, row?.preset);
  const state: CourseState = row?.settings?.courseState ?? {};
  return { config, state, strategy, base: levelOf(strategy.models.build, strategy.effort), level: courseLevel(config, state, strategy) };
}

export async function logCourse(c: Queryable, projectId: string, milestoneId: string | null, from: number, to: number, reason: CourseReason) {
  await c.query("INSERT INTO course_changes(project_id, milestone_id, from_level, to_level, reason) VALUES ($1, $2, $3, $4, $5)", [projectId, milestoneId, from, to, reason]);
}

/** The step a milestone's code runs at now, recorded the first time; null with the adjustment off. */
export async function milestoneLevel(c: Queryable, projectId: string, milestoneId: string): Promise<{ level: number; base: number } | null> {
  const course = await loadCourse(c, projectId);
  if (!course.config.on) return null;
  const ms = (await c.query("SELECT course_level FROM milestones WHERE id = $1", [milestoneId])).rows[0];
  const level = course.config.lock ?? (ms?.course_level ? clamp(ms.course_level, course.config.floor, course.config.ceiling) : course.level);
  await c.query("UPDATE milestones SET course_start = coalesce(course_start, $2), course_level = $2 WHERE id = $1", [milestoneId, level]);
  return { level, base: course.base };
}

/** What the milestone's finished steps spent. */
async function milestoneCost(c: Queryable, projectId: string, milestoneId: string) {
  const r = await c.query(
    `SELECT coalesce(sum(usage_cost(usage)), 0) AS n FROM steps
      WHERE project_id = $1 AND usage IS NOT NULL
        AND (stage_meta->>'milestoneId' = $2::text OR stage_meta->>'taskId' IN (SELECT id::text FROM tasks WHERE milestone_id = $2::uuid))`,
    [projectId, milestoneId],
  );
  return Number(r.rows[0].n);
}

/**
 * A milestone's gate failed. With rounds left, its corrections go a step up. Out of rounds, returns true when it
 * gets the one last attempt a step above: the caller then makes the fix tasks.
 */
export async function afterFailedGate(c: Queryable, projectId: string, milestoneId: string, o: { round: number; outOfRounds: boolean }) {
  const current = await milestoneLevel(c, projectId, milestoneId);
  if (!current) return false;
  const { config } = await loadCourse(c, projectId);
  if (config.lock) return false;
  const to = Math.min(config.ceiling, current.level + 1);
  if (to <= current.level) return false;
  if (o.outOfRounds) {
    const ms = (await c.query("SELECT course_extra FROM milestones WHERE id = $1", [milestoneId])).rows[0];
    // Expected to cost what an attempt of this milestone has cost so far.
    if (ms.course_extra || (await milestoneCost(c, projectId, milestoneId)) / Math.max(1, o.round) > config.budgetUsd) return false;
    await c.query("UPDATE milestones SET course_extra = true, extra_rounds = extra_rounds + 1 WHERE id = $1", [milestoneId]);
  }
  await c.query("UPDATE milestones SET course_level = $2 WHERE id = $1", [milestoneId, to]);
  await logCourse(c, projectId, milestoneId, current.level, to, o.outOfRounds ? "last_attempt" : "gate_failed");
  return true;
}

/** A milestone closed: the project learns from its first gate. */
export async function afterMilestone(c: Queryable, projectId: string, milestoneId: string) {
  const course = await loadCourse(c, projectId);
  if (!course.config.on || course.config.lock) return;
  const row = (
    await c.query(
      `SELECT g.passed, g.overall, g.cutoff FROM milestones m JOIN gates g ON g.milestone_id = m.id
        WHERE m.id = $1 AND m.kind <> 'quality' AND m.course_start IS NOT NULL ORDER BY g.round LIMIT 1`,
      [milestoneId],
    )
  ).rows[0];
  if (!row) return;
  // Another strategy since the state was written: it starts again.
  const state = course.state.base === course.base ? course.state : {};
  const { state: next, move } = learn(state, { firstTry: row.passed, margin: Number(row.overall) - Number(row.cutoff) }, course.config, course.level);
  await c.query("UPDATE projects SET settings = settings || jsonb_build_object('courseState', $2::jsonb) WHERE id = $1", [projectId, JSON.stringify({ ...next, base: course.base })]);
  if (move) await logCourse(c, projectId, milestoneId, course.level, move.to, move.reason);
}

/** What the report page shows: where the project is, what its latest milestones needed and every change. */
export async function courseReport(c: Queryable, projectId: string) {
  const { config, level, base } = await loadCourse(c, projectId);
  const milestones = (
    await c.query(
      `SELECT m.id, m.label, m.title, m.status, m.forced, m.course_start AS start, m.course_level AS reached,
              (SELECT count(*)::int FROM gates WHERE milestone_id = m.id) AS attempts,
              (SELECT passed FROM gates WHERE milestone_id = m.id ORDER BY round LIMIT 1) AS "firstTry",
              (SELECT coalesce(sum(usage_cost(s.usage)), 0) FROM steps s
                WHERE s.project_id = m.project_id AND s.usage IS NOT NULL
                  AND (s.stage_meta->>'milestoneId' = m.id::text OR s.stage_meta->>'taskId' IN (SELECT id::text FROM tasks WHERE milestone_id = m.id))) AS cost
         FROM milestones m
        WHERE m.project_id = $1 AND m.kind <> 'quality' AND m.started_at IS NOT NULL
        ORDER BY m.started_at DESC LIMIT 30`,
      [projectId],
    )
  ).rows.reverse().map((m) => ({ ...m, costUsd: Math.round(Number(m.cost) * 100) / 100, cost: undefined }));
  const changes = (
    await c.query(
      `SELECT h.from_level AS "from", h.to_level AS "to", h.reason, h.at, m.label AS milestone
         FROM course_changes h LEFT JOIN milestones m ON m.id = h.milestone_id
        WHERE h.project_id = $1 ORDER BY h.at DESC LIMIT 50`,
      [projectId],
    )
  ).rows;
  return { ...config, level, base, ladder: LADDER, milestones, changes };
}
