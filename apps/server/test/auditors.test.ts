import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { GateInput, ReviewInput, type StepEnvelope } from "@auto-pilot/protocol";
import { AUDITORS, auditorModel, auditorPrompt, auditorsFor, GATE_DIMENSIONS as FROM_AUDITORS, runAudits, teamOfRound, UI_DIMENSIONS as UI_FROM_AUDITORS } from "../src/runner/auditors.js";
import type { StepContext } from "../src/runner/executor.js";
import { GATE_DIMENSIONS, UI_DIMENSIONS } from "../src/lifecycle/scoring.js";
import { BALANCED_STRATEGY } from "../src/tuning.js";

function ctx(events: string[], attempt = 1): StepContext {
  const step = { stepId: "s", attempt, projectId: "p", type: "qa_gate", input: {}, limits: { maxTurns: 5, timeoutSec: 60 } } as unknown as StepEnvelope;
  return {
    step,
    machine: {} as never,
    path: posix,
    cwd: "/w",
    signal: new AbortController().signal,
    emit: (kind, text) => events.push(`${kind} ${text}`),
    askQuestions: async () => ({ answers: {} }),
    askPermission: async () => false,
    claudeModel: () => "claude-sonnet-5-5",
  };
}

const input = (dimensions: string[]) => ({
  language: "pt-BR",
  autoAnswer: true,
  releaseBranch: "release/R1",
  milestone: { label: "M1", title: "Base", goal: "", exit_check: "abre" },
  round: 1,
  dimensions,
  tasks: [],
  sources: [],
  previousFindings: [],
  previousSkipped: [],
  commands: {},
});

const floor = { build_ok: true, tests_ok: true, secrets_found: false, evidence: "ok" };
/** Which auditor a prompt is for, by the ids it is told to use. */
const prefixOf = (prompt: string) => /Ids are ([A-Z0-9]+)-1/.exec(prompt)![1];

