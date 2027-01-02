/**
 * Pictures in a request, and ideas tried as a clickable prototype before they become one: the idea is drawn and
 * redrawn without moving the project, then it is discarded or becomes a request that carries what was shown.
 * With PW_PATH (and SHOTS=<dir> for screenshots), also goes through it in a browser.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pictureType } from "../src/pictures.js";
import { AREAS } from "../src/requirements.js";
import { lifecycleExecutor } from "../src/runner/lifecycle-executors.js";
import { withPictures } from "../src/runner/pictures.js";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, projectView, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const STYLES = "body{background:#f6f7fb;color:#1b2130}main{max-width:720px;margin:0 auto;padding:24px}.g{display:grid;grid-template-columns:repeat(7,1fr);gap:6px}.g a{padding:14px 4px;text-align:center;background:#fff;border:1px solid #d9deea;border-radius:8px;color:inherit;text-decoration:none}.g .x{background:#fde8e8;color:#9b1c1c}";
const days = (off: number[]) => `<div class="g">${Array.from({ length: 28 }, (_, i) => `<a href="#dia"${off.includes(i + 1) ? ' class="x"' : ""}>${i + 1}</a>`).join("")}</div>`;
const calls: { type: string; input: any; pictures: number }[] = [];
let breaks = false;
const seen = (type: string, f: (input: any) => object): Executor => async (c) => {
  const input = c.step.input as any;
  calls.push({ type, input, pictures: input.images?.length ? (await c.pictures!(input.images)).length : 0 });
  return { output: f(input) };
};
const fakes: Record<string, Executor> = {
  interview: seen("interview", () => ({ title: "Agenda", brief_markdown: "# Brief", has_ui: false })),
  write_mockup: seen("write_mockup", (i) => {
    if (breaks) throw new Error("caiu");
    const v = (i.previous?.version ?? 0) + 1;
    return { title: "Bloquear feriados", content_markdown: `# Protótipo v${v}`, summary: "- Clique em um dia para fechar a agenda.", changes: i.previous ? "Coloquei o nome do feriado." : "", styles: STYLES,
      screens: [{ id: "mes", title: "Mês", html: `<main><h1>Setembro</h1>${days(v > 1 ? [7, 20] : [7])}</main>` }, { id: "dia", title: "Dia", html: `<main><h1>Dia fechado</h1><a href="#mes">Voltar</a></main>` }] };
  }),
  write_artifact: seen("write_artifact", (i) => ({ title: "doc", content_markdown: `# ${i.kind}`, summary: "s", ...(i.kind === "prd" ? { has_ui: false } : {}) })),
  review_artifact: seen("review_artifact", () => ({ findings: [], summary: "" })),
  write_plan: seen("write_plan", () => ({ plan_markdown: "# Plano", releases: [{ title: "Agenda no ar", milestones: [{ title: "Clientes", tasks: [{ title: "Cadastrar clientes" }] }] }, { title: "Lembretes", milestones: [{ title: "Avisos", tasks: [{ title: "Enviar lembrete" }] }] }] })),
  implement_task: seen("implement_task", () => ({ summary: "ok", commit: "c1" })),
  organize_release: seen("organize_release", (i) => ({ milestones: [{ title: "Pedidos", goal: "", exit_check: "ok", tasks: i.tasks.map((t: any) => t.key) }] })),
  qa_gate: seen("qa_gate", () => ({ hard_floor: { build_ok: true, tests_ok: true, secrets_found: false, evidence: "" }, exit_check: { passed: true, evidence: "" }, findings: [], summary: "" })),
  release_review: seen("release_review", () => ({ version: "0.1.0", review_markdown: "# r", summary: "" })),
  finalize_release: seen("finalize_release", (i) => ({ tag: `v${i.version}`, mainCommit: "m" })),
};

describe("pictures", () => {
  it("are known by their bytes and go after the prompt", async () => {
    expect(pictureType(Buffer.from(PNG, "base64"))).toBe("image/png");
    expect(pictureType(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>"))).toBeNull();
    expect(withPictures("oi")).toBe("oi");
    const sent = [];
    for await (const m of withPictures("oi", [{ mime: "image/png", data: Buffer.from(PNG, "base64") }]) as AsyncIterable<any>) sent.push(m);
    expect(sent).toHaveLength(1);
    expect(sent[0].message.content.map((x: any) => x.type)).toEqual(["text", "text", "image"]);
  });
});

describe("the look of a prototype", () => {
  const promptFor = async (extra: object) => {
    let prompt = "";
    const claude = async (_c: unknown, p: string) => ((prompt = p), { output: {}, usage: {} });
    const sources = [{ kind: "ui", version: 1, content: "# UI: botões verdes" }];
    await lifecycleExecutor("write_mockup", claude as any)({ step: { input: { language: "pt-BR", sources, ...extra } }, emit: () => {} } as any);
    return prompt;
  };
  it("is the product's for an idea: its screens first, then the UX and UI documents", async () => {
    const p = await promptFor({ idea: "bloquear feriados" });
    expect(p).toContain("where a document and a screen that exists disagree, the screen wins");
    expect(p).toContain("# UI: botões verdes");
    expect(p).toContain("Where the prototype departs from the product's look");
    expect(p).not.toMatch(/clean draft|one accent colour|System fonts only/);
  });
  it("is a clean draft for a new product, which has no screens yet", async () => {
    const p = await promptFor({});
    expect(p).toMatch(/clean draft[\s\S]*System fonts only/);
    expect(p).not.toContain("the screen wins");
  });
});

describe.skipIf(!pgUp || !agentBuilt())("ideas and pictures", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, viewer: Client, stranger: Client;
  let base: string;
  const prompts: string[] = [];
  const asked: number[] = [];
  const tunnels: AgentHandle[] = [];
  const idea = async (id: string) => (await owner.get(`${base}/ideas/${id}`)).body;
  const ready = (id: string, version: number) => until(async () => { const i = await idea(id); return i.state === "ready" && i.versions.length === version && i; }, 15000);
  const plan = async () => (await owner.get(`${base}/backlog/plan`)).body;
  const upload = async (who = owner) => (await who.post(`${base}/images`, { data: PNG })).body.id as string;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, {
      ...(process.env.PW_PATH ? { publicUrl: "http://127.0.0.1:18744" } : {}),
      executors: fakes, holdReleases: true,
      haiku: async (_e, prompt, _o, _m, limits) => {
        // The one who checks what the interview settled finds nothing missing.
        if (prompt.startsWith("You are the requirements analyst")) return JSON.stringify({ points: AREAS.map((area) => ({ area, status: "untouched", text: "não muda" })) });
        prompts.push(prompt); asked.push(limits?.pictures?.length ?? 0);
        return JSON.stringify(prompt.includes("first round")
          ? { questions: [{ question: "Quem pode bloquear?", options: [{ label: "Só a recepção" }, { label: "Todos" }] }, { question: "Avisar os clientes?", options: [{ label: "Sim" }, { label: "Não" }] }] }
          : { draft: { title: "Bloquear feriados na agenda", kind: "improvement", severity: null, description: "Fechar a agenda nos dias de feriado, com o nome dele." } });
      },
    });
    owner = srv.client();
    await owner.signup("dono@example.com");
    await owner.post("/api/me/tips", { seen: ["welcome", "preflight", "tour", "route"] });
    await owner.put("/api/me/claude-credential/token", { token: "sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-wxyz" });
    const id = (await owner.post(`/api/projects`, { key: "agenda", name: "Agenda da clínica" })).body.id as string;
    base = `/api/projects/${id}`;
    viewer = srv.client();
    await owner.put(`${base}/members/${(await viewer.signup("ver@example.com")).userId}`, { roles: ["viewer"] });
    stranger = srv.client();
    await stranger.signup("fora@example.com");
    const cfg = await pairAgent(srv.base, (await owner.post(`/api/pairing-codes`)).body.code, mkdtempSync(join(tmpdir(), "ap-ws-")));
    await owner.put(`/api/machines/${cfg.agentId}/projects`, { projectIds: [id] });
    tunnels.push(cfg);
    cfg.start();
    await until(() => srv.relay.isOnline(cfg.agentId));
    expect((await owner.post(`${base}/ideas`, { text: "uma ideia cedo demais" })).status).toBe(409);
    await owner.post(`${base}/lifecycle/start`, { idea: "agenda de uma clínica", presence: "unattended" });
    await until(async () => (await projectView(owner, base)).awaitingStart?.seq === 1, 20000);
  }, 40000);
  afterAll(async () => {
    for (const t of tunnels) t.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("keeps pictures only of who may ask, and shows them only to the project", async () => {
    expect((await viewer.post(`${base}/images`, { data: PNG })).status).toBe(403);
    expect((await owner.post(`${base}/images`, { data: Buffer.from("<svg onload='alert(1)'/>").toString("base64") })).status).toBe(400);
    expect((await owner.post(`${base}/images`, { data: Buffer.concat([Buffer.from(PNG, "base64"), Buffer.alloc(3_100_000)]).toString("base64") })).status).toBe(413);
    const id = await upload();
    const r = await viewer.raw("GET", `${base}/images/${id}`);
    expect([r.status, r.headers.get("content-type"), r.headers.get("x-content-type-options")]).toEqual([200, "image/png", "nosniff"]);
    expect(Buffer.from(await r.arrayBuffer()).toString("base64")).toBe(PNG);
    expect((await stranger.get(`${base}/images/${id}`)).status).toBeGreaterThanOrEqual(403);
    expect((await owner.get(`${base}/images/nada`)).status).toBe(404);
  });

  it("an idea is drawn, redrawn and becomes a request in the release being planned, with all it showed", async () => {
    const image = await upload();
    expect((await viewer.post(`${base}/ideas`, { text: "bloquear feriados na agenda" })).status).toBe(403);
    const made = await owner.post(`${base}/ideas`, { text: "bloquear feriados na agenda", kind: "improvement", images: [image] });
    expect(made.status).toBe(201);
    const id = made.body.id as string;
    const v1 = await ready(id, 1);
    expect(v1).toMatchObject({ text: "bloquear feriados na agenda", images: [image], pending: "", versions: [{ version: 1, screens: [{ id: "mes" }, { id: "dia" }] }] });
    expect(calls.at(-1)).toMatchObject({ type: "write_mockup", pictures: 1, input: { idea: "bloquear feriados na agenda" } });
    // It waits on the Backlog and the project did not move.
    expect((await plan()).ideas).toEqual([{ id, title: "Bloquear feriados", version: 1, state: "ready" }]);
    expect((await projectView(owner, base)).project).toMatchObject({ phase: "planning", engine: "waiting" });
    const page = await owner.raw("GET", `${base}/ideas/${id}/mockup/1`);
    expect(page.headers.get("content-security-policy")).toMatch(/^sandbox allow-scripts; default-src 'none'/);

    expect((await owner.post(`${base}/ideas/${id}/redraw`, {})).status).toBe(409);
    breaks = true;
    expect((await owner.post(`${base}/ideas/${id}/redraw`, { note: "mostre o nome" })).status).toBe(200);
    expect(await until(async () => { const i = await idea(id); return i.state === "failed" && i; }, 15000)).toMatchObject({ pending: "mostre o nome" });
    // A failed drawing does not stop the project, and is tried again with the same request.
    expect((await projectView(owner, base)).project.engine).toBe("waiting");
    breaks = false;
    expect((await owner.post(`${base}/ideas/${id}/redraw`, {})).status).toBe(200);
    expect((await ready(id, 2)).versions[1]).toMatchObject({ request: "mostre o nome", answer: "Coloquei o nome do feriado." });
    expect(calls.at(-1)!.input).toMatchObject({ changeRequest: "mostre o nome", previous: { version: 1 } });

    // The interview sees the prototype and the picture.
    await owner.post(`${base}/issues/interview`, { text: "bloquear feriados na agenda", ideaId: id });
    expect(prompts.at(-1)).toContain("<prototype>\n# Protótipo v2");
    expect(asked.at(-1)).toBe(1);

    const issue = (await owner.post(`${base}/issues`, { title: "Bloquear feriados na agenda", description: "Fechar os dias.", kind: "improvement", ideaId: id })).body;
    expect(issue).toMatchObject({ key: "I-001", status: "scheduled" });
    const p = await plan();
    expect(p.ideas).toEqual([]);
    expect(p.releases[0].milestones[0].items[0]).toMatchObject({ key: "I-001", images: true, prototype: true });
    expect((await owner.get(`${base}/items/I-001`)).body.issue).toMatchObject({ images: [image], prototype: { idea: id, version: 2 } });
    // Decided once.
    expect((await owner.post(`${base}/issues`, { title: "De novo", kind: "improvement", ideaId: id })).status).toBe(409);
    expect((await owner.post(`${base}/ideas/${id}/redraw`, { note: "mais" })).status).toBe(409);
  });

  it("a discarded idea leaves the Backlog", async () => {
    const id = (await owner.post(`${base}/ideas`, { text: "pagar a consulta pelo link" })).body.id as string;
    await ready(id, 1);
    expect((await owner.post(`${base}/ideas/${id}/discard`)).status).toBe(200);
    expect((await plan()).ideas).toEqual([]);
    expect((await owner.post(`${base}/ideas/${id}/discard`)).status).toBe(409);
  });

  it("the release starts with what waited without one, and who builds sees the pictures and the prototype", { timeout: 60000 }, async () => {
    const image = await upload();
    const b = (await owner.post(`${base}/issues`, { title: "Exportar a agenda", kind: "improvement", images: [image] })).body;
    await owner.post(`${base}/backlog/move`, { key: b.key, to: { pool: true } });
    expect((await plan()).pool.items).toEqual([expect.objectContaining({ key: b.key, images: true, prototype: false })]);
    expect((await owner.post(`${base}/backlog/start`, { all: true })).status).toBe(200);
    await until(async () => (await projectView(owner, base)).openCheckpoint?.kind === "release", 30000);
    expect((await plan()).pool.total).toBe(0);
    const built = calls.filter((c) => c.type === "implement_task");
    expect(built.map((c) => [c.input.task.title, c.pictures, c.input.prototype ?? null])).toEqual(expect.arrayContaining([
      ["Cadastrar clientes", 0, null],
      ["I-001: Bloquear feriados na agenda", 1, "# Protótipo v2"],
      [`${b.key}: Exportar a agenda`, 1, null],
    ]));
  });

  it.skipIf(!process.env.PW_PATH)("goes through it in the browser: paste, try, ask, start", { timeout: 120_000 }, async () => {
    const { chromium } = await import(process.env.PW_PATH!);
    const browser = await chromium.launch();
    const errors: string[] = [];
    const open = async (o: { width: number; height: number; theme?: string; lang?: string }) => {
      const ctx = await browser.newContext({ viewport: { width: o.width, height: o.height }, deviceScaleFactor: 2, colorScheme: o.theme ?? "light" });
      await ctx.addInitScript((lang: string) => { try { localStorage.setItem("autopilot.lang", lang); } catch { /* the sealed frame has no storage */ } }, o.lang ?? "pt-BR");
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: new URL(srv.base).hostname, path: "/" })));
      const page = await ctx.newPage();
      page.setDefaultTimeout(15_000);
      page.on("pageerror", (e: Error) => errors.push(e.message));
      return page;
    };
    const shot = async (page: any, name: string) => { if (process.env.SHOTS) { await page.waitForTimeout(500); await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); } };
    const wide = (page: any) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    /** A drawing pasted as a screenshot would be. */
    const paste = (page: any) => page.evaluate(async () => {
      const c = document.createElement("canvas"); c.width = 2400; c.height = 1500;
      const g = c.getContext("2d")!; g.fillStyle = "#fff"; g.fillRect(0, 0, 2400, 1500); g.fillStyle = "#0f766e"; g.fillRect(0, 0, 2400, 220); g.strokeStyle = "#e02424"; g.lineWidth = 40; g.strokeRect(1300, 500, 500, 400);
      const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), "image/png"));
      const dt = new DataTransfer(); dt.items.add(new File([blob], "print.png", { type: "image/png" }));
      document.querySelector("#newItemDialog textarea")!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    try {
      // The first release went out: the second is being planned.
      const l = await projectView(owner, base);
      if (l.openCheckpoint) await owner.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision: "approve" });
      await until(async () => (await projectView(owner, base)).awaitingStart?.seq === 2, 20000);
      const url = `${srv.base}/#/p/${base.split("/").at(-1)}`;
      const page = await open({ width: 1440, height: 900 });
      await page.goto(`${srv.base}/`);
      await page.click(".fstrip");
      await page.waitForSelector(".fstrip-pane :text('Release 2 em planejamento: Lembretes')");
      await shot(page, "01-painel");
      await page.goto(`${url}/overview`);
      await page.waitForSelector(".now-card :text('Release 2 em planejamento: Lembretes')");
      expect(await wide(page)).toBe(0);
      await shot(page, "02-planejamento");

      await page.click(".now-card .btn:has-text('Novo pedido')");
      await page.fill("#newItemDialog textarea", "bloquear feriados na agenda");
      await paste(page);
      await page.waitForSelector("#newItemDialog .pic img");
      expect(await page.locator("#newItemDialog .pic img").evaluate(async (i: HTMLImageElement) => { await i.decode(); return i.naturalWidth; })).toBe(1568);
      await shot(page, "03-novo-pedido");
      await page.click("#newItemDialog .btn:has-text('Provar com um protótipo')");
      const frame = page.frameLocator("#mockupDialog iframe");
      await frame.locator("h1", { hasText: "Setembro" }).waitFor({ timeout: 15_000 });
      await shot(page, "04-prototipo");
      await page.fill("#mockupAsk", "mostre o nome do feriado");
      await page.click("#mockupDialog .btn:has-text('Redesenhar')");
      await page.locator(".mockup-msg", { hasText: "Coloquei o nome" }).waitFor({ timeout: 15_000 });
      await page.locator("#mockupDialog .dialog-x").click();
      await page.goto(`${url}/backlog`);
      await page.waitForSelector(".pcard-idea:has-text('Protótipo, versão 2')");
      expect(await wide(page)).toBe(0);
      await shot(page, "05-backlog");
      // Drawn again while the Backlog is open: the card follows it.
      const idea = (await owner.get(`${base}/backlog/plan`)).body.ideas[0].id;
      await owner.post(`${base}/ideas/${idea}/redraw`, { note: "mostre o ano" });
      await page.waitForSelector(".pcard-idea:has-text('Protótipo, versão 3')");
      await page.click(".pcard-idea");
      await frame.locator("h1").waitFor();
      await page.click("#mockupDialog .btn:has-text('Virar pedido')");
      await page.locator("#newItemDialog").getByRole("radio", { name: "Só a recepção" }).click();
      await page.click("#newItemDialog .btn-primary");
      await page.locator("#newItemDialog").getByRole("radio", { name: "Sim" }).click();
      await page.click("#newItemDialog .btn-primary");
      await page.getByText("Posso seguir assim?").waitFor();
      await page.click("#newItemDialog .btn-primary");
      await page.waitForSelector("#newItemDialog .intake-draft");
      await page.click("#newItemDialog .btn-primary");
      await page.waitForSelector(".toast:has-text('entrou na release 2')");
      await page.waitForSelector(".ms-loose .pcard:has-text('Bloquear feriados')");
      await page.click(".ms-loose .pcard:has-text('Bloquear feriados')");
      await page.click("#taskDialog .ref-link");
      await page.waitForSelector("#itemDialog .pic img");
      await shot(page, "06-pedido");
      await page.locator("#itemDialog .dialog-x").click();
      await page.evaluate(() => document.querySelectorAll("dialog[open]").forEach((d) => (d as HTMLDialogElement).close()));

      await owner.post(`${base}/issues`, { title: "Feed RSS", kind: "improvement" }).then((r) => owner.post(`${base}/backlog/move`, { key: r.body.key, to: { pool: true } }));
      const phone = await open({ width: 390, height: 844 });
      await phone.goto(`${url}/overview`);
      await phone.waitForSelector(".now-card .btn-primary");
      expect(await wide(phone)).toBe(0);
      await shot(phone, "07-celular");
      const dark = await open({ width: 1440, height: 900, theme: "dark", lang: "en" });
      await dark.goto(`${url}/backlog`);
      await dark.click(".pcol .btn-primary:has-text('Start the release')");
      await dark.waitForSelector("#startReleaseDialog[open]");
      await shot(dark, "08-escuro-ingles");

      await page.reload();
      await page.click(".pcol .btn-primary:has-text('Começar a release')");
      await page.check("#startReleaseDialog input[type=checkbox]");
      await shot(page, "09-confirmar");
      await page.click("#startReleaseDialog .btn-primary");
      await page.waitForSelector(".toast:has-text('A release 2 começou')");
      // Its milestones follow without anyone, until the delivery waits for its approval.
      await until(async () => (await projectView(owner, base)).openCheckpoint?.kind === "release", 30000);
      expect(calls.filter((c) => c.type === "implement_task").map((c) => c.input.task.title)).toEqual(expect.arrayContaining(["Enviar lembrete", expect.stringContaining("Feed RSS")]));
      await page.goto(`${url}/overview`);
      await page.waitForSelector("#decisao");
      await shot(page, "10-aprovar");
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  });
});
