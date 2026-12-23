/**
 * With the project's automatic adjustment off (course.ts).
 *
 * Calibration of a project's model and effort when a milestone closes, from how its latest milestones went. Always
 * a proposal: a person accepts it (the strategy changes) or turns it down (the count starts again).
 *
 * - up: the last milestones passed only after a person raised the model or the effort for them (lifecycle/raise.ts);
 *   that level becomes the project's.
 * - down: a longer run of milestones passed on the first try with room to spare; one step less, effort before model.
 * - back: the first milestone built after going down did not pass on its first try; the level it came from.
 *
 * strategy-advice.ts looks at the failures of a longer history, documents included, and only ever goes up.
 */
import { loadCourse } from "./course.js";
import { EFFORTS, projectStrategy, type ModelStrategy } from "./tuning.js";

type Queryable = { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> };

export const CALIBRATION_RULES = Object.freeze({
  /** Milestones in a row that passed only after a raise. A person already chose the level, so few are enough. */
  up: 2,
  /** Milestones in a row that passed on the first try with room to spare. */
  down: 5,
  /** "Room to spare": points above the gate's cut-off. */
  margin: 5,
});

const MODELS = ["fast", "medium", "strong"] as const;
type Model = (typeof MODELS)[number];
type Effort = ModelStrategy["effort"];

/** A closed milestone, as its gates saw it. */
export interface ClosedMilestone {
  /** Passed its last gate, not accepted as it was. */
  passed: boolean;
  firstTry: boolean;
  /** Points of the first gate above its cut-off. */
  margin: number;
  raisedModel: string | null;
  raisedEffort: string | null;
}

/** What a calibration left behind; it holds only while the strategy is the one it set (`at` = settings.strategyAt). */
interface Memory {
  at?: string;
  /** The last step down, while its first milestone has not been judged. */
  lowered?: { what: "model" | "effort"; from: string; to: string } | null;
  /** Levels that proved too low ("effort:low"): not proposed again. */
  tooLow?: string[];
  dismissedAt?: string;
}

export interface Calibration {
  id: string;
  move: "up" | "down" | "back";
  what: "model" | "effort";
  from: string;
  to: string;
  /** Milestones behind the proposal. */
  milestones: number;
}

const make = (move: Calibration["move"], what: Calibration["what"], from: string, to: string, milestones: number): Calibration => ({ id: `${move}:${what}:${to}`, move, what, from, to, milestones });

/** The proposal for the milestones closed under the strategy in force, oldest first. */
export function calibrate(list: ClosedMilestone[], s: ModelStrategy, memory: Pick<Memory, "lowered" | "tooLow"> = {}): Calibration | null {
  const R = CALIBRATION_RULES;
  const low = memory.lowered;
  if (low && list[0] && !list[0].firstTry) return make("back", low.what, low.to, low.from, 1);

  const last = list.slice(-R.up);
  if (last.length === R.up && last.every((m) => m.passed && !m.firstTry)) {
    // The lowest of the levels they needed.
    const models = last.map((m) => MODELS.indexOf(m.raisedModel as Model));
    if (Math.min(...models) > MODELS.indexOf(s.models.build)) return make("up", "model", s.models.build, MODELS[Math.min(...models)]!, R.up);
    const efforts = last.map((m) => EFFORTS.indexOf(m.raisedEffort as Effort));
    if (Math.min(...efforts) > EFFORTS.indexOf(s.effort)) return make("up", "effort", s.effort, EFFORTS[Math.min(...efforts)]!, R.up);
  }

  const run = list.slice(-R.down);
  if (run.length === R.down && run.every((m) => m.firstTry && m.margin >= R.margin)) {
    const allowed = (what: string, to: string | undefined): to is string => !!to && !(memory.tooLow ?? []).includes(`${what}:${to}`);
    const effort = EFFORTS[EFFORTS.indexOf(s.effort) - 1];
    if (allowed("effort", effort)) return make("down", "effort", s.effort, effort, R.down);
    const model = MODELS[MODELS.indexOf(s.models.build) - 1];
    // A strategy never mixes the fast and the strong model.
    const strong = [...Object.values(s.models).filter((_, i) => Object.keys(s.models)[i] !== "build"), s.escalation.model].includes("strong");
    if (allowed("model", model) && !(model === "fast" && strong)) return make("down", "model", s.models.build, model, R.down);
  }
  return null;
}

