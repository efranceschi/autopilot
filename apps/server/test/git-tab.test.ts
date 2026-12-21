/**
 * The project's Git page: where the folder's checkout stands, its branches, the
 * history of every branch (with merges) and one commit in full, for anyone who
 * can see the project. With SHOTS=<dir> (and PW_PATH), also takes screenshots.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
const fakes: Record<string, Executor> = {
  interview: async () => ok({ title: "App", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: never,
};

describe.skipIf(!pgUp || !agentBuilt())("project git page", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, viewer: Client;
  let agent: AgentHandle;
  let ws: string, base: string, id: string;

  const commit = (dir: string, file: string, content: string, msg: string, who = "Dev") => {
    writeFileSync(join(dir, file), content);
    sh(dir, "add", "-A");
    execFileSync("git", ["-c", `user.name=${who}`, "-c", `user.email=${who.toLowerCase().replace(/ /g, ".")}@example.com`, "commit", "-qm", msg], { cwd: dir });
  };

  beforeAll(async () => {
    const origin = tmp("ap-origin-");
    sh(origin, "init", "-q", "--bare", "-b", "main");
    const seed = tmp("ap-seed-");
    sh(seed, "init", "-q", "-b", "main");
    commit(seed, "README.md", "# Loja\n", "Início do projeto", "Ana Souza");
    commit(seed, "app.js", "console.log('oi');\n", "Página inicial", "Ana Souza");
    sh(seed, "remote", "add", "origin", origin);
    sh(seed, "push", "-q", "origin", "main");
    const shared = tmp("ap-ws-");
    ws = join(shared, "app");
    mkdirSync(ws);
    sh(ws, "clone", "-q", origin, ".");
    // A feature branch merged back, another still open, a tag, a stash and work not committed.
    sh(ws, "checkout", "-qb", "feature/carrinho");
    commit(ws, "cart.js", "export const cart = [];\n", "Carrinho de compras", "Bruno Lima");
    commit(ws, "cart.js", "export const cart = [];\nexport const add = (x) => cart.push(x);\n", "Adicionar item ao carrinho", "Bruno Lima");
    sh(ws, "checkout", "-q", "main");
    commit(ws, "app.js", "console.log('olá');\n", "Corrige a saudação", "Ana Souza");
    execFileSync("git", ["-c", "user.name=Ana Souza", "-c", "user.email=ana@example.com", "merge", "-q", "--no-ff", "-m", "Merge do carrinho", "feature/carrinho"], { cwd: ws });
    sh(ws, "tag", "v0.1.0");
    sh(ws, "push", "-q", "origin", "main", "--tags");
    sh(ws, "checkout", "-qb", "feature/pagamento");
    commit(ws, "pay.js", "export const pay = () => {};\n", "Começa o pagamento", "Carla Dias");
    sh(ws, "checkout", "-q", "main");
    commit(seed, "LICENSE", "MIT\n", "Licença MIT", "Ana Souza");
    sh(seed, "pull", "-q", "--no-rebase", "origin", "main");
    commit(seed, "LICENSE", "MIT License\n", "Ajusta a licença", "Ana Souza");
    sh(seed, "push", "-q", "origin", "main");
    sh(ws, "fetch", "-q", "origin");
    commit(ws, "app.js", "console.log('olá, mundo');\n", "Saudação completa", "Ana Souza");
    sh(ws, "config", "user.email", "dev@example.com");
    sh(ws, "config", "user.name", "Dev");
    writeFileSync(join(ws, "app.js"), "console.log('rascunho');\n");
    sh(ws, "stash", "-q");
    writeFileSync(join(ws, "app.js"), "console.log('olá, mundo!');\n");
    writeFileSync(join(ws, "notas.txt"), "ideias\n");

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
    id = (await owner.post(`/api/projects`, { key: "app", name: "Loja" })).body.id as string;
    base = `/api/projects/${id}`;
    await owner.put(`${base}/members/${viewerId}`, { roles: ["viewer"] });
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
  }, 60_000);
  afterAll(async () => {
    agent?.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("shows the checkout, branches, history and a commit", { timeout: 60_000 }, async () => {
    const o = await viewer.get(`${base}/git`);
    expect(o.status, JSON.stringify(o.body)).toBe(200);
    expect(o.body).toMatchObject({ repo: true, branch: "main", base: "main", status: { changed: 1, untracked: 1, staged: 0 }, upstream: { name: "origin/main", ahead: 1, behind: 3 } });
    expect(o.body.stashes).toHaveLength(1);
    expect(o.body.tags.map((t: any) => t.name)).toEqual(["v0.1.0"]);
    const pay = o.body.branches.find((b: any) => b.name === "feature/pagamento");
    expect(pay).toMatchObject({ remote: false, merged: false, upstream: null });
    expect(o.body.branches.find((b: any) => b.name === "feature/carrinho").merged).toBe(true);

    const log = await viewer.get(`${base}/git/log`);
    expect(log.status).toBe(200);
    const subjects = log.body.commits.map((c: any) => c.subject);
    expect(subjects).toEqual(expect.arrayContaining(["Saudação completa", "Ajusta a licença", "Começa o pagamento", "Merge do carrinho", "Início do projeto"]));
    const merge = log.body.commits.find((c: any) => c.subject === "Merge do carrinho");
    expect(merge.parents).toHaveLength(2);

    const one = await viewer.get(`${base}/git/log?ref=${encodeURIComponent("refs/heads/feature/pagamento")}`);
    expect(one.body.commits[0].subject).toBe("Começa o pagamento");
    expect(one.body.commits.map((c: any) => c.subject)).not.toContain("Saudação completa");
    expect((await viewer.get(`${base}/git/log?ref=--all`)).status).toBe(400);
    expect((await viewer.get(`${base}/git/log?ref=${encodeURIComponent("refs/heads/nao-existe")}`)).status).toBe(404);

    const c = await viewer.get(`${base}/git/commits/${merge.hash}`);
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ subject: "Merge do carrinho", author: "Ana Souza" });
    expect(c.body.files.map((f: any) => f.path)).toEqual(["cart.js"]);
    expect(c.body.diff).toContain("export const add");
    expect((await viewer.get(`${base}/git/commits/zzz`)).status).toBe(400);
    expect((await viewer.get(`${base}/git/commits/${"0".repeat(40)}`)).status).toBe(404);

    const outsider = srv.client();
    await outsider.signup("fora@example.com");
    expect((await outsider.get(`${base}/git`)).status).toBe(404);

    await shoot();
  });

  it("cleans up Auto Pilot's integrated branches and creates a branch", { timeout: 60_000 }, async () => {
    // A published release and a task already in it; another task still waiting (its commit is not in main).
    sh(ws, "branch", "release/R1", "main");
    sh(ws, "branch", "task/T-001", "main");
    sh(ws, "branch", "task/T-002", "feature/pagamento");
    const o = await owner.get(`${base}/git`);
    expect(o.body.prunable).toBe(2);

    await shootBranches();

    expect((await viewer.post(`${base}/git/prune`)).status).toBe(403);
    const pr = await owner.post(`${base}/git/prune`);
    expect(pr.status, JSON.stringify(pr.body)).toBe(200);
    expect(pr.body.deleted).toBe(2);
    const heads = sh(ws, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
    expect(heads).not.toContain("task/T-001");
    expect(heads).not.toContain("release/R1");
    expect(heads).toContain("task/T-002");
    expect((await owner.get(`${base}/git`)).body.prunable).toBe(0);

    const make = (body: object) => owner.post(`${base}/git/branches`, body);
    expect((await viewer.post(`${base}/git/branches`, { name: "x", from: "refs/heads/main" })).status).toBe(403);
    expect((await make({ name: "task/T-9", from: "refs/heads/main" })).status).toBe(400);
    expect((await make({ name: "a..b", from: "refs/heads/main" })).status).toBe(400);
    expect((await make({ name: "x", from: "--all" })).status).toBe(400);
    const ok = await make({ name: "feature/busca", from: "refs/remotes/origin/main", checkout: false });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(sh(ws, "rev-parse", "feature/busca")).toBe(sh(ws, "rev-parse", "origin/main"));
    expect(sh(ws, "branch", "--show-current")).toBe("main");
    const again = await make({ name: "feature/busca", from: "refs/heads/main" });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/Já existe/);
  });

  async function shootBranches() {
    const shots = process.env.SHOTS;
    if (!shots) return;
    const { chromium } = await import(process.env.PW_PATH || "playwright");
    const browser = await chromium.launch();
    const u = new URL(srv.base);
    for (const [theme, lang, suffix] of [["light", "pt-BR", "claro"], ["dark", "en", "escuro-en"]] as const) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: theme });
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: u.hostname, path: "/" })));
      await ctx.addInitScript((l: string) => localStorage.setItem("autopilot.lang", l), lang);
      const page = await ctx.newPage();
      page.on("pageerror", (e: Error) => console.log("PAGEERROR", e.message));
      await page.goto(`${srv.base}/#/p/${id}/git`);
      await page.waitForSelector(".git-branches .btn-icon", { timeout: 20_000 });
      await page.waitForTimeout(400);
      await page.locator(".git-branches").screenshot({ path: join(shots, `06-branches-${suffix}.png`) });
      await page.locator(".git-branches .btn-icon").last().click();
      await page.waitForSelector("#gitBranchDialog[open]");
      await page.fill("#gitBranchDialog input.input", "feature/busca");
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(shots, `07-nova-branch-${suffix}.png`) });
      await page.keyboard.press("Escape");
      await page.locator(".git-branches .btn-icon").first().click();
      await page.waitForSelector("#confirmDialog[open]");
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(shots, `08-limpar-${suffix}.png`) });
      await page.keyboard.press("Escape");
      writeFileSync(join(ws, ".git", "REVERT_HEAD"), sh(ws, "rev-parse", "HEAD") + "\n");
      await page.reload();
      await page.waitForSelector(".git-here .git-warn .btn-icon", { timeout: 20_000 });
      await page.waitForTimeout(400);
      await page.locator(".git-here").screenshot({ path: join(shots, `10-revert-${suffix}.png`) });
      rmSync(join(ws, ".git", "REVERT_HEAD"));
      await ctx.close();
    }
    await browser.close();
  }

  async function shoot() {
    const shots = process.env.SHOTS;
    if (!shots) return;
    await owner.post("/api/me/tips", { seen: ["welcome", "preflight", "tour"] });
    const { chromium } = await import(process.env.PW_PATH || "playwright");
    const browser = await chromium.launch();
    const u = new URL(srv.base);
    const open = async (o: { theme: string; lang?: string; width: number; height: number; mobile?: boolean }) => {
      const ctx = await browser.newContext({ viewport: { width: o.width, height: o.height }, deviceScaleFactor: 2, colorScheme: o.theme as any, isMobile: !!o.mobile });
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: u.hostname, path: "/" })));
      if (o.lang) await ctx.addInitScript((l: string) => localStorage.setItem("autopilot.lang", l), o.lang);
      const page = await ctx.newPage();
      page.on("pageerror", (e: Error) => console.log("PAGEERROR", e.message));
      page.on("console", (m: any) => m.type() === "error" && console.log("CONSOLE", m.text()));
      await page.goto(`${srv.base}/#/p/${id}/git`);
      await page.waitForSelector(".git-log .git-row", { timeout: 20_000 }).catch(async (e: Error) => {
        await page.screenshot({ path: join(shots, "debug.png") });
        throw e;
      });
      await page.waitForTimeout(400);
      return { ctx, page };
    };
    {
      const { ctx, page } = await open({ theme: "light", lang: "pt-BR", width: 1440, height: 900 });
      await page.screenshot({ path: join(shots, "01-git-claro.png") });
      await page.locator(".git-row-btn", { hasText: "Merge do carrinho" }).click();
      await page.waitForSelector("#gitCommitDialog .diff-file");
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(shots, "03-commit-merge.png") });
      await page.keyboard.press("Escape");
      await page.locator(".git-branch-btn", { hasText: "feature/pagamento" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".git-log .git-row").length < 8);
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(shots, "04-uma-branch.png") });
      await page.selectOption(".git-here-select", "");
      await page.waitForFunction(() => document.querySelectorAll(".git-log .git-row").length > 8);
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(shots, "09-todas.png") });
      await ctx.close();
    }
    {
      const { ctx, page } = await open({ theme: "dark", width: 1440, height: 900 });
      await page.screenshot({ path: join(shots, "02-git-escuro-en.png") });
      await ctx.close();
    }
    {
      const { ctx, page } = await open({ theme: "light", lang: "pt-BR", width: 390, height: 844, mobile: true });
      await page.screenshot({ path: join(shots, "05-celular.png"), fullPage: true });
      await ctx.close();
    }
    await browser.close();
  }
});
