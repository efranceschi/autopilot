/** Where a step's time went, counted from its log, and the project's Tempo tab. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { commandKind, errorCause, timingOf } from "../src/step-timing.js";
import { Client, freshDatabase, makeAdmin, postgresAvailable, startServer } from "./helpers.js";

const at = (sec: number) => new Date(1_800_000_000_000 + sec * 1000);
const line = (sec: number, kind: string, text: string) => ({ at: at(sec), kind, text });

describe("a step's time", () => {
  it("knows what a shell command is for", () => {
    const kinds: [string, string][] = [
      ["cd /w && npx vitest run a.test.ts 2>&1 | tail -20", "tests"],
      [".venv/bin/python -m pytest -q tests/test_a.py", "tests"],
      ["pnpm install --frozen-lockfile", "deps"],
      ["ruff check . && mypy src", "checks"],
      ["git status --short | head", "git"],
      ["grep -rn 'pytest' src | head -5", "files"],
      ["cat a.py; ls tests", "files"],
      ["python3 - <<'E'\nimport pytest\nE", "script"],
      ["curl -s localhost:8000/health", "other"],
      ["sleep 590; tail -5 /tmp/a.log", "wait"],
      ["cd /w && git status --short; ls node_modules/.bin/vitest libs 2>&1 | head -3", "git"],
      ["git diff --name-only | grep -v '^tests/a.test.js$'", "git"],
    ];
    for (const [c, k] of kinds) expect([c, commandKind(c)]).toEqual([c, k]);
  });

  it("knows the project's own suite, in any language and with anything around it", () => {
    const suite = "export PATH=/opt/bin:$PATH && ./scripts/checks-all.sh";
    for (const c of ["cd /w && A=1 bash scripts/checks-all.sh > /tmp/x.log 2>&1; echo $?", "/w/scripts/checks-all.sh --fast", "for i in 1 2; do ./scripts/checks-all.sh; done"]) expect(commandKind(c, suite), c).toBe("tests");
    for (const c of ["cat scripts/checks-all.sh", "./scripts/other.sh"]) expect(commandKind(c, suite), c).not.toBe("tests");
    expect(commandKind("./gradlew check -q", "./gradlew check")).toBe("tests");
  });

  it("tells an error of the tool from a result", () => {
    expect(errorCause("bash", "files", "ls -la a | head -3; ls -d b c 2>&1", "falhou (saída 1)")).toBeNull();
    expect(errorCause("bash", "files", "cat x", "falhou (saída 1)")).toBe("command");
    expect(errorCause("bash", "files", "cat x", "falhou: Não executado: inspect covers this. Call inspect with: {}")).toBeNull();
    expect(errorCause("bash", "tests", "pytest", "falhou (saída 1)")).toBeNull();
    expect(errorCause("bash", "files", "ls | grep x", "falhou (saída 1)")).toBeNull();
    expect(errorCause("bash", "tests", "pytest", "falhou (tempo esgotado após 120000 ms)")).toBe("cut");
    expect(errorCause("bash", "other", "curl x", "falhou (saída 7)")).toBe("command");
    expect(errorCause("bash", "git", "git push", "falhou: Recusado pela política da máquina: x")).toBe("refused");
    expect(errorCause("StructuredOutput", null, "", "falhou: Output does not match")).toBe("output");
    expect(errorCause("edit", null, "", "falhou: old_string not found")).toBe("edit");
    expect(errorCause("read", null, "", "falhou: no such file")).toBe("missing");
  });

  it("splits it into tests, other tools, the AI and waiting, without counting overlaps twice", () => {
    const t = timingOf(
      { createdAt: at(-30), finishedAt: at(100) },
      [
        line(0, "status", "machine"),
        line(10, "tool_use", "bash[Roda os testes]: pytest -q"),
        // A subagent reads meanwhile: inside the tests' time.
        line(12, "tool_use", "agent#ab12cd34: olhar"),
        line(15, "tool_use", "#ab12cd34 read: a.py"),
        line(20, "tool_result", "#ab12cd34 ok"),
        line(40, "tool_result", "falhou (saída 1)"),
        line(50, "tool_use", "bash: git push origin main"),
        line(70, "tool_result", "falhou: Recusado pela política da máquina: x"),
        line(80, "tool_use", "edit: a.py"),
      ],
      [{ from: at(52), to: at(68) }],
    );
    expect(t).toMatchObject({ queueMs: 30_000, totalMs: 100_000, testsMs: 30_000, toolsMs: 24_000, waitMs: 16_000, aiMs: 30_000 });
    expect(t.tools).toEqual({ bash: { n: 2, ms: 34_000, errors: 1 }, read: { n: 1, ms: 5_000, errors: 0 }, edit: { n: 1, ms: 20_000, errors: 0 } });
    expect(t.commands).toEqual({ tests: { n: 1, ms: 30_000 }, git: { n: 1, ms: 4_000 } });
    expect(t.errors).toEqual({ refused: 1 });
  });

  it("counts the wait for the plan's limit as waiting", () => {
    const t = timingOf({ createdAt: at(0), finishedAt: at(60) }, [line(0, "status", "x"), line(10, "status", "Limite do plano Claude atingido: o passo espera"), line(50, "status", "y")], []);
    expect(t).toMatchObject({ waitMs: 40_000, aiMs: 20_000 });
  });
});

const pgUp = await postgresAvailable();

describe.skipIf(!pgUp)("the Tempo tab", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  let outsider: Client;
  let pid: string;
  let machine: string;

  /** A step that ended `daysAgo` days ago after `min` minutes, half of them running tests. */
  const step = (daysAgo: number, min: number, o: { key?: string; state?: string; stage?: string; cut?: boolean } = {}) =>
    env.db.tx(pid, async (c) => {
      const end = new Date(Date.now() - daysAgo * 86_400_000 - 60_000).getTime();
      const start = end - min * 60_000;
      const id = (
        await c.query("INSERT INTO steps(project_id, machine_id, type, stage, stage_meta, state, created_at, finished_at) VALUES ($1,$2,'echo',$3,$4,$5,$6,$7) RETURNING id", [
          pid, machine, o.stage ?? "implement", JSON.stringify(o.key ? { key: o.key } : {}), o.state ?? "succeeded", new Date(start), new Date(end),
        ])
      ).rows[0].id;
      const lines: [number, string, string][] = [[start, "status", "machine"], [start, "tool_use", "bash: pytest"], [start + min * 30_000, "tool_result", o.cut ? "falhou (tempo esgotado após 120000 ms)" : "ok"]];
      for (const [i, [t, kind, text]] of lines.entries()) await c.query("INSERT INTO step_events(project_id, step_id, seq, kind, text, at) VALUES ($1,$2,$3,$4,$5,$6)", [pid, id, i, kind, text, new Date(t)]);
      return id as string;
    });
  const time = async (days: number, as = admin) => as.get(`/api/projects/${pid}/time?days=${days}&tz=UTC`);

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { credentialProbe: async () => ({ ok: true, message: "ok" }) });
    admin = srv.client();
    outsider = srv.client();
    const adminId = (await admin.signup("admin@example.com")).userId;
    await makeAdmin(env.db, adminId);
    await outsider.signup("fora@example.com");
    pid = (await admin.post("/api/projects", { key: "loja", name: "Loja" })).body.id;
    machine = (await env.db.one<{ id: string }>("INSERT INTO machines(hostname, public_key, paired_by) VALUES ('m', 'k', $1) RETURNING id", [adminId]))!.id;
    await env.db.tx(pid, async (c) => {
      const r = (await c.query("INSERT INTO releases(project_id, seq, title, plan_version, status) VALUES ($1, 1, 'MVP', 1, 'building') RETURNING id", [pid])).rows[0].id;
      const ms = (await c.query("INSERT INTO milestones(project_id, release_id, seq, title) VALUES ($1, $2, 1, 'Base') RETURNING id", [pid, r])).rows[0].id;
      for (const [key, seq, kind] of [["T-001", 1, "feature"], ["T-002", 2, "fix"], ["T-000", 3, "feature"]])
        await c.query("INSERT INTO tasks(project_id, milestone_id, key, seq, title, status, kind) VALUES ($1, $2, $3, $4, 'x', 'done', $5)", [pid, ms, key, seq, kind]);
    });
    await step(1, 20, { key: "T-001", state: "failed", cut: true });
    await step(1, 40, { key: "T-001" });
    await step(0, 30, { key: "T-002" });
    await step(0, 10, { stage: "qa_gate" });
    await step(9, 120, { key: "T-000" }); // the 7 days before
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  it("adds up the period, against the one before, and what was lost", async () => {
    const r = await time(7);
    expect(r.status).toBe(200);
    const min = 60_000;
    expect(r.body).toMatchObject({
      partial: false,
      total: { steps: 4, totalMs: 100 * min, testsMs: 50 * min, aiMs: 50 * min, waitMs: 0 },
      previousMs: 120 * min,
      perTask: { tasks: 2, ms: 45 * min, previousMs: 120 * min },
      waste: { cut: { n: 1, ms: 10 * min }, failed: { n: 1, ms: 20 * min }, fixes: { n: 1, ms: 30 * min } },
      tools: [{ name: "bash", n: 4, errors: 1 }],
      commands: [{ kind: "tests", n: 4 }],
      errors: [{ cause: "cut", n: 1 }],
    });
    expect(r.body.byStage.map((s: any) => [s.stage, s.steps])).toEqual([["implement", 3], ["qa_gate", 1]]);
    expect(r.body.series).toHaveLength(7);
    // Kept with the step: the log may be shortened later.
    await env.db.tx(pid, (c) => c.query("DELETE FROM step_events WHERE project_id = $1", [pid]));
    expect((await time(7)).body.total.testsMs).toBe(50 * min);
    expect((await time(0)).body.total.steps).toBe(5);
  });

  it("is only for who sees the project", async () => {
    expect((await time(7, outsider)).status).toBeGreaterThanOrEqual(403);
  });
});
