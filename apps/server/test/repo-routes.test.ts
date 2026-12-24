/**
 * The base branch against the remote, from the project's page: where it
 * stands, update, join (with a conflict picked in the browser) and send, each
 * only for who may do it. With SHOTS=<dir>, also takes screenshots of the
 * overview line in each state.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const ok = (o: object) => ({ output: o });
const never: Executor = (c) => new Promise((_, rej) => c.signal.addEventListener("abort", () => rej(new Error("parado"))));
const LOG = (entries: string) => `# Changelog\n\n### Fixed\n\n${entries}`;
const fakes: Record<string, Executor> = {
  interview: async () => ok({ title: "App", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: never,
};

describe.skipIf(!pgUp || !agentBuilt())("repository sync routes", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, viewer: Client;
  let agent: AgentHandle;
  let ws: string, seed: string, origin: string, base: string;

  const other = (file: string, content: string, msg: string) => {
    sh(seed, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(seed, file), content);
    sh(seed, "add", "-A");
    sh(seed, "commit", "-qm", msg);
    sh(seed, "push", "-q", "origin", "main");
  };
  const local = (file: string, content: string, msg: string) => {
    writeFileSync(join(ws, file), content);
    sh(ws, "add", "-A");
    sh(ws, "commit", "-qm", msg);
  };

  beforeAll(async () => {
    origin = tmp("ap-origin-");
    sh(origin, "init", "-q", "--bare", "-b", "main");
    seed = tmp("ap-seed-");
    sh(seed, "init", "-q", "-b", "main");
    sh(seed, "config", "user.email", "outra@example.com");
    sh(seed, "config", "user.name", "Outra pessoa");
    writeFileSync(join(seed, "app.txt"), "um\ndois\ntrês\n");
    for (const f of ["CHANGELOG.md", "NOTES.md"]) writeFileSync(join(seed, f), LOG("- T-700: o primeiro ajuste.\n"));
    sh(seed, "add", "-A");
    sh(seed, "commit", "-qm", "inicial");
    sh(seed, "remote", "add", "origin", origin);
    sh(seed, "push", "-q", "origin", "main");
    // The project's own folder is <shared folder>/<key>.
    const shared = tmp("ap-ws-");
    ws = join(shared, "app");
    mkdirSync(ws);
    sh(ws, "clone", "-q", origin, ".");
    sh(ws, "config", "user.email", "dev@example.com");
    sh(ws, "config", "user.name", "Dev");

    env = await freshDatabase();
    srv = await startServer(env.db, { executors: fakes });
    owner = srv.client();
    await owner.signup("dono@example.com");
    viewer = srv.client();
    const viewerId = (await viewer.signup("leitor@example.com")).userId;
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    agent = await pairAgent(srv.base, code, shared);
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
    const id = (await owner.post(`/api/projects`, { key: "app", name: "Loja" })).body.id as string;
    base = `/api/projects/${id}`;
    await owner.put(`${base}/members/${viewerId}`, { roles: ["viewer"] });
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
    const st = await owner.post(`${base}/lifecycle/start`, { idea: "uma loja de bairro simples", presence: "supervised" });
    expect(st.status, JSON.stringify(st.body)).toBe(201);
  }, 60_000);
  afterAll(async () => {
    agent?.stop();
    await srv?.app.close();
    await env?.drop();
  });

  const shots = process.env.SHOTS;
  async function shoot(name: string, after?: (page: any) => Promise<void>) {
    if (!shots) return;
    const { chromium } = await import(process.env.PW_PATH || "playwright");
    const browser = await chromium.launch();
    for (const theme of ["light", "dark"]) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 1100 }, deviceScaleFactor: 2, colorScheme: theme as any });
      const u = new URL(srv.base);
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: u.hostname, path: "/" })));
      const page = await ctx.newPage();
      page.on("pageerror", (e: Error) => console.log("PAGEERROR", e.message));
      page.on("console", (m: any) => m.type() === "error" && console.log("CONSOLE", m.text()));
      await page.goto(`${srv.base}/#/p/${base.split("/").pop()}`);
      await page.waitForSelector(".ov-repo:not([hidden])", { timeout: 20_000 }).catch(async (e: Error) => {
        await page.screenshot({ path: join(shots, `debug-${name}.png`) });
        throw e;
      });
      if (after) await after(page);
      else await page.waitForTimeout(300);
      if (after) await page.screenshot({ path: join(shots, `${name}-${theme}.png`) });
      else await page.locator(".ov-side").screenshot({ path: join(shots, `${name}-${theme}.png`) });
      await ctx.close();
      if (after) break;
    }
    await browser.close();
  }

  it("shows where the base stands and brings the remote in", { timeout: 120_000 }, async () => {
    expect((await owner.get(`${base}/repo`)).body).toMatchObject({ repo: true, remote: true, base: "main", ahead: 0, behind: 0 });
    await shoot("01-em-dia");
    other("b.txt", "b\n", "remoto 1");
    other("c.txt", "c\n", "remoto 2");
    expect((await viewer.get(`${base}/repo?refresh=1`)).body).toMatchObject({ behind: 2 });
    await shoot("02-atras");
    expect((await viewer.post(`${base}/repo/pull`)).status).toBe(403);
    expect((await owner.post(`${base}/repo/pull`)).body).toEqual({ result: "updated", commits: 2 });
    expect(readFileSync(join(ws, "c.txt"), "utf8")).toBe("c\n");
  });

  it("asks to settle uncommitted changes first", async () => {
    other("d.txt", "d\n", "remoto 3");
    writeFileSync(join(ws, "app.txt"), "mexendo\n");
    const r = await owner.post(`${base}/repo/pull`);
    expect(r.status).toBe(409);
    expect(r.body.dirty).toBe(true);
    sh(ws, "checkout", "--", "app.txt");
    expect((await owner.post(`${base}/repo/pull`)).body.result).toBe("updated");
  });

  it("joins diverged sides, with a conflict picked by the person, and sends them", { timeout: 120_000 }, async () => {
    for (const f of ["CHANGELOG.md", "NOTES.md"]) writeFileSync(join(ws, f), LOG("- T-745: o filtro guarda a página.\n- T-774: o teste de acessibilidade falha de verdade.\n- T-700: o primeiro ajuste.\n"));
    local("app.txt", "um\nDOIS local\ntrês\n", "local");
    sh(ws, "tag", "-a", "v0.1.0", "-m", "Release v0.1.0");
    sh(seed, "pull", "-q", "--ff-only", "origin", "main");
    for (const f of ["CHANGELOG.md", "NOTES.md"]) writeFileSync(join(seed, f), LOG("- T-720: as limitações do README estão certas.\n- T-700: o primeiro ajuste.\n"));
    other("app.txt", "um\nDOIS remoto\ntrês\n", "remoto 4");
    expect((await owner.get(`${base}/repo?refresh=1`)).body).toMatchObject({ ahead: 1, behind: 1, releases: 1 });
    await shoot("03-divergiu");
    expect((await owner.post(`${base}/repo/merge`)).body).toEqual({ conflict: true });
    await shoot("04-conflito", async (page) => {
      // (Browser POSTs get the CSRF refusal in tests, so the dialog opens as the button would after the merge said "conflict".)
      await page.evaluate("conflictDialog(null, { base: 'main', onDone: async () => {} })");
      await page.waitForSelector(".conflict-sides", { timeout: 20_000 });
      // The notes: both sides added entries under the same heading, so both are already kept, joined.
      const dots = page.locator(".conflict-dot");
      const n = await dots.count();
      for (let k = 0; k < n; k++) {
        await dots.nth(k).click();
        const path = await page.locator(".conflict-where .mono").textContent();
        if (path === "NOTES.md") {
          // The result is in the code editor once it loads.
          const result = page.locator(".conflict-result-host .cm-content");
          await result.waitFor({ timeout: 20_000 });
          expect(await result.innerText()).toContain("- T-745");
          expect(await result.innerText()).toContain("- T-720");
          await page.waitForTimeout(200);
          await page.screenshot({ path: join(shots!, "04-conflito-changelog.png") });
          // The whole file as it will be, the stretch marked.
          await page.click(".conflict-where button[aria-label]");
          await page.waitForSelector("#wholeFileDialog .cm-editor .cm-chg", { timeout: 20_000 });
          await page.waitForTimeout(300);
          await page.screenshot({ path: join(shots!, "04b-arquivo-inteiro.png") });
          await page.keyboard.press("Escape");
          // Typing in the result counts as the person's own edit.
          await result.click();
          await page.keyboard.press("Control+End");
          await page.keyboard.press("Enter"); // a Markdown list goes on by itself: "- "
          await page.keyboard.type("T-999: escrito à mão.");
          expect(await result.innerText()).toContain("\n- T-999: escrito à mão.");
          await page.waitForSelector(".conflict-result-head .row:has-text('Editado por você'), .conflict-result-head .row:has-text('Edited by you')", { timeout: 5_000 });
          await page.waitForTimeout(200);
          await page.screenshot({ path: join(shots!, "04c-editado.png") });
        } else {
          await page.click('.conflict-side[data-side="theirs"] .conflict-side-head');
        }
      }
      await page.waitForTimeout(300);
    });
    const c = (await owner.get(`${base}/repo/conflict`)).body;
    // Both sides added to the changelog too, at the same spot: git keeps the lines of both, so nobody is asked about it.
    expect(c.files.map((f: any) => f.path).sort()).toEqual(["NOTES.md", "app.txt"]);
    expect((await viewer.post(`${base}/repo/resolve`, { target: c.target, source: c.source, files: [] })).status).toBe(403);
    expect((await owner.post(`${base}/repo/resolve`, { target: c.target, source: c.source, files: [{ path: "app.txt", take: "theirs" }, { path: "NOTES.md", take: "ours" }] })).status).toBe(200);
    expect(readFileSync(join(ws, "app.txt"), "utf8")).toBe("um\nDOIS remoto\ntrês\n");
    expect(readFileSync(join(ws, "NOTES.md"), "utf8")).not.toContain("T-720");
    const log = readFileSync(join(ws, "CHANGELOG.md"), "utf8");
    for (const entry of ["T-745", "T-774", "T-720", "T-700"]) expect(log.split(`- ${entry}:`), entry).toHaveLength(2);
    expect((await owner.get(`${base}/repo`)).body).toMatchObject({ ahead: 2, behind: 0, releases: 1 });
    await shoot("05-a-frente");
    expect((await viewer.post(`${base}/repo/push`)).status).toBe(403);
    expect((await owner.post(`${base}/repo/push`)).status).toBe(200);
    expect(sh(origin, "rev-parse", "main")).toBe(sh(ws, "rev-parse", "main"));
    expect(sh(origin, "tag", "-l")).toBe("v0.1.0");
    expect((await owner.get(`${base}/repo`)).body).toMatchObject({ ahead: 0, behind: 0, releases: 0 });
  });

  it("lists the branches that can be the base, and goes back to the default", { timeout: 60_000 }, async () => {
    sh(seed, "checkout", "-q", "-b", "develop");
    sh(seed, "push", "-q", "origin", "develop");
    sh(seed, "checkout", "-q", "main");
    sh(ws, "fetch", "-q", "origin");
    sh(ws, "branch", "-q", "feature/x");
    sh(ws, "branch", "-q", "release/R9");
    sh(ws, "branch", "-q", "task/T1");
    expect((await viewer.get(`${base}/repo/branches`)).body).toEqual({ branches: ["develop", "feature/x", "main"], detected: "main" });
    await shoot("06-branch-base", async (page) => {
      await page.goto(`${srv.base}/#/p/${base.split("/").pop()}/settings`);
      await page.waitForSelector("select.select.mono option[value=develop]", { state: "attached", timeout: 20_000 });
    });
    expect((await owner.patch(`${base}/settings`, { baseBranch: "develop" })).status).toBe(200);
    expect((await owner.get(`${base}/repo`)).body).toMatchObject({ base: "develop" });
    expect((await owner.patch(`${base}/settings`, { baseBranch: "" })).status).toBe(200);
    expect((await owner.get(`${base}/repo`)).body).toMatchObject({ base: "main" });
  });
});
