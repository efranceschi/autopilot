/**
 * What a release delivers: the pictures the AI takes before and after, the card of who approves, trying the release
 * from its own branch, and asking for a change with files. Real git, server, agent and Postgres; the browser part
 * needs PW_PATH.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { constructionExecutors } from "../src/runner/construction-executors.js";
import type { StepContext } from "../src/runner/executor.js";
import { agentBuilt, localMachine, pairAgent, type AgentHandle } from "./agent.js";
import { freshDatabase, postgresAvailable, projectView, startServer, until, type Client } from "./helpers.js";

const pgUp = await postgresAvailable();
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function repo(ws: string, base: Record<string, string>, release: Record<string, string>) {
  const put = (files: Record<string, string>) => { for (const [f, t] of Object.entries(files)) { mkdirSync(join(ws, f, ".."), { recursive: true }); writeFileSync(join(ws, f), t); } sh(ws, "add", "-A"); sh(ws, "commit", "-qm", "x"); };
  sh(ws, "init", "-q", "-b", "main"); sh(ws, "config", "user.email", "dev@example.com"); sh(ws, "config", "user.name", "Dev");
  put(base);
  sh(ws, "checkout", "-q", "-b", "release/R1"); put(release); sh(ws, "checkout", "-q", "main");
}

describe.skipIf(!agentBuilt())("the pictures of a release", () => {
  async function review(base: Record<string, string>, input: object, shots: (dir: string, before?: string) => object[]) {
    const ws = realpathSync(mkdtempSync(join(tmpdir(), "ap-shots-")));
    repo(ws, base, { "app.txt": "v2" });
    const kept: { title: string; mime: string; data: Buffer }[] = [], logs: string[] = [];
    let saw = "";
    const claude = async (_c: unknown, prompt: string, _s: unknown, o: { cwd: string }) => {
      saw = prompt;
      const before = /run it from (.+?), on another port/.exec(prompt)?.[1];
      expect(readFileSync(join(o.cwd, "app.txt"), "utf8")).toBe("v2");
      return { output: { version: "0.1.0", review_markdown: "# R", summary: "", delivery: { headline: "Novo", story: "", shots: shots(o.cwd, before), chosen: [], checked: [], unchecked: [] } } };
    };
    const ctx = {
      step: { stepId: "s", attempt: 1, projectId: "p", type: "release_review", limits: { maxTurns: 5, timeoutSec: 60 }, input: { releaseBranch: "release/R1", release: { seq: 1, title: "MVP" }, milestones: [], sources: [], ...input } },
      machine: localMachine([ws]), path: posix, cwd: ws, signal: new AbortController().signal, emit: (_k: string, t: string) => logs.push(t),
      askQuestions: async () => ({ answers: {} }), askPermission: async () => false, keepCapture: async (x: any) => `id${kept.push(x)}`,
    } as unknown as StepContext;
    const out = (await constructionExecutors(claude as any).release_review!(ctx)).output as any;
    expect(sh(ws, "worktree", "list").split("\n")).toHaveLength(1);
    return { shots: out.delivery.shots, kept, logs, saw };
  }
  const photo = (dir: string, name: string, data: Buffer | string = PNG) => { mkdirSync(join(dir, ".autopilot/capturas"), { recursive: true }); writeFileSync(join(dir, ".autopilot/capturas", name), data); return `.autopilot/capturas/${name}`; };

  it("shows before and after from two copies, and only pictures taken in the release's own folder", async () => {
    const r = await review({ "app.txt": "v1", "src/index.html": "x" }, { captures: true, decided: [{ question: "Avisa por e-mail?", answer: "Sim" }] }, (dir, before) => {
      expect(readFileSync(join(before!, "app.txt"), "utf8")).toBe("v1");
      return [
        { title: "Pedido", before: photo(dir, "a.png"), after: join(dir, photo(dir, "b.png")), note: "o botão" },
        { title: "Sem antes", before: photo(dir, "texto.png", "não sou imagem"), after: ".autopilot/capturas/b.png", note: "" },
        { title: "De fora", before: "", after: join(before!, "app.txt"), note: "" },
        { title: "Não existe", before: "", after: "nada.png", note: "" },
      ];
    });
    expect(r.shots).toEqual([{ title: "Pedido", after: "id1", before: "id2", note: "o botão" }, { title: "Sem antes", after: "id3", before: "", note: "" }]);
    expect(r.kept[0]).toMatchObject({ title: "Pedido", mime: "image/png" });
    expect(r.logs.filter((l) => l.startsWith("captura não guardada"))).toHaveLength(3);
    expect(r.saw).toContain("- Avisa por e-mail?\n  Sim");
  });

  it("has no before in a first version, and no pictures where nobody asked for them", async () => {
    const first = await review({ "docs/prd.md": "x", "README.md": "x", ".gitignore": "x" }, { captures: true }, (dir, before) => { expect(before).toBeUndefined(); return [{ title: "Início", before: "", after: photo(dir, "a.png"), note: "" }]; });
    expect(first.shots).toHaveLength(1);
    expect(first.saw).toContain("This is the first version");
    const off = await review({ "app.txt": "v1" }, {}, (dir) => [{ title: "x", before: "", after: photo(dir, "a.png"), note: "" }]);
    expect([off.shots, off.kept]).toEqual([[], []]);
  });
});

const page = (title: string, end: string) => `<!doctype html><meta charset="utf-8"><style>body{margin:0;font:16px/1.5 system-ui;background:#f4f5f8;color:#1f2433}header{background:#fff;padding:18px 48px;border-bottom:1px solid #dde1e8;font-weight:700}main{max-width:720px;margin:48px auto;background:#fff;border:1px solid #dde1e8;border-radius:14px;padding:32px;display:grid;gap:18px}h1{margin:0;font-size:26px}.b{background:#0b6b52;color:#fff;padding:12px 20px;border-radius:8px;width:max-content}</style><header>Loja Aurora</header><main><h1>${title}</h1><span>Tênis azul, 38 · R$ 240,00</span><b style="color:#16794a">Pago</b>${end}</main>`;

describe.skipIf(!pgUp || !agentBuilt())("approving a release", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>, srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, viewer: Client, viewerId: string, stranger: Client, agent: AgentHandle, browser: any;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ap-entrega-")));
  const tasks: any[] = [];
  let shots = [PNG, PNG, PNG];
  const ids: string[] = [];

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { publicUrl: "http://127.0.0.1:4612", executors: { implement_task: async (c: StepContext) => { tasks.push(c.step.input); return { output: { summary: "", tests: "ok" } }; } } });
    owner = srv.client(); viewer = srv.client(); stranger = srv.client();
    await owner.signup("dono@example.com"); viewerId = (await viewer.signup("leitor@example.com")).userId; await stranger.signup("fora@example.com");
    await owner.post("/api/me/tips", { seen: ["welcome", "preflight", "tour", "route", "first.decision"] });
    await owner.put("/api/me/claude-credential/token", { token: "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-wxyz" });
    agent = await pairAgent(srv.base, (await owner.post("/api/pairing-codes")).body.code, root);
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
    if (process.env.PW_PATH) {
      const { chromium } = await import(process.env.PW_PATH);
      browser = await chromium.launch();
      const p = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      shots = [];
      for (const end of ["<span>Para cancelar, ligue para a loja.</span>", '<span class="b">Cancelar pedido</span><small>O dinheiro volta em até 7 dias.</small>', "<span>Pedido cancelado. R$ 240,00 voltam para o seu cartão.</span>"]) { await p.setContent(page("Pedido 1042", end)); shots.push(await p.screenshot()); }
      await p.close();
    }
  });
  afterAll(async () => { await browser?.close(); agent?.stop(); await srv?.app.close(); await env?.drop(); });

  /** A project whose release waits for approval, as its review leaves it. */
  async function waiting(key: string) {
    const ws = join(root, key);
    mkdirSync(ws);
    repo(ws, { "app.txt": "v1", ".gitignore": "pronto.txt\n" }, { "app.txt": "v2" });
    const id = (await owner.post("/api/projects", { key, name: "Loja Aurora" })).body.id as string;
    ids.push(id);
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: ids });
    await owner.put(`/api/projects/${id}/members/${viewerId}`, { roles: ["viewer"] });
    await owner.patch(`/api/projects/${id}/settings`, { commands: { setup: "echo ok > pronto.txt", run: 'echo "versao $(cat app.txt) $(cat pronto.txt)"; echo http://localhost:4321/; while true; do sleep 0.1; done' } });
    const seeded = await env.db.tx(id, async (c) => {
      const one = async (q: string, v: unknown[]) => (await c.query(q, v)).rows[0].id as string;
      await c.query("UPDATE projects SET phase = 'quality', engine = 'waiting', lifecycle_started_at = now() WHERE id = $1", [id]);
      const rel = await one("INSERT INTO releases(project_id, seq, title, plan_version, status, version, review_markdown, started_at) VALUES ($1, 1, 'Cancelamento', 1, 'awaiting_approval', '0.2.0', '# Revisão completa', now()) RETURNING id", [id]);
      await c.query("INSERT INTO milestones(project_id, release_id, seq, title, status) VALUES ($1, $2, 1, 'Cancelar', 'closed')", [id, rel]);
      const step = await one("INSERT INTO steps(project_id, machine_id, type, stage, stage_meta, state) VALUES ($1, $2, 'release_review', 'release_review', $3, 'succeeded') RETURNING id", [id, agent.agentId, JSON.stringify({ releaseId: rel })]);
      const pics: string[] = [];
      for (const s of shots) pics.push(await one("INSERT INTO captures(project_id, step_id, release_id, mime, data) VALUES ($1, $2, $3, 'image/png', $4) RETURNING id", [id, step, rel, s]));
      const delivery = {
        headline: "O cliente já pode cancelar um pedido pago", story: "Ana errou o número do tênis? Ela cancela na tela do pedido e o dinheiro volta sozinho.",
        shots: [{ title: "Tela do pedido", before: pics[0], after: pics[1], note: "" }, { title: "Depois de cancelar", before: "", after: pics[2], note: "O valor devolvido aparece na hora." }],
        chosen: [{ what: "O cliente recebe um e-mail ao cancelar", why: "Igual ao que já acontece na compra" }, { what: "O produto volta para o estoque na hora", why: "A loja ainda não separou o pedido" }],
        checked: ["Cancelar, no computador e no celular", "Pedido já separado não pode ser cancelado"], unchecked: [{ what: "devolução num cartão real", why: "Só testei com o cartão de teste." }],
      };
      await c.query("UPDATE releases SET delivery = $2 WHERE id = $1", [rel, JSON.stringify(delivery)]);
      const cp = await one("INSERT INTO checkpoints(project_id, stage, kind, summary, options) VALUES ($1, $2, 'release', 'x', '[]') RETURNING id", [id, `release:${rel}`]);
      return { rel, cp, pics };
    });
    return { id, base: `/api/projects/${id}`, ws, ...seeded };
  }

  it("shows the pictures only to the project's people", async () => {
    const { base, pics } = await waiting("fotos");
    expect((await projectView(viewer, base)).openCheckpoint.delivery.shots[0].after).toBe(pics[1]);
    const r = await viewer.raw("GET", `${base}/captures/${pics[0]}`);
    expect([r.status, r.headers.get("content-type"), r.headers.get("content-security-policy")]).toEqual([200, "image/png", "default-src 'none'; sandbox"]);
    expect((await stranger.raw("GET", `${base}/captures/${pics[0]}`)).status).toBe(404);
    const other = await waiting("outra");
    expect((await owner.raw("GET", `${other.base}/captures/${pics[0]}`)).status).toBe(404);
    expect((await owner.raw("GET", `${base}/captures/x`)).status).toBe(404);
  });

  it("tries the release from its own branch, prepared, and leaves the project's folder alone", async () => {
    const { base, ws, rel } = await waiting("teste");
    expect((await viewer.post(`${base}/releases/${rel}/try`, {})).status).toBe(403);
    await owner.post(`${base}/app/start`, {}); // the published one gives its place
    const r = await owner.post(`${base}/releases/${rel}/try`, {});
    expect([r.status, r.body.release, r.body.status]).toEqual([200, rel, "running"]);
    const v = await until(async () => { const x = (await owner.get(`${base}/app`)).body; return x.url && x; });
    expect(v.log).toContain("versao v2 ok");
    expect([sh(ws, "rev-parse", "--abbrev-ref", "HEAD"), readFileSync(join(ws, "app.txt"), "utf8"), existsSync(join(ws, "pronto.txt"))]).toEqual(["main", "v1", false]);
    expect((await owner.post(`${base}/app/stop`, {})).body.release).toBeNull();
    await until(() => sh(ws, "worktree", "list").split("\n").length === 1);
    await env.db.tx(base.split("/").pop()!, (c) => c.query("UPDATE releases SET status = 'released' WHERE id = $1", [rel]));
    expect((await owner.post(`${base}/releases/${rel}/try`, {})).status).toBe(409);
  }, 30_000);

  it("asks for a change with files the AI can open", async () => {
    const { base, cp } = await waiting("mudar");
    const up = (as: Client) => as.post(`${base}/checkpoints/${cp}/files`, { name: "tela.png", data: PNG.toString("base64") });
    expect((await up(viewer)).status).toBe(403);
    const f = (await up(owner)).body;
    expect((await viewer.raw("GET", `${base}/checkpoints/${cp}/files/${f.id}`)).status).toBe(200);
    expect((await owner.post(`${base}/checkpoints/${cp}/decide`, { decision: "reject", note: "x", files: ["00000000-0000-4000-8000-000000000000"] })).status).toBe(400);
    expect((await owner.post(`${base}/checkpoints/${cp}/decide`, { decision: "reject", note: "Botão maior", files: [f.id] })).status).toBe(200);
    const desc = (await until(() => tasks.find((t) => t.task.description.startsWith("Botão maior")))).task.description;
    const path = /^- (.+)$/m.exec(desc)![1]!;
    expect(readFileSync(path).equals(PNG)).toBe(true);
    const l = await projectView(owner, base);
    expect(l.checkpoints[0].note).toBe("Botão maior");
    expect((await up(owner)).status).toBe(404);
  }, 30_000);

  describe.skipIf(!process.env.PW_PATH)("on the page", () => {
    async function open(id: string, lang: string, viewport: { width: number; height: number }, colorScheme: string) {
      const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, colorScheme });
      await ctx.addInitScript((l: string) => { if (window === top) localStorage.setItem("autopilot.lang", l); }, lang);
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, url: srv.base })));
      const p = await ctx.newPage(), errors: string[] = [];
      p.on("pageerror", (e: Error) => errors.push(e.message));
      await p.goto(`${srv.base}/#/p/${id}/overview`);
      const c = p.locator(".delivery");
      await c.waitFor();
      await p.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>(".delivery img")].filter((i) => i.naturalWidth > 1).length >= 1);
      const shot = async (name: string, all = false) => { if (process.env.SHOTS) await (all ? p : c).screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };
      return { p, c, errors, shot };
    }

    it("shows what changed, tries it and asks for a change from what was decided alone", async () => {
      const { id, base } = await waiting("tela");
      const { p, c, errors, shot } = await open(id, "pt-BR", { width: 1440, height: 1100 }, "light");
      expect(await c.innerText()).toMatch(/O cliente já pode cancelar[\s\S]*Antes[\s\S]*Agora[\s\S]*Testar agora[\s\S]*Decidi sem perguntar[\s\S]*Não conferido: devolução/);
      await shot("1-entrega");
      await c.locator(".shot-open").first().click();
      await p.locator("#shotsDialog[open]").waitFor();
      await shot("2-ampliar", true);
      await p.locator("#shotsDialog").getByRole("button", { name: "Próxima tela" }).click();
      expect(await p.locator("#shotsDialog figure").count()).toBe(1);
      await p.keyboard.press("Escape");
      await c.getByRole("button", { name: "Testar agora" }).click();
      await c.getByRole("link", { name: "Abrir a nova versão" }).waitFor();
      await shot("3-testando");
      await c.getByRole("button", { name: "Parar o teste" }).click();
      await c.getByRole("button", { name: "Testar agora" }).waitFor();
      await c.getByRole("button", { name: /^Quero diferente: O cliente recebe/ }).click();
      const send = c.getByRole("button", { name: "Enviar o pedido" });
      expect(await send.isDisabled()).toBe(true);
      await c.locator("textarea").fill("Não mande e-mail. O aviso no app basta.");
      await c.locator("input[type=file]").setInputFiles({ name: "rascunho.png", mimeType: "image/png", buffer: shots[1] });
      await c.locator(".answer-file img").waitFor();
      await until(async () => !(await send.isDisabled()));
      await shot("4-mudanca");
      await send.click();
      const desc = (await until(() => tasks.find((t) => t.task.description.startsWith("Não mande")))).task.description;
      expect(desc).toMatch(/- O cliente recebe um e-mail ao cancelar[\s\S]*rascunho\.webp$/);
      await c.waitFor({ state: "detached" });
      expect((await owner.get(`${base}/lifecycle`)).body.checkpoints[0].decision).toBe("reject");
      expect(errors).toEqual([]);
    }, 60_000);

    it("fits a phone, in English", async () => {
      const { id } = await waiting("fone");
      const { p, c, errors, shot } = await open(id, "en", { width: 390, height: 844 }, "dark");
      expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await c.innerText()).toMatch(/Before[\s\S]*Now[\s\S]*Decided without asking[\s\S]*Approve and publish/);
      await shot("5-celular");
      expect(errors).toEqual([]);
    }, 60_000);
  });
});
