/**
 * The mockup of a new product: a few screens after the interview, that the person goes on with,
 * sends back (a limited number of times), stops at or skips, before any requirement is written.
 * With SHOTS=<dir> (and PW_PATH), also uses the page in a browser and takes screenshots of it.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor } from "../src/runner/executor.js";
import { mockupPage } from "../src/lifecycle/mockup-page.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, projectView, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();

const STYLES = `:root{--c:#0f766e}body{background:#f4f6f5;color:#17211f}main{max-width:960px;margin:0 auto;padding:24px}h1{font-size:28px}
.list{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px}.card{background:#fff;border:1px solid #dbe3e0;border-radius:12px;padding:16px;color:inherit;text-decoration:none;display:block}
.btn{display:inline-block;background:var(--c);color:#fff;border-radius:8px;padding:12px 20px;text-decoration:none;margin-top:16px}`;
const SCREENS = [
  { id: "agenda", title: "Agenda", html: `<main><h1>Quadras livres hoje</h1><div class="list"><a class="card" href="#horario"><b>Quadra Azul</b><p>18h às 19h · R$ 80</p></a><a class="card" href="#horario"><b>Quadra do Parque</b><p>19h às 20h · R$ 95</p></a><a class="card" href="#horario"><b>Arena Norte</b><p>20h às 21h · R$ 110</p></a></div></main>` },
  { id: "horario", title: "Horário", html: `<main><h1>Quadra Azul, 18h</h1><p>Coberta, com vestiário. Você divide o valor com a turma.</p><a class="btn" href="#pronto">Reservar por R$ 80</a></main>` },
  { id: "pronto", title: "Reserva feita", html: `<main><h1>Reserva feita</h1><p>Mandamos o convite para a turma.</p><a class="btn" href="#agenda">Ver a agenda</a></main>` },
];

/** What each project's interview says about it, by project key. */
const briefs: Record<string, object> = { api: { has_ui: false, mockup: true }, pequeno: { has_ui: true, mockup: false } };
const calls: { project: string; type: string; input: any }[] = [];
const mocks = (project: string) => calls.filter((c) => c.project === project && c.type === "write_mockup");
const prds = (project: string) => calls.filter((c) => c.project === project && c.type === "write_artifact" && c.input.kind === "prd");
const seen = (type: string, f: (input: any, project: string) => object | Promise<object>): Executor => async (c) => {
  calls.push({ project: c.step.projectId, type, input: c.step.input });
  return { output: await f(c.step.input, c.step.projectId) };
};
let release!: () => void;
const held = new Promise<void>((r) => (release = r));

const fakes: Record<string, Executor> = {
  interview: seen("interview", (_i, p) => ({ title: "Reservas", brief_markdown: "# Brief", has_ui: true, mockup: true, ...briefs[p] })),
  write_mockup: seen("write_mockup", async (i, p) => {
    if (p === "pular") await held;
    if (p === "falha") return { title: "x", content_markdown: "x", styles: "", screens: [SCREENS[0], SCREENS[0]] };
    return { title: "Reserva de quadras", content_markdown: `# Mockup v${(i.previous?.version ?? 0) + 1}`, summary: "- **Fluxo**: da agenda à reserva em dois toques.\n- **Confira**: se o preço aparece na hora certa.", styles: STYLES, screens: SCREENS };
  }),
  write_artifact: seen("write_artifact", (i) => ({ title: "doc", content_markdown: `# ${i.kind}`, summary: "s", ...(i.kind === "prd" ? { has_ui: true } : {}) })),
  review_artifact: seen("review_artifact", () => ({ findings: [], summary: "" })),
  write_plan: seen("write_plan", () => ({ plan_markdown: "# Plano", releases: [{ title: "MVP", milestones: [{ title: "Base", tasks: [{ title: "Agenda" }] }] }] })),
};

describe("the mockup's page", () => {
  it("lets nothing written by the model run or load", () => {
    const { html, headers } = mockupPage({
      styles: "a{color:red}</style><script>alert(1)</script>",
      screens: [{ id: "a", title: "A", html: `<p>oi</p><script>alert(2)</script><meta http-equiv="refresh" content="0;url=https://example.com"><iframe src="https://example.com"></iframe><b>fim</b></script>` }],
    });
    expect(html.replace(/<style>.*?<\/style>/s, "").match(/<script/g)).toHaveLength(2);
    expect(html.match(/<\/style>/g)).toHaveLength(1);
    const data = JSON.parse(/id="mockup">(.*?)<\/script>/s.exec(html)![1]!);
    expect(data.screens[0].html).toBe("<p>oi</p><b>fim</b></script>");
    const csp = headers["content-security-policy"];
    expect(csp).toMatch(/^sandbox allow-scripts; default-src 'none'; script-src 'sha256-[^']+';/);
    expect(csp).not.toMatch(/allow-same-origin|script-src[^;]*unsafe/);
  });
});

