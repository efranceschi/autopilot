/**
 * Global tuning that a server administrator may change on the Administração
 * page: which model level each kind of work uses, when work escalates (a
 * stronger model for corrections, how many rounds before a person decides)
 * and the review cut-offs. Kept in one row of server_settings and in memory,
 * so the engine and the runner read it without a query. The defaults are the
 * original numbers (dev-kit 3.x); "reset" deletes the row.
 */
import { z } from "zod";
import type { StepEnvelope } from "@auto-pilot/protocol";
import type { Db } from "./db/db.js";
import { tierOf } from "./model-provider.js";

/**
 * Levels offered on the page; "" is the model Claude Code picks by itself.
 * Each person's model provider names its model for each level
 * (model-provider.ts), so the same choice works on a subscription and on a
 * gateway whose names differ.
 */
export const MODELS = ["", "strong", "medium", "fast"] as const;
const Model = z.enum(MODELS);
const Score = z.number().int().min(0).max(100);
const Rounds = z.number().int().min(1).max(10);
const Cut = z.object({ gate: Score, review: Score }).strict();
/** How hard Claude thinks before it answers; "" is the model's own default. Lower answers sooner and spends less of the plan. */
export const EFFORTS = ["", "low", "medium", "high", "xhigh", "max"] as const;
const Effort = z.enum(EFFORTS);
/**
 * What one quality level runs with, over the strategy: a model for all its work, its effort and the model of its
 * corrections. "" keeps the strategy's choice (or the model's default effort).
 */
const Level = z.object({ model: Model, effort: Effort, escalation: Model }).strict();
export const PRESETS = ["prototype", "standard", "premium"] as const;
export type Preset = (typeof PRESETS)[number];

export const DIMENSIONS = ["security", "spec", "tests", "testability", "a11y"] as const;

export const Tuning = z
  .object({
    models: z.object({ docs: Model, build: Model, review: Model, summary: Model, auditDeep: Model, auditLight: Model }).strict(),
    escalation: z.object({ model: Model, reviewRounds: Rounds, conflictRounds: Rounds }).strict(),
    levels: z.object({ prototype: Level, standard: Level, premium: Level }).strict(),
    cutoffs: z.object({ prototype: Cut, standard: Cut, premium: Cut }).strict(),
    minimums: z.object({ default: Score, security: Score, spec: Score, tests: Score, testability: Score, a11y: Score }).strict(),
  })
  .strict();
export type Tuning = z.infer<typeof Tuning>;

export const DEFAULT_TUNING: Tuning = Object.freeze({
  models: { docs: "", build: "", review: "", summary: "fast", auditDeep: "strong", auditLight: "fast" },
  escalation: { model: "", reviewRounds: 3, conflictRounds: 3 },
  // A prototype is about speed: a mid model thinking little, a strong one when a try fails.
  levels: {
    prototype: { model: "medium", effort: "low", escalation: "strong" },
    standard: { model: "", effort: "", escalation: "" },
    premium: { model: "", effort: "", escalation: "" },
  },
  cutoffs: { prototype: { gate: 70, review: 70 }, standard: { gate: 85, review: 80 }, premium: { gate: 92, review: 88 } },
  minimums: { default: 70, security: 90, spec: 85, tests: 80, testability: 80, a11y: 80 },
}) as Tuning;

let current: Tuning = structuredClone(DEFAULT_TUNING);

/** The tuning in force. */
export function tuning(): Tuning {
  return current;
}

/** Saved values over the defaults, section by section, so a field added later starts at its default. */
function merge(saved: unknown): Tuning {
  const s = (saved && typeof saved === "object" ? saved : {}) as Record<string, any>;
  const out: any = {};
  for (const k of Object.keys(DEFAULT_TUNING) as (keyof Tuning)[]) out[k] = { ...DEFAULT_TUNING[k], ...(s[k] ?? {}) };
  for (const l of PRESETS) out.levels[l] = { ...DEFAULT_TUNING.levels[l], ...(s.levels?.[l] ?? {}) };
  // Saved before the levels: an Anthropic model name becomes its level.
  for (const group of [out.models, out.escalation])
    for (const [k, v] of Object.entries(group)) if (typeof v === "string" && !(MODELS as readonly string[]).includes(v)) group[k] = tierOf(v) ?? "";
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

const DOC_STEPS = new Set(["interview", "write_artifact", "write_plan", "write_prd"]);
const REVIEW_STEPS = new Set(["review_artifact", "qa_gate", "release_review"]);

/** Whether a step redoes work that fell short: a retry, a document revised after a review, a gate's fix task. */
export function isCorrection(step: Pick<StepEnvelope, "type" | "attempt" | "input">) {
  if (step.attempt > 1) return true;
  const input = step.input as Record<string, any>;
  if ((step.type === "write_artifact" || step.type === "write_plan") && Array.isArray(input.findings) && input.findings.length > 0) return true;
  return step.type === "implement_task" && input.task?.kind === "fix";
}

type StepLike = Pick<StepEnvelope, "type" | "attempt" | "input">;

/** The quality level a step was created for (absent for steps outside a project's flow). */
function levelOf(step: StepLike) {
  const p = (step.input as Record<string, unknown>)?.preset;
  return typeof p === "string" && (PRESETS as readonly string[]).includes(p) ? current.levels[p as Preset] : null;
}

/**
 * Why a step runs with the model it does, for the pages (task card, execution): the kind of work, the level
 * chosen for it ("" = the provider's default) and, for a correction with a stronger model, the level it came from.
 * The project's quality level wins over the strategy. Read from the tuning in force, as the step was given it when it started.
 */
export function modelChoice(step: StepLike) {
  const t = current;
  const lvl = levelOf(step);
  const correction = isCorrection(step);
  const work = DOC_STEPS.has(step.type) ? "docs" : REVIEW_STEPS.has(step.type) ? "review" : "build";
  const base = lvl?.model || t.models[work];
  const up = lvl?.escalation || t.escalation.model;
  const escalated = correction && !!up && up !== base;
  return { work, level: (escalated ? up : base) as string, from: escalated ? (base as string) : null, correction };
}

/** The model a step's Claude runs with; undefined leaves the choice to Claude Code. */
export function modelForStep(step: StepLike): string | undefined {
  return modelChoice(step).level || undefined;
}

/** The effort a step's Claude runs with, from its project's quality level; undefined is the model's default. */
export function effortForStep(step: StepLike): Exclude<(typeof EFFORTS)[number], ""> | undefined {
  return levelOf(step)?.effort || undefined;
}
