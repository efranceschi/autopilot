import { describe, expect, it } from "vitest";
import type { ReviewFinding } from "@auto-pilot/protocol";
import { stageByKey } from "../src/lifecycle/flow.js";
import { applyChoices, fixable, lineChanges, settleFindings, toRevise } from "../src/lifecycle/review.js";

const f = (p: Partial<ReviewFinding>): ReviewFinding => ({ id: "F-1", dimension: "spec", severity: "high", artifact: "ux", section: "", title: "t", detail: "", suggestion: "", options: [], also: [], repeats: "", unchanged: false, ...p });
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

  it("list what changed under its heading", () => {
    expect(lineChanges("# A\n\n## B\nold\nsame", "# A\n\n## B\nnew\nsame")).toBe("@@ ## B\n- old\n@@ ## B\n+ new");
    expect(lineChanges("x", "x")).toBe("");
  });
});
