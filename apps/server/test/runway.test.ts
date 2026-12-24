import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const js = readFileSync(join(__dirname, "..", "public", "js", "runway.js"), "utf8");
/* eslint-disable @typescript-eslint/no-explicit-any */
const ctx: Record<string, any> = {
  _t: (k: string, ...v: unknown[]) => k.replace(/\{(\d+)\}/g, (_m, i) => String(v[+i])), _tx: (s: string) => s,
  PHASES: { conception: "Concepção", planning: "Planejamento", construction: "Construção", quality: "Qualidade", stable: "Estável" },
  PHASE_VERB: {}, PROTO_LABELS: {}, smartWhen: (at: string) => at, tms: (at: string) => Date.parse(at), runFor: (ms: number) => `${ms / 60000} min`,
  constructionMoment: () => ({ text: "Publicando" }),
};
runInNewContext(`${js}\nthis.api = { runwayModel, runwayFacts, boardRelease, workingRelease };`, ctx);
const { runwayModel, runwayFacts, boardRelease, workingRelease } = ctx.api;

const at = (min: number) => new Date(Date.UTC(2026, 11, 22, 10, min)).toISOString();
/** A release whose milestones are [status, tasks done, tasks]. */
const plan = (ms: [string, number, number][], releaseStatus = "active") => ms.flatMap(([milestoneStatus, done, n], i) => Array.from({ length: Math.max(n, 1) }, (_, t) => ({
  releaseSeq: 2, release: "Release 2 — Pagamentos", releaseStatus, releaseStartedAt: at(0), releasedAt: releaseStatus === "released" ? at(59) : null,
  milestoneSeq: i + 1, milestone: `Marco ${i + 1}`, label: `M2.${i + 1}`, milestoneStatus, milestoneKind: "normal", milestoneClosedAt: milestoneStatus === "closed" ? at((i + 1) * 10) : null, gateScore: 91,
  key: n ? `T${i}-${t}` : null, status: t < done ? "done" : "todo" })));
const life = (o: Record<string, unknown> = {}, project = {}) => ({ project: { phase: "construction", engine: "running", settings: {}, ...project }, stages: [], plan: [], releases: [], currentReleaseSeq: 2, ...o });

describe("the project's runway", () => {
  it("puts the plane in the current milestone, by its tasks", () => {
    const m = runwayModel(life({ plan: plan([["closed", 4, 4], ["active", 2, 4], ["planned", 0, 4]]) }));
    expect(m.marks.map((k: any) => k.st)).toEqual(["done", "cur", "todo"]);
    expect(m.p).toBeCloseTo(0.5);
    expect([m.code, m.name, m.since]).toEqual(["M2.2", "Marco 2", at(10)]);
    expect(m.sub).toBe("Release 2 · Pagamentos · 6 de 12 tarefas");
    expect(runwayFacts(m.marks[0])).toEqual(["M2.1 Marco 1", "nota 91", `Pronto ${at(10)}`, "levou 10 min"]);
    expect(runwayFacts(m.marks[1])).toEqual(["M2.2 Marco 2", "2 de 4 tarefas prontas"]);
  });

  it("does not pass a milestone before it closes, and keeps every stretch visible", () => {
    const m = runwayModel(life({ plan: plan([["qa", 40, 40], ["planned", 0, 1], ["planned", 0, 0]]) }));
    expect(m.p).toBeLessThan(m.marks[1].x);
    for (const k of m.marks) expect(k.w).toBeGreaterThan(0.15);
    expect(m.marks.reduce((a: number, k: any) => a + k.w, 0)).toBeCloseTo(1);
  });

  it("holds at the end until the release goes out, then takes off", () => {
    expect(runwayModel(life({ plan: plan([["closed", 1, 1]]) }))).toMatchObject({ p: 1, air: false, code: "Publicando" });
    expect(runwayModel(life({ plan: plan([["closed", 1, 1]], "released") }, { phase: "stable" }))).toMatchObject({ p: 1, air: true, code: "Decolou" });
  });

  it("shows the stages of the phase before there are milestones", () => {
    const stages = [["a", "conception", "done"], ["b", "conception", "running"], ["c", "conception", "skipped"], ["d", "planning", "pending"]].map(([key, phase, status]) => ({ key, phase, status, label: key, updatedAt: at(5) }));
    const m = runwayModel(life({ stages }, { phase: "conception" }));
    expect(m.marks.map((k: any) => [k.key, k.st])).toEqual([["a", "done"], ["b", "cur"]]);
    expect(m).toMatchObject({ p: 0.75, end: "Planejamento", code: "b" });
  });

  it("keeps the plane at the start while planning, with the plan's milestones ahead", () => {
    const stages = [["plan", "done"], ["plan_review", "running"], ["plan_checkpoint", "pending"]].map(([key, status]) => ({ key, phase: "planning", status, label: key, updatedAt: at(5) }));
    const planning = { phase: "planning" };
    expect(runwayModel(life({ stages }, planning))).toMatchObject({ parked: true, code: "plan_review", end: "Construção" });
    const m = runwayModel(life({ stages, plan: plan([["planned", 0, 2], ["planned", 0, 3]], "planned") }, planning));
    expect(m).toMatchObject({ parked: true, p: 0, code: "plan_review", since: at(5), end: "Decolagem", sub: "Planejamento" });
    expect(m.marks.map((k: any) => [k.code, k.st])).toEqual([["M2.1", "todo"], ["M2.2", "todo"]]);
    // A new plan after a release: the one already out is not what is ahead.
    expect(runwayModel(life({ stages, plan: plan([["closed", 1, 1]], "released") }, planning)).marks[0].key).toBe("plan");
  });

  it("leaves the last release off the overview while the next one is conceived or planned", () => {
    const out = plan([["closed", 1, 1]], "released"), hotfix = plan([["active", 0, 1]], "building");
    for (const phase of ["conception", "planning"]) {
      expect(workingRelease(life({ plan: out }, { phase }))).toBeNull();
      expect(workingRelease(life({ plan: hotfix }, { phase }))).toMatchObject({ seq: 2 });
    }
    expect(workingRelease(life({ plan: out }, { phase: "stable" }))).toMatchObject({ seq: 2 });
  });

  it("has nothing to mark before the start or without a plan", () => {
    expect(runwayModel(life({}, { phase: "conception", engine: "idle" })).marks).toEqual([]);
    expect(runwayModel(life())).toMatchObject({ marks: [], p: 0 });
    expect(boardRelease(life())).toBeNull();
  });
});
