/** Why a step runs with its model, as the task card and the execution show it. */
import { describe, expect, it } from "vitest";
import { BALANCED_STRATEGY, modelChoice, type ModelStrategy } from "../src/tuning.js";

const step = (type: string, attempt = 1, input: Record<string, unknown> = {}) => ({ type, attempt, input }) as never;

describe("model choice", () => {
  it("names the kind of work and its level", () => {
    expect(modelChoice(step("write_prd"))).toEqual({ work: "docs", level: "medium", from: null, correction: false });
    expect(modelChoice(step("qa_gate"))).toMatchObject({ work: "review" });
    expect(modelChoice(step("implement_task"))).toMatchObject({ work: "build", correction: false });
  });

  it("shows the escalation of a correction, and none when the level stays", () => {
    const t: ModelStrategy = structuredClone(BALANCED_STRATEGY);
    t.models.build = "medium";
    t.escalation.model = "strong";
    expect(modelChoice(step("write_prd", 2), t)).toEqual({ work: "docs", level: "strong", from: "medium", correction: true });
    // Code keeps its level until a person raises it on the decision card.
    expect(modelChoice(step("implement_task", 2), t)).toEqual({ work: "build", level: "medium", from: null, correction: true });
    expect(modelChoice(step("implement_task", 1, { task: { kind: "fix" }, raised: { model: "strong", effort: null } }), t)).toMatchObject({ level: "strong", from: "medium" });
    expect(modelChoice(step("implement_task"), t)).toMatchObject({ level: "medium", from: null });
    t.escalation.model = "";
    expect(modelChoice(step("write_prd", 2), t)).toEqual({ work: "docs", level: "medium", from: null, correction: true });
  });

  it("uses each project's own strategy", () => {
    const max: ModelStrategy = { ...structuredClone(BALANCED_STRATEGY), models: { ...BALANCED_STRATEGY.models, build: "strong" } };
    expect(modelChoice(step("implement_task"), max).level).toBe("strong");
    expect(modelChoice(step("implement_task"), BALANCED_STRATEGY).level).toBe("medium");
  });
});
