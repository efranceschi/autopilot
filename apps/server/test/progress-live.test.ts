/**
 * What the pages show while Claude writes a document and nothing reaches the log.
 * Needs a browser: PW_PATH says where Playwright is.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor, StepContext } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();
let run: StepContext | null = null;
let finish: (o: { output: object }) => void = () => {};
const executors: Record<string, Executor> = {
  interview: async (c) => {
    run = c;
    return new Promise((r) => (finish = r));
  },
};

describe.skipIf(!pgUp || !agentBuilt() || !process.env.PW_PATH)("a document being written, on the page", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, agent: AgentHandle;
  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors });
    owner = srv.client();
    await owner.signup("dono@example.com");
    agent = await pairAgent(srv.base, (await owner.post(`/api/pairing-codes`)).body.code, mkdtempSync(join(tmpdir(), "ap-progress-")));
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
  });
  afterAll(async () => {
    run?.signal.aborted || finish({ output: {} });
    agent?.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("says it thinks, then how many words it wrote, also to a page that opens in the middle", async () => {
    const id = (await owner.post(`/api/projects`, { key: "inv", name: "Inventário" })).body.id as string;
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
    expect((await owner.post(`/api/projects/${id}/lifecycle/start`, { idea: "um inventário", presence: "unattended" })).status).toBe(201);
    const c = (await until(async () => run, 30_000))!;
    const { chromium } = await import(process.env.PW_PATH!);
    const browser = await chromium.launch();
    try {
      const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 2 });
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: new URL(srv.base).hostname, path: "/" })));
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e: Error) => errors.push(e.message));
      const shows = (text: string) => page.waitForFunction((t: string) => [...document.querySelectorAll<HTMLElement>("[data-progress]")].some((el) => !el.hidden && el.textContent === t), text, { timeout: 10_000 });
      await page.goto(`${srv.base}/#/p/${id}`);
      await page.locator("dialog[open] button", { hasText: "Let's go" }).click();
      await shows("Starting…");
      const since = Date.now();
      c.progress!({ phase: "thinking", words: 0, since });
      await shows("Thinking…");
      c.progress!({ phase: "writing", words: 0, since });
      await shows("Writing…");
      await page.waitForTimeout(1100);
      c.progress!({ phase: "writing", words: 1240, since });
      await shows("Writing… 1,240 words");
      if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
      await page.reload();
      await shows("Writing… 1,240 words");
      // With actions in the story, a thought shows only when it lasts.
      c.progress!(null);
      c.emit("tool_use", "read: README.md");
      c.emit("tool_result", "ok");
      await page.waitForSelector("[data-visual] .tl-item");
      c.progress!({ phase: "thinking", words: 0, since });
      await page.waitForSelector(".progress-line[hidden]", { state: "attached" });
      await shows("Thinking…");
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  }, 60_000);
});
