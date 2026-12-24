/**
 * How hard each project works, and with which models: its strategy
 * (Configurações › Estratégia). Three ready-made strategies go from a quick
 * proof of concept to mission-critical software; each one sets, together, the
 * project's path (its quality preset), the model of each kind of work, how hard
 * Claude thinks, when work escalates and the review cut-offs. A project may
 * adjust any of them for itself.
 *
 * What stays for the whole server (Administração › Notas mínimas) is the
 * minimum score of each review dimension, kept in one row of server_settings
 * and in memory; "reset" deletes the row.
 */
import { z } from "zod";
import type { StepEnvelope } from "@auto-pilot/protocol";
import type { Db } from "./db/db.js";

/**
 * Model levels. Each person's model provider names its model for each level
 * (model-provider.ts), so the same choice works on a subscription and on a
 * gateway whose names differ. Every kind of work names its level: nothing is
 * left to Claude Code's own default, so the person always sees what runs.
 * "" only where it means "the same as another choice": the auditors (same as
 * the reviews) and the corrections (no change).
 */
export const MODELS = ["", "strong", "medium", "fast"] as const;
const Model = z.enum(["strong", "medium", "fast"]);
const ModelOrSame = z.enum(MODELS);
const Score = z.number().int().min(0).max(100);
const Rounds = z.number().int().min(1).max(10);
/** How hard Claude thinks before it answers, always named. Lower answers sooner and spends less of the plan. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const Effort = z.enum(EFFORTS);
/** The strategies, by the quality preset they set: economy (prototype), balanced (standard), maximum (premium). */
export const PRESETS = ["prototype", "standard", "premium"] as const;
export type Preset = (typeof PRESETS)[number];

/** Dimensions about words only: their fixes need no stronger model. */
export const TEXT_DIMENSIONS: readonly string[] = ["docs", "copy"];

export const DIMENSIONS = ["security", "spec", "tests", "testability", "a11y"] as const;

/** One project's strategy: models per kind of work, effort, corrections and cut-offs. */
export const ModelStrategy = z
  .object({
    models: z.object({ docs: Model, build: Model, review: Model, summary: Model, auditDeep: ModelOrSame, auditLight: ModelOrSame }).strict(),
    effort: Effort,
    escalation: z.object({ model: ModelOrSame, reviewRounds: Rounds, conflictRounds: Rounds }).strict(),
    cutoffs: z.object({ gate: Score, review: Score }).strict(),
  })
  .strict();
export type ModelStrategy = z.infer<typeof ModelStrategy>;

/**
 * The ready-made strategies. Economy: proofs of concept and mockups (the short path, mid and fast models thinking
 * little, one round). Balanced: everyday work. Maximum: mature, mission-critical software (strong models thinking
 * hard, more rounds, higher cut-offs).
 */
// Each strategy uses two neighbouring levels only, never the fast and the strong one together: Economy fast + mid,
// Balanced and Maximum mid + strong. A correction climbs one level at most.
export const STRATEGIES: Record<Preset, ModelStrategy> = Object.freeze({
  prototype: {
    models: { docs: "medium", build: "medium", review: "fast", summary: "fast", auditDeep: "medium", auditLight: "fast" },
    effort: "low",
    escalation: { model: "medium", reviewRounds: 1, conflictRounds: 2 },
    cutoffs: { gate: 70, review: 70 },
  },
  // One step below what Claude Code picks by itself (the strong model thinking hard): the mid model thinking at
  // medium. A document's corrections escalate to the strong model; code asks first (lifecycle/raise.ts), and
  // strategy-advice.ts proposes more when first tries keep failing.
  standard: {
    models: { docs: "medium", build: "medium", review: "medium", summary: "medium", auditDeep: "strong", auditLight: "medium" },
    effort: "medium",
    escalation: { model: "strong", reviewRounds: 3, conflictRounds: 3 },
    cutoffs: { gate: 85, review: 80 },
  },
  premium: {
    models: { docs: "strong", build: "strong", review: "strong", summary: "medium", auditDeep: "strong", auditLight: "medium" },
    effort: "high",
    escalation: { model: "strong", reviewRounds: 5, conflictRounds: 4 },
    cutoffs: { gate: 92, review: 88 },
  },
}) as Record<Preset, ModelStrategy>;
export const BALANCED_STRATEGY = STRATEGIES.standard;

