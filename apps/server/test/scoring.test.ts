import { describe, expect, it } from "vitest";
import type { Finding } from "@auto-pilot/protocol";
import { scoreDimension, scoreReview } from "../src/lifecycle/scoring.js";

const f = (severity: Finding["severity"], dimension = "clarity"): Finding => ({
  id: "F-1",
  dimension,
  severity,
  artifact: "prd",
  section: "",
  title: "t",
  detail: "",
  suggestion: "",
});

describe("review scoring (dev-kit rules)", () => {
  it("applies the penalties and caps", () => {
    expect(scoreDimension([])).toBe(100);
    expect(scoreDimension([f("medium"), f("medium")])).toBe(84);
    expect(scoreDimension([f("high")])).toBe(69); // 80, capped at 69
    expect(scoreDimension([f("critical")])).toBe(40); // 60, capped at 40
    expect(scoreDimension([f("critical"), f("critical"), f("critical")])).toBe(0);
    // lows cost at most 10 in total
    expect(scoreDimension(Array.from({ length: 9 }, () => f("low")))).toBe(90);
  });

  it("passes only with no blocking finding, every minimum and the cut-off", () => {
    const dims = ["spec", "clarity", "testability"];
    expect(scoreReview(dims, [], 80)).toMatchObject({ overall: 100, passed: true, reasons: [] });

    const high = scoreReview(dims, [f("high", "clarity")], 80);
    expect(high.passed).toBe(false);
    expect(high.overall).toBe(90); // (100 + 69 + 100) / 3
    expect(high.reasons[0]).toMatch(/crítico/);

    // spec has a minimum of 85: two mediums (84) fail it even with a good overall score
    const spec = scoreReview(dims, [f("medium", "spec"), f("medium", "spec")], 80);
    expect(spec).toMatchObject({ overall: 95, passed: false });
    expect(spec.reasons).toEqual(["spec 84 abaixo do mínimo 85"]);

    // overall under the cut-off
    const many = scoreReview(["clarity"], [f("medium"), f("medium"), f("medium")], 80);
    expect(many).toMatchObject({ overall: 76, passed: false });
  });

  it("counts a finding on a dimension that was not asked for", () => {
    const r = scoreReview(["spec"], [f("medium", "security")], 80);
    expect(Object.keys(r.scores).sort()).toEqual(["security", "spec"]);
    expect(r.scores.security).toBe(92);
  });
});
