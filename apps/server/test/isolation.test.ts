/**
 * Isolation: with it on, what a step runs sees only the project's folder and the freed ones; off, the whole machine.
 * Real server, agent and Postgres; the browser part needs PW_PATH (SHOTS=<dir> takes screenshots).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { systemPrompt } from "../src/runner/claude.js";
import { gitInput } from "../src/runner/git.js";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { type Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();
const seen: any[] = [];
let other = "", freed = "";
const executors: Record<string, Executor> = {
  echo: async (c) => {
    const sh = async (command: string) => {
      const r = await c.machine.call("exec", { command, cwd: c.cwd });
      return { code: r.code, text: `${r.stdout}${r.stderr}` };
    };
    seen.push({
      isolated: c.isolated,
      other: await sh(`cat ${other}/segredo.txt`),
      freed: await sh(`cat ${freed}/pacote.txt`),
      own: await sh("echo oi > novo.txt && cat novo.txt"),
      read: await c.machine.call("read_file", { path: join(other, "segredo.txt") }).then(() => "lido", (e) => (e.denied ? "recusado" : String(e))),
      git: await gitInput(c as never, c.cwd, undefined, "init", "-q").then(() => "feito", String),
    });
    return { output: {} };
  },
};

describe.skipIf(!pgUp || !agentBuilt() || process.platform === "win32")("isolated commands", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>, srv: Awaited<ReturnType<typeof startServer>>, owner: Client, agent: AgentHandle, id: string, base: string, top: string;
  const able = async (v: boolean) => env.db.pool.query("UPDATE machines SET info = info || jsonb_build_object('isolate', $2::boolean) WHERE id = $1", [agent.agentId, v]);
  const save = (isolation: object) => owner.patch(`${base}/settings`, { isolation });
  const run = async () => {
    const s = (await owner.post(`${base}/steps`, { type: "echo", input: { description: "x" } })).body;
    return until(async () => { const x = (await owner.get(`${base}/steps/${s.stepId}`)).body; return ["succeeded", "failed"].includes(x.state) && x; }, 15_000);
  };
  beforeAll(async () => {
    top = mkdtempSync("/var/tmp/ap-isolado-"); // not in /tmp, which every command has
    other = join(top, "outro");
    freed = join(top, "pacotes");
    for (const d of [other, freed, join(top, "loja")]) mkdirSync(d);
    writeFileSync(join(other, "segredo.txt"), "segredo");
    writeFileSync(join(freed, "pacote.txt"), "pacote");
    env = await freshDatabase();
    srv = await startServer(env.db, { executors });
    owner = srv.client();
    await owner.signup("dono@example.com");
    await owner.post("/api/me/tips", { seen: ["welcome", "preflight", "tour", "route", "first.decision"] });
    agent = await pairAgent(srv.base, (await owner.post(`/api/pairing-codes`)).body.code, top);
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
    id = (await owner.post(`/api/projects`, { key: "loja", name: "Loja" })).body.id;
    base = `/api/projects/${id}`;
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
  });
  afterAll(async () => { agent?.stop(); await srv?.app.close(); await env?.drop(); if (top) rmSync(top, { recursive: true, force: true }); });

  it("comes on with a new project, and waits for an agent that can", async () => {
    const open = { isolated: false, other: { code: 0, text: "segredo" }, read: "lido", own: { code: 0 } };
    const can = (await env.db.pool.query("SELECT info->>'isolate' = 'true' AS v FROM machines")).rows[0].v;
    if (can) { await run(); expect(seen.at(-1)).toMatchObject({ isolated: true, read: "recusado" }); }
    await able(false);
    expect((await run()).state).toBe("succeeded");
    expect(seen.at(-1)).toMatchObject(open);
    expect((await owner.get(`${base}/lifecycle`)).body).toMatchObject({ isolates: false, project: { settings: { isolation: { enabled: true, auto: true } } } });
    await able(can);
  });

  it("stays off in a project from before", async () => {
    await env.db.tx(id, (c) => c.query("UPDATE projects SET settings = settings - 'isolation' WHERE id = $1", [id]));
    await run();
    expect(seen.at(-1)).toMatchObject({ isolated: false, other: { code: 0, text: "segredo" }, read: "lido" });
  });

  it("refuses an agent that cannot do it, and stops instead of running without it", async () => {
    await able(false);
    const r = await save({ enabled: true });
    expect([r.status, r.body.error]).toEqual([409, expect.stringContaining("não consegue isolar")]);
    await able(true);
    expect((await save({ enabled: true })).status).toBe(200);
    await able(false);
    const n = seen.length;
    expect((await run()).state).toBe("failed");
    expect(seen).toHaveLength(n);
    await able(true);
    for (const bad of ["/", "~", "relativa", "/a/../b", "~/"]) expect((await save({ enabled: true, folders: [bad] })).status, bad).toBe(400);
    await save({ enabled: false });
  });

  it("shows the project and what a person freed", async (t) => {
    if (!(await env.db.pool.query("SELECT info->>'isolate' AS v FROM machines")).rows[0].v) t.skip();
    expect((await save({ enabled: true })).status).toBe(200);
    await run();
    const a = seen.at(-1);
    if (/namespace|sandbox/i.test(a.own.text)) return t.skip(); // a machine that can't
    expect(a).toMatchObject({ isolated: true, own: { code: 0, text: "oi\n" }, read: "recusado", git: "feito" });
    expect(a.other.code).not.toBe(0);
    expect(a.other.text).toContain(`[Auto Pilot] fora do que os comandos deste projeto enxergam: ${other}.`);
    expect(a.freed.code).not.toBe(0);
    await save({ enabled: true, folders: [`${freed}/`] });
    await run();
    expect(seen.at(-1)).toMatchObject({ freed: { code: 0, text: "pacote" }, read: "recusado" });
    expect(seen.at(-1).other.code).not.toBe(0);
  });

  it("tells the AI, only when it is on", () => {
    const text = (on: boolean) => systemPrompt("/p", "posix", "", false, undefined, "", "", on).join("\n");
    expect(text(true)).toContain("Commands run isolated");
    expect(text(false)).not.toContain("isolated");
  });

  it.skipIf(!process.env.PW_PATH)("is turned on and off in the project's settings", async () => {
    await save({ enabled: false, folders: [] });
    const browser = await (await import(process.env.PW_PATH!)).chromium.launch();
    try {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
      await ctx.addInitScript(() => localStorage.setItem("autopilot.lang", "pt-BR"));
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: new URL(srv.base).hostname, path: "/" })));
      const p = await ctx.newPage();
      await p.route("**/api/**", async (r: any) => (r.request().method() === "GET" ? r.continue() : r.fulfill({ response: await r.fetch({ headers: { ...r.request().headers(), origin: "http://127.0.0.1:0" } }) })));
      const errors: string[] = [];
      await save({ enabled: true, auto: true });
      await able(false);
      p.on("pageerror", (e: Error) => errors.push(e.message));
      await p.goto(`${srv.base}/#/p/${id}/settings/permissions`);
      const card = p.locator("#isolationCard"), check = card.getByRole("checkbox");
      const saved = async () => (await env.db.tx(id, (c) => c.query("SELECT settings->'isolation' AS i FROM projects WHERE id = $1", [id]))).rows[0].i;
      await card.getByText("Ainda sem efeito").waitFor();
      expect(await check.isChecked()).toBe(true);
      if (process.env.SHOTS) await p.screenshot({ path: join(process.env.SHOTS, "isolamento-sem-efeito.png") });
      await check.click();
      await until(async () => (await saved()).enabled === false);
      await card.getByText("Ainda sem efeito").waitFor({ state: "detached" });
      await check.click();
      await p.getByText("não consegue isolar os comandos").first().waitFor();
      await until(async () => !(await check.isChecked()));
      await able(true);
      await check.click();
      await card.locator("#freeFolder").fill("~/.cache/pacotes");
      await card.getByRole("button", { name: "Liberar pasta" }).click();
      await card.getByText("~/.cache/pacotes").waitFor();
      expect(await saved()).toEqual({ enabled: true, folders: ["~/.cache/pacotes"] });
      if (process.env.SHOTS) await p.screenshot({ path: join(process.env.SHOTS, "isolamento.png") });
      await card.getByRole("button", { name: "Deixar de liberar" }).click();
      await until(async () => (await saved()).folders.length === 0);
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  });
});
