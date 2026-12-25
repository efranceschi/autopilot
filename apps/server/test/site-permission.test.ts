/**
 * Reading an address outside the machine waits for a person; "Permitir sempre" on it leaves a
 * rule for the site, which answers the next request by itself.
 * With SHOTS=<dir>, also takes screenshots of the request, its dialog and the rule.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { makeCanUseTool } from "../src/runner/permissions.js";
import { RunState, remoteName } from "../src/runner/remote-tools.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, projectView, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();
const ok = (o: object) => ({ output: o });
const COMMANDS: Record<string, string> = { "T-001": "curl -s https://api.github.com/repos/o/r/releases/latest", "T-002": "curl -sL https://api.github.com/zen | head -1" };
const results: Record<string, string> = {};
const steps: Record<string, string> = {};
const executors: Record<string, Executor> = {
  interview: async () => ok({ title: "Site", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: async (c) => ok({ title: "doc", content_markdown: "# doc", summary: "s", ...((c.step.input as any).kind === "prd" ? { has_ui: false } : {}) }),
  review_artifact: async () => ok({ findings: [], summary: "" }),
  write_plan: async () => ok({ plan_markdown: "# Plano", releases: [{ title: "MVP", milestones: [{ title: "Base", tasks: [{ title: "Ler a versão" }, { title: "Ler outra vez", depends_on: ["Ler a versão"] }] }] }] }),
  implement_task: async (c) => {
    const key = (c.step.input as any).task.key as string;
    steps[key] = c.step.stepId;
    const can = makeCanUseTool({ ...c, path: posix }, new RunState(c.cwd), { allowBash: true });
    results[key] = (await can(remoteName("bash"), { command: COMMANDS[key] }, {} as never))!.behavior;
    return ok({ summary: "ok", commit: key, files: [] });
  },
  qa_gate: async () => ok({ hard_floor: { build_ok: true, tests_ok: true, secrets_found: false, evidence: "" }, exit_check: { passed: true, evidence: "" }, findings: [], summary: "", commands: {} }),
  release_review: async () => ok({ version: "0.1.0", review_markdown: "# Revisão", summary: "" }),
};

describe.skipIf(!pgUp || !agentBuilt())("reading an address outside the machine", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  let agent: AgentHandle;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors });
    owner = srv.client();
    await owner.signup("dono@example.com");
    agent = await pairAgent(srv.base, (await owner.post(`/api/pairing-codes`)).body.code, mkdtempSync(join(tmpdir(), "ap-site-")));
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
  });
  afterAll(async () => {
    agent?.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("asks once, and the site's rule answers from then on", async () => {
    const id = (await owner.post(`/api/projects`, { key: "site", name: "Site" })).body.id as string;
    const base = `/api/projects/${id}`;
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um projeto", autonomy: 4 })).status).toBe(201);
    await until(() => steps["T-001"], 30_000);
    const path = `${base}/steps/${steps["T-001"]}`;
    const ask = await until(async () => (await owner.get(path)).body.asks.find((a: any) => !a.answered), 15_000);
    expect(ask).toMatchObject({ kind: "permission", risk: { title: "Acessa um endereço fora desta máquina", level: "medium", sites: ["api.github.com"] } });
    expect(results["T-001"]).toBeUndefined();
    await shoot(`#/p/${id}`, true);

    expect((await owner.post(`${path}/answers`, { askId: ask.askId, allow: true, remember: "site" })).status).toBe(200);
    await until(() => results["T-002"], 30_000);
    expect(results).toEqual({ "T-001": "allow", "T-002": "allow" });
    expect((await owner.get(`${base}/steps/${steps["T-002"]}`)).body.asks).toEqual([]);
    expect((await projectView(owner, base)).project.settings.allowRules).toEqual([{ tool: "http", match: "site", text: "api.github.com" }]);
    await shoot(`#/p/${id}/settings/permissions`, false);
  }, 120_000);

  async function shoot(hash: string, asking: boolean) {
    const shots = process.env.SHOTS;
    if (!shots) return;
    const { chromium } = await import(process.env.PW_PATH || "playwright");
    const browser = await chromium.launch();
    for (const lang of ["pt-BR", "en"]) {
      const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 2, colorScheme: lang === "en" ? "dark" : "light" });
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: new URL(srv.base).hostname, path: "/" })));
      await ctx.addInitScript((l: string) => localStorage.setItem("autopilot.lang", l), lang);
      const page = await ctx.newPage();
      page.on("pageerror", (e: Error) => console.log("PAGEERROR", e.message));
      await page.goto(`${srv.base}/${hash}`);
      await page.waitForTimeout(1500);
      if (await page.locator(".welcome-dialog[open]").count()) await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      if (asking) {
        await page.screenshot({ path: join(shots, `pedido-card-${lang}.png`) });
        await page.locator(".ask-actions button").nth(2).click({ timeout: 8000 });
        await page.waitForSelector("#alwaysDialog[open]");
      }
      await page.waitForTimeout(800);
      await page.screenshot({ path: join(shots, `${asking ? "pedido" : "regra"}-${lang}.png`) });
      await ctx.close();
    }
    await browser.close();
  }
});
