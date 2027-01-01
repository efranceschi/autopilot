/**
 * A step that really ran becomes a case: its input and the project's conventions
 * and map from the server's database, and the repository as it was when the step
 * started. It is written to the bench's own folder, outside this repository,
 * because it carries the project's code and documents.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConventions } from "../src/conventions.js";
import type { Db } from "../src/db/db.js";
import { guidedFix, SUITE_FIX_TITLE } from "../src/lifecycle/construction.js";
import { ProjectMap } from "../src/runner/project-map.js";
import { BENCH_STEPS, loadCase, type BenchCase, type CaseFile } from "./cases.js";

export interface CaptureOptions {
  id: string;
  stepId: string;
  /** A clone with the project's branches, on this computer. */
  repo: string;
  /** The release as it was before the step; found by the step's time when absent. */
  ref?: string;
  /** Where the case goes. */
  folder: string;
}

/** What of the evidence still fits in the correction's text after the guidance, which takes up to 3,000 characters. */
const EVIDENCE = 4_800;

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 }).trim();

/** Only the base and the release, at those commits, with their history. */
function bundle(repo: string, to: string, branches: Record<string, string>) {
  const top = mkdtempSync(join(tmpdir(), "ap-bench-capture-"));
  try {
    const bare = join(top, "r.git");
    execFileSync("git", ["clone", "-q", "--bare", "--", repo, bare], { stdio: ["ignore", "pipe", "pipe"] });
    for (const ref of git(bare, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean)) git(bare, "update-ref", "--no-deref", "-d", ref);
    for (const [name, commit] of Object.entries(branches)) git(bare, "update-ref", `refs/heads/${name}`, commit);
    git(bare, "bundle", "create", "-q", to, ...Object.keys(branches).map((b) => `refs/heads/${b}`));
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}

/** The latest steps the bench can run, of one project or of all. */
export async function realSteps(db: Db, project?: string): Promise<{ id: string; project: string; type: string; what: string; state: string; at: Date }[]> {
  return (
    await db.pool.query(
      `SELECT s.id, p.key AS project, s.type, s.state, s.created_at AS at,
              concat_ws(' ', s.input->'milestone'->>'label', coalesce(s.input->'task'->>'key', ''), coalesce(s.input->'task'->>'title', s.input->'milestone'->>'title')) AS what
         FROM steps s JOIN projects p ON p.id = s.project_id
        WHERE s.type = ANY($1) AND ($2::text IS NULL OR p.key = $2) ORDER BY s.created_at DESC LIMIT 40`,
      [[...BENCH_STEPS], project ?? null],
    )
  ).rows.map((r) => ({ ...r, what: r.what.replace(/\s+/g, " ").trim() }));
}

export async function capture(db: Db, o: CaptureOptions): Promise<BenchCase> {
  if (!/^[\w-]{1,80}$/.test(o.id)) throw new Error("o nome do caso só leva letras, números, - e _");
  const dir = join(o.folder, o.id);
  if (existsSync(dir)) throw new Error(`o caso ${o.id} já existe em ${dir}`);
  // As the schema's owner, who sees every project.
  const step = (
    await db.pool.query("SELECT s.project_id, s.type, s.input, s.created_at, p.project_map AS map, p.name FROM steps s JOIN projects p ON p.id = s.project_id WHERE s.id = $1", [o.stepId])
  ).rows[0];
  if (!step) throw new Error("passo não encontrado (o endereço do banco precisa ser o do dono, DATABASE_OWNER_URL)");
  const type = BENCH_STEPS.find((t) => t === step.type);
  if (!type) throw new Error(`a bancada ainda não roda passos ${step.type}; roda ${BENCH_STEPS.join(", ")}`);
  const input = step.input as Record<string, any>;
  const release = String(input.releaseBranch);
  const at = new Date(step.created_at).toISOString();
  const before = (ref: string) => git(o.repo, "rev-list", "-1", "--first-parent", `--before=${at}`, ref, "--");
  const has = (ref: string) => {
    try {
      return git(o.repo, "rev-parse", "--verify", "-q", `${ref}^{commit}`);
    } catch {
      return "";
    }
  };
  const base = String(input.baseBranch || git(o.repo, "rev-parse", "--abbrev-ref", "HEAD"));
  if (!has(base)) throw new Error(`o repositório não tem a branch ${base}`);
  if (o.ref ? !has(o.ref) : !has(`refs/heads/${release}`)) throw new Error(`o repositório não tem ${o.ref ?? `a branch ${release}`}: informe com --ref o commit da release antes do passo`);
  const start = o.ref ? has(o.ref) : before(`refs/heads/${release}`);
  if (!start) throw new Error(`a branch ${release} não tinha commits quando o passo começou: informe o commit com --ref`);
  const { docs } = await db.tx(step.project_id, (c) => loadConventions(c, step.project_id));
  const map = ProjectMap.safeParse(step.map?.map);
  const known = map.success ? map.data : undefined;
  const commands = (input.commands ?? {}) as { setup?: string; build?: string; test?: string };
  const setup = commands.setup?.trim() || known?.install;
  const suite = commands.test?.trim() || known?.test;

  const steps: CaseFile["steps"] = [{ type, input }];
  // A diagnosis is worth what its first way out solves: the correction it asks for comes next.
  if (type === "diagnose_gate") {
    const { milestone, language, sources, decisions } = input;
    steps.push({
      type: "implement_task",
      input: {
        language, sources, commands, decisions, milestone: { label: milestone.label, title: milestone.title, goal: milestone.goal },
        task: { key: "T-900", title: SUITE_FIX_TITLE, description: guidedFix("${steps.0.options.0.guidance}", String(input.evidence ?? "").replaceAll("${steps.", "$ {steps.").slice(0, EVIDENCE)), kind: "fix", suite: true },
      },
    });
  }
  const checks: CaseFile["checks"] = [];
  if (type !== "qa_gate" && suite) checks.push({ name: "A suíte passa", command: [setup, suite].filter(Boolean).join("\n") });
  else checks.push({ name: "TROQUE: diga o que faz a resposta ser boa", step: 0, path: "", says: ["TROQUE"] });

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    bundle(o.repo, join(dir, "repo.bundle"), { [base]: before(base) || has(base), [release]: start });
    const written: CaseFile = {
      title: o.id,
      about: `Passo ${type} de ${step.name}, de ${at.slice(0, 10)}. Contém código e documentos do projeto: não publique.`,
      base, release, steps, person: [], checks, timeoutMin: 120,
      ...(known ? { map: known } : {}),
    };
    writeFileSync(join(dir, "case.json"), `${JSON.stringify(written, null, 2)}\n`);
    const changed = docs.filter((d) => d.version > 0);
    if (changed.length) mkdirSync(join(dir, "conventions"));
    for (const d of changed) writeFileSync(join(dir, "conventions", `${d.subject}.md`), d.content);
    return loadCase(dir, o.id);
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}
