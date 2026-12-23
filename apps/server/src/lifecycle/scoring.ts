/**
 * Review scoring, the same rules as dev-kit 3.x (conventions §7):
 * each dimension starts at 100 and loses 40 per critical, 20 per high,
 * 8 per medium and 2 per low finding (lows cost at most 10 in total);
 * a critical caps the dimension at 40 and a high at 69. The overall score is
 * the average of the dimensions that ran. A review passes with no open
 * critical or high finding, every dimension at its minimum and the overall
 * score at the cut-off.
 */
import type { Finding, Severity } from "@auto-pilot/protocol";
import { DEFAULT_TUNING, dimensionMin } from "../tuning.js";

export const PENALTY: Record<Severity, number> = { critical: 40, high: 20, medium: 8, low: 2 };
export const LOW_CAP = 10;
/** The original minimums; the ones in force come from the administration's tuning (dimensionMin). */
export const DEFAULT_MIN = DEFAULT_TUNING.minimums.default;

export type Preset = "prototype" | "standard" | "premium";
export { dimensionMin };

/** What a milestone's QA gate judges, one auditor per group (runner/auditors.ts), in the order the page shows them. */
export const GATE_DIMENSIONS = ["tests", "spec", "code_quality", "security", "performance", "scale", "data", "dependencies", "operations", "docs", "a11y", "copy", "usability", "visual"];
/** Gate dimensions only for a product with a user interface. */
export const UI_DIMENSIONS = ["a11y", "copy", "usability", "visual"];

export function scoreDimension(findings: readonly Finding[]) {
  let score = 100;
  let lows = 0;
  for (const f of findings) {
    if (f.severity === "low") lows += PENALTY.low;
    else score -= PENALTY[f.severity];
  }
  score -= Math.min(lows, LOW_CAP);
  if (findings.some((f) => f.severity === "critical")) score = Math.min(score, 40);
  else if (findings.some((f) => f.severity === "high")) score = Math.min(score, 69);
  return Math.max(0, score);
}

export interface ScoreResult {
  scores: Record<string, number>;
  overall: number;
  cutoff: number;
  passed: boolean;
  /** Why it failed, in the order the rules are checked; empty when it passed. */
  reasons: string[];
}

export function scoreReview(dimensions: readonly string[], findings: readonly Finding[], cutoff: number): ScoreResult {
  // A finding on a dimension the review did not ask for still counts: it joins the dimensions that ran.
  const dims = [...new Set([...dimensions, ...findings.map((f) => f.dimension)])];
  const scores: Record<string, number> = {};
  for (const d of dims) scores[d] = scoreDimension(findings.filter((f) => f.dimension === d));
  const overall = dims.length ? Math.round(dims.reduce((a, d) => a + scores[d]!, 0) / dims.length) : 100;
  const reasons: string[] = [];
  const blocking = findings.filter((f) => f.severity === "critical" || f.severity === "high");
  if (blocking.length) reasons.push(`${blocking.length} achado(s) crítico(s) ou alto(s) em aberto`);
  for (const d of dims) {
    const min = dimensionMin(d);
    if (scores[d]! < min) reasons.push(`${d} ${scores[d]} abaixo do mínimo ${min}`);
  }
  if (overall < cutoff) reasons.push(`nota geral ${overall} abaixo do corte ${cutoff}`);
  return { scores, overall, cutoff, passed: reasons.length === 0, reasons };
}

/** Dimensions a milestone's gate leaves to the release's gate, unless the project asks for maximum quality. */
export const RELEASE_GATE_DIMENSIONS: readonly string[] = ["performance", "scale", "a11y", "usability", "visual"];
