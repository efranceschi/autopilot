/**
 * Inputs and outputs of the lifecycle step types. The server builds the
 * inputs; the agent validates them before running, and the server validates
 * the outputs before it stores anything.
 */
import { z } from "zod";

export const DOC_KINDS = ["brief", "prd", "architecture", "ux", "ui", "plan"] as const;
export const DocKind = z.enum(DOC_KINDS);
export type DocKind = z.infer<typeof DocKind>;

export const REVIEW_TARGETS = ["prd", "design", "plan"] as const;
export const ReviewTarget = z.enum(REVIEW_TARGETS);
export type ReviewTarget = z.infer<typeof ReviewTarget>;

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export const Severity = z.enum(SEVERITIES);
export type Severity = z.infer<typeof Severity>;

/** A document handed to a step as context. */
export const SourceDoc = z.object({ kind: DocKind, version: z.number().int().min(1), content: z.string().max(400_000) });
export type SourceDoc = z.infer<typeof SourceDoc>;

/** What a reviewer found. `artifact` says which document must change. */
export const Finding = z.object({
  id: z.string().min(1).max(40),
  dimension: z.string().min(1).max(40),
  severity: Severity,
  artifact: DocKind,
  section: z.string().max(200).default(""),
  title: z.string().min(1).max(300),
  detail: z.string().max(4000).default(""),
  suggestion: z.string().max(4000).default(""),
});
export type Finding = z.infer<typeof Finding>;

const Common = {
  language: z.string().max(10).default("pt-BR"),
  /** When true the executor never waits for a person: it picks the recommended option itself. */
  autoAnswer: z.boolean().default(false),
};

// ---- interview ---------------------------------------------------------------
export const InterviewInput = z.object({ ...Common, idea: z.string().min(1).max(20_000), maxRounds: z.number().int().min(1).max(10).default(4) });
export const InterviewOutput = z.object({
  title: z.string().min(1).max(200),
  brief_markdown: z.string().min(1).max(200_000),
  has_ui: z.boolean(),
});

// ---- write_artifact (prd, architecture, ux, ui) ---------------------------------
export const WritableKind = z.enum(["prd", "architecture", "ux", "ui"]);
export const WriteArtifactInput = z.object({
  ...Common,
  kind: WritableKind,
  sources: z.array(SourceDoc).max(10),
  /** The current version when this is a revision. */
  previous: SourceDoc.optional(),
  /** Findings to fix, or a person's change request. */
  findings: z.array(Finding).max(200).default([]),
  changeRequest: z.string().max(20_000).optional(),
});
export const WriteArtifactOutput = z.object({
  title: z.string().min(1).max(200),
  content_markdown: z.string().min(1).max(400_000),
  summary: z.string().max(4000).default(""),
  /** PRD only: whether the product has a user interface (decides if UX/UI run). */
  has_ui: z.boolean().optional(),
});

// ---- review_artifact -------------------------------------------------------------
export const ReviewInput = z.object({
  ...Common,
  target: ReviewTarget,
  round: z.number().int().min(1),
  dimensions: z.array(z.string().min(1).max(40)).min(1).max(12),
  artifacts: z.array(SourceDoc).min(1).max(6),
  sources: z.array(SourceDoc).max(10),
  /** Findings of the previous round, so the reviewer can check they were fixed. */
  previousFindings: z.array(Finding).max(200).default([]),
});
export const ReviewOutput = z.object({
  findings: z.array(Finding).max(200),
  summary: z.string().max(4000).default(""),
});

// ---- write_plan ------------------------------------------------------------------
export const PlanTask = z.object({
  title: z.string().min(1).max(300),
  description: z.string().max(8000).default(""),
  acceptance: z.array(z.string().max(1000)).max(30).default([]),
  class: z.enum(["current", "standard", "intangible"]).default("standard"),
  estimate: z.enum(["S", "M", "L"]).default("M"),
  /** Titles of tasks (same plan) that must finish first. */
  depends_on: z.array(z.string().max(300)).max(20).default([]),
});
export const PlanMilestone = z.object({
  title: z.string().min(1).max(200),
  goal: z.string().max(2000).default(""),
  exit_check: z.string().max(2000).default(""),
  tasks: z.array(PlanTask).min(1).max(60),
});
export const PlanRelease = z.object({
  title: z.string().min(1).max(200),
  goal: z.string().max(2000).default(""),
  milestones: z.array(PlanMilestone).min(1).max(20),
});
export const WritePlanInput = z.object({
  ...Common,
  sources: z.array(SourceDoc).max(10),
  previous: SourceDoc.optional(),
  findings: z.array(Finding).max(200).default([]),
  changeRequest: z.string().max(20_000).optional(),
});
export const WritePlanOutput = z.object({
  plan_markdown: z.string().min(1).max(400_000),
  summary: z.string().max(4000).default(""),
  releases: z.array(PlanRelease).min(1).max(12),
});

export const LIFECYCLE_IO = {
  interview: { input: InterviewInput, output: InterviewOutput },
  write_artifact: { input: WriteArtifactInput, output: WriteArtifactOutput },
  review_artifact: { input: ReviewInput, output: ReviewOutput },
  write_plan: { input: WritePlanInput, output: WritePlanOutput },
} as const;
export type LifecycleStepType = keyof typeof LIFECYCLE_IO;
