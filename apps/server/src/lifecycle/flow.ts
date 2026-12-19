/**
 * The lifecycle as data: the ordered stages of conception and planning, as in
 * dev-kit 3.x (interview -> PRD -> PRD review -> Confirm PRD -> architecture ->
 * UX -> UI -> design review -> plan -> plan review -> Confirm plan).
 */
import type { DocKind, ReviewTarget } from "@auto-pilot/protocol";

type Phase = "conception" | "planning";

export type Stage =
  | { key: string; phase: Phase; kind: "produce"; doc: DocKind; sources: DocKind[]; uiOnly?: boolean; label: string }
  | { key: string; phase: Phase; kind: "review"; target: ReviewTarget; docs: DocKind[]; sources: DocKind[]; dimensions: string[]; label: string }
  | { key: string; phase: Phase; kind: "checkpoint"; doc: DocKind; reopen: [produce: string, review: string]; label: string };

export const STAGES: readonly Stage[] = [
  { key: "interview", phase: "conception", kind: "produce", doc: "brief", sources: [], label: "Entrevista" },
  { key: "prd", phase: "conception", kind: "produce", doc: "prd", sources: ["brief"], label: "Requisitos" },
  {
    key: "prd_review",
    phase: "conception",
    kind: "review",
    target: "prd",
    docs: ["prd"],
    sources: ["brief"],
    dimensions: ["spec", "clarity", "testability", "scope", "consistency"],
    label: "Revisão dos requisitos",
  },
  { key: "prd_checkpoint", phase: "conception", kind: "checkpoint", doc: "prd", reopen: ["prd", "prd_review"], label: "Confirmar requisitos" },
  { key: "architecture", phase: "conception", kind: "produce", doc: "architecture", sources: ["brief", "prd"], label: "Arquitetura" },
  { key: "ux", phase: "conception", kind: "produce", doc: "ux", sources: ["prd", "architecture"], uiOnly: true, label: "UX" },
  { key: "ui", phase: "conception", kind: "produce", doc: "ui", sources: ["prd", "ux"], uiOnly: true, label: "UI" },
  {
    key: "design_review",
    phase: "conception",
    kind: "review",
    target: "design",
    docs: ["architecture", "ux", "ui"],
    sources: ["prd"],
    dimensions: ["spec", "feasibility", "security", "consistency", "a11y"],
    label: "Revisão de design",
  },
  { key: "plan", phase: "planning", kind: "produce", doc: "plan", sources: ["prd", "architecture", "ux", "ui"], label: "Plano" },
  {
    key: "plan_review",
    phase: "planning",
    kind: "review",
    target: "plan",
    docs: ["plan"],
    sources: ["prd", "architecture"],
    dimensions: ["spec", "sequencing", "testability", "sizing", "risk"],
    label: "Revisão do plano",
  },
  { key: "plan_checkpoint", phase: "planning", kind: "checkpoint", doc: "plan", reopen: ["plan", "plan_review"], label: "Confirmar plano" },
];

/**
 * What a prototype leaves out: the specs and every review. It keeps the interview (one round),
 * the plan, written as a quick plan from the brief, and the plan's confirmation.
 */
export const PROTOTYPE_SKIPS = ["prd", "prd_review", "prd_checkpoint", "architecture", "ux", "ui", "design_review", "plan_review"];

export function stageByKey(key: string) {
  const s = STAGES.find((x) => x.key === key);
  if (!s) throw new Error(`unknown stage ${key}`);
  return s;
}

/** The stage that produces a document. */
export function producerOf(doc: DocKind) {
  return STAGES.find((s) => s.kind === "produce" && s.doc === doc)!;
}

/**
 * Step limits per step type: turns of one round and seconds of the whole step.
 * A run that uses all its turns while working goes on in the same conversation
 * for a few more rounds (runner/claude.ts), so the clock is the real bound.
 */
export const STEP_LIMITS: Record<string, { maxTurns: number; timeoutSec: number }> = {
  interview: { maxTurns: 120, timeoutSec: 4 * 3600 },
  write_artifact: { maxTurns: 40, timeoutSec: 3600 },
  review_artifact: { maxTurns: 30, timeoutSec: 3600 },
  write_plan: { maxTurns: 50, timeoutSec: 3600 },
  // Code tasks edit many files and run tests: each tool call is a turn.
  implement_task: { maxTurns: 80, timeoutSec: 2 * 3600 },
  // Each auditor of the gate gets these turns; they run side by side, a few at a time.
  qa_gate: { maxTurns: 60, timeoutSec: 3 * 3600 },
};
