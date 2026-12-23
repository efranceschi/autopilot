/**
 * The task's dialog while its execution runs, with "Detalhado" on: the switch changes the open dialog,
 * new lines show up by themselves, and what was sent while the page had no connection (or one that died
 * without a word) shows up when it is back. Needs a browser: PW_PATH says where Playwright is.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor, StepContext } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();
const ok = (o: object) => ({ output: o });
let run: StepContext | null = null;
let finish: (o: { output: object }) => void = () => {};
const executors: Record<string, Executor> = {
  interview: async () => ok({ title: "Inventário", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: async (c) => ok({ title: "doc", content_markdown: "# doc", summary: "s", ...((c.step.input as any).kind === "prd" ? { has_ui: false } : {}) }),
  review_artifact: async () => ok({ findings: [], summary: "" }),
  write_plan: async () => ok({ plan_markdown: "# Plano", releases: [{ title: "MVP", milestones: [{ title: "Base", tasks: [{ title: "Carregar o inventário" }] }] }] }),
  implement_task: async (c) => {
    for (let i = 0; i < 60; i++) c.emit("tool_use", `bash: echo inicio-${i}`);
    run = c;
    return new Promise((r) => (finish = r));
  },
};

describe("the page's connection", () => {
  it.skipIf(!pgUp)("answers a page that asks for a sign of life", async () => {
    const env = await freshDatabase();
    const srv = await startServer(env.db, {});
    try {
      const owner = srv.client();
      await owner.signup("dono@example.com");
      const { default: WebSocket } = await import("ws");
      const ws = new WebSocket(`${srv.base.replace(/^http/, "ws")}/v1/ui`, { headers: { cookie: [...owner.cookies].map(([k, v]) => `${k}=${v}`).join("; ") } });
      const got = new Promise<string>((res, rej) => { ws.on("message", (m) => String(m).includes("pong") && res(String(m))); ws.on("error", rej); });
      ws.on("open", () => ws.send('{"type":"ping"}'));
      expect(JSON.parse(await got)).toEqual({ type: "pong" });
      ws.close();
    } finally { await srv.app.close(); await env.drop(); }
  });
});

describe.skipIf(!pgUp || !agentBuilt() || !process.env.PW_PATH)("a task's execution, live in its dialog", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, agent: AgentHandle;
  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors });
    owner = srv.client();
    await owner.signup("dono@example.com");
    agent = await pairAgent(srv.base, (await owner.post(`/api/pairing-codes`)).body.code, mkdtempSync(join(tmpdir(), "ap-live-")));
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
  });
  afterAll(async () => {
    finish(ok({ summary: "", tests: "ok" }));
    agent?.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("follows the run in the detailed mode, also after losing the connection", async () => {
    const id = (await owner.post(`/api/projects`, { key: "inv", name: "Inventário" })).body.id as string;
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
    expect((await owner.post(`/api/projects/${id}/lifecycle/start`, { idea: "um inventário", presence: "unattended" })).status).toBe(201);
    const c = (await until(async () => run, 30_000))!;

    const { chromium } = await import(process.env.PW_PATH!);
    const browser = await chromium.launch();
    try {
      const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: new URL(srv.base).hostname, path: "/" })));
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e: Error) => errors.push(e.message));
      const shows = (text: string, timeout = 5_000) => page.waitForFunction((t: string) => document.querySelector("#taskDialog[open] [data-console]")?.textContent?.includes(t), text, { timeout });

      await page.goto(`${srv.base}/#/p/${id}/task/T-001`);
      await page.waitForSelector("#taskDialog[open] [data-visual]");
      // The switch changes the dialog that is open, and keeps the focus.
      await page.click("#taskDialog .switch");
      await shows("inicio-59");
      expect(await page.evaluate(() => document.activeElement?.matches("#taskDialog .switch"))).toBe(true);
      c.emit("tool_use", "bash: echo ao-vivo");
      await shows("ao-vivo");

      // Scrolled up to read: a redraw of the page leaves the console where it is.
      await page.evaluate(() => { document.querySelector("#taskDialog [data-console]")!.scrollTop = 40; });
      await page.waitForFunction(() => (document.querySelector("#taskDialog [data-console]") as HTMLElement).dataset.follow === "0");
      await page.evaluate("renderProject(true)");
      await page.waitForTimeout(100);
      expect(await page.evaluate(() => document.querySelector("#taskDialog [data-console]")!.scrollTop)).toBe(40);

      // The connection drops: what was sent meanwhile shows up when it is back.
      await page.evaluate("state.ws.close()");
      await page.waitForFunction("state.ws.readyState === 3");
      c.emit("tool_use", "bash: echo sem-conexao");
      await shows("sem-conexao", 10_000);

      // It dies without a word: the page notices by itself.
      await page.evaluate("state.ws.onmessage = null; checkPulse()");
      c.emit("tool_use", "bash: echo conexao-morta");
      await shows("conexao-morta", 15_000);
      c.emit("tool_use", "bash: echo de-volta");
      await shows("de-volta");
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  }, 90_000);
});
