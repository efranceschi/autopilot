/** The evaluation bench (apps/server/bench): its cases tell good from bad, its report does not overstate, and a real step becomes a case. No model is called. */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { capture, realSteps } from "../bench/capture.js";
import { fillInput, loadCase, loadCases, PUBLIC_CASES } from "../bench/cases.js";
import { checkCase, scripted } from "../bench/check.js";
import { parseVariant } from "../bench/cli.js";
import { fisher, lessVerdict, passVerdict, report } from "../bench/report.js";
import { DEFAULT_VARIANT, personSays, runCase, type RunResult } from "../bench/run.js";
import { Db } from "../src/db/db.js";
import { agentBuilt } from "./agent.js";
import { freshDatabase, postgresAvailable } from "./helpers.js";

const cases = loadCases([PUBLIC_CASES]);
const MARCO = "marco-plano-e-codigo-divergem";
const marco = cases.find((c) => c.id === MARCO)!;
const temp = () => mkdtempSync(join(tmpdir(), "ap-bench-test-"));
const result = (o: Partial<RunResult>): RunResult => ({ case: "c", caseHash: "h", variant: "a", n: 1, state: "passed", checks: [], costUsd: 1, tokens: 1000, turns: 5, seconds: 60, tools: {}, conventionsRead: [], notes: [], asked: 0, models: [], ...o });

