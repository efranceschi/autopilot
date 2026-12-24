/**
 * Import of a dev-kit project (its `.dev/` folder). The fixture was written by
 * the dev-kit's own dev_state.py (3.42): plan with two releases, M1 gated,
 * T-003 in progress, two open issues.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";
import { devkitImportOpen, exitCheckText, milestoneGoals, parseDevkit, type DevkitFiles } from "../src/lifecycle/devkit-import.js";

const pgUp = await postgresAvailable();
const FIXTURE = join(__dirname, "fixtures", "devkit");
const read = (f: string) => readFileSync(join(FIXTURE, f), "utf8");

function fixture(): DevkitFiles {
  return {
    state: JSON.parse(read("state.json")),
    docs: {
      "brief.md": read("brief.md"),
      "prd.md": read("prd.md"),
      "architecture.md": read("architecture.md"),
      "decisions.md": read("decisions.md"),
      "plan.md": read("plan.md"),
      "design/ux-flows.md": read("design/ux-flows.md"),
      "design/ui-spec.md": read("design/ui-spec.md"),
    },
  };
}

describe("dev-kit import: reading .dev", () => {
  it("is offered until the end of 31/03/2027 (Brasília)", () => {
    expect(devkitImportOpen(new Date("2026-12-19T00:00:00Z"))).toBe(true);
    expect(devkitImportOpen(new Date("2027-03-31T23:59:00-03:00"))).toBe(true);
    expect(devkitImportOpen(new Date("2027-04-01T00:00:00-03:00"))).toBe(false);
  });

  it("brings documents, releases, milestones, tasks and issues, keeping the keys", () => {
    const imp = parseDevkit(fixture());
    expect(imp.language).toBe("pt-BR");
    expect(imp.hasUi).toBe(true);
    expect(imp.artifacts.map((a) => a.kind)).toEqual(["brief", "prd", "architecture", "ux", "ui", "plan"]);
    // The ADRs travel with the architecture.
    expect(imp.artifacts.find((a) => a.kind === "architecture")!.content).toMatch(/ADR-001/);
    // Construction started: every conception and planning stage is done; the dev-kit has no mockup.
    const { mockup, mockup_checkpoint, ...stages } = imp.stages;
    expect([mockup, mockup_checkpoint]).toEqual(["skipped", "skipped"]);
    expect(Object.values(stages).every((s) => s === "done")).toBe(true);

    expect(imp.releases.map((r) => [r.title, r.released, r.milestones.map((m) => [m.ref, m.closed])])).toEqual([
      ["Entrar e comprar", false, [["M1", true], ["M2", false]]],
      ["Pagamentos", false, [["M3", false]]],
    ]);
    const m1 = imp.releases[0]!.milestones[0]!;
    expect(m1.goal).toBe("Pessoas entram com e-mail.");
    expect(m1.exitCheck).toBe("cmd: npm test; acs: AC-1");
    const tasks = imp.releases.flatMap((r) => r.milestones.flatMap((m) => m.tasks));
    expect(tasks.map((t) => [t.key, t.status])).toEqual([
      ["T-001", "done"], ["T-002", "done"], ["T-003", "todo"], ["T-004", "todo"], ["T-005", "todo"],
    ]);
    expect(tasks[0]!.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(tasks[0]!.description).toBe("Testes: unit\nArquivos: src/login.ts");
    expect(tasks[2]!.dependsOn).toEqual(["T-002"]);
    expect(tasks[2]!.acceptance).toEqual(["AC-2: soma itens"]);

    expect(imp.issues.map((i) => [i.key, i.kind, i.class, i.status, i.severity])).toEqual([
      ["I-001", "bug", "standard", "open", "high"],
      ["I-002", "improvement", "intangible", "open", null],
    ]);
  });

  it("marks recorded releases as delivered, and older plans without releases still import", () => {
    const f = fixture();
    const s = f.state as any;
    s.release_state = { R1: { status: "released" } };
    s.releases = [{ version: "1.0.0", tag: "v1.0.0", milestones: ["M1", "M2"], release: "R1", at: "2026-12-01T10:00:00+00:00" }];
    const r1 = parseDevkit(f).releases[0]!;
    expect(r1).toMatchObject({ released: true, version: "1.0.0", tag: "v1.0.0", releasedAt: "2026-12-01T10:00:00+00:00" });
    expect(r1.milestones.every((m) => m.closed)).toBe(true);

    delete s.release_state;
    delete s.release_plan;
    s.releases = [{ version: "0.1.0", tag: "v0.1.0", milestones: ["M1"], at: "2026-11-01T10:00:00+00:00" }];
    const legacy = parseDevkit(f).releases;
    expect(legacy.map((r) => [r.title, r.released, r.milestones.map((m) => m.ref)])).toEqual([
      ["Versão 0.1.0", true, ["M1"]],
      ["Release 2", false, ["M2", "M3"]],
    ]);
  });

  it("continues conception where the dev-kit stopped", () => {
    const f = fixture();
    const s = f.state as any;
    s.tasks = {};
    s.milestones = {};
    delete s.release_plan;
    s.reviews = { prd: { verdict: "pass" } };
    s.checkpoints = { prd: { status: "pending" } };
    f.docs = { "brief.md": f.docs["brief.md"], "prd.md": f.docs["prd.md"] };
    const imp = parseDevkit(f);
    expect(imp.releases).toEqual([]);
    expect(imp.stages).toMatchObject({ interview: "done", prd: "done", prd_review: "done", prd_checkpoint: "pending", architecture: "pending", plan: "pending" });
  });

  it("drops the UI stages of a product without interface, and refuses a folder that is not a dev-kit project", () => {
    const f = fixture();
    (f.state as any).reviews.design = { verdict: "n/a" };
    const imp = parseDevkit(f);
    expect(imp.hasUi).toBe(false);
    expect(imp.artifacts.map((a) => a.kind)).not.toContain("ux");
    expect(imp.stages).toMatchObject({ ux: "skipped", ui: "skipped" });
    expect(() => parseDevkit({ state: { hello: 1 }, docs: {} })).toThrow(/dev-kit/);
  });

  it("reads exit checks and goals in both formats", () => {
    expect(exitCheckText("e2e: login.spec")).toBe("e2e: login.spec");
    expect(exitCheckText({ e2e: ["a.spec"], cmd: ["make smoke", "npm t"], acs: ["AC-1", "AC-2"] })).toBe("e2e: a.spec; cmd: make smoke; cmd: npm t; acs: AC-1, AC-2");
    expect(milestoneGoals("## M5.1 — Fixes\nCorrigir\no que voltou.\n### T-009 x\n").get("M5.1")).toBe("Corrigir o que voltou.");
  });
});

describe.skipIf(!pgUp || !agentBuilt())("dev-kit import through the agent", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  let id: string, shared: string, agentId: string;
  const tunnels: AgentHandle[] = [];

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db);
    owner = srv.client();
    await owner.signup("dono@example.com");
    let root = mkdtempSync(join(tmpdir(), "ap-devkit-"));
    shared = root;
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    const agent = await pairAgent(srv.base, code, root);
    root = join(root, "loja");
    mkdirSync(root);
    cpSync(FIXTURE, join(root, ".dev"), { recursive: true });
    writeFileSync(join(root, "README.md"), "# Loja\n");
    tunnels.push(agent);
    agentId = agent.agentId;
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
    id = (await owner.post(`/api/projects`, { key: "loja", name: "Loja" })).body.id;
    await owner.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [id] });
  });
  afterAll(async () => {
    for (const t of tunnels) t.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("is offered only when the project's folder has a dev-kit project", async () => {
    // Code but no .dev, or a .dev without the dev-kit's state: the usual choice, no import.
    for (const [key, setup] of [
      ["sem-dev", (dir: string) => writeFileSync(join(dir, "README.md"), "# App\n")],
      ["dev-vazia", (dir: string) => { writeFileSync(join(dir, "README.md"), "# App\n"); mkdirSync(join(dir, ".dev")); writeFileSync(join(dir, ".dev", "notas.md"), "x\n"); }],
    ] as const) {
      const dir = join(shared, key);
      mkdirSync(dir);
      setup(dir);
      const pid = (await owner.post(`/api/projects`, { key, name: key })).body.id;
      await owner.put(`/api/machines/${agentId}/projects`, { projectIds: [id, pid] });
      const ws = (await owner.get(`/api/projects/${pid}/lifecycle/workspace`)).body;
      expect(ws).toEqual({ state: "existing" });
      expect((await owner.post(`/api/projects/${pid}/lifecycle/import-devkit`, {})).status).toBe(404);
    }
  });

  it("offers the import, brings everything in and leaves the project paused", async () => {
    const ws = await owner.get(`/api/projects/${id}/lifecycle/workspace`);
    expect(ws.body).toMatchObject({ state: "existing", devkit: { until: "2027-03-31" } });

    const r = await owner.post(`/api/projects/${id}/lifecycle/import-devkit`, {});
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ documents: 6, releases: 2, milestones: 3, tasks: 5, issues: 2 });

    const l = (await owner.get(`/api/projects/${id}/lifecycle`)).body;
    expect(l.project).toMatchObject({ phase: "construction", engine: "running", language: "pt-BR" });
    expect(l.project.settings.paused).toBeTruthy();
    expect(l.stages.every((s: any) => s.status === "done")).toBe(true);
    expect(l.artifacts.map((a: any) => a.kind).sort()).toEqual(["architecture", "brief", "plan", "prd", "ui", "ux"]);
    // Nothing runs until a person resumes it.
    expect((await env.db.tx(id, (c) => c.query("SELECT count(*)::int AS n FROM steps WHERE project_id = $1", [id]))).rows[0].n).toBe(0);
    const tasks = (await env.db.tx(id, (c) => c.query("SELECT key, status FROM tasks WHERE project_id = $1 ORDER BY seq", [id]))).rows;
    expect(tasks.map((t) => `${t.key}:${t.status}`)).toEqual(["T-001:done", "T-002:done", "T-003:todo", "T-004:todo", "T-005:todo"]);

    // Resumed, construction goes on where the dev-kit stopped: M1 stays closed, M2 builds T-003.
    expect((await owner.post(`/api/projects/${id}/lifecycle/unpause`, {})).status).toBe(200);
    const ms = (await env.db.tx(id, (c) => c.query("SELECT title, status FROM milestones WHERE project_id = $1 ORDER BY title", [id]))).rows;
    expect(ms.map((m) => `${m.title}:${m.status}`)).toEqual(["Carrinho:active", "Checkout:planned", "Login:closed"]);
    const after = await env.db.tx(id, async (c) => ({
      engine: (await c.query("SELECT engine, engine_note FROM projects WHERE id = $1", [id])).rows[0],
      steps: (await c.query("SELECT stage_meta->>'key' AS key FROM steps WHERE project_id = $1 AND stage = 'implement'", [id])).rows,
    }));
    expect(after.steps.map((s) => s.key)).toEqual(["T-003"]);

    // Once imported, the lifecycle has started: a second import is refused.
    expect((await owner.post(`/api/projects/${id}/lifecycle/import-devkit`, {})).status).toBe(409);
  });
});
