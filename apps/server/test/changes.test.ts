/**
 * Reviewing what tasks changed: the diff each task stores, the base branch the
 * project learns, and a change asked from a diff becoming a fix task.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";
import { projectView } from "./helpers.js";

const pgUp = await postgresAvailable();
const ok = (o: object) => ({ output: o });
let openGate!: () => void;
const gateHeld = new Promise<void>((r) => (openGate = r));
const implemented: string[] = [];

const fakes: Record<string, Executor> = {
  interview: async () => ok({ title: "App", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: async (c) => ok({ title: "doc", content_markdown: "# doc", summary: "s", ...((c.step.input as any).kind === "prd" ? { has_ui: false } : {}) }),
  review_artifact: async () => ok({ findings: [], summary: "" }),
  write_plan: async () => ok({ plan_markdown: "# Plano", releases: [{ title: "MVP", milestones: [{ title: "Base", tasks: [{ title: "Login" }] }] }] }),
  implement_task: async (c) => {
    const i = c.step.input as any;
    implemented.push(`${i.task.key} ${i.baseBranch ?? "-"}`);
    return ok({
      summary: `fez ${i.task.title}`,
      commit: `c-${i.task.key}`,
      files: ["src/login.ts"],
      diff: "diff --git a/src/login.ts b/src/login.ts\n+export const login = 1;\n",
      baseBranch: "trunk",
    });
  },
  qa_gate: async (c) => {
    if ((c.step.input as any).milestone.label === "M1.1") await gateHeld;
    return ok({ hard_floor: { build_ok: true, tests_ok: true, secrets_found: false, evidence: "" }, exit_check: { passed: true, evidence: "" }, findings: [], summary: "", commands: {} });
  },
  release_review: async () => ok({ version: "0.1.0", review_markdown: "# Revisão", summary: "" }),
};

describe.skipIf(!pgUp || !agentBuilt())("task changes and adjustments", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, dev: Client, viewer: Client;
  let machineId: string;
  const tunnels: AgentHandle[] = [];

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: fakes });
    owner = srv.client();
    await owner.signup("dono@example.com");
    dev = srv.client();
    viewer = srv.client();
    (globalThis as any).devId = (await dev.signup("dev@example.com")).userId;
    (globalThis as any).viewerId = (await viewer.signup("leitor@example.com")).userId;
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

  it("keeps each task's diff, learns the base branch and turns a review note into a fix task", async () => {
    const id = (await owner.post(`/api/projects`, { key: "app", name: "App" })).body.id as string;
    const base = `/api/projects/${id}`;
    await owner.put(`${base}/members/${(globalThis as any).devId}`, { roles: ["developer"] });
    await owner.put(`${base}/members/${(globalThis as any).viewerId}`, { roles: ["viewer"] });
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [id] });
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um app com login", presence: "unattended" })).status).toBe(201);

    // T-001 is built; the gate of M1.1 is held.
    await until(async () => (await projectView(owner, base)).plan.some((t: any) => t.key === "T-001" && t.status === "done"), 15000);
    const ch = (await viewer.get(`${base}/tasks/T-001/changes`)).body;
    expect(ch).toMatchObject({ key: "T-001", files: ["src/login.ts"], summary: "fez Login" });
    expect(ch.diff).toContain("+export const login = 1;");
    expect((await viewer.get(`${base}/tasks/T-999/changes`)).status).toBe(404);
    expect((await projectView(owner, base)).project.settings.baseBranch).toBe("trunk");

    // A reader cannot ask for changes; a developer can.
    expect((await viewer.post(`${base}/tasks/T-001/adjust`, { note: "trate senha vazia" })).status).toBe(403);
    const adj = await dev.post(`${base}/tasks/T-001/adjust`, { note: "trate senha vazia\nsrc/login.ts:1" });
    expect(adj.status).toBe(201);
    expect(adj.body.key).toBe("T-002");

    openGate();
    const l = await until(async () => {
      const x = (await projectView(owner, base));
      return x.openCheckpoint?.kind === "release" && x;
    }, 15000);
    const fix = l.plan.find((t: any) => t.key === "T-002");
    expect(fix).toMatchObject({ kind: "fix", status: "done", milestone: "Ajustes da release R1" });
    expect(fix.title).toBe("Ajuste em T-001: trate senha vazia");
    // The next task already used the learned base branch.
    expect(implemented).toEqual(["T-001 -", "T-002 trunk"]);

    // Waiting for approval: changes go through the approver's rejection instead.
    const late = await dev.post(`${base}/tasks/T-001/adjust`, { note: "mais uma coisa" });
    expect(late.status).toBe(409);
    expect(late.body.error).toMatch(/rejeit/);

    // The release's changes are read live from the agent; this workspace is not a repository yet.
    const rel = await owner.get(`${base}/releases/${l.releases[0].id}/changes`);
    expect(rel.status).toBe(409);
  });
});
