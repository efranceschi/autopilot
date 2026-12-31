import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { GateInput, ReviewInput, type StepEnvelope } from "@auto-pilot/protocol";
import { AUDITORS, auditorModel, auditorPrompt, gateContext, auditorsFor, GATE_DIMENSIONS as FROM_AUDITORS, runAudits, teamOfRound, UI_DIMENSIONS as UI_FROM_AUDITORS } from "../src/runner/auditors.js";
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
/** Everything one auditor is told. */
const told = (a: (typeof AUDITORS)[number], i: ReturnType<typeof GateInput.parse>) => `${gateContext(i, "abc")}\n\n${auditorPrompt(a, i)}`;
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
    const milestone = told(spec, GateInput.parse(input(["spec"])));
    expect(milestone).toContain("You audit milestone M1 (Base)");
    expect(milestone).not.toContain("release gate");
    const release = told(spec, GateInput.parse({ ...input(["spec"]), scope: "release", milestone: { label: "Q1", title: "Qualidade da release R1", goal: "", exit_check: "" } }));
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
    expect(models).toMatchObject({ TST: "claude-sonnet-5-5", SEC: BALANCED_STRATEGY.models.auditDeep, VOL: "claude-sonnet-5-5" });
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
    const contexts: string[] = [];
    const claude = (async (_c: StepContext, prompt: string, _s: unknown, o: { context: string }) => {
      prompts.push(prompt);
      contexts.push(o.context);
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
    // What they have in common goes once, the same text for all, for the cache.
    expect(contexts[0]).toContain("+nova linha");
    expect(new Set(contexts).size).toBe(1);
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

  const floorSays = (over: object) => ({ findings: [], hard_floor: floor, exit_check: { passed: true, evidence: "" }, ...over });

  it("ends the round at the floor when it fails, and the others go in the next one", async () => {
    const ran: string[] = [];
    const prompts: Record<string, string> = {};
    let floorAnswer = floorSays({ exit_check: { passed: false, evidence: "não abre" } });
    const claude = (async (_c: StepContext, prompt: string) => {
      const p = prefixOf(prompt)!;
      ran.push(p);
      prompts[p] = prompt;
      return { output: p === "TST" ? floorAnswer : { findings: [] } };
    }) as never;
    const dims = ["spec", "security", "docs"];
    const events: string[] = [];
    const first = (await runAudits(ctx(events), claude, GateInput.parse({ ...input(dims), round: 2, previousFindings: [finding("SEC-1", "security", "high")], previousDeferred: ["docs"] }), "/w", "abc")).output as any;
    expect(ran).toEqual(["TST"]);
    // What security had found waits for it: it is not a finding to fix again.
    expect(first).toMatchObject({ findings: [], deferred: ["security", "docs"], carried: [{ id: "SEC-1" }] });
    expect(first.summary).toContain("**Ficam para a próxima rodada:** Segurança, Documentação");
    expect(events.some((e) => e.includes("2 auditores ficam para depois"))).toBe(true);

    ran.length = 0;
    floorAnswer = floorSays({});
    const next = GateInput.parse({ ...input(dims), round: 3, previousFindings: first.carried, previousDeferred: first.deferred });
    const second = (await runAudits(ctx([]), claude, next, "/w", "abc")).output as any;
    expect(ran[0]).toBe("TST");
    expect(ran.slice(1).sort()).toEqual(["DOC", "SEC"]);
    expect(second.deferred).toEqual([]);
    // Documentation looks for the first time; security checks what it had found.
    expect(prompts.DOC).not.toContain("From round 2");
    expect(prompts.SEC).toContain("From round 2");
    expect(prompts.SEC).toContain("[SEC-1]");
  });

  it("asks a pending product decision once, or takes the recommended option, and writes it in the finding", async () => {
    const decision = { question: "O prazo é em dias úteis?", options: [{ label: "Dias úteis", description: "Ana ganha o fim de semana." }, { label: "Dias corridos" }] };
    const claude = (async (_c: StepContext, prompt: string) =>
      prefixOf(prompt) === "TST" ? { output: floorSays({}) } : { output: { findings: [{ id: "SPC-1", dimension: "spec", severity: "medium", title: "a", detail: "Aberto.", decision }, { id: "SPC-2", dimension: "spec", severity: "medium", title: "b", decision }] } }) as never;
    const asked: string[][] = [];
    const c = { ...ctx([]), askQuestions: async (q: { question: string; options: { description: string }[] }[]) => (asked.push(q.map((x) => x.question)), expect(q[0]!.options[0]!.description).toBe("Ana ganha o fim de semana."), { answers: { [decision.question]: "Dias corridos" } }) } as StepContext;
    const out = (await runAudits(c, claude, GateInput.parse({ ...input(["spec"]), askDecisions: true }), "/w", "abc")).output as any;
    expect(asked).toEqual([[decision.question]]);
    expect(out.decisions).toEqual([{ question: decision.question, answer: "Dias corridos" }]);
    expect(out.findings.map((f: any) => f.detail)).toEqual(["Aberto.\n\nDecidido: O prazo é em dias úteis? Dias corridos", "Decidido: O prazo é em dias úteis? Dias corridos"]);
    expect(out.findings[0].decision).toBeUndefined();

    const events: string[] = [];
    const alone = (await runAudits(ctx(events), claude, GateInput.parse(input(["spec"])), "/w", "abc")).output as any;
    expect(alone.decisions).toEqual([{ question: decision.question, answer: "Dias úteis" }]);
    expect(events.some((e) => e.startsWith("log decidido pela política"))).toBe(true);
    // The next gate knows it and does not ask again.
    expect(told(AUDITORS[1]!, GateInput.parse({ ...input(["spec"]), decisions: alone.decisions }))).toContain("Decided: Dias úteis");
  });

  it("starts the floor auditor from the suite Auto Pilot ran", async () => {
    const seen: { prompt: string; scopes?: readonly string[] }[] = [];
    const claude = (async (_c: StepContext, prompt: string, _s: unknown, o: any) => (seen.push({ prompt, scopes: o.testScopes }), { output: floorSays({}) })) as never;
    const run = (ok: boolean) => ({ command: "npm test", ok, code: ok ? 0 : 1, output: "fim", tests: { passed: 3, failed: ok ? 0 : 1, skipped: 0, failures: ok ? [] : [{ name: "soma > negativos", message: "3 != 4" }] } });
    await runAudits(ctx([]), claude, GateInput.parse(input(["tests"])), "/w", "abc", undefined, { suite: run(true) });
    expect(seen[0]!.prompt).toContain("`npm test`: passed (3 passed)");
    expect(seen[0]!.prompt).toContain("Do not run the whole suite again");
    expect(seen[0]!.scopes).toEqual(["paths"]);
    // A suite with failed tests is the floor's answer by itself: no auditor is asked to say it again.
    const failed = (await runAudits(ctx([]), claude, GateInput.parse(input(["tests", "spec"])), "/w", "abc", undefined, { suite: run(false) })).output as any;
    expect(seen).toHaveLength(1);
    expect(failed.hard_floor).toMatchObject({ build_ok: true, tests_ok: false });
    expect(failed.hard_floor.evidence).toContain("- soma > negativos: 3 != 4");
    expect(failed.suite_failed).toBe(true);
    expect(failed.deferred).toEqual(["tests", "spec"]);
    // A failure that names no failed test (the machine, a service) is left to the auditor to look into.
    await runAudits(ctx([]), claude, GateInput.parse(input(["tests"])), "/w", "abc", undefined, { suite: { ...run(false), tests: null } });
    expect(seen).toHaveLength(2);
    expect(seen[1]!.scopes).toEqual(["all", "paths"]);
  });
});
