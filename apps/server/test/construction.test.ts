/**
 * Construction and releases end to end: real server and Postgres, scripted
 * executors. Conception and planning run unattended to get here quickly.
 */
import { makeCanUseTool } from "../src/runner/permissions.js";
import { RunState } from "../src/runner/remote-tools.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, pairOnly, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";
import { projectView } from "./helpers.js";

const pgUp = await postgresAvailable();

const events: string[] = [];
/** Task key whose implementation asks a person to authorize a risky command. */
let askOn: string | null = null;
const asked = new Map<string, string>();
const prompts: string[] = [];
/** The task that has a product question to ask. */
let questionOn: string | null = null;
/** While set, gates wait for it. */
let gateHold: Promise<void> | null = null;
let gateScript: (label: string, round: number) => { findings?: object[]; tests_ok?: boolean; exit?: boolean; more?: object } = () => ({});

const ok = (o: object) => ({ output: o });
const fakes: Record<string, Executor> = {
  interview: async () => ok({ title: "Loja", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: async (c) => ok({ title: "doc", content_markdown: `# ${(c.step.input as any).kind}`, summary: "s", ...((c.step.input as any).kind === "prd" ? { has_ui: false } : {}) }),
  review_artifact: async () => ok({ findings: [], summary: "" }),
  write_plan: async () =>
    ok({
      plan_markdown: "# Plano",
      releases: [
        {
          title: "MVP",
          milestones: [
            { title: "Base", exit_check: "login funciona", tasks: [{ title: "Login" }, { title: "Cadastro", depends_on: ["Login"] }, { title: "Página inicial" }] },
            { title: "Catálogo", tasks: [{ title: "Listar produtos" }] },
          ],
        },
      ],
    }),
  implement_task: async (c) => {
    const t = (c.step.input as any).task;
    events.push(`start ${t.key}`);
    if (askOn === t.key) {
      asked.set(t.key, c.step.stepId);
      c.emit("assistant_text", "Preciso publicar o branch para o CI rodar.");
      c.emit("tool_use", "bash[Confere o branch]: cd /w && git status --short\ngit log -1 --oneline");
      c.emit("tool_result", "ok");
      // A subagent beside it: its task, one action, its final word.
      c.emit("tool_use", "agent#ab12cd34: Revisar acessibilidade (Explore)");
      c.emit("tool_use", "#ab12cd34 read: /w/src/menu.ts");
      c.emit("tool_result", "#ab12cd34 ok");
      c.emit("assistant_text", "#ab12cd34 Todos os botões do menu têm rótulo.");
      c.emit("tool_result", "agent#ab12cd34 ok");
      const allowed = await c.askPermission("bash", "git push origin main", { title: "Envia código para o repositório remoto", command: "git push origin main" });
      events.push(`${allowed ? "allowed" : "denied"} ${t.key}`);
    }
    if (questionOn === t.key) {
      const question = "Ana cancela um pedido já pago. O dinheiro volta na hora?";
      const r = await makeCanUseTool(c, new RunState("/w"), { autoAnswer: (c.step.input as any).autoAnswer })(
        "AskUserQuestion",
        { questions: [{ question, header: "Estorno", options: [{ label: "Na hora", description: "Ana recebe já." }, { label: "Em 7 dias", description: "Ana espera." }] }] },
        { signal: c.signal } as never,
      );
      events.push(`answer ${t.key}: ${(r as any).updatedInput.answers[question]}`);
    }
    // Holds until its neighbour starts, however slow the machine is: the test sees them run together.
    if (t.key === "T-001") await until(() => events.includes("start T-003"), 3000).catch(() => {});
    await new Promise((r) => setTimeout(r, 30));
    events.push(`done ${t.key}`);
    return ok({ summary: `fez ${t.title}`, setup_command: ` make deps `, commit: `c-${t.key}`, files: [] });
  },
  qa_gate: async (c) => {
    const i = c.step.input as any;
    await gateHold;
    events.push(`gate ${i.milestone.label}#${i.round}`);
    if (i.scope === "release") events.push(`scope ${i.milestone.label}: ${i.tasks.map((t: any) => t.key).join(",")}`);
    const s = gateScript(i.milestone.label, i.round);
    return ok({
      hard_floor: { build_ok: true, tests_ok: s.tests_ok ?? true, secrets_found: false, evidence: s.tests_ok === false ? "2 testes falharam" : "" },
      exit_check: { passed: s.exit ?? true, evidence: "" },
      findings: (s.findings ?? []).map((f, n) => ({ id: `F-${n + 1}`, dimension: "spec", severity: "high", artifact: "code", title: "falta", ...f })),
      summary: "",
      commands: { test: "npm test", run: "npm start" },
      ...s.more,
    });
  },
  release_review: async (c) => {
    const i = c.step.input as any;
    events.push(`review R${i.release.seq}${i.rejection ? " (após rejeição)" : ""}`);
    return ok({ version: "0.1.0", review_markdown: `# Revisão R${i.release.seq}`, summary: `${i.milestones.length} marco(s)`,
      delivery: { headline: "Já dá para comprar", shots: [{ title: "Catálogo", before: "", after: await c.keepCapture!({ title: "Catálogo", mime: "image/png", data: Buffer.from(`R${i.release.seq}`) }) }], unchecked: [{ what: "cartão real" }] } });
  },
  finalize_release: async (c) => {
    events.push(`finalize ${(c.step.input as any).version}`);
    return ok({ tag: `v${(c.step.input as any).version}`, mainCommit: "abc123" });
  },
};

describe.skipIf(!pgUp || !agentBuilt())("construction and releases", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, approver: Client, po: Client;
  let machineId: string;
  const tunnels: AgentHandle[] = [];

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, {
      executors: fakes,
      // The small model, faked: it answers only with a person's token, and says what it was given.
      haiku: async (env, prompt) => {
        if (!env?.CLAUDE_CODE_OAUTH_TOKEN) return null;
        prompts.push(prompt);
        return `RESUMO ${(prompt.match(/<task>([^<\n]*)/) ?? prompt.match(/<material>\n(.*)/))?.[1] ?? "?"}`;
      },
    });
    owner = srv.client();
    expect((await owner.signup("dono@example.com")).isAdmin).toBe(true);
    const join2 = async (email: string) => {
      const c = srv.client();
      const { userId } = await c.signup(email);
      return { c, userId };
    };
    const a = await join2("aprovador@example.com");
    const p = await join2("po@example.com");
    approver = a.c;
    po = p.c;
    (globalThis as any).ids = { approver: a.userId, po: p.userId };
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    const cfg = await pairAgent(srv.base, code, mkdtempSync(join(tmpdir(), "ap-ws-")));
    machineId = cfg.agentId;
    // Each person has their own Claude token: the summaries they read are written with it.
    for (const c of [owner, approver, po]) expect((await c.put("/api/me/claude-credential/token", { token: "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-wxyz" })).status).toBe(200);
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

  it("builds milestones with gates and fix rounds, and only an approver releases", async () => {
    const id = (await owner.post(`/api/projects`, { key: "loja", name: "Loja" })).body.id as string;
    const base = `/api/projects/${id}`;
    const { approver: aid, po: pid } = (globalThis as any).ids;
    await owner.put(`${base}/members/${aid}`, { roles: ["approver"] });
    await owner.put(`${base}/members/${pid}`, { roles: ["product_owner"] });
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [id] });
    expect((await po.patch(`${base}/settings`, { parallel: 2 })).status).toBe(200);

    // M1.1: round 1 fails (a high finding and failing tests) -> fix tasks; round 2 passes.
    // Q1, the release gate of the Quality phase: round 1 finds what only shows with both milestones together.
    gateScript = (label, round) =>
      label === "M1.1" && round === 1
        ? { findings: [{ title: "cadastro aceita e-mail inválido" }], tests_ok: false }
        : label === "Q1" && round === 1
          ? { findings: [{ title: "catálogo some depois do login" }] }
          : {};
    expect((await po.post(`${base}/lifecycle/start`, { idea: "uma loja virtual simples", presence: "unattended" })).status).toBe(201);
    const life = async () => (await projectView(owner, base));

    let l = await until(async () => {
      const x = await life();
      return x.openCheckpoint?.kind === "release" && x;
    }, 15000);
    expect(l.project).toMatchObject({ phase: "quality", engine: "waiting" });
    expect(l.releases[0]).toMatchObject({ status: "awaiting_approval", version: "0.1.0" });
    // What it delivers comes with the decision, and its pictures from their own address.
    expect(l.openCheckpoint.delivery).toMatchObject({ headline: "Já dá para comprar", story: "", chosen: [], unchecked: [{ what: "cartão real", why: "" }] });
    const picture = `${base}/captures/${l.openCheckpoint.delivery.shots[0].after}`;
    expect((await po.raw("GET", picture)).headers.get("content-type")).toBe("image/png");

    // Dependencies and parallelism: T-002 starts only after T-001 is done; T-001 and T-003 run together.
    expect(events.indexOf("start T-002")).toBeGreaterThan(events.indexOf("done T-001"));
    expect(events.indexOf("start T-003")).toBeLessThan(events.indexOf("done T-001"));
    expect(events.filter((e) => e.startsWith("gate"))).toEqual(["gate M1.1#1", "gate M1.1#2", "gate M1.2#1", "gate Q1#1", "gate Q1#2"]);
    // The release gate sees every task of the release, not one milestone's.
    expect(events).toContain("scope Q1: T-001,T-002,T-003,T-005,T-006,T-004");
    expect(events.indexOf("gate Q1#1")).toBeGreaterThan(events.indexOf("gate M1.2#1"));
    expect(events.indexOf("review R1")).toBeGreaterThan(events.indexOf("gate Q1#2"));

    // The failed gate created fix tasks in the same milestone.
    const fixes = l.plan.filter((t: any) => t.kind === "fix" && t.label === "M1.1");
    expect(fixes.map((t: any) => t.title)).toEqual(["Corrigir F-1: cadastro aceita e-mail inválido", "Fazer o build e os testes passarem"]);
    expect(fixes.every((t: any) => t.status === "done")).toBe(true);
    // The failed release gate too: its fix task is built in the Quality milestone, then the gate runs again.
    const qfix = l.plan.filter((t: any) => t.label === "Q1");
    expect(qfix.map((t: any) => [t.title, t.milestoneKind, t.status])).toEqual([["Corrigir F-1: catálogo some depois do login", "quality", "done"]]);
    expect(l.gates.map((g: any) => [g.label, g.round, g.passed])).toEqual([["M1.1", 1, false], ["M1.1", 2, true], ["M1.2", 1, true], ["Q1", 1, false], ["Q1", 2, true]]);
    expect(l.gates[0].reasons).toEqual(expect.arrayContaining(["os testes falharam"]));

    // Each item opens its own executions: a gate by its step, a task by key, a release by id.
    const gateStep = (await owner.get(`${base}/steps/${l.gates[0].stepId}`)).body;
    expect(gateStep).toMatchObject({ type: "qa_gate", stage: "qa_gate" });
    const t1 = (await owner.get(`${base}/steps?task=T-001`)).body;
    expect(t1.total).toBe(1);
    expect(t1.items.map((s: any) => [s.type, s.taskKey])).toEqual([["implement_task", "T-001"]]);
    const rel = (await owner.get(`${base}/steps?release=${l.releases[0].id}`)).body;
    expect(rel.items.map((s: any) => s.type)).toEqual(["release_review"]);
    expect(rel.items[0].releaseId).toBe(l.releases[0].id);
    const gates = (await owner.get(`${base}/steps?stage=qa_gate`)).body;
    expect(gates.total).toBe(5);
    expect((await owner.get(`${base}/steps?stage=avulso`)).body.total).toBe(0);
    expect((await owner.get(`${base}/steps?release=x`)).status).toBe(400);
    expect(l.project.settings.commands).toEqual({ setup: "make deps", test: "npm test", run: "npm start" }); // learned by the first task and the gate

    // Release approval belongs to approvers: not the product owner.
    const cp = l.openCheckpoint.id;
    expect((await po.post(`${base}/checkpoints/${cp}/decide`, { decision: "approve" })).status).toBe(403);
    expect((await approver.post(`${base}/checkpoints/${cp}/decide`, { decision: "reject" })).status).toBe(400);
    expect((await approver.post(`${base}/checkpoints/${cp}/decide`, { decision: "reject", note: "o checkout precisa de frete" })).status).toBe(200);

    // Rejection: a fixes milestone, its gate, the release gate again, a new review, back to the approver.
    l = await until(async () => {
      const x = await life();
      return x.openCheckpoint?.kind === "release" && x.openCheckpoint.id !== cp && x;
    }, 15000);
    const fixMs = l.plan.filter((t: any) => t.milestoneKind === "fixes");
    expect(fixMs.map((t: any) => [t.label, t.title])).toEqual([["M1.3", "Mudanças pedidas na release R1"]]);
    expect(events.filter((e) => e.startsWith("gate")).slice(5)).toEqual(["gate M1.3#1", "gate Q1#3"]);
    expect(l.project.phase).toBe("quality");
    expect(events).toContain("review R1 (após rejeição)");
    expect((await po.raw("GET", picture)).status).toBe(404); // the new review's pictures took its place

    expect((await approver.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "approve" })).status).toBe(200);
    l = await until(async () => {
      const x = await life();
      return x.project.engine === "done" && x;
    }, 15000);
    expect(l.project.phase).toBe("stable");
    expect(l.releases[0]).toMatchObject({ status: "released", tag: "v0.1.0" });
    expect(events.at(-1)).toBe("finalize 0.1.0");

    const audit = (await owner.get(`/api/audit`)).body.map((e: { action: string }) => e.action);
    expect(audit).toEqual(expect.arrayContaining(["gate.failed", "gate.fix_tasks", "milestone.closed", "release.rejected", "release.approved", "release.released"]));
  });

  it("a gate out of rounds waits for a person when supervised, and accepting closes the milestone", async () => {
    const id = (await owner.post(`/api/projects`, { key: "teimoso", name: "Teimoso" })).body.id as string;
    const base = `/api/projects/${id}`;
    const current = (await owner.get(`/api/machines`)).body.find((m: any) => m.id === machineId).project_ids;
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [...current, id] });
    gateScript = () => ({ findings: [{ title: "sempre falha" }] });
    // With the automatic adjustment off, a person chooses whether to go up.
    await owner.put(`${base}/course`, { on: false });
    await owner.post(`${base}/lifecycle/start`, { idea: "um projeto que nunca passa no gate" });
    const life = async () => (await projectView(owner, base));
    // Supervised: approve the PRD and the plan by hand.
    for (const stage of ["prd_checkpoint", "plan_checkpoint"]) {
      const x = await until(async () => {
        const v = await life();
        return v.openCheckpoint?.stage === stage && v;
      }, 15000);
      await owner.post(`${base}/checkpoints/${x.openCheckpoint.id}/decide`, { decision: "approve" });
    }
    let l = await until(async () => {
      const v = await life();
      return v.openCheckpoint?.kind === "rounds_exhausted" && v;
    }, 15000);
    expect(l.gates.map((g: any) => g.round)).toEqual([1, 2, 3]);
    expect(l.project.engine).toBe("waiting");
    // The decision card gets the last round's scores and findings, not only the text summary.
    expect(l.openCheckpoint.review).toMatchObject({ round: 3 });
    expect(l.openCheckpoint.review.overall).toBe(l.gates[2].overall);
    expect(l.openCheckpoint.review.findings.length).toBe(l.gates[2].findingCount);
    expect(l.openCheckpoint.review.scores.every((d: any) => typeof d.min === "number" && d.ok === d.score >= d.min)).toBe(true);
    // Code did not go up by itself: the card offers the model, the effort, or the same again.
    const fixInputs = async () => (await env.db.tx(id, (c) => c.query("SELECT input FROM steps WHERE project_id = $1 AND type = 'implement_task' AND input->'task'->>'kind' = 'fix' ORDER BY created_at", [id]))).rows.map((r: any) => r.input.raised ?? null);
    expect((await fixInputs()).every((r: any) => r === null)).toBe(true);
    expect(l.openCheckpoint.raise).toEqual({ now: { model: "medium", effort: "medium" }, model: "strong", effort: "high", recommended: "raise_model" });
    expect((await owner.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "raise_model" })).status).toBe(200);
    l = await until(async () => {
      const v = await life();
      return v.openCheckpoint?.kind === "rounds_exhausted" && v.openCheckpoint.review.round === 4 && v;
    }, 15000);
    expect((await fixInputs()).at(-1)).toEqual({ model: "strong", effort: null });
    // The model is at the top now: only the effort is left, for this milestone alone.
    expect(l.openCheckpoint.raise).toEqual({ now: { model: "strong", effort: "medium" }, model: null, effort: "high", recommended: "raise_effort" });
    expect((await owner.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "raise_model" })).status).toBe(400);
    expect(l.strategy.models.build).toBe("medium");
    // A plain-words summary of the round, written once and kept while the round is the same.
    const before = prompts.length;
    const sum = await owner.get(`${base}/summary/checkpoint?ref=${l.openCheckpoint.id}`);
    expect(sum.body.text).toMatch(/^RESUMO /);
    expect(prompts.at(-1)).toContain("sempre falha");
    expect((await owner.get(`${base}/summary/checkpoint?ref=${l.openCheckpoint.id}`)).body.text).toBe(sum.body.text);
    expect(prompts.length).toBe(before + 1);
    // "Me explique": the longer explanation is its own text, kept apart from the short one.
    const long = await owner.get(`${base}/summary/checkpoint?ref=${l.openCheckpoint.id}&detail=1`);
    expect(long.body.text).toMatch(/^RESUMO /);
    expect(prompts.at(-1)).toContain("150 to 300 words");
    expect(prompts.length).toBe(before + 2);
    expect((await owner.get(`${base}/summary/blocked`)).body).toEqual({ text: null }); // not blocked
    expect((await owner.get(`${base}/summary/nada`)).status).toBe(404);
    expect((await owner.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "accept" })).status).toBe(200);
    const after = await until(async () => {
      const v = await life();
      return v.gates.some((g: any) => g.label === "M1.2") && v;
    }, 15000);
    expect(after.plan.find((t: any) => t.label === "M1.1").forced).toBe(true);
  });

  it("with the automatic adjustment on, failed gates go up the ladder by themselves and get one last attempt", async () => {
    const id = (await owner.post(`/api/projects`, { key: "sobe", name: "Sobe" })).body.id as string;
    const base = `/api/projects/${id}`;
    const current = (await owner.get(`/api/machines`)).body.find((m: any) => m.id === machineId).project_ids;
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [...current, id] });
    gateScript = () => ({ findings: [{ title: "sempre falha" }] });
    await owner.post(`${base}/lifecycle/start`, { idea: "um projeto que nunca passa no gate" });
    const life = async () => (await projectView(owner, base));
    for (const stage of ["prd_checkpoint", "plan_checkpoint"]) {
      const x = await until(async () => {
        const v = await life();
        return v.openCheckpoint?.stage === stage && v;
      }, 15000);
      await owner.post(`${base}/checkpoints/${x.openCheckpoint.id}/decide`, { decision: "approve" });
    }
    const l = await until(async () => {
      const v = await life();
      return v.openCheckpoint?.kind === "rounds_exhausted" && v;
    }, 15000);
    // Three rounds of the strategy and the one last attempt.
    expect(l.gates.map((g: any) => g.round)).toEqual([1, 2, 3, 4]);
    expect(l.openCheckpoint.raise).toBeNull();
    const inputs = (await env.db.tx(id, (c) => c.query("SELECT input FROM steps WHERE project_id = $1 AND type = 'implement_task' ORDER BY created_at", [id]))).rows.map((r: any) => r.input);
    expect(inputs.filter((i: any) => i.task.kind === "fix").map((i: any) => i.course.level)).toEqual([3, 4, 5]);
    expect(inputs[0].course).toEqual({ level: 2, base: 2 });
    const report = (await owner.get(`${base}/course`)).body;
    expect(report).toMatchObject({ on: true, level: 2, floor: 1, ceiling: 5 });
    expect(report.changes.map((c: any) => [c.from, c.to, c.reason]).reverse()).toEqual([[2, 3, "gate_failed"], [3, 4, "gate_failed"], [4, 5, "last_attempt"]]);
    expect(report.milestones[0]).toMatchObject({ start: 2, reached: 5, attempts: 4, firstTry: false });
    // Accepted as it is: it still counts as a milestone that needed to go up.
    expect((await owner.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "accept" })).status).toBe(200);
    expect((await env.db.tx(id, (c) => c.query("SELECT settings->'courseState' AS s FROM projects WHERE id = $1", [id]))).rows[0].s).toMatchObject({ level: 2, ups: 1, base: 2 });
  });

  it("at the highest autonomy a clean release is approved by policy, and a task waiting for a person lets the others go on", async () => {
    const id = (await owner.post(`/api/projects`, { key: "solto", name: "Solto" })).body.id as string;
    const base = `/api/projects/${id}`;
    const current = (await owner.get(`/api/machines`)).body.find((m: any) => m.id === machineId).project_ids;
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [...current, id] });
    // One task at a time: only a paused task can let another one start.
    expect((await owner.patch(`${base}/settings`, { parallel: 1 })).status).toBe(200);
    gateScript = () => ({});
    askOn = "T-001";
    events.length = 0;
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um projeto que decide quase tudo sozinho", autonomy: 4 })).status).toBe(201);
    const life = async () => (await projectView(owner, base));
    expect((await life()).project.autonomy).toBe(4);

    // T-001 waits for a person; T-003 (independent) goes on; T-002 (depends on T-001) does not.
    await until(() => events.includes("done T-003"), 15000);
    expect(events).not.toContain("done T-001");
    expect(events).not.toContain("start T-002");
    const stepPath = `${base}/steps/${asked.get("T-001")}`;
    const ask = await until(async () => {
      const a = (await owner.get(stepPath)).body.asks.find((x: any) => !x.answered);
      return a?.explain && a;
    }, 15000);
    expect(ask).toMatchObject({ kind: "permission", risk: { title: "Envia código para o repositório remoto" } });
    expect(ask.explain).toBe("RESUMO T-001 Login");
    const asking = prompts.find((x) => x.includes("<task>T-001 Login"))!;
    expect(asking).toContain("Preciso publicar o branch para o CI rodar.");
    expect(asking).toContain("Envia código para o repositório remoto");
    // "Me explique" on the same request: the command, the risk and what the agent said.
    const why = await owner.get(`${base}/summary/ask?detail=1&ref=${asked.get("T-001")}/${ask.askId}`);
    expect(why.body.text).toMatch(/^RESUMO /);
    expect(prompts.at(-1)).toContain("git push origin main");
    expect(prompts.at(-1)).toContain("Preciso publicar o branch para o CI rodar.");
    expect((await owner.get(`${base}/summary/ask?detail=1&ref=x/y`)).body).toEqual({ text: null });
    // "Me explique" on a command of the step: the whole command, its lines and what the agent said before.
    const cmd = (await owner.get(stepPath)).body.events.find((e: any) => e.kind === "tool_use" && e.text.startsWith("bash["));
    const what = await owner.get(`${base}/summary/command?detail=1&ref=${asked.get("T-001")}/${cmd.seq}`);
    expect(what.body.text).toMatch(/^RESUMO /);
    expect(prompts.at(-1)).toContain("cd /w && git status --short\ngit log -1 --oneline");
    expect(prompts.at(-1)).toContain("Confere o branch");
    expect(prompts.at(-1)).toContain("Preciso publicar o branch para o CI rodar.");
    expect(prompts.at(-1)).toContain("Do not repeat the whole command");
    expect((await owner.get(`${base}/summary/command?detail=1&ref=${asked.get("T-001")}/${cmd.seq + 1}`)).body).toEqual({ text: null }); // not a command
    // A subagent in one line, in the reader's language: what it does, then what it concluded (each written once).
    const agentRef = `${asked.get("T-001")}/ab12cd34`;
    const line = await owner.get(`${base}/summary/agent?lang=en&ref=${agentRef}`);
    expect(line.body.text).toMatch(/^RESUMO /);
    expect(line.body.text).not.toContain("\n");
    expect(prompts.at(-1)).toContain("Revisar acessibilidade (Explore)");
    expect(prompts.at(-1)).toContain("read: /w/src/menu.ts");
    expect(prompts.at(-1)).toContain("Write in English one single line, at most 8 words");
    const asked1 = prompts.length;
    expect((await owner.get(`${base}/summary/agent?lang=en&ref=${agentRef}`)).body.text).toBe(line.body.text);
    expect(prompts.length).toBe(asked1);
    expect((await owner.get(`${base}/summary/agent_result?lang=pt-BR&ref=${agentRef}`)).body.text).toMatch(/^RESUMO /);
    expect(prompts.at(-1)).toContain("Todos os botões do menu têm rótulo.");
    expect(prompts.at(-1)).toContain("Brazilian Portuguese");
    expect((await owner.get(`${base}/summary/agent?ref=${asked.get("T-001")}/zz99zz99`)).body).toEqual({ text: null });
    expect((await owner.get(`${base}/summary/agent?ref=${asked.get("T-001")}/../x`)).body).toEqual({ text: null });
    expect((await owner.post(stepPath + "/answers", { askId: ask.askId, allow: true })).status).toBe(200);

    // No release approval by a person: every milestone passed its gate.
    const l = await until(async () => {
      const v = await life();
      return v.project.engine === "done" && v;
    }, 15000);
    expect(events.indexOf("start T-002")).toBeGreaterThan(events.indexOf("allowed T-001"));
    expect(l.releases[0]).toMatchObject({ status: "released" });
    const audit = (await owner.get(`/api/audit`)).body.map((e: { action: string }) => e.action);
    expect(audit).toEqual(expect.arrayContaining(["checkpoint.decided_by_policy", "release.approved"]));
    askOn = null;
  });

  it("a gate that stops at the tests does not use up a round, and its decisions and repeated findings reach the next tasks", async () => {
    const id = (await owner.post(`/api/projects`, { key: "cedo", name: "Cedo" })).body.id as string;
    const base = `/api/projects/${id}`;
    const current = (await owner.get(`/api/machines`)).body.find((m: any) => m.id === machineId).project_ids;
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [...current, id] });
    await owner.put(`${base}/course`, { on: false });
    const decision = { question: "Cobra frete?", answer: "Sim" };
    gateScript = (label, round) =>
      label !== "M1.1"
        ? { findings: round === 1 ? [{ title: "README desatualizado", dimension: "docs", severity: "medium" }, { title: "README desatualizado", dimension: "docs", severity: "high" }] : [] }
        : round <= 2
          ? { tests_ok: false, more: { deferred: ["spec", "docs"], carried: round === 2 ? [{ id: "SPC-9", dimension: "spec", severity: "high", artifact: "code", title: "guardado" }] : [], decisions: [decision] } }
          : { findings: round < 5 ? [{ title: "CHANGELOG sem a tarefa", dimension: "docs" }] : [] };
    // Level 3: the engine approves the documents, and a gate's open decisions take the recommended option.
    await owner.post(`${base}/lifecycle/start`, { idea: "um projeto que falha cedo", autonomy: 3 });
    const l = await until(async () => {
      const v = await projectView(owner, base);
      return v.gates.some((g: any) => g.label === "M1.2" && g.round === 2) && v;
    }, 20000);
    // Three rounds of the strategy, plus the two that stopped before the auditors.
    expect(l.gates.filter((g: any) => g.label === "M1.1").map((g: any) => [g.round, g.passed])).toEqual([[1, false], [2, false], [3, false], [4, false], [5, true]]);
    expect(l.gates[0].reasons).toContain("os testes falharam");
    const inputs = async (type: string) => (await env.db.tx(id, (c) => c.query("SELECT input FROM steps WHERE project_id = $1 AND type = $2 ORDER BY created_at", [id, type]))).rows.map((r: any) => r.input);
    const gates = await inputs("qa_gate");
    expect(gates[1]).toMatchObject({ previousDeferred: ["spec", "docs"], decisions: [decision], askDecisions: false });
    expect(gates[2].previousFindings.map((f: any) => f.title)).toEqual(["guardado"]);
    const tasks = await inputs("implement_task");
    expect(tasks[0]).toMatchObject({ decisions: [], recurring: [] });
    expect(tasks.find((t: any) => t.task.title === "Fazer o build e os testes passarem").task.suite).toBe(true);
    // Documentation came back in two milestones in a row: from then on it is a rule.
    expect(tasks.find((t: any) => t.milestone.label === "M1.2" && t.task.kind === "fix")).toMatchObject({ decisions: [decision], recurring: [{ dimension: "docs", titles: ["README desatualizado", "CHANGELOG sem a tarefa"] }] });
  });

  /** Starts a project, approving its documents, until `ready`. */
  const build = async (key: string, autonomy: number, ready: () => boolean) => {
    const id = (await owner.post(`/api/projects`, { key, name: key })).body.id as string;
    const base = `/api/projects/${id}`;
    const current = (await owner.get(`/api/machines`)).body.find((m: any) => m.id === machineId).project_ids;
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [...current, id] });
    // One task at a time: only a paused task can let another one start.
    await owner.patch(`${base}/settings`, { parallel: 1 });
    gateScript = () => ({});
    events.length = 0;
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "uma loja que devolve o dinheiro", autonomy })).status).toBe(201);
    await until(async () => {
      if (ready()) return true;
      for (const { id: cp } of (await env.db.tx(id, (c) => c.query("SELECT id FROM checkpoints WHERE project_id = $1 AND status = 'open' AND kind = 'confirm'", [id]))).rows) await owner.post(`${base}/checkpoints/${cp}/decide`, { decision: "approve" });
      return false;
    }, 20000);
    const inputs = async () => (await env.db.tx(id, (c) => c.query("SELECT input FROM steps WHERE project_id = $1 AND type = 'implement_task' ORDER BY created_at", [id]))).rows.map((r: any) => r.input);
    return { id, base, inputs };
  };

  it("a task stops for a product decision, the others go on, and the next ones follow the answer", async () => {
    questionOn = "T-001";
    // T-003 does not depend on T-001: it starts while T-001 waits for the person.
    const { base, id, inputs } = await build("para", 2, () => events.includes("done T-003"));
    expect(events).not.toContain("done T-001");
    const step = (await env.db.tx(id, (c) => c.query("SELECT id FROM steps WHERE project_id = $1 AND stage_meta->>'key' = 'T-001'", [id]))).rows[0].id;
    const ask = (await owner.get(`${base}/steps/${step}`)).body.asks[0];
    expect(ask).toMatchObject({ kind: "question", answered: false, questions: [{ header: "Estorno" }] });
    expect((await owner.post(`${base}/steps/${step}/answers`, { askId: ask.askId, answers: { [ask.questions[0].question]: "Em 7 dias" } })).status).toBe(200);
    await until(() => events.includes("start T-002"), 15000);
    questionOn = null;
    expect(events).toContain("answer T-001: Em 7 dias");
    expect((await inputs()).find((i: any) => i.task.key === "T-002").decisions).toEqual([{ question: ask.questions[0].question, answer: "Em 7 dias" }]);
    // A person's answer is not one the AI gave for them.
    expect((await owner.get(`${base}/accuracy?days=7`)).body.answers).toEqual([]);
  });

  it("where the project decides alone, the recommended answer is kept, and a correction reaches the next tasks", async () => {
    questionOn = "T-001";
    let release = () => {};
    gateHold = new Promise((r) => (release = r)); // the second milestone starts only after the correction
    const { base, inputs } = await build("segue", 3, () => events.some((e) => e.startsWith("answer T-001")));
    questionOn = null;
    expect(events).toContain("answer T-001: Na hora");
    const { answers } = (await owner.get(`${base}/accuracy?days=7`)).body;
    expect(answers).toMatchObject([{ answer: "Na hora", corrected: null, task: "T-001", options: [{ label: "Na hora" }, { label: "Em 7 dias" }] }]);
    const path = `${base}/answers/${answers[0].askId}`;
    expect((await approver.put(path, { question: answers[0].question, answer: "Nunca" })).status).toBe(404);
    expect((await owner.put(path, { question: "outra", answer: "Nunca" })).status).toBe(404);
    expect((await owner.put(path, { question: answers[0].question, answer: "Em 7 dias" })).status).toBe(200);
    const after = (await owner.get(`${base}/accuracy?days=7`)).body;
    expect(after.answers[0].corrected).toBe("Em 7 dias");
    release();
    gateHold = null;
    const next = await until(async () => (await inputs()).find((i: any) => i.task.key === "T-004"), 15000);
    expect(next.decisions).toEqual([{ question: answers[0].question, answer: "Em 7 dias" }]);
  });
});
