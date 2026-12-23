/**
 * Proposals to raise a project's model or effort, from its own history.
 *
 * When work falls short (a milestone's gate or a document's review does not
 * pass) the correction runs again: a document's with the stronger model of the
 * strategy, code's with the one a person chose for the milestone. Once in a
 * while that is expected; when it happens again and again, the first try is
 * spending tokens at a level that has shown it cannot finish the job. Then the
 * project is offered, for the person to accept or not, the level that has been
 * fixing it (or, when that is already the level in use, more effort).
 *
 * A pattern needs enough history: the latest evaluations of the first try of
 * each piece of work (a milestone's first gate, a document's first review in a
 * cycle) since the strategy last changed or the proposal was turned down, with
 * most of them failing. One or two failures never make a proposal.
 */
import { loadCourse } from "./course.js";
import { EFFORTS, projectStrategy, type ModelStrategy } from "./tuning.js";

type Queryable = { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> };

/** The kinds of work a proposal may change: code (judged by the gates) and documents (by the reviews). */
export type AdviceWork = "build" | "docs";

/** How much history makes a pattern. */
export const ADVICE_RULES = Object.freeze({
  /** The latest first tries looked at. */
  window: 10,
  /** Fewer first tries than this say nothing yet. */
  minSamples: 5,
  /** At least this many of them failed... */
  minFails: 4,
  /** ...and at least this share of them. */
  minRate: 0.6,
  /** The stronger model "fixes it" when at least this share of its corrections passed. */
  fixedRate: 0.5,
});

/** One first try of a piece of work and what came of it. */
export interface FirstTry {
  at: Date;
  passed: boolean;
  /** Whether a later round of the same work passed (the correction did it). */
  fixedLater: boolean;
  /** Code only: the stronger model a person had chosen for the milestone's corrections, if any. */
  raisedModel?: string | null;
  /** Why it failed, for the gates: the tests, the build, or the score. */
  cause?: "tests" | "build" | "score";
}

export interface Advice {
  /** Stable while the proposal holds: work, what changes and to what. */
  id: string;
  work: AdviceWork;
  /** First tries looked at, how many failed and how many of those the correction fixed. */
  samples: number;
  fails: number;
  fixed: number;
  /** The most common cause among the failures (gates only). */
  cause: FirstTry["cause"] | null;
  change: { what: "model"; from: string; to: string } | { what: "effort"; from: string; to: string };
  /** The model and effort of that kind of work today and with the change (the fine adjustment it touches). */
  now: { model: string; effort: string };
  next: { model: string; effort: string };
  /** The project's strategy with the change made. */
  strategy: ModelStrategy;
}

/** Model levels from the lightest. */
const MODEL_RANK: Record<string, number> = { fast: 0, medium: 1, strong: 2 };
/** Effort from the lightest (a strategy saved before every choice was named reads "" as high). */
const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
const effortRank = (e: string) => EFFORT_ORDER.indexOf((e || "high") as (typeof EFFORT_ORDER)[number]);

/** The effort one step above, or null at the top. */
export function nextEffort(e: string): (typeof EFFORTS)[number] | null {
  const i = effortRank(e);
  return i >= 0 && i < EFFORT_ORDER.length - 1 ? EFFORT_ORDER[i + 1]! : null;
}

/**
 * The proposal for one kind of work, if its first tries show a pattern: the stronger model of the corrections
 * when it has been fixing the work and is above the one in use; otherwise one step more of effort.
 */
export function adviseWork(work: AdviceWork, tries: FirstTry[], strategy: ModelStrategy): Advice | null {
  const R = ADVICE_RULES;
  const recent = [...tries].sort((a, b) => +a.at - +b.at).slice(-R.window);
  const failed = recent.filter((t) => !t.passed);
  if (recent.length < R.minSamples || failed.length < R.minFails || failed.length / recent.length < R.minRate) return null;
  // Code goes up only when a person chooses it: the stronger model gets credit only for what it fixed itself.
  const base = strategy.models[work];
  const raised = failed.filter((t) => t.fixedLater && t.raisedModel && MODEL_RANK[t.raisedModel]! > MODEL_RANK[base]!);
  const fixed = work === "build" ? raised.length : failed.filter((t) => t.fixedLater).length;
  const counts = new Map<string, number>();
  for (const t of failed) if (t.cause) counts.set(t.cause, (counts.get(t.cause) ?? 0) + 1);
  const cause = ([...counts].sort((a, b) => b[1] - a[1])[0]?.[0] as FirstTry["cause"]) ?? null;

  const up = work === "build" ? raised.at(-1)?.raisedModel : strategy.escalation.model;
  const strongerHelps = fixed / failed.length >= R.fixedRate;
  const next = structuredClone(strategy);
  let change: Advice["change"];
  if (up && MODEL_RANK[up]! > MODEL_RANK[base]! && strongerHelps) {
    next.models[work] = up as ModelStrategy["models"][AdviceWork];
    change = { what: "model", from: base, to: up };
  } else {
    const e = nextEffort(strategy.effort);
    if (!e) return null;
    next.effort = e;
    change = { what: "effort", from: strategy.effort, to: e };
  }
  return {
    id: `${work}:${change.what}:${change.to || "default"}`, work, samples: recent.length, fails: failed.length, fixed, cause, change,
    now: { model: base, effort: strategy.effort }, next: { model: next.models[work], effort: next.effort }, strategy: next,
  };
}

/** When the history of each kind of work starts counting: the last change of strategy, or a proposal turned down. */
function sinceOf(settings: any, work: AdviceWork): Date {
  const dates = [settings?.strategyAt, settings?.advice?.dismissed?.[work]].filter(Boolean).map((d: string) => new Date(d));
  return dates.length ? new Date(Math.max(...dates.map((d) => +d))) : new Date(0);
}

