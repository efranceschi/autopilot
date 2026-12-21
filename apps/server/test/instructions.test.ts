/** "Diga ao Pilot o que fazer": a person's own request becomes a task, or an issue when no release is being built. */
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

    // A stopped project goes on when someone asks for work (the same as Retomar).
    const note = "git add: fatal: Unable to create '/x/.git/index.lock': File exists.";
    await new Promise((r) => setTimeout(r, 800));
    await env.db.tx(id, (c) => c.query("UPDATE projects SET engine = 'blocked', engine_note = $2 WHERE id = $1", [id, note]));
    expect((await projectView(owner, base)).project.engine).toBe("blocked");
    expect((await dev.post(`${base}/instructions`, { text: "Remova o lock do git" })).status).toBe(201);
    const after = (await projectView(owner, base)).project;
    expect(after.engine).not.toBe("blocked");
    expect(after.engine_note ?? "").not.toContain("index.lock");
    await shoot(id);
  });

  /** With SHOTS=<dir>: the Prompt tab on the overview, closed and open, light, dark and on a phone. */
  async function shoot(id: string) {
    const shots = process.env.SHOTS;
    if (!shots) return;
    const { chromium } = await import(process.env.PW_PATH || "playwright");
    const browser = await chromium.launch();
    const u = new URL(srv.base);
    const views = [
      { name: "claro", theme: "light", viewport: { width: 1280, height: 860 } },
      { name: "escuro", theme: "dark", viewport: { width: 1280, height: 860 } },
      { name: "celular", theme: "light", viewport: { width: 390, height: 780 } },
    ];
    for (const v of views) {
      const ctx = await browser.newContext({ viewport: v.viewport, deviceScaleFactor: 2, colorScheme: v.theme as any });
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: u.hostname, path: "/" })));
      const page = await ctx.newPage();
      page.on("pageerror", (e: Error) => console.log("PAGEERROR", e.message));
      await page.goto(`${srv.base}/#/p/${id}`);
      await page.waitForSelector("#appDock:not([hidden])", { timeout: 20_000 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(shots, `${v.name}-fechado.png`) });
      await page.locator("#appDock .dock-tab", { hasText: "Prompt" }).click();
      await page.fill("#appDock .prompt-form textarea", "Remova o lock do git e continue");
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(shots, `${v.name}-aberto.png`) });
      await ctx.close();
    }
    await browser.close();
  }
});
