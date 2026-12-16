/** "Diga ao Claude o que fazer": a person's own request becomes a task, or an issue when no release is being built. */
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

describe.skipIf(!pgUp || !agentBuilt())("requests to Claude", () => {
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

  it("builds the request as a task of the release, and queues it as an issue while a release waits", async () => {
    const id = (await owner.post(`/api/projects`, { key: "app", name: "App" })).body.id as string;
    const base = `/api/projects/${id}`;
    await owner.put(`${base}/members/${(globalThis as any).devId}`, { roles: ["developer"] });
    await owner.put(`${base}/members/${(globalThis as any).viewerId}`, { roles: ["viewer"] });
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [id] });
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um app com login", presence: "unattended" })).status).toBe(201);

    await until(async () => (await projectView(owner, base)).plan.some((t: any) => t.key === "T-001" && t.status === "done"), 15000);
    expect((await viewer.post(`${base}/instructions`, { text: "atualize o README" })).status).toBe(403);
    expect((await dev.post(`${base}/instructions`, { text: "a" })).status).toBe(400);
    const r = await dev.post(`${base}/instructions`, { text: "Atualize o README com como rodar\nInclua o .service" });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ task: "T-002", queued: false });

    openGate();
    const l = await until(async () => {
      const x = (await projectView(owner, base));
      return x.openCheckpoint?.kind === "release" && x;
    }, 15000);
    const t = l.plan.find((x: any) => x.key === "T-002");
    expect(t).toMatchObject({ status: "done", instruction: true, title: "Atualize o README com como rodar", summary: "fez Atualize o README com como rodar" });
    expect(t.description).toContain("Inclua o .service");
    expect(t.description).toContain("não altere arquivos");

    // A release waiting for approval: the request waits in the queue as an issue.
    const q = await dev.post(`${base}/instructions`, { text: "Explique como o login funciona" });
    expect(q.status).toBe(201);
    expect(q.body).toMatchObject({ issue: "I-001", queued: true });
  });
});
