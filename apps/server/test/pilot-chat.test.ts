/**
 * A message in the Pilot box: a one-off step outside the plan (no task, no release),
 * answered in the box. It runs on a stopped project, and a stopped project goes on
 * once Pilot did its part. With SHOTS=<dir>, also takes screenshots of the box.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, projectView, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();
const ok = (o: object) => ({ output: o });
const chats: any[] = [];

const fakes: Record<string, Executor> = {
  interview: async () => ok({ title: "App", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: async (c) => ok({ title: "doc", content_markdown: "# doc", summary: "s", ...((c.step.input as any).kind === "prd" ? { has_ui: false } : {}) }),
  review_artifact: async () => ok({ findings: [], summary: "" }),
  write_plan: async () => ok({ plan_markdown: "# Plano", releases: [{ title: "MVP", milestones: [{ title: "Base", tasks: [{ title: "Login" }] }] }] }),
  implement_task: async (c) => {
    const i = c.step.input as any;
    return ok({ summary: `fez ${i.task.title}`, commit: `c-${i.task.key}`, files: ["src/login.ts"], diff: "", baseBranch: "main" });
  },
  qa_gate: async () => ok({ hard_floor: { build_ok: true, tests_ok: true, secrets_found: false, evidence: "" }, exit_check: { passed: true, evidence: "" }, findings: [], summary: "", commands: {} }),
  release_review: async () => ok({ version: "0.1.0", review_markdown: "# Revisão", summary: "" }),
  pilot_chat: async (c) => {
    chats.push(c.step.input);
    c.emit("tool_use", "bash[Vê o estado do repositório]: git status");
    c.emit("tool_result", "ok");
    c.emit("tool_use", "bash[Remove o lock deixado por um git que parou]: rm .git/index.lock");
    c.emit("tool_result", "ok");
    c.emit("tool_use", "bash: git status");
    c.emit("tool_result", "ok");
    return ok({ answer_markdown: "Removi o `.git/index.lock`, que tinha ficado de um git que parou no meio. O `git status` agora funciona." });
  },
};

describe.skipIf(!pgUp || !agentBuilt())("the Pilot box", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, viewer: Client;
  const tunnels: AgentHandle[] = [];
  let machineId: string;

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

  it("answers in the box, outside the plan, and a stopped project goes on", { timeout: 60_000 }, async () => {
    const id = (await owner.post(`/api/projects`, { key: "app", name: "App" })).body.id as string;
    const base = `/api/projects/${id}`;
    await owner.put(`${base}/members/${(globalThis as any).viewerId}`, { roles: ["viewer"] });
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [id] });
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um app com login", presence: "unattended" })).status).toBe(201);
    await until(async () => (await projectView(owner, base)).openCheckpoint?.kind === "release", 20_000);
    const tasksBefore = (await projectView(owner, base)).plan.length;

    expect((await viewer.post(`${base}/chat`, { text: "oi" })).status).toBe(403);
    expect((await owner.post(`${base}/chat`, { text: " " })).status).toBe(400);

    const note = "Implementação: git add: fatal: Unable to create '/x/.git/index.lock': File exists.";
    // The checkpoint's own update may still be landing: stop the project once it has settled.
    await new Promise((r) => setTimeout(r, 800));
    await env.db.tx(id, (c) => c.query("UPDATE projects SET engine = 'blocked', engine_note = $2 WHERE id = $1", [id, note]));
    expect((await projectView(owner, base)).project.engine).toBe("blocked");
    const r = await owner.post(`${base}/chat`, { text: "Remova o lock do git", language: "pt-BR" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const step = await until(async () => {
      const s = (await owner.get(`${base}/steps/${r.body.stepId}`)).body;
      return s.state === "succeeded" && s;
    }, 15_000);
    expect(step).toMatchObject({ type: "pilot_chat", stage: "pilot_chat", output: { answer_markdown: expect.stringContaining("index.lock") } });
    expect(chats[0]).toMatchObject({ text: "Remova o lock do git", blocked: note, history: [] });
    // Pilot gets Auto Pilot's own state of the project: the folder and the agent's logs cannot show it.
    expect(chats[0].status).toMatch(/^Project: phase \w+, engine blocked/);
    // Not a task of the project, and the project is no longer stopped.
    const after = await until(async () => {
      const v = await projectView(owner, base);
      return v.project.engine !== "blocked" && v;
    }, 10_000);
    expect(after.plan.length).toBe(tasksBefore);

    // A follow-up carries the conversation so far.
    const r2 = await owner.post(`${base}/chat`, { text: "E agora?" });
    await until(async () => (await owner.get(`${base}/steps/${r2.body.stepId}`)).body.state === "succeeded", 15_000);
    expect(chats[1].history).toEqual([{ text: "Remova o lock do git", answer: expect.stringContaining("index.lock") }]);
    expect((await owner.get(`${base}/chat`)).body.items.map((s: any) => s.stepId)).toEqual([r.body.stepId, r2.body.stepId]);
    expect((await viewer.get(`${base}/chat`)).body.items).toEqual([]);
    await shoot(id);

    // "Nova conversa": the box empties and the next message starts without the earlier ones.
    expect((await viewer.post(`${base}/chat/clear`)).status).toBe(403);
    expect((await owner.post(`${base}/chat/clear`)).status).toBe(200);
    expect((await owner.get(`${base}/chat`)).body.items).toEqual([]);
    const r3 = await owner.post(`${base}/chat`, { text: "Começando de novo" });
    await until(async () => (await owner.get(`${base}/steps/${r3.body.stepId}`)).body.state === "succeeded", 15_000);
    expect(chats[2].history).toEqual([]);
    expect((await owner.get(`${base}/chat`)).body.items.map((s: any) => s.stepId)).toEqual([r3.body.stepId]);
  });

  it("guardrail: a task left in progress without a step stops with the reason", { timeout: 60_000 }, async () => {
    const id = (await owner.post(`/api/projects`, { key: "orfa", name: "Órfã" })).body.id as string;
    const base = `/api/projects/${id}`;
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: [id] });
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um app com login", presence: "unattended" })).status).toBe(201);
    await until(async () => (await projectView(owner, base)).openCheckpoint?.kind === "release", 20_000);
    await new Promise((r) => setTimeout(r, 800));
    const task = (await env.db.tx(id, (c) => c.query("SELECT id, key FROM tasks WHERE project_id = $1 LIMIT 1", [id]))).rows[0];
    // Its step ended long ago and the task never moved (a result the engine failed to store).
    await env.db.tx(id, async (c) => {
      await c.query("UPDATE tasks SET status = 'doing' WHERE id = $1", [task.id]);
      await c.query(
        `UPDATE steps SET state = 'failed', error = 'o servidor reiniciou durante o passo', finished_at = now() - interval '10 minutes', created_at = now()
          WHERE id = (SELECT id FROM steps WHERE project_id = $1 AND stage = 'implement' AND stage_meta->>'taskId' = $2 ORDER BY created_at DESC LIMIT 1)`,
        [id, String(task.id)],
      );
    });
    // Still within the grace period: nothing happens.
    expect(await srv.engine.reconcileTasks(60 * 60_000)).toBe(0);
    expect(await srv.engine.reconcileTasks()).toBe(1);
    const t = (await projectView(owner, base)).plan.find((x: any) => x.key === task.key);
    expect(t.status).toBe("blocked");
    expect(t.blockedReason).toMatch(/reiniciou/);

    // No step at all for a task in progress: it stops too, with the guardrail's own words.
    await env.db.tx(id, async (c) => {
      await c.query("UPDATE tasks SET status = 'doing', started_at = now() - interval '10 minutes' WHERE id = $1", [task.id]);
      await c.query("DELETE FROM steps WHERE project_id = $1 AND stage = 'implement' AND stage_meta->>'taskId' = $2", [id, String(task.id)]);
    });
    expect(await srv.engine.reconcileTasks()).toBe(1);
    const t2 = (await projectView(owner, base)).plan.find((x: any) => x.key === task.key);
    expect(t2.status).toBe("blocked");
    expect(t2.blockedReason).toMatch(/sem nenhum passo/);
    expect(await srv.engine.reconcileTasks()).toBe(0);

    // A task that changed more files than its record keeps (a whole dependency folder) is done, not stuck.
    const files = Array.from({ length: 1200 }, (_, i) => `node_modules/pkg${i}/index.js`);
    await env.db.tx(id, async (c) => {
      await c.query("UPDATE tasks SET status = 'doing', blocked_reason = NULL, started_at = now() - interval '10 minutes' WHERE id = $1", [task.id]);
      await c.query(
        `INSERT INTO steps (project_id, machine_id, type, stage, stage_meta, state, output, finished_at, created_at)
           VALUES ($1, $2, 'implement', 'implement', $3, 'succeeded', $4, now() - interval '10 minutes', now() - interval '11 minutes')`,
        [id, machineId, { taskId: task.id, key: task.key }, { summary: "feito", commit: "abc123", files }],
      );
    });
    expect(await srv.engine.reconcileTasks()).toBe(1);
    const t3 = (await projectView(owner, base)).plan.find((x: any) => x.key === task.key);
    expect(t3.status).toBe("done");
  });

  async function shoot(id: string) {
    const shots = process.env.SHOTS;
    if (!shots) return;
    const { chromium } = await import(process.env.PW_PATH || "playwright");
    const browser = await chromium.launch();
    const u = new URL(srv.base);
    const views = [
      { name: "claro", theme: "light", viewport: { width: 1280, height: 900 } },
      { name: "escuro", theme: "dark", viewport: { width: 1280, height: 900 } },
      { name: "celular", theme: "light", viewport: { width: 390, height: 800 } },
    ];
    for (const v of views) {
      const ctx = await browser.newContext({ viewport: v.viewport, deviceScaleFactor: 2, colorScheme: v.theme as any });
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: u.hostname, path: "/" })));
      const page = await ctx.newPage();
      page.on("pageerror", (e: Error) => console.log("PAGEERROR", e.message));
      await page.goto(`${srv.base}/#/p/${id}`);
      await page.locator("#appDock .dock-tab", { hasText: "Prompt" }).click({ timeout: 20_000 });
      await page.waitForSelector(".pilot-it", { timeout: 10_000 });
      await page.locator(".pilot-steps summary").first().click();
      await page.fill("#appDock .prompt-form textarea", "Por que a tarefa parou?");
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(shots, `chat-${v.name}.png`) });
      await ctx.close();
    }
    await browser.close();
  }
});
