/**
 * A task that conflicts with what was already integrated is resolved in the
 * browser: the server reads the conflict side by side from the project's
 * agent and integrates the person's choices, then the construction goes on.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";
import { projectView } from "./helpers.js";

const pgUp = await postgresAvailable();
const ok = (o: object) => ({ output: o });
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** The workspace as a concurrent integration leaves it: release/R1 and task/T-001 changed the same line. */
function conflictingRepo(ws: string) {
  mkdirSync(ws, { recursive: true });
  sh(ws, "init", "-q", "-b", "main");
  sh(ws, "config", "user.email", "dev@example.com");
  sh(ws, "config", "user.name", "Dev");
  writeFileSync(join(ws, "main.py"), "import os\n\ndef hello():\n    return 'oi'\n");
  sh(ws, "add", "-A");
  sh(ws, "commit", "-qm", "inicial");
  sh(ws, "branch", "release/R1");
  sh(ws, "checkout", "-q", "-b", "task/T-001");
  writeFileSync(join(ws, "main.py"), "import os\n\ndef hello():\n    return 'olá, mundo'\n");
  sh(ws, "commit", "-qam", "T-001");
  sh(ws, "checkout", "-q", "release/R1");
  writeFileSync(join(ws, "main.py"), "import os\n\ndef hello():\n    return 'hello'\n");
  sh(ws, "commit", "-qam", "outra tarefa");
  sh(ws, "checkout", "-q", "main");
}

const fakes: Record<string, Executor> = {
  interview: async () => ok({ title: "App", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: async (c) => ok({ title: "doc", content_markdown: "# doc", summary: "s", ...((c.step.input as any).kind === "prd" ? { has_ui: false } : {}) }),
  review_artifact: async () => ok({ findings: [], summary: "" }),
  write_plan: async () => ok({ plan_markdown: "# Plano", releases: [{ title: "MVP", milestones: [{ title: "Base", tasks: [{ title: "Saudação" }] }] }] }),
  implement_task: async (c) => {
    conflictingRepo(c.cwd);
    throw new Error("conflito ao integrar task/T-001 em release/R1: CONFLICT (content): Merge conflict in main.py");
  },
  qa_gate: async () => ok({ hard_floor: { build_ok: true, tests_ok: true, secrets_found: false, evidence: "" }, exit_check: { passed: true, evidence: "" }, findings: [], summary: "", commands: {} }),
  release_review: async () => ok({ version: "0.1.0", review_markdown: "# Revisão", summary: "" }),
};

describe.skipIf(!pgUp || !agentBuilt())("resolving a conflict in the UI", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, viewer: Client;
  let machineId: string;
  const tunnels: AgentHandle[] = [];

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: fakes });
    owner = srv.client();
    await owner.signup("dono@example.com");
    viewer = srv.client();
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

  it("shows both versions and integrates the person's choice", async () => {
    const id = (await owner.post(`/api/projects`, { key: "app", name: "App" })).body.id as string;
    const base = `/api/projects/${id}`;
    await owner.put(`${base}/members/${(globalThis as any).viewerId}`, { roles: ["viewer"] });
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [id] });
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um app que diz olá", presence: "unattended" })).status).toBe(201);
    await until(async () => (await projectView(owner, base)).plan.some((t: any) => t.key === "T-001" && t.status === "blocked"), 15000);
    expect((await projectView(owner, base)).project.engine).toBe("blocked");

    const c = (await viewer.get(`${base}/tasks/T-001/conflict`)).body;
    expect(c.files).toEqual([
      {
        path: "main.py", kind: "content", ours: true, theirs: true,
        segments: [{ same: ["import os", "", "def hello():"] }, { ours: ["    return 'hello'"], base: ["    return 'oi'"], theirs: ["    return 'olá, mundo'"] }, { same: [""] }],
      },
    ]);
    const choice = { target: c.target, source: c.source, files: [{ path: "main.py", content: "import os\n\ndef hello():\n    return 'olá, mundo'\n" }] };
    expect((await viewer.post(`${base}/tasks/T-001/resolve`, choice)).status).toBe(403);
    expect((await owner.post(`${base}/tasks/T-001/resolve`, { ...choice, target: "0".repeat(40) })).status).toBe(409);
    expect((await owner.post(`${base}/tasks/T-001/resolve`, { ...choice, files: [{ path: "../x", content: "" }] })).status).toBe(400);
    expect((await owner.post(`${base}/tasks/T-001/resolve`, choice)).status).toBe(200);

    const l = (await projectView(owner, base));
    expect(l.plan.find((t: any) => t.key === "T-001")).toMatchObject({ status: "done", blockedReason: null });
    expect(l.project.engine).not.toBe("blocked");
    const ch = (await owner.get(`${base}/tasks/T-001/changes`)).body;
    expect(ch.files).toEqual(["main.py"]);
    expect(ch.diff).toContain("+    return 'olá, mundo'");
    expect((await owner.post(`${base}/tasks/T-001/resolve`, choice)).status).toBe(409); // not blocked anymore
  });
});