async function memoryOf(c: Queryable, projectId: string) {
  const settings = (await c.query("SELECT settings FROM projects WHERE id = $1", [projectId])).rows[0]?.settings ?? {};
  const saved: Memory = settings.calibration ?? {};
  const strategyAt: string | null = settings.strategyAt ?? null;
  // Another strategy since then: only the "not now" still counts.
  const memory: Memory = saved.at && saved.at === strategyAt ? saved : { dismissedAt: saved.dismissedAt };
  return { memory, strategyAt };
}

/** The proposal that holds for a project now. */
export async function calibration(c: Queryable, projectId: string): Promise<Calibration | null> {
  // With the automatic adjustment on, the project moves by itself (course.ts).
  if ((await loadCourse(c, projectId)).config.on) return null;
  const { memory, strategyAt } = await memoryOf(c, projectId);
  // Only milestones built whole under this strategy. The release-wide gate (Quality) judges many of them together.
  const rows = (
    await c.query(
      `SELECT m.raised_model, m.raised_effort, m.forced, f.passed AS first_passed, f.overall, f.cutoff, l.passed AS last_passed
         FROM milestones m
         JOIN LATERAL (SELECT passed, overall, cutoff FROM gates WHERE milestone_id = m.id ORDER BY round LIMIT 1) f ON true
         JOIN LATERAL (SELECT passed FROM gates WHERE milestone_id = m.id ORDER BY round DESC LIMIT 1) l ON true
        WHERE m.project_id = $1 AND m.status = 'closed' AND m.kind <> 'quality'
          AND ($2::timestamptz IS NULL OR m.started_at > $2) AND ($3::timestamptz IS NULL OR m.closed_at > $3)
        ORDER BY m.closed_at`,
      [projectId, strategyAt, memory.dismissedAt ?? null],
    )
  ).rows;
  const list = rows.map((r): ClosedMilestone => ({
    passed: r.last_passed && !r.forced,
    firstTry: r.first_passed,
    margin: Number(r.overall) - Number(r.cutoff),
    raisedModel: r.raised_model,
    raisedEffort: r.raised_effort,
  }));
  return calibrate(list, await projectStrategy(c, projectId), memory);
}

/** Accepted, the strategy changes; turned down, the count starts again from now. */
export async function answerCalibration(c: Queryable, projectId: string, a: Calibration, accept: boolean) {
  await c.query("SELECT 1 FROM projects WHERE id = $1 FOR UPDATE", [projectId]);
  const { memory } = await memoryOf(c, projectId);
  const now = new Date().toISOString();
  if (!accept) {
    // The count starts again, so the first milestone after a step down is no longer the first one counted.
    await c.query("UPDATE projects SET settings = settings || jsonb_build_object('calibration', $2::jsonb) WHERE id = $1", [projectId, JSON.stringify({ ...memory, lowered: null, dismissedAt: now })]);
    return;
  }
  const s = structuredClone(await projectStrategy(c, projectId));
  if (a.what === "model") s.models.build = a.to as Model;
  else s.effort = a.to as Effort;
  const next: Memory = {
    at: now,
    lowered: a.move === "down" ? { what: a.what, from: a.from, to: a.to } : null,
    tooLow: a.move === "down" ? memory.tooLow ?? [] : [...new Set([...(memory.tooLow ?? []), `${a.what}:${a.from}`])],
  };
  await c.query("UPDATE projects SET settings = settings || jsonb_build_object('strategy', $2::jsonb, 'strategyAt', $3::text, 'calibration', $4::jsonb) WHERE id = $1", [projectId, JSON.stringify(s), now, JSON.stringify(next)]);
}
