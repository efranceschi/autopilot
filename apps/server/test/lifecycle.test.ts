/**
 * The lifecycle engine end to end: real server, real Postgres, real tunnel,
 * with scripted executors in place of Claude. Construction (phase 3) is
 * covered by construction.test.ts; here the projects stop as it starts.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Finding } from "@auto-pilot/protocol";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, pairOnly, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";
import { projectView } from "./helpers.js";

const pgUp = await postgresAvailable();

/** Behaviour of the fake executors, per project key. */
interface Script {
  /** Review outcome per target and round: findings to report. */
  review(target: string, round: number): Partial<Finding>[];
  failOnce?: string; // a document kind whose first write fails
}

const calls: { project: string; type: string; input: any }[] = [];
const scripts = new Map<string, Script>();
const failed = new Set<string>();

const finding = (p: Partial<Finding>): Finding => ({
  id: "F-1",
  dimension: "clarity",
  severity: "high",
  artifact: "prd",
  section: "",
  title: "ambíguo",
  detail: "",
  suggestion: "",
  ...p,
});

const fakes: Record<string, Executor> = {
  interview: async (ctx) => {
    calls.push({ project: ctx.step.projectId, type: "interview", input: ctx.step.input });
    let answer = "Web (Recomendado)";
    if (!ctx.step.input.autoAnswer) {
      const q = "Qual plataforma?";
      answer = (await ctx.askQuestions([{ question: q, header: "Plataforma", multiSelect: false, options: [{ label: "Web (Recomendado)", description: "" }, { label: "Mobile", description: "" }] }])).answers[q]!;
    }
    // The "auto" project stands for an existing codebase: the survey comes with the brief.
    const codebase_markdown = ctx.step.projectId === "auto" ? "Stack: Node 22, Fastify; src/routes/*.ts" : "";
    return { output: { title: "Tarefas", brief_markdown: `# Brief\nIdeia: ${ctx.step.input.idea}\nPlataforma: ${answer}`, has_ui: true, codebase_markdown } };
  },
  write_artifact: async (ctx) => {
    const input = ctx.step.input as any;
    calls.push({ project: ctx.step.projectId, type: "write_artifact", input });
    const key = `${ctx.step.projectId}/${input.kind}`;
    if (scripts.get(ctx.step.projectId)?.failOnce === input.kind && !failed.has(key)) {
      failed.add(key);
      throw new Error("Claude caiu");
    }
    const v = (input.previous?.version ?? 0) + 1;
    return {
      output: {
        title: input.kind.toUpperCase(),
        content_markdown: `# ${input.kind} v${v}\n${input.changeRequest ?? ""}${(input.findings ?? []).map((f: Finding) => `fix ${f.id}`).join(",")}`,
        summary: `resumo ${input.kind} v${v}`,
        ...(input.kind === "prd" ? { has_ui: true } : {}),
        // The architecture comes with the diagrams of the system.
        ...(input.kind === "architecture"
          ? {
              diagrams: [
                {
                  kind: "architecture",
                  title: `Tarefas — arquitetura v${v}`,
                  layers: [
                    { id: "users", label: "Pessoas", nodes: [{ id: "user", label: "Equipe", kind: "actor" }] },
                    { id: "app", label: "Aplicação", nodes: [{ id: "web", label: "Web <app>", kind: "client", tech: "React 19" }, { id: "api", label: "API", kind: "service" }] },
                    { id: "data", label: "Dados", nodes: [{ id: "db", label: "Banco", kind: "database", tech: "PostgreSQL 16" }] },
                  ],
                  edges: [
                    { from: "user", to: "web", label: "usa" },
                    { from: "web", to: "api", label: "HTTPS / JSON" },
                    { from: "api", to: "db", label: "SQL", style: "data" },
                    { from: "api", to: "nowhere" },
                  ],
                },
                { kind: "data", title: "Tarefas — dados", layers: [{ id: "core", label: "Núcleo", nodes: [{ id: "task", label: "Tarefa", kind: "entity", fields: ["PK id uuid"] }] }] },
              ],
            }
          : {}),
      },
    };
  },
  review_artifact: async (ctx) => {
    const input = ctx.step.input as any;
    calls.push({ project: ctx.step.projectId, type: "review_artifact", input });
    const findings = scripts.get(ctx.step.projectId)!.review(input.target, input.round).map((p, i) => finding({ id: `F-${i + 1}`, ...p }));
    return { output: { findings, summary: `${findings.length} achado(s)` } };
  },
  write_plan: async (ctx) => {
    const input = ctx.step.input as any;
    calls.push({ project: ctx.step.projectId, type: "write_plan", input });
    const extra = input.changeRequest ? [{ title: "Exportar CSV", acceptance: ["baixa um CSV"], depends_on: ["Criar tarefa"] }] : [];
    return {
      output: {
        plan_markdown: "# Plano",
        summary: "1 release",
        releases: [
          {
            title: "MVP",
            goal: "tarefas básicas",
            milestones: [
              { title: "Base", exit_check: "login funciona", tasks: [{ title: "Login", acceptance: ["entra com e-mail"] }] },
              { title: "Tarefas", tasks: [{ title: "Criar tarefa", depends_on: ["Login"] }, ...extra] },
            ],
          },
        ],
      },
    };
  },
};