/** The first tries of the milestones' code: each milestone's first gate since `since`. */
async function gateTries(c: Queryable, projectId: string, since: Date): Promise<FirstTry[]> {
  const rows = (
    await c.query(
      `SELECT g.milestone_id, g.round, g.passed, g.hard_floor, g.created_at, m.raised_model FROM gates g JOIN milestones m ON m.id = g.milestone_id
        WHERE g.project_id = $1 AND g.milestone_id IN (SELECT milestone_id FROM gates WHERE project_id = $1 AND round = 1 AND created_at > $2)
        ORDER BY g.milestone_id, g.round`,
      [projectId, since],
    )
  ).rows as { milestone_id: string; round: number; passed: boolean; hard_floor: any; created_at: Date; raised_model: string | null }[];
  const byMs = new Map<string, typeof rows>();
  for (const r of rows) byMs.set(r.milestone_id, [...(byMs.get(r.milestone_id) ?? []), r]);
  const out: FirstTry[] = [];
  for (const list of byMs.values()) {
    const first = list.find((r) => r.round === 1);
    if (!first) continue;
    const hf = first.hard_floor ?? {};
    out.push({
      at: new Date(first.created_at),
      passed: first.passed,
      fixedLater: !first.passed && list.some((r) => r.round > 1 && r.passed),
      raisedModel: first.raised_model,
      cause: first.passed ? undefined : hf.tests_ok === false ? "tests" : hf.build_ok === false ? "build" : "score",
    });
  }
  return out;
}

/** The first tries of the documents: the first review of each cycle (the first one, or the one after a review that passed). */
async function reviewTries(c: Queryable, projectId: string, since: Date): Promise<FirstTry[]> {
  const rows = (
    await c.query("SELECT target, round, passed, created_at FROM reviews WHERE project_id = $1 ORDER BY target, round", [projectId])
  ).rows as { target: string; round: number; passed: boolean; created_at: Date }[];
  const out: FirstTry[] = [];
  let open: { t: FirstTry; target: string } | null = null;
  let prev: (typeof rows)[number] | null = null;
  for (const r of rows) {
    const starts = !prev || prev.target !== r.target || prev.passed;
    if (starts) {
      open = new Date(r.created_at) > since ? { t: { at: new Date(r.created_at), passed: r.passed, fixedLater: false }, target: r.target } : null;
      if (open) out.push(open.t);
    } else if (open && open.target === r.target && r.passed) open.t.fixedLater = true;
    prev = r;
  }
  return out;
}

/** The proposals that hold for a project now (none when it has no pattern). */
export async function strategyAdvice(c: Queryable, projectId: string): Promise<Advice[]> {
  const settings = (await c.query("SELECT settings FROM projects WHERE id = $1", [projectId])).rows[0]?.settings ?? {};
  const strategy = await projectStrategy(c, projectId);
  const out: Advice[] = [];
  // The code of a project with the automatic adjustment on moves by itself (course.ts).
  const build = (await loadCourse(c, projectId)).config.on ? null : adviseWork("build", await gateTries(c, projectId, sinceOf(settings, "build")), strategy);
  if (build) out.push(build);
  const docs = adviseWork("docs", await reviewTries(c, projectId, sinceOf(settings, "docs")), strategy);
  // Both may ask for more effort: one proposal is enough.
  if (docs && !(build && build.change.what === "effort" && docs.change.what === "effort")) out.push(docs);
  return out;
}

/**
 * After a gate or a review: a proposal that appears for the first time becomes project news (the bell), once.
 * Its id is kept so the same proposal is not announced again.
 */
export async function announceAdvice(c: Queryable, projectId: string, audit: (action: string, detail: Record<string, unknown>) => Promise<void>) {
  const list = await strategyAdvice(c, projectId);
  if (!list.length) return;
  const settings = (await c.query("SELECT settings FROM projects WHERE id = $1", [projectId])).rows[0]?.settings ?? {};
  const known = new Set<string>(settings.advice?.announced ?? []);
  const fresh = list.filter((a) => !known.has(a.id));
  if (!fresh.length) return;
  await c.query(
    `UPDATE projects SET settings = jsonb_set(settings, '{advice}', COALESCE(settings->'advice', '{}'::jsonb) || jsonb_build_object('announced', $2::jsonb)) WHERE id = $1`,
    [projectId, JSON.stringify([...known, ...fresh.map((a) => a.id)].slice(-20))],
  );
  for (const a of fresh) await audit("strategy.advice", { id: a.id, work: a.work, what: a.change.what, from: a.change.from, to: a.change.to, samples: a.samples, fails: a.fails, cause: a.cause });
}

/**
 * After a proposal is answered: turned down, the history of its kind of work starts again from now; either way it
 * may be announced again later, on new history.
 */
export async function answerAdvice(c: Queryable, projectId: string, work: AdviceWork, dismissed: boolean) {
  const settings = (await c.query("SELECT settings FROM projects WHERE id = $1 FOR UPDATE", [projectId])).rows[0]?.settings ?? {};
  const advice = { ...(settings.advice ?? {}) };
  advice.announced = ((advice.announced ?? []) as string[]).filter((id) => !id.startsWith(`${work}:`));
  if (dismissed) advice.dismissed = { ...(advice.dismissed ?? {}), [work]: new Date().toISOString() };
  await c.query("UPDATE projects SET settings = jsonb_set(settings, '{advice}', $2::jsonb) WHERE id = $1", [projectId, JSON.stringify(advice)]);
}
