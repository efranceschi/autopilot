/** Why a step runs with its model, as the task card and the execution show it. */
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_TUNING, modelChoice } from "../src/tuning.js";
import * as tuningModule from "../src/tuning.js";

const step = (type: string, attempt = 1, input: Record<string, unknown> = {}) => ({ type, attempt, input }) as never;

describe("model choice", () => {
  afterEach(() => { Object.assign(tuningModule.tuning(), structuredClone(DEFAULT_TUNING)); });

  it("names the kind of work and its level", () => {
    expect(modelChoice(step("write_prd"))).toEqual({ work: "docs", level: "", from: null, correction: false });
    expect(modelChoice(step("qa_gate"))).toMatchObject({ work: "review" });
    expect(modelChoice(step("implement_task"))).toMatchObject({ work: "build", correction: false });
  });

  it("shows the escalation of a correction, and none when the level stays", () => {
    const t = tuningModule.tuning();
    t.models.build = "medium";
    t.escalation.model = "strong";
    expect(modelChoice(step("implement_task", 2))).toEqual({ work: "build", level: "strong", from: "medium", correction: true });
    expect(modelChoice(step("implement_task", 1, { task: { kind: "fix" } }))).toMatchObject({ level: "strong", from: "medium" });
    expect(modelChoice(step("implement_task"))).toMatchObject({ level: "medium", from: null });
    t.escalation.model = "";
    expect(modelChoice(step("implement_task", 2))).toEqual({ work: "build", level: "medium", from: null, correction: true });
  });
});
