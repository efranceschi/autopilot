/**
 * Day-to-day control: maintenance-only projects (issues and hotfixes without a
 * PRD), steering a task (retry with a note, done by hand, skip, edit, first),
 * editing a document by hand, and the on-call switch for developers.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { toolMode } from "../src/tool-mode.js";
import { canProject, projectActions } from "../src/permissions.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";
import { projectView } from "./helpers.js";

const pgUp = await postgresAvailable();
const ok = (o: object) => ({ output: o });
const interviews: any[] = [];
const built: { key: string; description: string; codeSearch?: boolean; ownTools?: string }[] = [];
let failLogin = true;

const fakes: Record<string, Executor> = {
  interview: async (c) => {
    interviews.push(c.step.input);
    return { output: { title: "Legado", brief_markdown: "# Brief", has_ui: false, codebase_markdown: "Node + Postgres", run_command: "npm run dev" }, usage: { costUsd: 1, durationMs: 10, turns: 1 } };
  },
  write_artifact: async (c) => ok({ title: "PRD", content_markdown: "# PRD v1", summary: "s", ...((c.step.input as any).kind === "prd" ? { has_ui: false } : {}) }),
  review_artifact: async () => ok({ findings: [], summary: "" }),
  write_plan: async () =>
    ok({
      plan_markdown: "# Plano",
      releases: [{ title: "MVP", milestones: [{ title: "Base", tasks: [{ title: "Login" }, { title: "Perfil", depends_on: ["Login"] }, { title: "Extra" }, { title: "Relatórios" }] }] }],
    }),
  implement_task: async (c) => {
    const t = (c.step.input as any).task;
    if (t.title === "Login" && failLogin) throw new Error("CONFLICT (content): Merge conflict in src/login.ts");
    built.push({ key: t.key, description: t.description, codeSearch: c.codeSearch, ownTools: c.ownTools });
    return ok({ summary: `fez ${t.title}`, commit: `c-${t.key}`, files: [] });
  },
  qa_gate: async () => ok({ hard_floor: { build_ok: true, tests_ok: true, secrets_found: false, evidence: "" }, exit_check: { passed: true, evidence: "" }, findings: [], summary: "", commands: {} }),
  release_review: async (c) => ok({ version: "0.1.0", review_markdown: "# Revisão", summary: "" }),
};

describe("on-call permissions", () => {
  it("lets developers authorize and unblock only when the project is on call", () => {
    expect(canProject(false, ["developer"], "authorize_sensitive")).toBe(false);
    expect(canProject(false, ["developer"], "resume")).toBe(false);
    expect(canProject(false, ["developer"], "authorize_sensitive", { oncall: true })).toBe(true);
    expect(canProject(false, ["developer"], "resume", { oncall: true })).toBe(true);
    expect(canProject(false, ["viewer"], "resume", { oncall: true })).toBe(false);
    expect(canProject(false, ["developer"], "manage_project", { oncall: true })).toBe(false);
    expect(projectActions(false, ["product_owner"])).toContain("resume");
  });
});

describe.skipIf(!pgUp || !agentBuilt())("day-to-day control", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, dev: Client;
  let devId: string;
  let machineId: string;
  const tunnels: AgentHandle[] = [];

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: fakes });
    owner = srv.client();
    await owner.signup("dono@example.com");
    dev = srv.client();
    devId = (await dev.signup("dev@example.com")).userId;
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

  const project = async (key: string) => {
    const id = (await owner.post(`/api/projects`, { key, name: key })).body.id as string;
    await owner.put(`/api/projects/${id}/members/${devId}`, { roles: ["developer"] });
    const ids = (await owner.get(`/api/machines`)).body.find((m: any) => m.id === machineId).projects?.map((p: any) => p.id) ?? [];
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [...ids, id] });
    return { id, base: `/api/projects/${id}` };
  };

  it("maintenance only: studies the code without asking, skips PRD and plan, and takes a hotfix on day one", async () => {
    const { base } = await project("legado");
    expect((await owner.post(`${base}/lifecycle/start`, { mode: "operate", presence: "supervised" })).status).toBe(201);
    const l = await until(async () => {
      const x = (await projectView(owner, base));
      return x.project.engine === "done" && x;
    }, 15000);
    expect(interviews.at(-1)).toMatchObject({ mode: "existing", autoAnswer: true });
    expect(l.project).toMatchObject({ phase: "stable", start_mode: "operate", engine_note: "Pronto para issues e hotfixes." });
    expect(l.project.settings.commands).toEqual({ run: "npm run dev" }); // the survey found how the app starts
    expect(l.stages.filter((s: any) => s.key !== "interview").every((s: any) => s.status === "skipped")).toBe(true);
    expect(l.artifacts.map((a: any) => a.kind)).toEqual(["brief"]);

    // A developer reports a critical bug: it becomes a hotfix at once. A scope change waits as standard (there is no PRD).
    expect((await dev.post(`${base}/issues`, { title: "Checkout quebra", kind: "bug", severity: "critical" })).body.class).toBe("expedite");
    expect((await dev.post(`${base}/issues`, { title: "Trocar o fluxo", kind: "change" })).body.class).toBe("standard");
    const h = await until(async () => {
      const x = (await projectView(owner, base));
      return x.openCheckpoint?.kind === "release" && x;
    }, 15000);
    expect(h.releases[0]).toMatchObject({ kind: "hotfix", status: "awaiting_approval" });
  });

  it("pauses a project: nothing new starts until it is resumed; quality preset changes in settings", async () => {
    const { id, base } = await project("pausa");
    expect((await dev.post(`${base}/lifecycle/pause`, {})).status).toBe(403);
    expect((await owner.post(`${base}/lifecycle/pause`, {})).status).toBe(200);
    expect((await owner.post(`${base}/lifecycle/start`, { mode: "operate", presence: "supervised" })).status).toBe(201);
    await new Promise((r) => setTimeout(r, 1500));
    let l = await projectView(owner, base);
    expect(l.project.settings.paused).toBeTruthy();
    expect(l.project.engine).not.toBe("done");
    expect((await owner.post(`${base}/lifecycle/unpause`)).status).toBe(200);
    l = await until(async () => {
      const x = await projectView(owner, base);
      return x.project.engine === "done" && x;
    }, 15000);
    expect(l.project.settings.paused).toBeUndefined();
    expect((await owner.patch(`${base}/settings`, { preset: "premium" })).status).toBe(200);
    expect((await projectView(owner, base)).project.quality_preset).toBe("premium");
    // Renaming keeps the key; who only develops cannot rename, and an empty name is refused.
    expect((await owner.patch(`${base}/settings`, { name: "  Novo nome  " })).status).toBe(200);
    expect((await owner.get(`/api/projects/${id}`)).body.name).toBe("Novo nome");
    expect((await owner.patch(`${base}/settings`, { name: " " })).status).toBe(400);
  });

  it("lets a developer steer blocked tasks, and on call unblock the project", async () => {
    const { id, base } = await project("steer");
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um app com login", presence: "unattended" })).status).toBe(201);
    let l = await until(async () => {
      const x = (await projectView(owner, base));
      return x.project.engine === "blocked" && x.plan.some((t: any) => t.status === "blocked") && x;
    }, 15000);
    const key = (title: string) => l.plan.find((t: any) => t.title === title).key as string;
    const [login, perfil, extra, rel] = ["Login", "Perfil", "Extra", "Relatórios"].map(key);

    // What the page may show: the developer runs steps but cannot unblock or authorize, until the project is on call.
    expect((await dev.get(`/api/projects/${id}`)).body.myActions).toEqual(["view", "comment", "answer_questions", "run_steps"]);
    expect((await dev.post(`${base}/lifecycle/resume`)).status).toBe(403);
    expect((await owner.patch(`${base}/settings`, { oncall: true })).status).toBe(200);
    expect((await dev.get(`/api/projects/${id}`)).body.myActions).toEqual(expect.arrayContaining(["authorize_sensitive", "resume"]));

    // Edit and prioritize only touch open tasks; a done task refuses.
    expect((await dev.post(`${base}/tasks/${extra}/action`, { action: "edit", title: "Extra" })).status).toBe(409);
    expect((await dev.post(`${base}/tasks/${login}/action`, { action: "edit", description: "Login com e-mail e senha" })).status).toBe(200);

    // Retry with a note: the task runs again with the note and the project goes on.
    failLogin = false;
    expect((await dev.post(`${base}/tasks/${login}/action`, { action: "retry", note: "resolvi o conflito na release, use a versão nova" })).status).toBe(200);
    l = await until(async () => {
      const x = (await projectView(owner, base));
      return x.plan.find((t: any) => t.key === perfil)?.status === "done" && x;
    }, 15000);
    expect(built.findLast((b) => b.key === login)!.description).toBe("Login com e-mail e senha\n\nNota de quem pediu de novo: resolvi o conflito na release, use a versão nova");
    // The agent said it has the code index, so its runs get it (the project did not turn it off).
    expect(built.every((b) => b.codeSearch === true)).toBe(true);
    // Auto Pilot's own tools, with restricted bash unless the project chose otherwise, and only on an agent that has them.
    expect(built.every((b) => b.ownTools === "strict")).toBe(true);
    const mode = () => env.db.tx(base.split("/").pop()!, (c) => toolMode(c, base.split("/").pop()!, machineId));
    expect((await owner.patch(`${base}/settings`, { tools: { mode: "tudo" } })).status).toBe(400);
    expect((await owner.patch(`${base}/settings`, { tools: { mode: "guide" } })).status).toBe(400);
    expect((await owner.patch(`${base}/settings`, { tools: { mode: "off" } })).status).toBe(200);
    expect(await mode()).toBeUndefined();
    expect((await owner.patch(`${base}/settings`, { tools: { mode: "strict" } })).status).toBe(200);
    expect(await mode()).toBe("strict");
    await env.db.pool.query(`UPDATE machines SET info = info || '{"tools": false}' WHERE id = $1`, [machineId]);
    expect(await mode()).toBeUndefined();
    await env.db.pool.query(`UPDATE machines SET info = info || '{"tools": true}' WHERE id = $1`, [machineId]);
    void rel;
  });

  it("skips and marks tasks done by hand, prioritizes, and edits documents", async () => {
    const { base } = await project("manual");
    failLogin = true;
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um app com login", presence: "unattended" })).status).toBe(201);
    let l = await until(async () => {
      const x = (await projectView(owner, base));
      return x.project.engine === "blocked" && x.plan.some((t: any) => t.status === "blocked") && x;
    }, 15000);
    const key = (title: string) => l.plan.find((t: any) => t.title === title).key as string;
    // Login done by hand: Perfil (which depends on it) runs; the project goes on to the release.
    expect((await dev.post(`${base}/tasks/${key("Login")}/action`, { action: "done", note: "feito à mão em release/R1" })).status).toBe(200);
    l = await until(async () => {
      const x = (await projectView(owner, base));
      return x.openCheckpoint?.kind === "release" && x;
    }, 15000);
    expect(l.plan.find((t: any) => t.title === "Login")).toMatchObject({ status: "done" });
    expect(l.plan.find((t: any) => t.title === "Perfil")).toMatchObject({ status: "done" });

    // Documents: the product owner edits the PRD by hand (a new version); a developer cannot.
    expect((await dev.put(`${base}/artifacts/prd`, { content: "# PRD editado" })).status).toBe(403);
    expect((await owner.put(`${base}/artifacts/prd`, { content: "# PRD editado" })).body.version).toBe(2);
    expect((await owner.get(`${base}/artifacts/prd/2`)).body).toMatchObject({ content: "# PRD editado", title: "PRD", summary: "Editado à mão." });
    expect((await owner.put(`${base}/artifacts/plan`, { content: "x" })).status).toBe(404);
  });

  it("skips a blocked task and puts another first", async () => {
    const { base } = await project("skip");
    failLogin = true;
    built.length = 0;
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um app com login", presence: "unattended", })).status).toBe(201);
    let l = await until(async () => {
      const x = (await projectView(owner, base));
      return x.project.engine === "blocked" && x.plan.some((t: any) => t.status === "blocked") && x;
    }, 15000);
    const key = (title: string) => l.plan.find((t: any) => t.title === title).key as string;
    expect((await dev.post(`${base}/tasks/${key("Login")}/action`, { action: "skip", note: "fora do escopo" })).status).toBe(200);
    l = await until(async () => {
      const x = (await projectView(owner, base));
      return x.openCheckpoint?.kind === "release" && x;
    }, 15000);
    expect(l.plan.find((t: any) => t.title === "Login").status).toBe("skipped");
    expect(l.plan.find((t: any) => t.title === "Perfil").status).toBe("done"); // its dependency was settled by skipping
  });

  it("stops at the spending limit until a person raises it, and changes presence later", async () => {
    const { base } = await project("orcamento");
    expect((await owner.patch(`${base}/settings`, { budget: { limitUsd: 0.5 } })).status).toBe(200);
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um app com login", presence: "supervised" })).status).toBe(201);
    let l = await until(async () => {
      const x = (await projectView(owner, base));
      return x.project.engine === "blocked" && x;
    }, 15000);
    expect(l.project.engine_note).toBe("O orçamento de US$ 0,50 foi atingido (gasto: US$ 1,00). Aumente o limite em Configurações e continue.");
    expect(l.stages.find((s: any) => s.key === "prd").status).toBe("pending");

    // Raise the limit and switch to unattended: it goes on by itself up to the release.
    expect((await owner.patch(`${base}/settings`, { budget: { limitUsd: 100 }, presence: "unattended" })).status).toBe(200);
    expect((await owner.post(`${base}/lifecycle/resume`)).status).toBe(200);
    l = await until(async () => {
      const x = (await projectView(owner, base));
      return x.stages.find((s: any) => s.key === "prd").status === "done" && x;
    }, 15000);
    expect(l.project.presence).toBe("unattended");
  });
});
