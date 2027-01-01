/**
 * The bench's cases: one folder each, with the project as it was, what the
 * steps were asked and how to know, without a model, whether the result is good.
 *
 *   case.json      what to run and the checks (CaseFile below)
 *   repo/          the project's files on its base branch, or repo.bundle, a git
 *                  bundle with the base and the release branches of a real project
 *   release/       files over repo/ that the release branch already has
 *   conventions/   <subject>.md, the project's conventions
 *   hidden/        files put over the result only when it is checked
 *   solution/      a known good answer: outputs.json (one output per step) and
 *                  files/<n>/ (what step n writes), for `bench check`
 *
 * This repository is public: a case made from a real project stays in the
 * bench's own folder (AUTOPILOT_BENCH_HOME, ~/.autopilot-bench), never here.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { GitRef } from "@auto-pilot/protocol";
import { z } from "zod";
import { isSubject, type Subject } from "../src/conventions.js";
import { ProjectMap } from "../src/runner/project-map.js";

export const PUBLIC_CASES = fileURLToPath(new URL("./cases", import.meta.url));
export const benchHome = () => process.env.AUTOPILOT_BENCH_HOME?.trim() || join(homedir(), ".autopilot-bench");
export const privateCases = () => join(benchHome(), "cases");

/** The steps the bench runs: those that need nothing but the repository. */
export const BENCH_STEPS = ["diagnose_gate", "implement_task", "qa_gate"] as const;
/**
 * And the two that look at what the person never said: the requirements analyst, over a request before it is built
 * (RequestInput, RequestOutput), and the check of a requirements document already written (DocumentInput, DocumentOutput).
 */
export const CASE_STEPS = ["requirements", "assumptions", ...BENCH_STEPS] as const;

/** A requirements document as its author left it, and what the person really said. */
export const DocumentInput = z.object({ language: z.string().default("pt-BR"), said: z.array(z.string()).min(1), brief: z.string().min(1), document: z.string().min(1) }).strict();
export interface DocumentOutput {
  questions: string[];
  /** What was listed for the person to correct. */
  decided: string[];
  /** The document after the answers. */
  document: string;
}

/** A person's request: their words, and what the project already settled. */
export const RequestInput = z.object({ language: z.string().default("pt-BR"), request: z.string().min(1), project: z.string().default(""), short: z.boolean().default(false) }).strict();
export interface RequestOutput {
  /** The points it asked the person about. */
  asks: string[];
  questions: string[];
  /** The request with what the person answered, as it goes on to be built. */
  request: string;
}

const Name = z.string().min(1).max(200);
/** What makes a result good. Every check must pass. */
export const Check = z.union([
  /** Ends with 0 in a copy of the release branch, with hidden/ over it. */
  z.object({ name: Name, command: z.string().min(1).max(4000) }).strict(),
  /** A part of a step's answer ("options.0.label"; the whole answer when empty): it says every pattern, and has at least `min` and at most `max` items. */
  z
    .object({ name: Name, step: z.number().int().min(0), path: z.string().default(""), says: z.array(z.string().min(1)).default([]), min: z.number().int().min(1).optional(), max: z.number().int().min(0).optional() })
    .strict()
    .refine((c) => c.says.length || c.min || c.max !== undefined, "says, min or max is needed"),
]);
export type Check = z.infer<typeof Check>;

export const CaseFile = z
  .object({
    title: Name,
    about: z.string().max(4000).default(""),
    base: GitRef.default("main"),
    release: GitRef,
    /** One after the other. A text may use an earlier answer: ${steps.0.options.0.guidance}. */
    steps: z.array(z.object({ type: z.enum(CASE_STEPS), input: z.record(z.string(), z.unknown()) }).strict()).min(1).max(10),
    /** What the person wants and did not write: the answer to a question whose header or text has the pattern `about`. Any other question gets its first option. */
    person: z.array(z.object({ about: z.string().min(1), answer: z.string().min(1) }).strict()).default([]),
    /** How the project is tested, when it is known: without it, the first step finds out, and pays for it. */
    map: ProjectMap.partial().optional(),
    checks: z.array(Check).min(1).max(40),
    /** Minutes for all the steps together. */
    timeoutMin: z.number().min(1).max(600).default(60),
  })
  .strict();
export type CaseFile = z.infer<typeof CaseFile>;

export interface BenchCase extends CaseFile {
  id: string;
  dir: string;
  /** Changes when anything in the folder does: results of different contents are not compared. */
  hash: string;
  conventions: Partial<Record<Subject, string>>;
}

/** Every file under a folder, in order. */
export function filesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)))
    .sort();
}

export function loadCase(dir: string, id: string): BenchCase {
  const read = CaseFile.safeParse(JSON.parse(readFileSync(join(dir, "case.json"), "utf8")));
  if (!read.success) throw new Error(`caso ${id}: ${read.error.issues[0]?.path.join(".")}: ${read.error.issues[0]?.message}`);
  if (!existsSync(join(dir, "repo")) && !existsSync(join(dir, "repo.bundle"))) throw new Error(`caso ${id}: falta repo/ ou repo.bundle`);
  const beyond = read.data.checks.find((c) => "step" in c && c.step >= read.data.steps.length);
  if (beyond) throw new Error(`caso ${id}: a conferência "${beyond.name}" fala de um passo que não existe`);
  const hash = createHash("sha256");
  for (const f of filesIn(dir)) hash.update(`${f}\0`).update(readFileSync(join(dir, f))).update("\0");
  const conventions: BenchCase["conventions"] = {};
  for (const f of filesIn(join(dir, "conventions"))) {
    const subject = f.replace(/\.md$/, "");
    if (!isSubject(subject)) throw new Error(`caso ${id}: conventions/${f} não é um assunto das convenções`);
    conventions[subject] = readFileSync(join(dir, "conventions", f), "utf8");
  }
  return { ...read.data, id, dir, hash: hash.digest("hex").slice(0, 12), conventions };
}

/** The cases of the repository and the person's own. An own case wins over one of the repository with the same name. */
export function loadCases(folders = [PUBLIC_CASES, privateCases()]): BenchCase[] {
  const found = new Map<string, BenchCase>();
  for (const folder of folders) {
    if (!existsSync(folder)) continue;
    for (const e of readdirSync(folder, { withFileTypes: true })) {
      if (e.isDirectory() && existsSync(join(folder, e.name, "case.json"))) found.set(e.name, loadCase(join(folder, e.name), e.name));
    }
  }
  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** A part of an answer by its path; undefined when it is not there. */
export function pick(value: unknown, path: string): unknown {
  let at = value;
  for (const k of path.split(".").filter(Boolean)) at = at && typeof at === "object" ? (at as Record<string, unknown>)[k] : undefined;
  return at;
}

/** A step's input with the earlier answers it names in place. */
export function fillInput(input: unknown, outputs: readonly unknown[]): unknown {
  if (typeof input === "string") {
    return input.replace(/\$\{steps\.([\w.]+)\}/g, (_m, path: string) => {
      const v = pick(outputs, path);
      if (v === undefined) throw new Error(`a resposta não tem "${path}"`);
      return typeof v === "string" ? v : JSON.stringify(v);
    });
  }
  if (Array.isArray(input)) return input.map((x) => fillInput(x, outputs));
  if (input && typeof input === "object") return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, fillInput(v, outputs)]));
  return input;
}