const presetOr = (p: unknown): Preset => ((PRESETS as readonly string[]).includes(p as string) ? (p as Preset) : "standard");

/** A project's saved strategy over the ready-made one of its preset, field by field (a project saved before has none). */
export function strategyFrom(saved: unknown, preset?: unknown): ModelStrategy {
  const base = STRATEGIES[presetOr(preset)];
  const s = (saved && typeof saved === "object" ? saved : {}) as Record<string, any>;
  // Saved before every choice was named: "" (Claude Code's own default) of a kind of work or of the effort
  // gives way to the strategy's own level.
  const named = (o: unknown) => Object.fromEntries(Object.entries(o && typeof o === "object" ? o : {}).filter(([k, v]) => v !== "" || k === "auditDeep" || k === "auditLight"));
  const out = {
    models: { ...base.models, ...named(s.models) },
    effort: s.effort || base.effort,
    escalation: { ...base.escalation, ...(s.escalation ?? {}) },
    cutoffs: { ...base.cutoffs, ...(s.cutoffs ?? {}) },
  };
  const r = ModelStrategy.safeParse(out);
  return r.success ? r.data : structuredClone(base);
}

type Queryable = { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> };

/** The strategy of a project, read from its settings. */
export async function projectStrategy(c: Queryable, projectId: string): Promise<ModelStrategy> {
  const r = await c.query("SELECT settings->'strategy' AS s, CASE WHEN settings ? 'economy' THEN 'prototype' ELSE quality_preset END AS p FROM projects WHERE id = $1", [projectId]);
  return strategyFrom(r.rows[0]?.s, r.rows[0]?.p);
}

export const Tuning = z
  .object({
    minimums: z.object({ default: Score, security: Score, spec: Score, tests: Score, testability: Score, a11y: Score }).strict(),
  })
  .strict();
export type Tuning = z.infer<typeof Tuning>;

export const DEFAULT_TUNING: Tuning = Object.freeze({
  minimums: { default: 70, security: 90, spec: 85, tests: 80, testability: 80, a11y: 80 },
}) as Tuning;

let current: Tuning = structuredClone(DEFAULT_TUNING);

/** The tuning in force. */
export function tuning(): Tuning {
  return current;
}

/** Saved values over the defaults, section by section; sections an older server saved are left out. */
function merge(saved: unknown): Tuning {
  const s = (saved && typeof saved === "object" ? saved : {}) as Record<string, any>;
  const out: any = {};
  for (const k of Object.keys(DEFAULT_TUNING) as (keyof Tuning)[]) out[k] = { ...DEFAULT_TUNING[k], ...(s[k] ?? {}) };
  const r = Tuning.safeParse(out);
  return r.success ? r.data : structuredClone(DEFAULT_TUNING);
}

export async function loadTuning(db: Db) {
  const row = await db.one<{ value: unknown }>("SELECT value FROM server_settings WHERE key = 'tuning'");
  current = merge(row?.value);
  return current;
}