describe("QA gate auditors", () => {
  it("keeps the engine's dimension list in step with the auditors", () => {
    expect(GATE_DIMENSIONS).toEqual(FROM_AUDITORS);
    expect(UI_DIMENSIONS).toEqual(UI_FROM_AUDITORS);
    expect(new Set(AUDITORS.map((a) => a.id)).size).toBe(AUDITORS.length);
    for (const a of AUDITORS) expect(a.id).toMatch(/^[A-Za-z0-9]{1,8}$/);
  });

  it("fits every dimension, interface ones included, in the gate and review inputs", () => {
    expect(FROM_AUDITORS.length).toBeGreaterThan(12);
    expect(GateInput.shape.dimensions.safeParse(FROM_AUDITORS).success).toBe(true);
    expect(ReviewInput.shape.dimensions.safeParse(FROM_AUDITORS).success).toBe(true);
  });

  it("tells a release gate's auditors to judge the whole release together", () => {
    const spec = AUDITORS.find((a) => a.prefix === "SPC")!;
    const milestone = auditorPrompt(spec, GateInput.parse(input(["spec"])), "abc");
    expect(milestone).toContain("You audit milestone M1 (Base)");
    expect(milestone).not.toContain("release gate");
    const release = auditorPrompt(spec, GateInput.parse({ ...input(["spec"]), scope: "release", milestone: { label: "Q1", title: "Qualidade da release R1", goal: "", exit_check: "" } }), "abc");
    expect(release).toContain("You audit the whole release (Qualidade da release R1) for its release gate");
    expect(release).toContain("a milestone that broke what another delivered");
    expect(release).toContain("## Tasks of the release");
    expect(release).toContain("The changes of this release: `git diff abc..HEAD`");
  });

  it("always runs the floor, and the others only for their dimensions", () => {
    expect(auditorsFor(["spec"]).map((a) => a.prefix)).toEqual(["TST", "SPC"]);
    expect(auditorsFor(["visual"]).map((a) => a.prefix)).toEqual(["TST", "UX"]);
    expect(auditorsFor(GATE_DIMENSIONS)).toHaveLength(AUDITORS.length);
  });

  it("gives each tier its model, and a repeated step keeps the escalation one", () => {
    const sec = AUDITORS.find((a) => a.prefix === "SEC")!;
    const deps = AUDITORS.find((a) => a.prefix === "DEP")!;
    const code = AUDITORS.find((a) => a.prefix === "COD")!;
    expect(auditorModel(sec, "base", 1)).toBe(BALANCED_STRATEGY.models.auditDeep);
    expect(auditorModel(deps, "base", 1)).toBe(BALANCED_STRATEGY.models.auditLight);
    expect(auditorModel(code, "base", 1)).toBe("base");
    expect(auditorModel(sec, "escalada", 2)).toBe("escalada");
  });

  it("merges the team's answers into one gate, leaving out what did not apply", async () => {
    const events: string[] = [];
    const models: Record<string, string | undefined> = {};
    const claude = (async (c: StepContext, prompt: string, _s: unknown, o: { model?: string }) => {
      const p = prefixOf(prompt);
      models[p!] = o.model;
      c.emit("tool_use", "read: a.ts");
      if (p === "TST") return { output: { findings: [], summary: "Build e testes ok.", hard_floor: floor, exit_check: { passed: true, evidence: "abriu" }, commands: { test: "npm test" } }, usage: { costUsd: 1, turns: 3 } };
      if (p === "SEC") return { output: { findings: [{ id: "SEC-1", dimension: "security", severity: "high", title: "SQL injection", file: "db.ts:3" }], summary: "Uma injeção." }, usage: { costUsd: 2, turns: 4 } };
      if (p === "DAT") return { output: { applicable: false, findings: [], summary: "Sem banco." } };
      if (p === "VOL") throw new Error("Claude run ended with error_max_turns");
      return { output: { findings: [], summary: "" } };
    }) as never;
    const r = await runAudits(ctx(events), claude, input(["spec", "security", "data", "scale"]) as never, "/w/gate", "abc");
    const out = r.output as any;
    expect(out.hard_floor).toEqual(floor);
    expect(out.exit_check.passed).toBe(true);
    expect(out.commands).toEqual({ test: "npm test" });
    expect(out.skipped).toEqual(["data"]);
    expect(out.findings.map((f: any) => [f.id, f.dimension, f.severity, f.artifact])).toEqual([
      ["SEC-1", "security", "high", "code"],
      ["VOL-0", "scale", "high", "code"],
    ]);
    expect(out.summary).toContain("**Segurança:** Uma injeção.");
    expect(out.summary).toContain("**Volumes grandes:** não terminou");
    expect(r.usage).toMatchObject({ costUsd: 3, turns: 7 });
    expect(models).toMatchObject({ TST: "claude-sonnet-5-5", SEC: BALANCED_STRATEGY.models.auditDeep, VOL: BALANCED_STRATEGY.models.auditDeep });
    // Each auditor shows as a member of the team, with its own actions.
    expect(events).toContain("tool_use agent#audsec: Segurança");
    expect(events).toContain("tool_use #audsec read: a.ts");
    expect(events).toContain("tool_result agent#audsec ok");
    expect(events.some((e) => e.startsWith("tool_result agent#audscale falhou: Claude run ended"))).toBe(true);
  });

  const finding = (id: string, dimension: string, severity: string) => ({ id, dimension, severity, artifact: "code", section: "", title: id, detail: "", suggestion: "" });

  it("runs again only the floor and whoever found something medium or worse", () => {
    const team = auditorsFor(GATE_DIMENSIONS);
    const ids = (round: number, previousFindings: unknown[]) => teamOfRound(team, { round, previousFindings } as never).map((a) => a.prefix);
    expect(ids(1, [])).toHaveLength(AUDITORS.length);
    expect(ids(2, [finding("SEC-1", "security", "medium"), finding("COD-1", "code_quality", "low")])).toEqual(["TST", "SEC"]);
    // The floor failed with nothing found: only it runs.
    expect(ids(2, [])).toEqual(["TST"]);
    // Only lows, yet the gate failed on its score: whoever found them runs.
    expect(ids(3, [finding("COD-1", "code_quality", "low")])).toEqual(["TST", "COD"]);
  });

  it("keeps what the idle auditors had left open, tells the team the changes and counts each one's cost", async () => {
    const events: string[] = [];
    const prompts: string[] = [];
    const claude = (async (_c: StepContext, prompt: string) => {
      prompts.push(prompt);
      const p = prefixOf(prompt);
      if (p === "TST") return { output: { findings: [], hard_floor: floor, exit_check: { passed: true, evidence: "" } }, usage: { costUsd: 1, turns: 2 } };
      return { output: { findings: [] }, usage: { costUsd: 2, turns: 3 } };
    }) as never;
    const gate = GateInput.parse({
      ...input(["spec", "security", "data", "code_quality"]),
      round: 2,
      previousFindings: [finding("SEC-1", "security", "high"), finding("COD-1", "code_quality", "low")],
      previousSkipped: ["data"],
    });
    const r = await runAudits(ctx(events), claude, gate, "/w/gate", "abc", { log: "c1 T-001", files: "a.ts | 2 +-", diff: "+nova linha" });
    const out = r.output as any;
    expect(prompts.map(prefixOf).sort()).toEqual(["SEC", "TST"]);
    expect(prompts[0]).toContain("+nova linha");
    expect(out.findings.map((f: any) => f.id)).toEqual(["COD-1"]);
    expect(out.skipped).toEqual(["data"]);
    expect(out.summary).toContain("**Não rodaram de novo:** Rastreabilidade, Código, Dados");
    expect((r.usage as any).auditors).toMatchObject({ audsec: { costUsd: 2, turns: 3 }, audfloor: { costUsd: 1 } });
  });

  it("fails the step when the floor auditor fails", async () => {
    const claude = (async (_c: StepContext, prompt: string) => {
      if (prefixOf(prompt) === "TST") throw new Error("sem máquina");
      return { output: { findings: [] } };
    }) as never;
    await expect(runAudits(ctx([]), claude, input(["spec"]) as never, "/w", "abc")).rejects.toThrow("sem máquina");
  });
});
