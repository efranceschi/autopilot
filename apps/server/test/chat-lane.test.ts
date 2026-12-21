/**
 * A message to Capt. Tom while the server and the agent are full: it is answered at once, in the
 * chat's own places. When those are taken too, the message says what it waits for and about how long.
 * With SHOTS=<dir>, also takes screenshots of the box.
 */
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();

/** Runs until the test lets it go. */
const open = new Map<string, () => void>();
const gated =
  (name: (input: any) => string, output: object): Executor =>
  async (ctx) => {
    await new Promise<void>((resolve, reject) => {
      open.set(name(ctx.step.input), resolve);
      ctx.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
    });
    return { output };
  };
const finish = async (name: string) => (await until(async () => open.get(name)))();

describe.skipIf(!pgUp || !agentBuilt())("the chat's own places", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  let base: string;
  let id: string;
  let agent: AgentHandle;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, {
      executors: { echo: gated((i) => i.description, {}), pilot_chat: gated((i) => i.text, { answer_markdown: "Está tudo certo." }) },
      maxConcurrentSteps: 1,
    });
    owner = srv.client();
    await owner.signup("dono@example.com");
    id = (await owner.post(`/api/projects`, { key: "conversa", name: "Conversa" })).body.id;
    base = `/api/projects/${id}`;
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    agent = await pairAgent(srv.base, code, realpathSync(mkdtempSync(join(tmpdir(), "ap-chat-"))));
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
    await owner.put(`/api/machines/${agent.agentId}/parallel`, { maxParallel: 1 });
    await env.db.tx(id, (c) => c.query("UPDATE projects SET engine = 'running', idea = 'x', lifecycle_started_at = now() WHERE id = $1", [id]));
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
  });
  afterAll(async () => {
    agent?.stop();
    await srv?.app.close();
    await env?.drop();
  });

  const step = (stepId: string) => owner.get(`${base}/steps/${stepId}`).then((r) => r.body);
  const say = async (text: string) => {
    const r = await owner.post(`${base}/chat`, { text });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.stepId as string;
  };
  const done = (stepId: string) => until(async () => (await step(stepId)).state === "succeeded");

  it("answers while the server and the agent are full, and only the chat's line makes a message wait", { timeout: 90_000 }, async () => {
    const work = async (description: string) => (await owner.post(`${base}/steps`, { type: "echo", input: { description }, machineId: agent.agentId })).body.stepId as string;
    const running = await work("tarefa 1");
    await until(async () => open.has("tarefa 1"));
    const next = await work("tarefa 2");
    await until(async () => (await step(next)).live.line);

    // Answered with the first step still running and the second still in line.
    const first = await say("O que está rodando?");
    await finish("O que está rodando?");
    await done(first);
    expect((await step(running)).state).toBe("dispatched");
    expect((await step(next)).live.line).toMatchObject({ position: 1, running: 1, capacity: 1 });
    expect(srv.relay.slots.busy).toBe(1);

    // Two answers under way: the third says it waits for one of them, and starts when it ends.
    const a = await say("Pergunta A");
    const b = await say("Pergunta B");
    await until(async () => open.has("Pergunta A") && open.has("Pergunta B"));
    const c = await say("Pergunta C");
    const waiting = await until(async () => {
      const s = await step(c);
      return s.live.line && s;
    });
    expect(waiting.live.line).toEqual({ position: 1, running: 2, capacity: 2, chat: true, waitSec: expect.any(Number) });
    const page = await openBox();
    await page?.waitForText("Aguardando outra resposta do Cap. Tom terminar");
    await page?.shot("aguardando");
    await finish("Pergunta A");
    await until(async () => open.has("Pergunta C"));
    expect((await step(c)).live.line).toBeNull();
    // The open box follows it: no longer in line.
    await page?.waitForNoText("Aguardando outra resposta");
    await page?.shot("respondendo");
    await finish("Pergunta B");
    await finish("Pergunta C");
    await Promise.all([a, b, c].map(done));
    await page?.close();

    // The chat gave no place away: the project's line goes on as before.
    expect((await step(next)).live.line).toMatchObject({ position: 1 });
    await finish("tarefa 1");
    await finish("tarefa 2");
    await done(next);
  });

  async function openBox() {
    const shots = process.env.SHOTS;
    if (!shots) return null;
    const { chromium } = await import(process.env.PW_PATH || "playwright");
    const browser = await chromium.launch();
    const u = new URL(srv.base);
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: u.hostname, path: "/" })));
    await ctx.addInitScript(() => localStorage.setItem("autopilot.lang", "pt-BR"));
    const page = await ctx.newPage();
    page.on("pageerror", (e: Error) => console.log("PAGEERROR", e.message));
    await page.goto(`${srv.base}/#/p/${id}`);
    // The first visit's welcome covers the page.
    const welcome = page.locator("dialog.welcome-dialog");
    await welcome.waitFor({ timeout: 5_000 }).catch(() => {});
    await page.evaluate(() => (document.querySelector("dialog.welcome-dialog") as any)?.close());
    await page.locator("#appDock .dock-tab", { hasText: "Prompt" }).click({ timeout: 20_000 });
    const text = page.locator("#appDock .prompt-log");
    return {
      waitForText: (t: string) => text.getByText(t).first().waitFor({ timeout: 10_000 }),
      waitForNoText: (t: string) => text.getByText(t).first().waitFor({ state: "detached", timeout: 10_000 }),
      shot: (name: string) => page.waitForTimeout(500).then(() => page.screenshot({ path: join(shots, `${name}.png`) })),
      close: () => browser.close(),
    };
  }
});