describe.skipIf(!pgUp || !agentBuilt())("mockup stage", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  let machineId: string;
  const ids: string[] = [];
  const tunnels: AgentHandle[] = [];

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: fakes });
    owner = srv.client();
    await owner.signup("dono@example.com");
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    const cfg = await pairAgent(srv.base, code, mkdtempSync(join(tmpdir(), "ap-ws-")));
    machineId = cfg.agentId;
    tunnels.push(cfg);
    cfg.start();
    await until(() => srv.relay.isOnline(machineId));
  });
  afterAll(async () => {
    release();
    for (const t of tunnels) t.stop();
    await srv?.app.close();
    await env?.drop();
  });

  async function start(key: string, opts: object = {}) {
    const id = (await owner.post(`/api/projects`, { key, name: key })).body.id as string;
    ids.push(id);
    await owner.put(`/api/machines/${machineId}/projects`, { projectIds: ids });
    const base = `/api/projects/${id}`;
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "reservar quadras de esporte", mode: "idea", preset: "standard", ...opts })).status).toBe(201);
    const life = () => projectView(owner, base);
    return {
      id, base, life,
      waiting: (stage: string) => until(async () => { const x = await life(); return x.openCheckpoint?.stage === stage && x; }, 15000),
      decide: (l: any, decision: string, note?: string) => owner.post(`${base}/checkpoints/${l.openCheckpoint.id}/decide`, { decision, note }),
      statuses: (l: any) => Object.fromEntries(l.stages.filter((s: any) => s.key.startsWith("mockup")).map((s: any) => [s.key, s.status])),
    };
  }

  it("shows the screens, takes a limited number of adjustments and feeds the requirements", async () => {
    const p = await start("quadras");
    let l = await p.waiting("mockup_checkpoint");
    expect(calls.filter((c) => c.project === "quadras").map((c) => c.type)).toEqual(["interview", "write_mockup"]);
    expect(mocks("quadras")[0]!.input.sources.map((d: any) => d.kind)).toEqual(["brief"]);
    expect(l.openCheckpoint.options.map((o: any) => o.id)).toEqual(["approve", "request_changes", "stop"]);
    expect(l.openCheckpoint.mockup).toEqual({ version: 1, adjustmentsLeft: 3 });

    // The names come with the document; the screens come only as the sealed page.
    const doc = (await owner.get(`${p.base}/artifacts/mockup/1`)).body;
    expect(doc.screens).toEqual(SCREENS.map(({ id, title }) => ({ id, title })));
    expect(JSON.stringify(l)).not.toContain("Quadra Azul");
    const page = await fetch(`${srv.base}${p.base}/mockup/1`, { headers: { cookie: [...owner.cookies].map(([k, v]) => `${k}=${v}`).join("; ") } });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("sandbox allow-scripts;");
    expect(await page.text()).toContain("Quadra Azul");
    expect((await fetch(`${srv.base}${p.base}/mockup/1`)).status).toBe(401);
    expect((await owner.get(`${p.base}/mockup/9`)).status).toBe(404);
    // Not a document to edit by hand.
    expect((await owner.put(`${p.base}/artifacts/mockup`, { content: "x" })).status).toBe(404);

    await shoot(p.id);

    expect((await p.decide(l, "request_changes")).status).toBe(400);
    for (let v = 2; v <= 4; v++) {
      expect((await p.decide(l, "request_changes", `**Agenda**: ajuste ${v}`)).status).toBe(200);
      l = await until(async () => { const x = await p.life(); return x.openCheckpoint?.mockup?.version === v && x; }, 15000);
      expect(l.openCheckpoint.mockup.adjustmentsLeft).toBe(4 - v);
    }
    const last = mocks("quadras").at(-1)!.input;
    expect(last.changeRequest).toBe("**Agenda**: ajuste 4");
    expect(last.previous).toMatchObject({ version: 3, content: "# Mockup v3", styles: STYLES, screens: SCREENS });
    // No more rounds: go on or stop.
    expect(l.openCheckpoint.options.map((o: any) => o.id)).toEqual(["approve", "stop"]);
    expect((await p.decide(l, "request_changes", "mais uma")).status).toBe(400);
    expect(prds("quadras")).toHaveLength(0);

    expect((await p.decide(l, "approve", "**Agenda**: mostrar a distância")).status).toBe(200);
    l = await p.waiting("prd_checkpoint");
    expect(p.statuses(l)).toEqual({ mockup: "done", mockup_checkpoint: "done" });
    const prd = prds("quadras")[0]!.input;
    expect(prd.sources.map((d: any) => `${d.kind} ${d.version}`)).toEqual(["brief 1", "mockup 4"]);
    expect(prd.changeRequest).toBe("**Agenda**: mostrar a distância");
    const review = calls.find((c) => c.project === "quadras" && c.type === "review_artifact")!.input;
    expect(review.sources.map((d: any) => d.kind)).toEqual(["brief", "mockup"]);

    expect((await p.decide(l, "approve")).status).toBe(200);
    await p.waiting("plan_checkpoint");
    const kinds = (kind: string) => calls.find((c) => c.project === "quadras" && c.input.kind === kind)!.input.sources.map((d: any) => d.kind);
    expect(kinds("architecture")).not.toContain("mockup");
    expect(kinds("ux")).toContain("mockup");
    expect(kinds("ui")).toContain("mockup");
  }, 90_000);

  it("stops here: the project is paused, and going on brings the decision back", async () => {
    const p = await start("parar");
    let l = await p.waiting("mockup_checkpoint");
    expect((await p.decide(l, "stop")).status).toBe(200);
    l = await p.life();
    expect(l.openCheckpoint).toBeNull();
    expect(l.project.settings.paused).toBeTruthy();
    expect(prds("parar")).toHaveLength(0);
    expect((await owner.post(`${p.base}/lifecycle/unpause`)).status).toBe(200);
    l = await p.waiting("mockup_checkpoint");
    expect(l.openCheckpoint.mockup).toEqual({ version: 1, adjustmentsLeft: 3 });
    expect(mocks("parar")).toHaveLength(1);
  });

  it("can be skipped while it is drawn, and after it failed", async () => {
    const p = await start("pular");
    await until(() => mocks("pular").length === 1);
    expect((await owner.post(`${p.base}/lifecycle/mockup/skip`)).status).toBe(200);
    const l = await p.waiting("prd_checkpoint");
    expect(p.statuses(l)).toEqual({});
    expect(prds("pular")[0]!.input.sources.map((d: any) => d.kind)).toEqual(["brief"]);
    expect((await owner.post(`${p.base}/lifecycle/mockup/skip`)).status).toBe(409);

    // Two screens with the same id: the result is refused and the project stops.
    const f = await start("falha");
    await until(async () => (await f.life()).project.engine === "blocked", 15000);
    expect((await owner.post(`${f.base}/lifecycle/mockup/skip`)).status).toBe(200);
    await f.waiting("prd_checkpoint");
  }, 60_000);

  it("is left out where it does not help: no interface, a small idea, or nobody to look", async () => {
    for (const [key, opts] of [["api", {}], ["pequeno", {}], ["sozinho", { autonomy: 3 }]] as const) {
      const p = await start(key, opts);
      await until(() => prds(key).length > 0, 15000);
      expect(p.statuses(await p.life())).toEqual({});
      expect(mocks(key)).toHaveLength(0);
    }
  }, 60_000);

  /** With SHOTS=<dir>: the decision card, the mockup on a computer and on a phone, and the page of its own. */
  async function shoot(id: string) {
    const shots = process.env.SHOTS;
    if (!shots) return;
    const { chromium } = await import(process.env.PW_PATH || "playwright");
    const browser = await chromium.launch();
    const u = new URL(srv.base);
    const views = [
      { name: "claro", theme: "light", lang: "pt-BR", viewport: { width: 1360, height: 900 } },
      { name: "escuro", theme: "dark", lang: "en", viewport: { width: 1360, height: 900 } },
      { name: "celular", theme: "light", lang: "pt-BR", viewport: { width: 390, height: 840 } },
    ];
    for (const v of views) {
      const ctx = await browser.newContext({ viewport: v.viewport, deviceScaleFactor: 2, colorScheme: v.theme as any });
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: u.hostname, path: "/" })));
      await ctx.addInitScript((lang: string) => { try { localStorage.setItem("autopilot.lang", lang); } catch { /* the sealed frame has no storage */ } }, v.lang);
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e: Error) => errors.push(e.message));
      const shot = (n: string) => page.screenshot({ path: join(shots, `${v.name}-${n}.png`) });
      await page.goto(`${srv.base}/#/p/${id}`);
      await page.waitForSelector("#decisao", { timeout: 20_000 });
      await page.waitForTimeout(600);
      // The first visit's welcome is on top.
      const welcome = page.locator(".welcome-dialog[open]");
      if (await welcome.count()) await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      await shot("01-card");
      await page.locator("#decisao .btn-primary").click();
      const frame = page.frameLocator("#mockupDialog iframe");
      await frame.locator("h1", { hasText: "Quadras livres hoje" }).waitFor({ timeout: 10_000 });
      await page.waitForTimeout(300);
      await shot("02-mockup");
      // A link inside the mockup moves the tabs and the comment box; a tab moves the mockup.
      await frame.locator("a", { hasText: "Quadra Azul" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".mockup-tabs .seg-btn")[1]!.getAttribute("aria-pressed") === "true");
      await page.locator("#mockupDialog textarea").fill("Mostrar o endereço da quadra");
      await page.locator(".mockup-tabs .seg-btn").nth(2).click();
      await frame.locator("h1", { hasText: "Reserva feita" }).waitFor();
      expect(await page.locator("#mockupDialog textarea").inputValue()).toBe("");
      expect(await page.locator(".mockup-tabs .has-note").count()).toBe(1);
      if (v.name !== "celular") await page.locator(".mockup-devices .seg-btn").nth(1).click();
      await page.waitForTimeout(300);
      await shot("03-comentario");
      const own = await ctx.newPage();
      await own.goto(`${srv.base}/api/projects/${id}/mockup/1#horario`);
      await own.locator("h1", { hasText: "Quadra Azul" }).waitFor();
      await own.screenshot({ path: join(shots, `${v.name}-04-tela-cheia.png`) });
      expect(errors).toEqual([]);
      await ctx.close();
    }
    await browser.close();
  }
});