describe.skipIf(!pgUp || !agentBuilt())("lifecycle engine", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  let dev: Client;
  let machineId: string;
  let allowed: string;
  const tunnels: AgentHandle[] = [];

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: fakes });
    owner = srv.client();
    expect((await owner.signup("po@example.com")).isAdmin).toBe(true);
    dev = srv.client();
    await dev.signup("dev@example.com");
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    allowed = mkdtempSync(join(tmpdir(), "ap-ws-"));
    const cfg = await pairAgent(srv.base, code, allowed);
    machineId = cfg.agentId;
    const tunnel = cfg;
    tunnels.push(tunnel);
    tunnel.start();
    await until(() => srv.relay.isOnline(machineId));
  });
  afterAll(async () => {
    for (const t of tunnels) t.stop();
    await srv?.app.close();
    await env?.drop();
  });

  async function newProject(key: string, script: Script, assign = true) {
    scripts.set(key, script);
    const p = await owner.post(`/api/projects`, { key, name: key });
    expect(p.status).toBe(201);
    const id = p.body.id as string;
    if (assign) {
      const current = (await owner.get(`/api/machines`)).body.find((m: any) => m.id === machineId).project_ids ?? [];
      expect((await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [...current, id] })).status).toBe(200);
    }
    const base = `/api/projects/${id}`;
    const life = async () => (await projectView(owner, base));
    return { id, base, life };
  }

  it("runs conception and planning with reviews, rounds and checkpoints (supervised)", async () => {
    const { id, base, life } = await newProject("tarefas", {
      // PRD fails its first round with a high finding, then passes; design and plan pass at once.
      review: (target, round) => (target === "prd" && round === 1 ? [{ severity: "high", dimension: "clarity" }, { severity: "low", dimension: "spec" }] : []),
    });
    expect((await dev.post(`${base}/lifecycle/start`, { idea: "um gerenciador de tarefas para equipes" })).status).toBe(404);
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "curta" })).status).toBe(400);
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um gerenciador de tarefas para equipes" })).status).toBe(201);
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um gerenciador de tarefas para equipes" })).status).toBe(409);

    // The interview asks the product owner through the page.
    const step = await until(async () => {
      const steps = (await owner.get(`${base}/steps`)).body;
      return steps.find((s: any) => s.type === "interview" && s.asks.some((a: any) => !a.answered));
    });
    const ask = step.asks.find((a: any) => !a.answered);
    // Paged listing: one page and the total; an invalid page is refused.
    const page = (await owner.get(`${base}/steps?limit=1&offset=0`)).body;
    expect(page).toMatchObject({ limit: 1, offset: 0 });
    expect(page.items).toHaveLength(1);
    expect(page.total).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(page.active)).toBe(true);
    expect((await owner.get(`${base}/steps?limit=0`)).status).toBe(400);
    expect((await owner.post(`${base}/steps/${step.stepId}/answers`, { askId: ask.askId, answers: { "Qual plataforma?": "Mobile" } })).status).toBe(200);

    // Brief -> PRD -> review (fails, revision, passes) -> Confirm PRD.
    let l = await until(async () => {
      const x = await life();
      return x.openCheckpoint?.stage === "prd_checkpoint" && x;
    });
    expect(l.project).toMatchObject({ phase: "conception", engine: "waiting" });
    // The dashboard shows the decision to whoever may take it, and nothing of the project to someone without access.
    const dash = (await owner.get("/api/dashboard")).body;
    const row = dash.projects.find((x: any) => x.id === id);
    expect(row).toMatchObject({ phase: "conception", engine: "waiting", decision: { stage: "prd_checkpoint", mine: true } });
    expect(dash.needsYou.some((n: any) => n.projectId === id && n.kind === "decision")).toBe(true);
    // Nothing runs until it is taken: it comes first in the list, marked as holding the project.
    expect(dash.needsYou[0]).toMatchObject({ projectId: id, stopped: true });
    expect(dash.totals.projects).toBeGreaterThanOrEqual(1);
    const devDash = (await dev.get("/api/dashboard")).body;
    expect(devDash.projects.some((x: any) => x.id === id)).toBe(false);
    expect(devDash.machines).toBeNull();
    expect(l.reviews.map((r: any) => [r.target, r.round, r.passed, r.overall])).toEqual([
      ["prd", 1, false, 93], // 5 dimensions: clarity 69 (high), spec 98 (low), three at 100
      ["prd", 2, true, 100],
    ]);
    expect(l.artifacts.find((a: any) => a.kind === "prd").version).toBe(2);
    // A review row points at the step that ran it.
    expect((await owner.get(`${base}/steps/${l.reviews[1].stepId}`)).body.type).toBe("review_artifact");
    expect(l.openCheckpoint.summary).toMatch(/resumo prd v2/);
    const revision = calls.find((c) => c.project === "tarefas" && c.type === "write_artifact" && c.input.previous);
    expect(revision!.input.findings.map((f: Finding) => f.severity)).toEqual(["high", "low"]);
    const brief = (await owner.get(`${base}/artifacts/brief/1`)).body;
    expect(brief.content).toMatch(/Plataforma: Mobile/);

    // Only who may confirm checkpoints decides.
    const cp = l.openCheckpoint.id;
    expect((await dev.post(`${base}/checkpoints/${cp}/decide`, { decision: "approve" })).status).toBe(404);
    expect((await owner.post(`${base}/checkpoints/${cp}/decide`, { decision: "maybe" })).status).toBe(400);
    expect((await owner.post(`${base}/checkpoints/${cp}/decide`, { decision: "approve" })).status).toBe(200);
    expect((await owner.post(`${base}/checkpoints/${cp}/decide`, { decision: "approve" })).status).toBe(409);

    // Architecture, UX, UI, design review -> planning -> plan, plan review -> Confirm plan.
    l = await until(async () => {
      const x = await life();
      return x.openCheckpoint?.stage === "plan_checkpoint" && x;
    });
    expect(l.project.phase).toBe("planning");
    expect(l.stages.map((s: any) => `${s.key}:${s.status}`)).toEqual([
      "interview:done", "prd:done", "prd_review:done", "prd_checkpoint:done", "architecture:done", "ux:done", "ui:done",
      "design_review:done", "plan:done", "plan_review:done", "plan_checkpoint:waiting",
    ]);
    const design = calls.find((c) => c.project === "tarefas" && c.type === "review_artifact" && c.input.target === "design");
    expect(design!.input.artifacts.map((a: any) => a.kind)).toEqual(["architecture", "ux", "ui"]);
    expect(l.openCheckpoint.summary).toMatch(/\*\*1\.2 Tarefas\*\* · 1 tarefa\b/);

    // The architecture brought the diagrams: stored and drawn as draw.io files.
    expect(l.diagrams.map((d: any) => [d.kind, d.version, d.basis])).toEqual([["architecture", 1, "planned"], ["data", 1, "planned"]]);
    const res = await owner.raw("GET", `${base}/diagrams/architecture`);
    const drawio = { status: res.status, headers: res.headers, text: await res.text() };
    expect(drawio.status).toBe(200);
    expect(drawio.headers.get("content-type")).toMatch(/mxfile/);
    expect(drawio.headers.get("content-disposition")).toBeNull();
    expect(drawio.text).toMatch(/^<mxfile host="Auto Pilot"/);
    expect(drawio.text).toContain('source="api" target="db"');
    expect(drawio.text).not.toContain("nowhere");
    expect(drawio.text).toContain("Web &amp;lt;app&amp;gt;");
    const download = await owner.raw("GET", `${base}/diagrams/data?download=1`);
    expect(download.headers.get("content-disposition")).toBe('attachment; filename="tarefas-data-model.drawio"');
    expect((await owner.raw("GET", `${base}/diagrams/deploy`)).status).toBe(404);
    expect((await owner.raw("GET", `${base}/diagrams/nada`)).status).toBe(404);
    expect((await dev.raw("GET", `${base}/diagrams/architecture`)).status).toBe(404);

    // Asking for changes sends the plan back with the note, and reviews it again.
    const cp2 = l.openCheckpoint.id;
    expect((await owner.post(`${base}/checkpoints/${cp2}/decide`, { decision: "request_changes" })).status).toBe(400);
    expect((await owner.post(`${base}/checkpoints/${cp2}/decide`, { decision: "request_changes", note: "incluir exportação CSV" })).status).toBe(200);
    l = await until(async () => {
      const x = await life();
      return x.openCheckpoint?.stage === "plan_checkpoint" && x.openCheckpoint.id !== cp2 && x;
    });
    expect(l.artifacts.find((a: any) => a.kind === "plan").version).toBe(2);
    expect(l.reviews.filter((r: any) => r.target === "plan").map((r: any) => r.round)).toEqual([1, 2]);
    expect(calls.filter((c) => c.project === "tarefas" && c.type === "write_plan").at(-1)!.input.changeRequest).toBe("incluir exportação CSV");

    expect((await owner.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "approve" })).status).toBe(200);
    l = await until(async () => {
      const x = await life();
      return x.project.phase === "construction" && x;
    });
    expect(l.project.phase).toBe("construction");
    expect(l.plan.map((t: any) => [t.key, t.title, t.dependsOn])).toEqual([
      ["T-001", "Login", []],
      ["T-002", "Criar tarefa", ["T-001"]],
      ["T-003", "Exportar CSV", ["T-002"]],
    ]);

    const audit = (await owner.get(`/api/audit`)).body.map((e: { action: string }) => e.action);
    expect(audit).toEqual(expect.arrayContaining(["lifecycle.started", "review.failed", "review.passed", "checkpoint.decided", "lifecycle.planning_done"]));
  });

  /** Starts a project and answers and approves whatever comes until the checkpoint of `stage`. */
  async function runTo(p: Awaited<ReturnType<typeof newProject>>, stage: string, kind = "rounds_exhausted") {
    return until(async () => {
      const step = (await owner.get(`${p.base}/steps`)).body.find((s: any) => s.type === "interview" && s.asks.some((a: any) => !a.answered));
      if (step) await owner.post(`${p.base}/steps/${step.stepId}/answers`, { askId: step.asks.find((a: any) => !a.answered).askId, answers: { "Qual plataforma?": "Web" } });
      const x = await p.life();
      const cp = x.openCheckpoint;
      if (cp?.stage === stage && cp.kind === kind) return x;
      if (cp?.stage === "prd_checkpoint") await owner.post(`${p.base}/checkpoints/${cp.id}/decide`, { decision: "approve" });
      return false;
    }, 20000);
  }
  /** What makes a finding a person's choice. */
  const choice = { question: "Quem pode ver a conta?", options: [{ label: "Todos", description: "" }, { label: "Só o dono", description: "" }] } as any;
  const callsOf = (project: string, type: string) => calls.filter((c) => c.project === project && c.type === type).map((c) => c.input);

  it("fixes a finding in the document it is about, even a source, and confirms the requirements again", async () => {
    const p = await newProject("origem", {
      review: (target, round) => (target === "design" && round === 1 ? [{ dimension: "spec", artifact: "prd", also: ["ux"] } as any] : []),
    });
    await owner.post(`${p.base}/lifecycle/start`, { idea: "um roteiro de viagens compartilhado" });
    let l = await runTo(p, "design_review", "confirm");
    expect(l.openCheckpoint.change).toEqual({ kind: "prd", from: 1, to: 2 });
    expect(l.openCheckpoint.options.map((o: any) => o.id)).toEqual(["approve", "request_changes"]);
    const revised = callsOf("origem", "write_artifact").filter((i) => i.previous);
    // The requirements first, reading what was decided after them; then UX, on the new requirements.
    expect(revised.map((i) => i.kind)).toEqual(["prd", "ux"]);
    expect(revised[0].later.map((d: any) => d.kind)).toEqual(["architecture", "ux", "ui"]);
    expect(revised[1].sources.find((d: any) => d.kind === "prd").version).toBe(2);
    const second = callsOf("origem", "review_artifact").filter((i) => i.target === "design")[1];
    expect(second.changes).toMatch(/### prd \(version 1 to 2\)/);
    expect(second.changes).not.toMatch(/### ui/);

    // Asking for changes revises the requirements, reviews the design again and asks once more, against what was confirmed.
    await owner.post(`${p.base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "request_changes", note: "sem e-mail" });
    const first = l.openCheckpoint.id;
    l = await until(async () => {
      const x = await p.life();
      return x.openCheckpoint?.stage === "design_review" && x.openCheckpoint.id !== first && x;
    });
    expect(l.openCheckpoint.change).toEqual({ kind: "prd", from: 1, to: 3 });
    expect((await owner.post(`${p.base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "approve" })).status).toBe(200);
    l = await runTo(p, "plan_checkpoint", "confirm");
    expect(l.openCheckpoint.change).toBeNull();
  });

  it("fixes with the person's notes, forgets what was dismissed, and hands what was accepted to the plan", async () => {
    const p = await newProject("achados", {
      review: (target, round) => {
        if (target !== "design") return [];
        if (round === 1) return [{ id: "F-1", dimension: "spec", artifact: "ux", ...choice }, { id: "F-2", dimension: "security", artifact: "architecture" }];
        // The dismissed one comes back, the noted one is still open, and a late one shows up in text nobody touched.
        return [
          { id: "F-1", dimension: "security", artifact: "architecture", repeats: "D-1" },
          { id: "F-2", dimension: "spec", artifact: "ux", repeats: round === 2 ? "F-1" : "F-2", title: "ainda" },
          { id: "F-3", dimension: "a11y", artifact: "ui", unchanged: true, title: "tarde" },
        ] as any;
      },
    });
    await owner.post(`${p.base}/lifecycle/start`, { idea: "um roteiro de viagens compartilhado" });
    let l = await runTo(p, "design_review");
    // The choice comes to the person in the first round; the other finding does not need them.
    expect(l.openCheckpoint.review).toMatchObject({ round: 1, decide: ["F-1"] });
    expect(l.openCheckpoint.options.map((o: any) => o.id)).toEqual(["fix", "accept", "stop"]);
    const url = `${p.base}/checkpoints/${l.openCheckpoint.id}/decide`;
    expect((await owner.post(url, { decision: "another_round" })).status).toBe(400);
    expect((await owner.post(url, { decision: "fix", findings: [{ id: "F-9", dismiss: true }] })).status).toBe(400);
    expect((await owner.post(url, { decision: "fix", findings: [{ id: "F-1", note: "resposta uniforme" }, { id: "F-2", dismiss: true }] })).status).toBe(200);
    const before = l.openCheckpoint.id;
    l = await until(async () => {
      const x = await p.life();
      return x.openCheckpoint && x.openCheckpoint.id !== before && x;
    });
    const revision = callsOf("achados", "write_artifact").find((i) => i.previous);
    expect(revision).toMatchObject({ kind: "ux", findings: [{ id: "F-1", note: "resposta uniforme" }] });
    const review = callsOf("achados", "review_artifact").filter((i) => i.target === "design").at(-1);
    expect(review.dismissed.map((f: any) => f.id)).toEqual(["D-1"]);
    // What was answered is not asked again: it is fixed without the person for twice the rounds, plus the one of their answer.
    expect(l.openCheckpoint.review).toMatchObject({ round: 7, decide: ["F-2"] });
    // Only the open one counts: security and accessibility are back at 100.
    expect(l.openCheckpoint.review.findings.map((f: any) => [f.title, f.note, !!f.advisory])).toEqual([["ainda", "resposta uniforme", false], ["tarde", undefined, true]]);
    expect(l.openCheckpoint.review.scores.filter((s: any) => !s.ok).map((s: any) => s.dimension)).toEqual(["spec"]);

    await owner.post(`${p.base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "accept" });
    await runTo(p, "plan_checkpoint", "confirm");
    expect(callsOf("achados", "write_plan")[0].accepted.map((f: any) => f.title)).toEqual(["ainda", "tarde"]);
    expect(callsOf("achados", "review_artifact").find((i) => i.target === "plan").accepted).toHaveLength(2);
  });

  it("goes on at once when what failed the review was dismissed", async () => {
    const p = await newProject("dispensa", { review: (target) => (target === "design" ? [{ dimension: "spec", artifact: "ux", ...choice }] : []) });
    await owner.post(`${p.base}/lifecycle/start`, { idea: "um roteiro de viagens compartilhado" });
    const l = await runTo(p, "design_review");
    await owner.post(`${p.base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "fix", findings: [{ id: "F-1", dismiss: true }] });
    const done = await runTo(p, "plan_checkpoint", "confirm");
    expect(done.reviews.filter((r: any) => r.target === "design").map((r: any) => r.passed)).toEqual([true]);
    expect(done.stages.find((s: any) => s.key === "design_review")).toMatchObject({ status: "done", forced: false, round: 1 });
  });

  it("reviews again before fixing when the round comes from an older version", async () => {
    let fixed = false;
    const p = await newProject("antigo", { review: (target) => (target === "design" && !fixed ? [{ dimension: "spec", artifact: "ux", ...choice }] : []) });
    await owner.post(`${p.base}/lifecycle/start`, { idea: "um roteiro de viagens compartilhado" });
    const l = await runTo(p, "design_review");
    await env.db.tx(p.id, (c) => c.query("UPDATE project_stages SET data = data - 'seen' WHERE project_id = $1 AND stage = 'design_review'", [p.id]));
    const writes = callsOf("antigo", "write_artifact").length;
    fixed = true;
    await owner.post(`${p.base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "fix" });
    await runTo(p, "plan_checkpoint", "confirm");
    expect(callsOf("antigo", "write_artifact")).toHaveLength(writes);
  });

  it("decides by policy when unattended, and blocks until a machine is there", async () => {
    const { base, life, id } = await newProject(
      "auto",
      // PRD never passes (a high finding every round); everything else passes.
      { review: (target) => (target === "prd" ? [{ severity: "high", dimension: "clarity" }] : []) },
      false,
    );
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um sistema autônomo de testes", presence: "unattended" })).status).toBe(201);
    let l = await life();
    expect(l.project).toMatchObject({ engine: "blocked" });
    expect(l.project.engine_note).toMatch(/máquina/);

    const current = (await owner.get(`/api/machines`)).body.find((m: any) => m.id === machineId).project_ids ?? [];
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [...current, id] });
    expect((await owner.post(`${base}/lifecycle/resume`)).status).toBe(200);

    l = await until(async () => {
      const x = await life();
      return x.project.phase === "construction" && x;
    }, 15000);
    expect(l.reviews.filter((r: any) => r.target === "prd").map((r: any) => r.passed)).toEqual([false, false, false]);
    expect(l.stages.find((s: any) => s.key === "prd_review")).toMatchObject({ status: "done", forced: true, round: 3 });
    expect(l.checkpoints.every((c: any) => c.byPolicy && c.status === "decided")).toBe(true);
    expect(l.checkpoints.map((c: any) => `${c.stage}:${c.decision}`).sort()).toEqual([
      "plan_checkpoint:approve",
      "prd_checkpoint:approve",
      "prd_review:accept",
    ]);
    const interview = calls.find((c) => c.project === "auto" && c.type === "interview");
    expect(interview!.input.autoAnswer).toBe(true);
    // Brownfield: every later document sees the survey of the existing code through the brief.
    const prd = calls.find((c) => c.project === "auto" && c.type === "write_artifact" && c.input.kind === "prd");
    const brief = prd!.input.sources.find((d: any) => d.kind === "brief");
    expect(brief.content).toMatch(/# Código existente\n\nStack: Node 22, Fastify/);
  });

  it("asks how to start when the folder already has code, and takes it over without an idea", async () => {
    const { base, life } = await newProject("legado", { review: () => [] });
    expect((await owner.get(`${base}/lifecycle/workspace`)).body).toEqual({ state: "empty" });
    // What Auto Pilot writes itself does not make a project "existing".
    mkdirSync(join(allowed, "legado", "docs"), { recursive: true });
    writeFileSync(join(allowed, "legado", "docs", "brief.md"), "# Brief");
    // Nor do hidden files and folders, however many there are.
    for (let i = 0; i < 600; i++) {
      const dir = join(allowed, "legado", ".cache", "pip", String(i % 7));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${i}.body`), "x");
    }
    writeFileSync(join(allowed, "legado", ".env"), "X=1");
    expect((await owner.get(`${base}/lifecycle/workspace`)).body.state).toBe("empty");
    writeFileSync(join(allowed, "legado", "package.json"), "{}");
    expect((await owner.get(`${base}/lifecycle/workspace`)).body).toEqual({ state: "existing" });
    // A visible folder at the top is enough (one cheap listing, no walk).
    const { base: b3 } = await newProject("pasta-src", { review: () => [] });
    mkdirSync(join(allowed, "pasta-src", "src"), { recursive: true });
    expect((await owner.get(`${b3}/lifecycle/workspace`)).body).toEqual({ state: "existing" });
    expect((await dev.get(`${base}/lifecycle/workspace`)).status).toBe(404);

    // From an idea, the idea is still required.
    expect((await owner.post(`${base}/lifecycle/start`, { mode: "idea", idea: "" })).status).toBe(400);
    expect((await owner.post(`${base}/lifecycle/start`, { mode: "existing", presence: "unattended" })).status).toBe(201);
    await until(async () => (await life()).project.phase === "construction");
    const interview = calls.find((c) => c.project === "legado" && c.type === "interview");
    expect(interview!.input).toMatchObject({ mode: "existing", idea: expect.stringMatching(/^Assumir o projeto existente/) });
    expect((await life()).project.start_mode).toBe("existing");

    // A project without an agent cannot be looked at.
    const { base: b2 } = await newProject("sem-agente", { review: () => [] }, false);
    expect((await owner.get(`${b2}/lifecycle/workspace`)).body).toMatchObject({ state: "unknown", reason: "no_agent" });
  });

  it("a failed step blocks the project until someone resumes it", async () => {
    const { base, life } = await newProject("falha", { review: () => [], failOnce: "architecture" });
    await owner.post(`${base}/lifecycle/start`, { idea: "um projeto que falha uma vez", presence: "unattended" });
    let l = await until(async () => {
      const x = await life();
      return x.project.engine === "blocked" && x;
    });
    expect(l.stages.find((s: any) => s.key === "architecture")).toMatchObject({ status: "failed", error: "Claude caiu" });
    expect(l.project.engine_note).toMatch(/Arquitetura: Claude caiu/);
    expect((await dev.post(`${base}/lifecycle/resume`)).status).toBe(404);
    expect((await owner.post(`${base}/lifecycle/resume`)).status).toBe(200);
    l = await until(async () => {
      const x = await life();
      return x.project.phase === "construction" && x;
    }, 15000);
    expect(l.project.phase).toBe("construction");
  });

  it("each step is paid by whoever caused it, also when two people move the same project", async () => {
    const { id, base, life } = await newProject("pagantes", { review: () => [], failOnce: "architecture" });
    const ownerId = (await owner.get("/api/me")).body.user.id as string;
    const devId = (await dev.get("/api/me")).body.user.id as string;
    expect((await owner.put(`${base}/members/${devId}`, { roles: ["manager"] })).status).toBe(200);
    await owner.post(`${base}/lifecycle/start`, { idea: "um projeto pago por duas pessoas", presence: "unattended" });
    await until(async () => (await life()).project.engine === "blocked");
    // The other person unblocks it: from here on, their own subscription pays.
    expect((await dev.post(`${base}/lifecycle/resume`)).status).toBe(200);
    await until(async () => (await life()).project.phase === "construction", 15000);
    const steps = await env.db.tx(id, async (c) =>
      (await c.query("SELECT type, input->>'kind' AS kind, state, created_by FROM steps WHERE project_id = $1 AND created_at < (SELECT min(start_confirmed_at) FROM releases WHERE project_id = $1) ORDER BY created_at", [id])).rows,
    );
    // Up to the start of the release, which the owner confirms (and pays for) in these tests.
    const failedAt = steps.findIndex((s) => s.kind === "architecture" && s.state === "failed");
    expect(failedAt).toBeGreaterThan(0);
    expect(steps.slice(0, failedAt + 1).every((s) => s.created_by === ownerId)).toBe(true);
    expect(steps.slice(failedAt + 1).length).toBeGreaterThan(0);
    expect(steps.slice(failedAt + 1).every((s) => s.created_by === devId)).toBe(true);
  });

  it("keeps lifecycle data inside the project", async () => {
    const other = srv.client();
    await other.signup("intruso@example.com");
    const proj = (await owner.get(`/api/projects`)).body.find((p: any) => p.key === "tarefas");
    expect((await other.get(`/api/projects/${proj.id}/lifecycle`)).status).toBe(404);
    expect((await other.get(`/api/projects/${proj.id}/artifacts/prd/1`)).status).toBe(404);
    expect((await other.get(`/api/projects/${proj.id}/reviews/prd/1`)).status).toBe(404);
  });
});
