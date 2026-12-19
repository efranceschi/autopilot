/**
 * Seeing what changed while an app is built: a running task's edits in its story (each one a small
 * diff), its live diff, the board card's files and lines, and the Files tab's letters, "Only
 * changed" list and "File | Changes" views. Real agent, real git; a scripted stand-in for Claude.
 * With SHOTS=<dir> (and PW_PATH), also takes screenshots of each screen.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Executor, StepContext } from "../src/runner/executor.js";
import { constructionExecutors } from "../src/runner/construction-executors.js";
import { changeEvent } from "../src/runner/change-event.js";
import { toolSummary } from "../src/runner/claude.js";
import { git } from "../src/runner/git.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, projectView, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();
for (const k of ["GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"]) process.env[k] ??= "t";
for (const k of ["GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL"]) process.env[k] ??= "t@t";
const ok = (o: object) => ({ output: o });
let release!: () => void;
const held = new Promise<void>((r) => (release = r));

const INVENTARIO = `import json


def carregar(caminho):
    dados = json.load(open(caminho))
    return Inventario(dados)


def total(inv):
    return sum(i.quantidade for i in inv.itens)
`;
const INVENTARIO_2 = `import json


def carregar(caminho):
    with open(caminho) as f:
        dados = json.load(f)
    return Inventario(dados)


def total(inv):
    return sum(i.quantidade * i.preco for i in inv.itens)
`;

/** What a real run logs for one tool call that changed a file. */
function edited(c: StepContext, dir: string, tool: string, input: Record<string, unknown>, result: string) {
  c.emit("tool_use", toolSummary(tool, input));
  c.emit("tool_result", result);
  const ch = changeEvent(tool, input, result, dir, posix);
  if (ch) c.emit("change", JSON.stringify(ch));
}

const fakeClaude = (async (c: StepContext, _prompt: string, _schema: unknown, o: { cwd?: string }) => {
  const input = c.step.input as any;
  const dir = o.cwd!;
  const file = (p: string) => join(dir, ...p.split("/"));
  if (c.step.type === "implement_task" && input.task.key === "T-001") {
    mkdirSync(file("src"), { recursive: true });
    for (const [p, text] of [["src/inventario.py", INVENTARIO], ["src/legado.py", "# código antigo\nprint('legado')\n"]] as const) {
      writeFileSync(file(p), text);
      edited(c, dir, "write", { file_path: file(p), content: text }, `Criado ${file(p)} (${text.length} bytes).`);
    }
    return { output: { summary: "- criou `src/inventario.py`", tests: "ok" } };
  }
  if (c.step.type === "implement_task") {
    // Starts from what T-001 integrated.
    await git(c, dir, "merge", "-q", "--ff-only", input.releaseBranch);
    c.emit("tool_use", toolSummary("read", { file_path: file("src/inventario.py") }));
    c.emit("tool_result", "ok");
    writeFileSync(file("src/inventario.py"), INVENTARIO.replace("    dados = json.load(open(caminho))\n", "    with open(caminho) as f:\n        dados = json.load(f)\n"));
    edited(c, dir, "edit", { file_path: file("src/inventario.py"), old_string: "    dados = json.load(open(caminho))\n", new_string: "    with open(caminho) as f:\n        dados = json.load(f)\n" }, `Editado ${file("src/inventario.py")} (1 substituição(ões)).`);
    writeFileSync(file("src/inventario.py"), INVENTARIO_2);
    edited(c, dir, "edit", { file_path: file("src/inventario.py"), old_string: "    return sum(i.quantidade for i in inv.itens)", new_string: "    return sum(i.quantidade * i.preco for i in inv.itens)" }, `Editado ${file("src/inventario.py")} (1 substituição(ões)).`);
    const conf = "import pytest\n\n\n@pytest.fixture\ndef inventario(tmp_path):\n    caminho = tmp_path / \"T-078.json\"\n    caminho.write_text(\"[]\")\n    return caminho\n";
    writeFileSync(file("conftest.py"), conf);
    edited(c, dir, "write", { file_path: file("conftest.py"), content: conf }, `Criado ${file("conftest.py")} (${conf.length} bytes).`);
    rmSync(file("src/legado.py"));
    c.emit("tool_use", "bash[Remove o módulo antigo]: rm src/legado.py");
    c.emit("tool_result", "ok");
    c.emit("tool_use", "bash[Roda os testes]: uv run pytest -q");
    await held;
    c.emit("tool_result", "ok");
    return { output: { summary: "- isolou o estado dos testes", tests: "ok" } };
  }
  if (c.step.type === "qa_gate") {
    return { output: { hard_floor: { build_ok: true, tests_ok: true, secrets_found: false, evidence: "" }, exit_check: { passed: true, evidence: "" }, findings: [], summary: "", commands: {} } };
  }
  return { output: { version: "0.1.0", review_markdown: "# Revisão", summary: "" } };
}) as any;

