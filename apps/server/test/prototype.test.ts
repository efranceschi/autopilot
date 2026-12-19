/**
 * The Prototype level end to end: the short path (one-round interview, a quick plan written
 * from the brief, its confirmation), lean construction (the floor auditor alone, no score,
 * the release going out by itself) and the promotion to Standard afterwards.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, projectView, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();

const calls: { type: string; input: any }[] = [];
const ok = (o: object) => ({ output: o });
const seen = (type: string, f: (input: any) => object): Executor => async (c) => {
  calls.push({ type, input: c.step.input });
  return ok(f(c.step.input));
};
const fakes: Record<string, Executor> = {
  interview: seen("interview", () => ({ title: "Gráfico de vendas", brief_markdown: "# Brief", has_ui: false })),
  write_artifact: seen("write_artifact", (i) => ({ title: "doc", content_markdown: `# ${i.kind}`, summary: "s", ...(i.kind === "prd" ? { has_ui: false } : {}) })),
  review_artifact: seen("review_artifact", () => ({ findings: [], summary: "" })),
  write_plan: seen("write_plan", (i) =>
    i.changeRequest
      ? { plan_markdown: "# Plano Padrão", releases: [{ title: "Padrão", milestones: [{ title: "Endurecer", tasks: [{ title: "Testes de verdade" }] }] }] }
      : { plan_markdown: "# Plano rápido", releases: [{ title: "Protótipo", milestones: [{ title: "Funciona", exit_check: "o gráfico aparece", tasks: [{ title: "Ler o CSV" }, { title: "Gráfico", depends_on: ["Ler o CSV"] }] }] }] },
  ),
  implement_task: seen("implement_task", (i) => ({ summary: `fez ${i.task.title}`, commit: `c-${i.task.key}`, files: [] })),
  // A high finding would fail a standard gate; a prototype's gate is only its floor.
  qa_gate: seen("qa_gate", () => ({
    hard_floor: { build_ok: true, tests_ok: true, secrets_found: false, evidence: "" },
    exit_check: { passed: true, evidence: "" },
    findings: [{ id: "TST-1", dimension: "tests", severity: "high", artifact: "code", title: "sem teste de erro", detail: "", suggestion: "" }],
    summary: "",
    commands: { test: "npm test" },
  })),
  release_review: seen("release_review", () => ({ version: "0.1.0", review_markdown: "# Revisão", summary: "" })),
  finalize_release: seen("finalize_release", (i) => ({ tag: `v${i.version}`, mainCommit: "abc123" })),
};

describe.skipIf(!pgUp || !agentBuilt())("prototype level", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  let machineId: string;
  const tunnels: AgentHandle[] = [];

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: fakes });
    owner = srv.client();
    await owner.signup("dono@example.com");
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    const cfg = await pairAgent(srv.base, code, mkdtempSync(join(tmpdir(), "ap-ws-")));
    machineId = cfg.agentId;
    tunnels.push(cfg);
    cfg.start();
    await until(() => srv.relay.isOnline(machineId));
  });
  afterAll(async () => {
    for (const t of tunnels) t.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("goes the short way, ships by itself and can be promoted to Standard", async () => {
    const id = (await owner.post(`/api/projects`, { key: "vendas", name: "Vendas" })).body.id as string;
    const base = `/api/projects/${id}`;
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [id] });
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um gráfico de vendas por região", preset: "prototype" })).status).toBe(201);
    const life = () => projectView(owner, base);

    // The short path: interview and quick plan, then the plan's confirmation; the specs and reviews are skipped.
    let l = await until(async () => {
      const x = await life();
      return x.openCheckpoint?.stage === "plan_checkpoint" && x;
    }, 15000);
    expect(l.stages.map((s: any) => `${s.key}:${s.status}`)).toEqual([
      "interview:done", "prd:skipped", "prd_review:skipped", "prd_checkpoint:skipped", "architecture:skipped", "ux:skipped", "ui:skipped",
      "design_review:skipped", "plan:done", "plan_review:skipped", "plan_checkpoint:waiting",
    ]);
    expect(calls.map((c) => c.type)).toEqual(["interview", "write_plan"]);
    expect(calls[0]!.input).toMatchObject({ preset: "prototype", maxRounds: 1 });
    expect(calls[1]!.input.preset).toBe("prototype");
    expect(calls[1]!.input.sources.map((d: any) => d.kind)).toEqual(["brief"]);

    // Once started, the level changes only by promotion.
    expect((await owner.patch(`${base}/settings`, { preset: "standard" })).status).toBe(409);

    expect((await owner.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "approve" })).status).toBe(200);
    l = await until(async () => {
      const x = await life();
      return x.project.engine === "done" && x;
    }, 15000);

    // Lean construction: the builders read the brief and plan; the gate runs the floor alone and passes on it.
    const tasks = calls.filter((c) => c.type === "implement_task");
    expect(tasks.map((c) => c.input.preset)).toEqual(["prototype", "prototype"]);
    expect(tasks[0]!.input.sources.map((d: any) => d.kind)).toEqual(["brief", "plan"]);
    const gates = calls.filter((c) => c.type === "qa_gate");
    expect(gates).toHaveLength(1);
    expect(gates[0]!.input).toMatchObject({ preset: "prototype", dimensions: ["tests"] });
    expect(l.gates.map((g: any) => g.passed)).toEqual([true]);
    // The release went out without a person's approval.
    expect(l.releases[0]).toMatchObject({ status: "released", tag: "v0.1.0" });
    expect(l.project).toMatchObject({ phase: "stable", quality_preset: "prototype" });

    // Promotion: the specs are written from the code, reviewed and confirmed; the plan adds the standard work.
    calls.length = 0;
    expect((await owner.post(`${base}/promote`)).status).toBe(200);
    expect((await owner.post(`${base}/promote`)).status).toBe(409);
    l = await until(async () => {
      const x = await life();
      return x.openCheckpoint?.stage === "prd_checkpoint" && x;
    }, 15000);
    expect(l.project.quality_preset).toBe("standard");
    const prd = calls.find((c) => c.type === "write_artifact" && c.input.kind === "prd")!;
    expect(prd.input.changeRequest).toMatch(/protótipo/);
    expect(prd.input.preset).toBe("standard");
    expect(calls.some((c) => c.type === "review_artifact")).toBe(true);
    expect((await owner.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "approve" })).status).toBe(200);
    l = await until(async () => {
      const x = await life();
      return x.openCheckpoint?.stage === "plan_checkpoint" && x;
    }, 15000);
    // No interface: UX and UI stay out.
    expect(l.stages.filter((s: any) => s.status === "skipped").map((s: any) => s.key)).toEqual(["ux", "ui"]);
    const plan = calls.find((c) => c.type === "write_plan")!;
    expect(plan.input.changeRequest).toMatch(/nível Padrão/);
    expect(plan.input.delivered).toBeTruthy();
  });
});