export async function saveTuning(db: Db, value: Tuning) {
  const t = Tuning.parse(value);
  await db.pool.query(
    `INSERT INTO server_settings(key, value) VALUES ('tuning', $1::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(t)],
  );
  current = t;
  return t;
}

export async function resetTuning(db: Db) {
  await db.pool.query("DELETE FROM server_settings WHERE key = 'tuning'");
  current = structuredClone(DEFAULT_TUNING);
  return current;
}

/** The minimum score of a review dimension. */
export function dimensionMin(dimension: string) {
  const m = current.minimums as Record<string, number>;
  return dimension !== "default" && dimension in m ? m[dimension]! : m.default!;
}

const DOC_STEPS = new Set(["interview", "write_mockup", "write_artifact", "write_plan", "write_prd"]);
const REVIEW_STEPS = new Set(["review_artifact", "qa_gate", "diagnose_gate", "release_review"]);

/** Whether a step redoes work that fell short: a retry, a document revised after a review, a gate's fix task. */
export function isCorrection(step: Pick<StepEnvelope, "type" | "attempt" | "input">) {
  if (step.attempt > 1) return true;
  const input = step.input as Record<string, any>;
  if ((step.type === "write_artifact" || step.type === "write_plan") && Array.isArray(input.findings) && input.findings.length > 0) return true;
  return step.type === "implement_task" && input.task?.kind === "fix" && !wordsOnly(step as StepLike);
}

/** A gate's fix of documentation and texts only: the usual model does it. A retry of one climbs like any other. */
function wordsOnly(step: StepLike) {
  if (step.attempt > 1) return false;
  const found = (step.input as { task?: { findings?: { dimension: string }[] } } | null | undefined)?.task?.findings;
  return step.type === "implement_task" && !!found?.length && found.every((f) => TEXT_DIMENSIONS.includes(f.dimension));
}

type StepLike = Pick<StepEnvelope, "type" | "attempt" | "input">;

/** The steps of the automatic course correction of code (course.ts), from 1: the model and how hard it thinks. */
export const LADDER: readonly { model: "medium" | "strong"; effort: "low" | "medium" | "high" }[] = Object.freeze([
  { model: "medium", effort: "low" },
  { model: "medium", effort: "medium" },
  { model: "medium", effort: "high" },
  { model: "strong", effort: "medium" },
  { model: "strong", effort: "high" },
]);

/** The model and effort of a code step that carries its place on the ladder (input.course), or null. */
function ladderStep(step: StepLike) {
  if (step.type !== "implement_task" || wordsOnly(step)) return null;
  const input = step.input as Record<string, any> | null | undefined;
  const at = LADDER[(input?.course?.level ?? 0) - 1];
  const base = LADDER[(input?.course?.base ?? 0) - 1];
  if (!at || !base) return null;
  // A level a person raised for this milestone before the adjustment still counts.
  return { base: base.model, model: higherModel(input?.raised?.model, at.model), effort: higherEffort(input?.raised?.effort, at.effort) };
}

/**
 * Why a step runs with the model it does, for the pages (task card, execution): the kind of work, the level
 * chosen for it and, for a correction with a stronger model, the level it came from.
 * Read from the project's strategy in force.
 */
export function modelChoice(step: StepLike, strategy: ModelStrategy = BALANCED_STRATEGY) {
  const correction = isCorrection(step);
  const work = DOC_STEPS.has(step.type) ? "docs" : REVIEW_STEPS.has(step.type) ? "review" : "build";
  const ladder = ladderStep(step);
  if (ladder) return { work, level: ladder.model as string, from: ladder.model === ladder.base ? null : (ladder.base as string), correction };
  const base = strategy.models[work];
  // With the adjustment off, code goes up only when a person chose it for the milestone (lifecycle/raise.ts); the rest, by itself.
  const up = work === "build" ? higherModel(wordsOnly(step) ? undefined : (step.input as Record<string, any>).raised?.model, base) : strategy.escalation.model;
  const escalated = correction && !!up && up !== base;
  return { work, level: (escalated ? up : base) as string, from: escalated ? (base as string) : null, correction };
}

/** The model a step's Claude runs with; undefined leaves the choice to Claude Code. */
export function modelForStep(step: StepLike, strategy?: ModelStrategy): string | undefined {
  return modelChoice(step, strategy).level || undefined;
}

/** What a person raised, unless the project's strategy has since gone above it. */
export function higherModel(raised: string | null | undefined, base: ModelStrategy["models"]["build"]) {
  const r = Model.safeParse(raised);
  const rank = ["fast", "medium", "strong"];
  return r.success && rank.indexOf(r.data) > rank.indexOf(base) ? r.data : base;
}
export function higherEffort(raised: string | null | undefined, base: ModelStrategy["effort"]) {
  const r = Effort.safeParse(raised);
  return r.success && EFFORTS.indexOf(r.data) > EFFORTS.indexOf(base) ? r.data : base;
}

/** The model level one step above, or null at the top. */
export function nextModel(level: string): "medium" | "strong" | null {
  return level === "fast" ? "medium" : level === "medium" ? "strong" : null;
}

/** The effort a step's Claude runs with: its project's strategy, or what a person chose for the milestone's corrections. */
export function effortForStep(strategy: ModelStrategy = BALANCED_STRATEGY, step?: StepLike): (typeof EFFORTS)[number] {
  const ladder = step && ladderStep(step);
  if (ladder) return ladder.effort;
  return higherEffort((step?.input as Record<string, any> | undefined)?.raised?.effort, strategy.effort);
}
