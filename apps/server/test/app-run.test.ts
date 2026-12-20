/**
 * Iniciar / Parar the project's own app: the command from the settings runs on
 * the real agent, its output reaches the page, and only who manages the
 * project may start, stop or read it.
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";
import { findUrl, plainLog } from "../src/app-runner.js";
import { runFromAnswer, runFromFiles } from "../src/app-detect.js";
import { commandLines } from "@auto-pilot/protocol";
import { writeFileSync } from "node:fs";

describe("commands of several lines", () => {
  it("go to the prompts as one script in a code block", () => {
    expect(commandLines({ build: "npm run build", test: "export PATH=/opt/homebrew/bin:$PATH\nnpm test" })).toEqual([
      "- build: `npm run build`",
      "- test (a script: run all of its lines together, in one shell):\n\n```sh\nexport PATH=/opt/homebrew/bin:$PATH\nnpm test\n```",
    ]);
  });
});

describe("finding how the app starts", () => {
  const detect = (files: Record<string, string>) => runFromFiles(new Set(Object.keys(files)), async (n) => files[n] ?? null);
  it("reads the usual files of each stack, most likely first", async () => {
    expect(await detect({ "package.json": JSON.stringify({ scripts: { start: "node x", dev: "vite", build: "vite build" } }), "pnpm-lock.yaml": "" })).toEqual(["pnpm run dev", "pnpm start"]);
    expect(await detect({ "package.json": JSON.stringify({ scripts: { start: "node x" } }) })).toEqual(["npm start"]);
    expect(await detect({ "package.json": JSON.stringify({ scripts: { dev: "next" } }), "yarn.lock": "" })).toEqual(["yarn dev"]);
    expect(await detect({ "package.json": "{ broken", Procfile: "release: x\nweb: gunicorn app:app\n" })).toEqual(["gunicorn app:app"]);
    expect(await detect({ "manage.py": "" })).toEqual(["python manage.py runserver"]);
    expect(await detect({ "requirements.txt": "FastAPI==0.115\nuvicorn", "main.py": "" })).toEqual(["uvicorn main:app --reload"]);
    expect(await detect({ "pyproject.toml": "dependencies = ['flask']", "app.py": "" })).toEqual(["flask --app app run --debug"]);
    expect(await detect({ "go.mod": "", "main.go": "" })).toEqual(["go run ."]);
    expect(await detect({ Makefile: "build:\n\tgo build\nrun:\n\t./x\n", "compose.yaml": "" })).toEqual(["make run", "docker compose up"]);
    expect(await detect({ Gemfile: "gem 'rails'", bin: "", "Procfile.dev": "" })).toEqual(["bin/dev", "bin/rails server"]);
    expect(await detect({ "README.md": "# lib" })).toEqual([]);
  });
  it("takes one command from the model's answer", () => {
    expect(runFromAnswer("npm run dev")).toBe("npm run dev");
    expect(runFromAnswer("```\n`make serve`\n```")).toBe("make serve");
    expect(runFromAnswer("NONE")).toBeNull();
    expect(runFromAnswer("")).toBeNull();
  });
});

const pgUp = await postgresAvailable();

describe("app output", () => {
  it("drops terminal colors and finds the address the app printed", () => {
    expect(plainLog("\x1b[32mready\x1b[0m in 300ms\r\n")).toBe("ready in 300ms\n");
    expect(plainLog("50%\r100%\r")).toBe("50%\n100%");
    expect(findUrl("  ➜  Local:   http://localhost:5173/\n")).toBe("http://localhost:5173/");
    expect(findUrl("Listening on http://0.0.0.0:8000.")).toBe("http://localhost:8000");
    expect(findUrl("see https://vitejs.dev for docs")).toBeNull();
  });
});

describe.skipIf(!pgUp || !agentBuilt())("project app", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client, viewer: Client, outsider: Client;
  let id: string, base: string, folder: string;
  const tunnels: AgentHandle[] = [];

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db);
    owner = srv.client();
    await owner.signup("dono@example.com");
    viewer = srv.client();
    await viewer.signup("leitor@example.com");
    outsider = srv.client();
    await outsider.signup("fora@example.com");
    let root = mkdtempSync(join(tmpdir(), "ap-app-"));
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    const agent = await pairAgent(srv.base, code, root);
    root = join(root, "app");
    mkdirSync(root);
    folder = root;
    tunnels.push(agent);
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
    id = (await owner.post(`/api/projects`, { key: "app", name: "App" })).body.id;
    base = `/api/projects/${id}/app`;
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
    const people = (await owner.get(`/api/projects/${id}/people?q=leitor`)).body;
    const leitor = (people.people ?? people).find((p: any) => p.email === "leitor@example.com");
    await owner.put(`/api/projects/${id}/members/${leitor.id}`, { roles: ["viewer"] });
  });
  afterAll(async () => {
    for (const t of tunnels) t.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("needs a command, and keeps the commands the gate learned", async () => {
    expect((await owner.get(base)).body).toMatchObject({ status: "stopped" });
    expect((await owner.post(`${base}/start`, {})).status).toBe(409);
    await owner.patch(`/api/projects/${id}/settings`, { commands: { test: "make test" } });
    const s = (await owner.patch(`/api/projects/${id}/settings`, { commands: { run: "echo ok" } })).body;
    expect(s.commands).toEqual({ test: "make test", run: "echo ok" });
  });

  it("keeps a script of several lines and runs it in one shell", async () => {
    const script = "  MSG=de-varias-linhas\necho \"$MSG\"\nexit 0  ";
    const saved = (await owner.patch(`/api/projects/${id}/settings`, { commands: { run: script } })).body;
    expect(saved.commands.run).toBe(script.trim());
    await owner.post(`${base}/start`, {});
    await until(async () => (await owner.get(base)).body.log.includes("de-varias-linhas"));
  });

  it("starts, shows its output and address, and stops", async () => {
    await owner.patch(`/api/projects/${id}/settings`, {
      commands: { run: "printf '\\033[32mpronto\\033[0m em http://localhost:4321/\\n'; pwd; trap 'echo tchau; exit 0' TERM; while true; do sleep 0.1; done" },
    });
    const started = await owner.post(`${base}/start`, {});
    expect(started.status).toBe(200);
    expect(started.body.status).toBe("running");
    let view: any;
    await until(async () => {
      view = (await owner.get(base)).body;
      return view.log.includes("pronto") && view.url;
    });
    expect(view).toMatchObject({ status: "running", url: "http://localhost:4321/" });
    expect(view.log).toContain(join("app"));
    expect(view.log).not.toContain("\x1b");

    expect((await viewer.get(base)).status).toBe(403);
    expect((await viewer.post(`${base}/stop`, {})).status).toBe(403);
    expect((await outsider.get(base)).status).toBe(404);

    // A second start while it runs does not start another copy.
    expect((await owner.post(`${base}/start`, {})).body.status).toBe("running");

    const stopped = await owner.post(`${base}/stop`, {});
    expect(stopped.body.status).toBe("stopped");
    await until(async () => (await owner.get(base)).body.log.includes("tchau"));
  });

  it("says when the app ended by itself", async () => {
    await owner.patch(`/api/projects/${id}/settings`, { commands: { run: "echo quebrou; exit 2" } });
    await owner.post(`${base}/start`, {});
    let view: any;
    await until(async () => {
      view = (await owner.get(base)).body;
      return view.status === "exited";
    });
    expect(view).toMatchObject({ status: "exited", code: 2 });
    expect(view.log).toContain("quebrou");
  });

  it("screenshots (SHOTS=<dir>)", async () => {
    const shots = process.env.SHOTS;
    if (!shots) return;
    mkdirSync(shots, { recursive: true });
    await owner.post("/api/me/tips", { seen: ["welcome", "preflight", "tour"] });
    await owner.patch(`/api/projects/${id}/settings`, {
      commands: { run: "printf '\\n> app@1.0.0 dev\\n> vite\\n\\n  \\033[32mVITE v6.0.3\\033[0m  ready in 312 ms\\n\\n  ➜  Local:   http://localhost:5173/\\n  ➜  Network: use --host to expose\\n'; i=0; while true; do i=$((i+1)); [ $i -le 6 ] && echo \"$(date +%H:%M:%S) [vite] page reload src/App.tsx\"; sleep 0.2; done" },
    });
    await owner.patch(`/api/projects/${id}/settings`, { commands: { test: "export PATH=/opt/homebrew/bin:$PATH\nnpm ci\nnpm test" } });
    await owner.post(`${base}/start`, {});
    await until(async () => (await owner.get(base)).body.url);
    await new Promise((r) => setTimeout(r, 1500));
    const { chromium } = await import(process.env.PW_PATH || "playwright");
    const browser = await chromium.launch();
    const u = new URL(srv.base);
    const views = [
      { name: "01-console-claro", theme: "light", lang: "pt-BR", open: "1", viewport: { width: 1440, height: 900 } },
      { name: "02-console-escuro-en", theme: "dark", lang: "en", open: "1", viewport: { width: 1440, height: 900 } },
      { name: "03-barra-fechada", theme: "light", lang: "pt-BR", open: "0", viewport: { width: 1440, height: 900 } },
      { name: "04-celular", theme: "light", lang: "pt-BR", open: "1", viewport: { width: 390, height: 844 } },
      { name: "05-campo-detectar", theme: "light", lang: "pt-BR", open: "0", viewport: { width: 1440, height: 1300 }, section: "execution" },
    ];
    for (const v of views) {
      const ctx = await browser.newContext({ viewport: v.viewport, deviceScaleFactor: 2, colorScheme: v.theme as never });
      await ctx.addCookies([...owner.cookies].map(([name, value]) => ({ name, value, domain: u.hostname, path: "/" })));
      await ctx.addInitScript(([lang, open]: string[]) => { localStorage.setItem("autopilot.lang", lang!); localStorage.setItem("autopilot.appConsole", open!); }, [v.lang, v.open]);
      const page = await ctx.newPage();
      page.on("pageerror", (e: Error) => console.log("PAGEERROR", e.message));
      await page.goto(`${srv.base}/#/p/${id}/settings${(v as { section?: string }).section ? `/${(v as { section?: string }).section}` : ""}`);
      await page.locator("#appDock:not([hidden]) .app-dock-url a").waitFor();
      await page.waitForTimeout(600);
      await page.screenshot({ path: `${shots}/${v.name}.png` });
      await ctx.close();
    }
    await browser.close();
    await owner.post(`${base}/stop`, {});
  }, 120_000);

  it("detects the command from the project's files on the agent", async () => {
    expect((await viewer.post(`${base}/detect`, {})).status).toBe(403);
    writeFileSync(join(folder, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
    writeFileSync(join(folder, "pnpm-lock.yaml"), "");
    const r = await owner.post(`${base}/detect`, {});
    expect(r.body).toEqual({ candidates: [{ command: "pnpm run dev", source: "files" }] });
  });

  it("refuses a risky command on the machine", async () => {
    await owner.patch(`/api/projects/${id}/settings`, { commands: { run: "sudo npm start" } });
    const r = await owner.post(`${base}/start`, {});
    expect(r.status).toBe(403);
  });
});