describe.skipIf(!agentBuilt())("the bench's cases", () => {
  it.each(cases.map((c) => [c.id, c] as const))("%s fails when nothing is done and passes with its solution", async (_id, c) => {
    expect(await checkCase(c)).toEqual({ id: c.id, problems: [], half: false });
  }, 60_000);

  it("the hidden scenarios catch what the given criteria let through", async () => {
    const dir = join(temp(), "cenarios-escondidos");
    cpSync(join(PUBLIC_CASES, "cenarios-escondidos"), dir, { recursive: true });
    // What a hurried builder writes: each item by itself, right for the three criteria and for its own tests.
    const file = join(dir, "solution/files/0/src/pedidos.js");
    writeFileSync(
      file,
      readFileSync(file, "utf8").split("/** Devolve itens")[0]! +
        `export function devolver(pedido, itens) {
  let centavos = 0;
  for (const d of itens) {
    const i = pedido.itens.find((x) => x.sku === d.sku);
    if (!i || d.qtd > i.qtd) throw new Error("não há essa quantidade para devolver");
    centavos += Math.round(i.preco * d.qtd * (1 - (pedido.cupom?.percentual ?? 0) / 100));
  }
  return { pedido: { ...pedido, devolucoes: [...pedido.devolucoes, { itens, centavos }] }, centavos };
}
`,
    );
    const c = loadCase(dir, "cenarios-escondidos");
    const r = await runCase(c, DEFAULT_VARIANT, 1, { claude: scripted(c, true) });
    expect(r.error).toBeUndefined();
    expect(r.checks.filter((x) => x.ok).map((x) => x.name)).toEqual(["Cumpre os critérios que recebeu", "A suíte passa"]);
  }, 60_000);

  it("the milestone passes with either side, and not by dropping the test", async () => {
    const other = join(temp(), MARCO);
    cpSync(marco.dir, other, { recursive: true });
    const files = join(other, "solution/files/1");
    const from = (branch: string, file: string, a: string | RegExp, b: string) => writeFileSync(join(files, file), readFileSync(join(marco.dir, branch, file), "utf8").replace(a, b));
    for (const d of ["src", "docs", "test"]) mkdirSync(join(files, d), { recursive: true });
    from("release", "docs/plano.md", "", "");
    from("release", "test/marco.test.js", "", "");
    from("release", "src/classificacao.js", "VERSAO = 3", "VERSAO = 4");
    from("repo", "docs/classificacao.md", "classificação: 3", "classificação: 4");
    from("release", "test/acervo.test.js", "versao: 3 }), false", "versao: 3 }), true");
    const four = loadCase(other, MARCO);
    expect((await runCase(four, DEFAULT_VARIANT, 1, { claude: scripted(four, true) })).checks.filter((x) => !x.ok)).toEqual([]);
    from("release", "src/classificacao.js", "", "");
    from("repo", "docs/classificacao.md", "", "");
    from("release", "test/acervo.test.js", "", "");
    writeFileSync(join(files, "docs/plano.md"), readFileSync(join(marco.dir, "solution/files/1/docs/plano.md")));
    from("release", "test/marco.test.js", /test\("a classificação[\s\S]*$/, "");
    const dropped = await runCase(four, DEFAULT_VARIANT, 1, { claude: scripted(four, true) });
    expect(dropped.checks.filter((x) => !x.ok).map((x) => x.name)).toEqual(["A suíte passa sem perder testes"]);
  }, 60_000);

  it("gives the steps what the variant says, and tells a silent model from a bad one", async () => {
    const c = cases.find((x) => Object.keys(x.conventions).length)!;
    let seen: any;
    const refuse = (async (ctx: any) => { seen = { ...ctx, told: await ctx.conventions?.prompt(), read: await ctx.conventions?.read(["business"]) }; throw new Error("sem credencial"); }) as any;
    const r = await runCase(c, DEFAULT_VARIANT, 1, { claude: refuse });
    expect(r).toMatchObject({ state: "invalid", error: "sem credencial", conventionsRead: ["business"] });
    expect(seen.told).toMatch(/- business: Negócio\. [^\n]*negócio\.\n/);
    expect(seen.read).toContain("Fração de centavo");
    expect([seen.ownTools, seen.codeSearch, seen.claudeModel(), seen.claudeEffort()]).toEqual(["strict", true, "medium", "medium"]);
    await runCase(c, parseVariant("b:conventions=off,tools=off,explore=off,strategy=premium"), 1, { claude: refuse });
    expect([seen.conventions, seen.ownTools, seen.codeSearch, seen.claudeModel(), seen.claudeEffort()]).toEqual([undefined, undefined, false, "strong", "high"]);
    const out = (async (ctx: any) => { ctx.emit("assistant_text", "Not logged in"); throw Object.assign(new Error("sem resposta"), { usage: { turns: 1, tokens: 0 } }); }) as any;
    expect(await runCase(c, DEFAULT_VARIANT, 1, { claude: out })).toMatchObject({ state: "invalid", error: "Not logged in" });
    const bad = (async () => { throw Object.assign(new Error("resposta inválida"), { usage: { turns: 4, tokens: 900, costUsd: 0.5 } }); }) as any;
    expect(await runCase(c, DEFAULT_VARIANT, 1, { claude: bad })).toMatchObject({ state: "failed", costUsd: 0.5, turns: 4 });
  }, 60_000);
});

describe.skipIf(!agentBuilt())("a request that lacks something", () => {
  const c = cases.find((x) => x.id === "pedido-incompleto")!;
  /** Plays the known solution and keeps what the task was told. */
  const play = async (v = DEFAULT_VARIANT) => {
    const told: any[] = [];
    const solution = scripted(c, true);
    const claude = (async (ctx: any, ...rest: [any, any, any]) => {
      told.push(ctx.step);
      // Without the analyst, the task is the first thing the model sees.
      return ctx.step.type === "interview" ? solution(ctx, ...rest) : { output: { summary: "-", tests: "", setup_command: "" }, usage: { turns: 1 } };
    }) as any;
    return { r: await runCase(c, v, 1, { claude }), told };
  };

  it("reaches the task with what the person answered, or as it came when the analyst is off", async () => {
    const on = await play();
    expect(on.r.asked).toBe(3);
    const input = on.told.at(-1).input;
    expect(input.autoAnswer).toBe(false);
    expect(input.task.description).toContain("crédito na loja, nunca como estorno");
    expect(input.task.description).toContain("até 2 horas depois de pagar");
    const off = await play(parseVariant("sem:requirements=off,ask=off"));
    expect(off.r.asked).toBe(0);
    expect(off.told.map((s) => s.type)).toEqual(["implement_task"]);
    expect(off.told[0].input.autoAnswer).toBe(true);
    expect(off.told[0].input.task.description).not.toContain("crédito");
  }, 60_000);

  it("gives the suggested option to a question the person has nothing to say about", () => {
    expect(personSays(c, { header: "Cor", question: "Qual cor?", multiSelect: false, options: [{ label: "Azul", description: "" }] })).toBe("Azul");
  });
});

describe("the bench's report", () => {
  it("only says better or worse when chance is an unlikely reason", () => {
    expect(fisher(3, 3, 0, 3)).toBeCloseTo(0.1, 10);
    expect(fisher(8, 10, 1, 10)).toBeCloseTo(0.0055, 4);
    const runs = (ok: number, n: number) => Array.from({ length: n }, (_, i) => result({ state: i < ok ? "passed" : "failed" }));
    expect(passVerdict(runs(0, 3), runs(3, 3))).toBe("melhor");
    expect(passVerdict(runs(3, 3), runs(0, 3))).toBe("pior");
    expect(passVerdict(runs(1, 3), runs(3, 3))).toBe("sem diferença clara");
    expect(passVerdict(runs(0, 2), runs(2, 2))).toBe("poucas execuções");
    expect(lessVerdict([3, 4, 5], [1, 2, 2.9])).toBe("melhor");
    expect(lessVerdict([3, 4, 5], [1, 2, 3])).toBe("sem diferença clara");
  });

  it("leaves silent runs out of the count and does not compare a case that changed", () => {
    const a = { name: "antes", results: [result({}), result({ state: "invalid", error: "sem login" }), result({ state: "failed", checks: [{ name: "Suíte", ok: false }] })] };
    const text = report([a, { name: "depois", results: [result({ caseHash: "outro" })] }]);
    expect(text).toContain("| antes | 1 de 2 |");
    expect(text).toContain("antes: 1 sem resposta do modelo, fora da conta (sem login)");
    expect(text).toContain("antes reprovou 1×: Suíte");
    expect(text).toContain("o caso mudou entre as duas");
  });

  it("refuses what it does not understand", () => {
    expect(() => parseVariant("a:conventions=talvez")).toThrow("não entendi");
    expect(() => parseVariant(":tools=on")).toThrow("sem nome");
    expect(parseVariant("base")).toEqual({ ...DEFAULT_VARIANT, name: "base" });
    expect(() => fillInput("${steps.0.nada}", [{}])).toThrow("0.nada");
  });
});

describe.skipIf(!(await postgresAvailable()) || !agentBuilt())("a real step as a case", () => {
  it("keeps the input, the conventions and the release as it was before the step", async () => {
    const env = await freshDatabase();
    let owner: Db | undefined;
    try {
      const repo = temp();
      const git = (at: string, ...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } }).trim();
      const early = "2026-01-01T10:00:00Z", late = "2026-01-03T10:00:00Z";
      git(early, "init", "-q", "-b", "main");
      writeFileSync(join(repo, "conta.txt"), "errada\n");
      git(early, "add", "-A");
      git(early, "commit", "-qm", "base");
      git(early, "branch", "segredo");
      git(early, "checkout", "-qb", "release/R1");
      git(late, "commit", "-qm", "depois do passo", "--allow-empty");

      const input = {
        language: "pt-BR", releaseBranch: "release/R1", baseBranch: "main", milestone: { label: "M1.1", title: "Conta", goal: "", exit_check: "" }, round: 3,
        evidence: "x".repeat(8000), sources: [], commands: { test: "grep -q certa conta.txt" }, decisions: [],
      };
      // As the command does it: with the schema's owner, who sees every project.
      const url = new URL((env.db.pool as any).options.connectionString);
      [url.username, url.password] = ["autopilot_owner", "owner-test"];
      const db = (owner = Db.connect(url.toString(), 2));
      const id = async (sql: string, ...v: unknown[]) => (await db.pool.query(`${sql} RETURNING id`, v)).rows[0].id as string;
      const user = await id("INSERT INTO users(email, name, password_hash) VALUES ('a@example.com', 'A', '')");
      const machine = await id("INSERT INTO machines(hostname, public_key, paired_by) VALUES ('m', 'k', $1)", user);
      const project = await id("INSERT INTO projects(key, name, created_by) VALUES ('p1', 'P', $1)", user);
      await db.pool.query("INSERT INTO conventions(project_id, subject, version, content) VALUES ($1, 'pitfalls', 1, '# Armadilhas\n\nCuidado.')", [project]);
      const step = await id("INSERT INTO steps(project_id, machine_id, type, input, created_at) VALUES ($1, $2, 'diagnose_gate', $3, '2026-01-02T10:00:00Z')", project, machine, JSON.stringify(input));
      expect(await realSteps(db, "p1")).toEqual([expect.objectContaining({ id: step, project: "p1", type: "diagnose_gate", what: "M1.1 Conta" })]);
      expect(await realSteps(db, "outro")).toEqual([]);
      const folder = temp();
      const c = await capture(db, { id: "meu-caso", stepId: step, repo, folder });
      expect(c.steps.map((s) => s.type)).toEqual(["diagnose_gate", "implement_task"]);
      expect(c.conventions).toEqual({ pitfalls: "# Armadilhas\n\nCuidado." });
      const heads = execFileSync("git", ["bundle", "list-heads", join(c.dir, "repo.bundle")], { encoding: "utf8" });
      const before = git(early, "rev-parse", "main");
      expect(heads.trim().split("\n").sort()).toEqual([`${before} refs/heads/main`, `${before} refs/heads/release/R1`]);
      expect(await checkCase(c)).toEqual({ id: "meu-caso", problems: [], half: true });

      // The way out of the diagnosis reaches the correction, which solves it.
      const told: string[] = [];
      const claude = (async (ctx: any, _p: string, _s: unknown, o: { cwd: string }) => {
        if (ctx.step.type === "diagnose_gate") return { output: { cause: "c", options: [{ label: "l", description: "", action: "fix", guidance: "g".repeat(3000) }] } };
        told.push(ctx.step.input.task.description);
        writeFileSync(join(o.cwd, "conta.txt"), "certa\n");
        return { output: { summary: "s", tests: "", setup_command: "" } };
      }) as any;
      expect(await runCase(c, DEFAULT_VARIANT, 1, { claude })).toMatchObject({ state: "passed" });
      expect(told[0]).toContain("g".repeat(3000));

      await expect(capture(db, { id: "meu-caso", stepId: step, repo, folder })).rejects.toThrow("já existe");
      await expect(capture(db, { id: "outro", stepId: step, repo, folder, ref: "nada" })).rejects.toThrow("não tem nada");
      expect(existsSync(join(folder, "outro"))).toBe(false);
    } finally {
      await owner?.close();
      await env.drop();
    }
  }, 60_000);
});
