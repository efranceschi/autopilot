import { describe, expect, it } from "vitest";
import type { ReviewFinding } from "@auto-pilot/protocol";
import { showFix, stageByKey } from "../src/lifecycle/flow.js";
import { applyChoices, fixable, lineChanges, questions, settleFindings, toDecide, toRevise } from "../src/lifecycle/review.js";

const f = (p: Partial<ReviewFinding>): ReviewFinding => ({ id: "F-1", dimension: "spec", severity: "high", artifact: "ux", section: "", title: "t", detail: "", suggestion: "", options: [], also: [], repeats: "", unchanged: false, area: "", feature: "", headline: "", context: "", question: "", ...p });
const design = stageByKey("design_review") as Parameters<typeof fixable>[0];
const base = { kinds: fixable(design), fallback: "architecture" as const, previous: [], dismissed: [], verifies: false };

describe("findings of a document review", () => {
  it("point at documents that can change, sources first, never at the brief", () => {
    expect(fixable(design)).toEqual(["prd", "architecture", "ux", "ui"]);
    expect(fixable(stageByKey("prd_review") as typeof design)).toEqual(["prd"]);
    const out = settleFindings([f({ artifact: "ux", also: ["prd", "brief", "ux"] }), f({ id: "F-2", artifact: "brief" })], base);
    expect(out.map((x) => [x.artifact, x.also])).toEqual([["ux", ["prd"]], ["architecture", []]]);
    expect(toRevise(design, out, ["prd", "architecture", "ux", "ui"])).toEqual(["prd", "architecture", "ux"]);
  });

  it("never share an id", () => {
    expect(settleFindings([f({}), f({})], base).map((x) => x.id)).toEqual(["F-1", "F-2"]);
  });

  it("count late only when critical", () => {
    const late = [f({ unchanged: true }), f({ id: "F-2", unchanged: true, severity: "critical" })];
    expect(settleFindings(late, { ...base, verifies: true }).map((x) => !!x.advisory)).toEqual([true, false]);
    expect(settleFindings(late, base).map((x) => !!x.advisory)).toEqual([false, false]);
  });

  it("carry the person's choice until they take it back", () => {
    const [open] = settleFindings([f({ options: [{ label: "A", description: "" }, { label: "B", description: "" }] })], base);
    const chosen = applyChoices([open!], [], [{ id: "F-1", note: "B" }]).open;
    expect(chosen[0]).toMatchObject({ note: "B", options: [{ label: "A" }, { label: "B" }] });
    expect(applyChoices(chosen, [], []).open[0]!.note).toBe("B");
    expect(applyChoices(chosen, [], [{ id: "F-1", note: "" }]).open[0]).not.toHaveProperty("note");
  });

  it("ask the person only about a real choice they did not make yet", () => {
    const options = [{ label: "A", description: "" }, { label: "B", description: "" }];
    const open = settleFindings([f({ id: "F-1", title: "esquecido" }), f({ id: "F-2", severity: "medium", question: "Qual?", options }), f({ id: "F-3", question: "Só um jeito?" }), f({ id: "F-4", severity: "low", question: "Cor?", options })], base);
    expect(questions(open).map((x) => x.id)).toEqual(["F-2"]);
    expect(toDecide(open).map((x) => x.id)).toEqual(["F-2"]);
    // Once answered, it is the author's to fix; out of rounds, what is critical or high comes back.
    const answered = applyChoices(open, [], [{ id: "F-2", note: "B" }]).open;
    expect(questions(answered)).toEqual([]);
    expect(toDecide(answered).map((x) => x.id)).toEqual(["F-1", "F-3"]);
  });

  it("show the document being fixed as the stage in progress", () => {
    const at = "2026-12-24T01:00:00Z", rows = (review: string) => [["prd", "conception", "done"], ["design_review", "conception", review], ["plan_review", "planning", "running"]].map(([key, phase, status]) => ({ key: key!, phase: phase!, status: status! }));
    expect(showFix(rows("running"), { stage: "design_review", doc: "prd", since: at }).slice(0, 2)).toEqual([
      { key: "prd", phase: "conception", status: "running", fixingSince: at }, { key: "design_review", phase: "conception", status: "pending" }]);
    // The plan's review fixing a document of the phase before stays on its own line.
    expect(showFix(rows("done"), { stage: "plan_review", doc: "prd", since: at })[2]).toMatchObject({ status: "running", fixing: "prd" });
    expect(showFix(rows("done"), null)).toEqual(rows("done"));
  });

  it("list what changed under its heading", () => {
    expect(lineChanges("# A\n\n## B\nold\nsame", "# A\n\n## B\nnew\nsame")).toBe("@@ ## B\n- old\n@@ ## B\n+ new");
    expect(lineChanges("x", "x")).toBe("");
  });
});