const built = constructionExecutors(fakeClaude);
const executors: Record<string, Executor> = {
  interview: async () => ok({ title: "Inventário", brief_markdown: "# Brief", has_ui: false }),
  write_artifact: async (c) => ok({ title: "doc", content_markdown: "# doc", summary: "s", ...((c.step.input as any).kind === "prd" ? { has_ui: false } : {}) }),
  review_artifact: async () => ok({ findings: [], summary: "" }),
  write_plan: async () =>
    ok({
      plan_markdown: "# Plano",
      releases: [{ title: "MVP", milestones: [{ title: "Base", tasks: [{ title: "Carregar o inventário" }, { title: "Isolar o estado dos testes", depends_on: ["Carregar o inventário"] }] }] }],
    }),
  implement_task: built.implement_task,
  qa_gate: built.qa_gate,
  release_review: built.release_review,
};

describe.skipIf(!pgUp || !agentBuilt())("what changed, on every screen", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  const tunnels: AgentHandle[] = [];

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors });
    owner = srv.client();
    await owner.signup("dono@example.com");
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    const agent = await pairAgent(srv.base, code, mkdtempSync(join(tmpdir(), "ap-chg-")));
    tunnels.push(agent);
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
    (globalThis as any).agentId = agent.agentId;
  });
  afterAll(async () => {
    release();
    for (const t of tunnels) t.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("shows a running task's edits, its live diff and the files it changed", async () => {
    const id = (await owner.post(`/api/projects`, { key: "inv", name: "Inventário" })).body.id as string;
    const base = `/api/projects/${id}`;
    await owner.put(`/api/machines/${(globalThis as any).agentId}/projects`, { projectIds: [id] });
    expect((await owner.post(`${base}/lifecycle/start`, { idea: "um inventário", presence: "unattended" })).status).toBe(201);

    const l = await until(async () => {
      const v = await projectView(owner, base);
      return v.plan.some((t: any) => t.key === "T-001" && t.status === "done") && v.plan.some((t: any) => t.key === "T-002" && t.status === "doing") && v;
    }, 30000);
    // The finished task: its files and lines, counted once.
    expect(l.plan.find((t: any) => t.key === "T-001").changed).toEqual({ files: 2, add: 12, del: 0 });

    // The running one: its step totals every change line, and its diff is read live.
    const step = await until(async () => {
      const b = (await owner.get(`${base}/steps?task=T-002`)).body; const s = (b.items ?? b.steps ?? b)[0];
      return s && s.changes.paths.length === 2 && s.events.some((e: any) => e.text.includes("pytest")) && s;
    }, 15000);
    expect(step.changes).toEqual({ paths: ["conftest.py", "src/inventario.py"], add: 11, del: 2 });
    const live = (await owner.get(`${base}/tasks/T-002/changes`)).body;
    expect(live.live).toBe(true);
    expect(live.files).toEqual(["conftest.py", "src/inventario.py", "src/legado.py"]);
    expect(live.diff).toContain("+    with open(caminho) as f:");
    expect(live.diff).toContain("deleted file");

    const files = (await owner.get(`${base}/files/changes?source=task:T-002`)).body.files;
    expect(files.map((f: any) => `${f.status} ${f.path} +${f.add} -${f.del}`)).toEqual(["A conftest.py +8 -0", "M src/inventario.py +3 -2", "D src/legado.py +0 -2"]);

    await shoot(id, step.stepId);
  }, 180_000);

  /** With SHOTS=<dir>: the board, the run with its edits, the live diff and the Files tab. */
  async function shoot(id: string, stepId: string) {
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
      await ctx.addInitScript((lang: string) => localStorage.setItem("autopilot.lang", lang), v.lang);
      const page = await ctx.newPage();
      page.on("pageerror", (e: Error) => console.log("PAGEERROR", e.message));
      const shot = (n: string) => page.screenshot({ path: join(shots, `${v.name}-${n}.png`) });
      // The board: the running card's files and lines.
      await page.goto(`${srv.base}/#/p/${id}`);
      await page.waitForSelector(".bcard-changes:not([hidden])", { timeout: 20_000 });
      await page.waitForTimeout(500);
      await shot("01-quadro");
      // The run: an edit opened under "Edited", a file of the group opened.
      await page.goto(`${srv.base}/#/p/${id}/step/${stepId}`);
      await page.waitForSelector(".stat-changes", { timeout: 20_000 });
      const toggles = page.locator(".tl-change");
      if (await toggles.count()) await toggles.first().click();
      const chips = page.locator(".chip-btn");
      if (await chips.count()) await chips.first().click();
      await page.waitForTimeout(400);
      await shot("02-execucao");
      // The run's chip: the task's whole diff, live.
      await page.locator(".stat-changes").first().click();
      await page.waitForSelector("#changesDialog .diff-file", { timeout: 20_000 });
      await page.waitForTimeout(400);
      await shot("03-diff-ao-vivo");
      // One file of it, before and after, in the code editor.
      const compare = page.locator("#changesDialog button[aria-label*='inventario.py']").filter({ has: page.locator("use[href$='#i-columns']") });
      if (await compare.count()) {
        await compare.first().click();
        await page.waitForSelector("#fileDialog .cv-diff .cm-editor", { timeout: 20_000 });
        await page.waitForTimeout(500);
        await shot("03b-comparar");
        await page.keyboard.press("Escape");
      } else console.log("NO COMPARE BUTTON");
      await page.keyboard.press("Escape");
      // The Files tab on the task's copy: letters, a dot on src, then only the changed files.
      await page.goto(`${srv.base}/#/p/${id}/files/task%3AT-002`);
      await page.waitForSelector(".files-tree .chg-badge", { timeout: 20_000 });
      await page.locator(".ft-dir").first().click();
      await page.waitForTimeout(600);
      await page.locator(".ft-row", { hasText: "inventario.py" }).first().click();
      await page.waitForSelector(".cm-editor .cm-chg", { timeout: 20_000 });
      await page.waitForTimeout(500);
      await shot("04-arquivos-arquivo");
      // The editor's own search (Ctrl+F), in the interface language.
      await page.locator(".cm-content").first().click();
      await page.keyboard.press("Control+f");
      await page.keyboard.type("dados");
      await page.waitForSelector(".cm-search", { timeout: 5_000 });
      await page.waitForTimeout(300);
      await shot("04b-arquivos-busca");
      await page.locator(".files-only").click();
      await page.locator(".ft-row", { hasText: "inventario.py" }).first().click();
      await page.waitForSelector(".cv-diff .cm-changedLine, .cv-diff .cm-inlineChangedLine", { timeout: 20_000 });
      await page.waitForTimeout(400);
      await shot("05-arquivos-so-alterados");
      // The project's folder: a file edited and saved from the page.
      await page.goto(`${srv.base}/#/p/${id}/files/folder/.gitignore`);
      await page.waitForSelector(".file-view .cm-editor", { timeout: 20_000 });
      await page.click(".file-head button[aria-label*='.gitignore']:has(use[href$='#i-edit'])");
      await page.waitForSelector(".file-view.is-editing .cm-content[contenteditable=true]", { timeout: 20_000 });
      await page.keyboard.press("Control+End");
      await page.keyboard.type(`dist/\n# ${v.name}\n`);
      await page.waitForSelector(".file-view.is-dirty", { timeout: 5_000 });
      await page.waitForTimeout(300);
      await shot("06-editando");
      // (The test server's public address is the one it was built with, port 0, so its CSRF check would refuse the page's origin.)
      await page.route("**/files/content", async (r: any) => r.fulfill({ response: await r.fetch({ headers: { ...r.request().headers(), origin: "http://127.0.0.1:0" } }) }));
      await page.keyboard.press("Control+s");
      await page.waitForSelector(".file-view:not(.is-editing) .cm-editor", { timeout: 20_000 });
      await page.waitForTimeout(600);
      await shot("07-salvo");
      await ctx.close();
    }
    await browser.close();
  }
});
