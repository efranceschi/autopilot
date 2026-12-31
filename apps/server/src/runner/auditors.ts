/**
 * The QA gate as a team of auditors, as dev-kit's qa skill: each auditor is its
 * own Claude session with one focus, its own dimensions and a model of its tier,
 * and they run side by side on the same read-only worktree. The floor auditor
 * always runs, and first: build, whole suite, secrets and the milestone's exit
 * condition. When it fails, the round ends there and the fixes come before anyone
 * else spends time on code that will change. The others run when the gate asks for
 * one of their dimensions. From round 2 on only the floor, the auditors that had
 * found something medium or worse and those still waiting for their turn run.
 * Their answers become one GateOutput.
 */
import type { ProjectMap } from "./project-map.js";
import { keepShot } from "./captures.js";
import { ASKING, SKETCH_CHARS } from "./asking.js";
import { Commands, Finding, GateInput, GateOutput, HardFloor, commandLines, type Decision, type Question } from "@auto-pilot/protocol";
import { z } from "zod";
import { modelsOf, spendOfBoth, type StepContext, type StepUsage } from "./executor.js";
import { BALANCED_STRATEGY, type ModelStrategy } from "../tuning.js";
import { LANGUAGE, docsBlock, findingsBlock } from "./lifecycle-executors.js";
import type { ClaudeRunOptions, runClaude } from "./claude.js";
import { suiteBlock, type SuiteCheck } from "./suite.js";
import { cited, onDemand } from "./doc-index.js";
import { ROLE_TEXT } from "./tool-texts.js";

type Runner = typeof runClaude;
export type Tier = "deep" | "standard" | "light";

export interface Auditor {
  /** Short id, letters only: the tag of its lines in the step log. */
  id: string;
  /** Prefix of its finding ids (SEC-1, SEC-2...). */
  prefix: string;
  dimensions: string[];
  tier: Tier;
  /** Runs on every gate (build, tests, secrets, exit check). */
  floor?: true;
  /** Runs only for products with a user interface. */
  ui?: true;
  /** The documents its focus reads, when they are too big to be in the prompt. */
  docs?: readonly string[];
  label: { pt: string; en: string };
  brief: string;
}

const NO_FULL_RUN =
  "Another auditor builds the project and runs the whole test suite at the same time: do not run them yourself. Targeted commands are fine; if you start a server, pick a free port and stop it before you answer.";

export const AUDITORS: readonly Auditor[] = [
  {
    id: "audfloor",
    docs: ["prd", "architecture"],
    prefix: "TST",
    dimensions: ["tests"],
    tier: "standard",
    floor: true,
    label: { pt: "Build e testes", en: "Build and tests" },
    brief: [
      "You are the test auditor and the hard floor of the gate.",
      "1. Run the build and the whole test suite; report build_ok and tests_ok honestly, with the commands and the end of their output in evidence.",
      "2. Look for real secrets (keys, tokens, passwords) committed in the changes of the milestone; secrets_found is true if there is one.",
      "3. Verify the exit check of the milestone by running or reading, and report exit_check with evidence.",
      "4. Dimension tests: are the acceptance criteria covered by tests that would fail without the code; are there tests for errors and edges, not only the happy path;",
      "are tests deterministic (no sleeps, order or clock dependence); do they test behaviour rather than implementation details; flaky or skipped tests.",
      "Return the build and test commands you used in commands, and in commands.run the command that starts the app for development from the project's folder",
      "(as the README or the manifests say), when the project has an app to run.",
      "In commands.setup, the command a fresh copy of the repository needs before it builds (install the dependencies from the lock file, generate code...), exactly as it worked, or nothing when it needs none.",
    ].join(" "),
  },
  {
    id: "audspec",
    docs: ["prd", "ux", "ui", "architecture"],
    prefix: "SPC",
    dimensions: ["spec"],
    tier: "deep",
    label: { pt: "Rastreabilidade", en: "Traceability" },
    brief: [
      "You are the traceability auditor. For each task of the milestone, trace each acceptance criterion and the PRD stories it serves to the code and to a test.",
      "Report a criterion that is missing, only partly built, built differently from the documents, or built without a test; and behaviour the documents never asked for.",
      NO_FULL_RUN,
    ].join(" "),
  },
  {
    id: "audcode",
    docs: ["architecture"],
    prefix: "COD",
    dimensions: ["code_quality"],
    tier: "standard",
    label: { pt: "Código", en: "Code" },
    brief: [
      "You are the code reviewer. Review the diff of the milestone: correctness bugs, error handling, edge cases, concurrency, dead or duplicated code,",
      "naming, structure against the architecture document and the existing style, and changes that are larger than the tasks needed.",
      NO_FULL_RUN,
    ].join(" "),
  },
  {
    id: "audsec",
    docs: ["architecture", "prd"],
    prefix: "SEC",
    dimensions: ["security"],
    tier: "deep",
    label: { pt: "Segurança", en: "Security" },
    brief: [
      "You are the security auditor. Review the changes against OWASP: injection, authentication and session handling, authorization on every route and object (IDOR),",
      "input validation, output encoding (XSS), CSRF, SSRF, path traversal, unsafe deserialization, secrets handling, cryptography, security headers and CORS,",
      "logging of sensitive data, and tenant isolation. Point to the file and line and describe how it could be exploited.",
      NO_FULL_RUN,
    ].join(" "),
  },
  {
    id: "audperf",
    docs: ["architecture"],
    prefix: "PRF",
    dimensions: ["performance"],
    tier: "standard",
    label: { pt: "Desempenho", en: "Performance" },
    brief: [
      "You are the performance auditor. Look for N+1 queries, missing indexes for the queries the code makes, unbounded lists without pagination,",
      "work in loops that should be batched, blocking calls on hot paths, memory growth, missing caching where the documents ask for it, and heavy front-end bundles or renders.",
      "Measure with a quick targeted benchmark when a finding depends on it.",
      NO_FULL_RUN,
    ].join(" "),
  },
  {
    id: "audscale",
    docs: ["architecture", "prd"],
    prefix: "VOL",
    dimensions: ["scale"],
    tier: "standard",
    label: { pt: "Volumes grandes", en: "Large volumes" },
    brief: [
      "You are the large-volume auditor: you foresee what breaks when the data is absurd. For every screen, API route, job and query the milestone touches,",
      "imagine each collection a thousand times bigger than the documents expect (100,000 items in a list, 1,000 releases, years of logs, a 50 MB upload, thousands of users at once).",
      "Look for: responses that return a whole object graph instead of a page; lists, searches and exports without pagination, limits or server-side filtering; queries without an index for their filter and order;",
      "work repeated per item (N+1, one request per card) or redone on every event or poll; payloads and DOM that grow without bound; logs, events and tables that grow forever without retention;",
      "ids, counters and columns that overflow; and caches with no bound. For each finding say the volume where it starts to hurt and the fix (pagination, an index, a summary table, a debounce, a retention job...).",
      "When it is cheap, seed a scratch database (never a real one) with a large volume and time the query or route to back the finding.",
      "If the milestone touches nothing whose data grows, set applicable to false.",
      NO_FULL_RUN,
    ].join(" "),
  },
  {
    id: "auddata",
    docs: ["architecture"],
    prefix: "DAT",
    dimensions: ["data"],
    tier: "standard",
    label: { pt: "Dados", en: "Data" },
    brief: [
      "You are the data reviewer. Review the data layer changed in the milestone: schema fit with the architecture's data model, constraints, types, nullability, foreign keys,",
      "indexes, multi-tenant scoping, transactions, migration safety (locks on big tables, data loss, a way back), privacy, retention and LGPD/GDPR handling of personal data.",
      "When you can, apply the migrations to a scratch database (a throwaway SQLite file, or a temporary database or container) and roll them back; never touch a real database.",
      "If the project has no data layer at all, set applicable to false.",
      NO_FULL_RUN,
    ].join(" "),
  },
  {
    id: "auddeps",
    docs: ["architecture"],
    prefix: "DEP",
    dimensions: ["dependencies"],
    tier: "light",
    label: { pt: "Dependências", en: "Dependencies" },
    brief: [
      "You are the dependency auditor. Check the third-party packages: every import is declared in the manifest and documented when it is new; the lockfile exists and matches the manifest;",
      "known vulnerabilities, using the ecosystem's audit tool when it is installed (say which you ran or that none was available);",
      "abandoned or very outdated critical libraries; licences that conflict with the project's; and supply-chain hygiene (pinned versions, no install scripts from unknown sources).",
      "If the project has no third-party dependencies, set applicable to false.",
      NO_FULL_RUN,
    ].join(" "),
  },
  {
    id: "audops",
    docs: ["architecture"],
    prefix: "OPS",
    dimensions: ["operations"],
    tier: "standard",
    label: { pt: "Operação", en: "Operations" },
    brief: [
      "You are the operations reviewer, scaled to how the architecture says the product is deployed. Check configuration and environment variables (validated at start, documented, with safe defaults),",
      "timeouts and retries on outside calls, error handling that does not crash the process, background jobs, structured logging without secrets, health checks,",
      "graceful shutdown, Docker and CI files, and that a new developer can set up and run the project with one documented command.",
      NO_FULL_RUN,
    ].join(" "),
  },
  {
    id: "auddocs",
    docs: ["prd", "architecture"],
    prefix: "DOC",
    dimensions: ["docs"],
    tier: "light",
    label: { pt: "Documentação", en: "Docs" },
    brief: [
      "You are the documentation reviewer. Check the docs against the product as built: run the setup and run commands of the README and say what failed;",
      "compare environment variables in the docs with the code; compare API docs with the routes and schemas; check that CHANGELOG.md covers the tasks of the milestone;",
      "check that the user-facing docs match the real screens and messages. A missing README or CHANGELOG is a finding.",
      "Do not run the whole test suite.",
    ].join(" "),
  },
  {
    id: "auda11y",
    docs: ["ux", "ui"],
    prefix: "A11",
    dimensions: ["a11y"],
    tier: "standard",
    ui: true,
    label: { pt: "Acessibilidade", en: "Accessibility" },
    brief: [
      "You are the accessibility auditor (WCAG 2.2 AA). Check semantics and landmarks, labels of fields and icon buttons, keyboard access and focus order and visibility,",
      "contrast of text and controls, alt text, error messages tied to their fields, motion, and target sizes.",
      "When the app can run and a browser tool is installed (Playwright, Puppeteer, axe-core, pa11y, Lighthouse), run an automated check on the changed screens and include what it found.",
      NO_FULL_RUN,
    ].join(" "),
  },
  {
    id: "audcopy",
    docs: ["ux", "ui", "prd"],
    prefix: "CPY",
    dimensions: ["copy"],
    tier: "light",
    ui: true,
    label: { pt: "Textos", en: "Copy" },
    brief: [
      "You are the copy reviewer. Read every user-facing string changed in the milestone (screens, buttons, empty states, error and validation messages, emails, API errors that reach people, CLI output):",
      "the product's language and locale (dates, numbers, currency), spelling and grammar, a consistent and clear tone, the same term for the same thing, and errors that say what happened and what to do.",
      NO_FULL_RUN,
    ].join(" "),
  },
  {
    id: "audux",
    docs: ["ux", "ui"],
    prefix: "UX",
    dimensions: ["usability", "visual"],
    tier: "standard",
    ui: true,
    label: { pt: "Usabilidade e visual", en: "Usability and visual" },
    brief: [
      "You are the usability and visual reviewer of the rendered interface. Start the app (in the background, on a free port; use the commands of the README or the manifests),",
      "then take screenshots of the screens the milestone changed with a headless browser that is installed (Playwright, Puppeteer, or Chrome/Chromium with --headless --screenshot),",
      "at desktop (1440x900) and phone (390x844) sizes, in light and dark mode when the product has both. Save them under .autopilot/screens/ in the current folder and look at each one with Read.",
      "Dimension visual: layout breaks, overflow and clipped text, alignment and spacing, broken images, colours and typography against the UI specification.",
      "Dimension usability: the flows of the UX specification can be completed, the main action is obvious, loading, empty, error and success states exist, feedback after actions, nothing confusing.",
      "Name the screenshot file in each finding, and list in screens the 1 to 6 that best show what the milestone delivers, each with a plain title for someone who uses the product. If the app cannot be started or no headless browser is available, say why in summary and set applicable to false. Stop the app before you answer.",
      "Do not run the whole test suite.",
    ].join(" "),
  },
];

/** Every dimension a gate can ask for, in the order the page shows them. */
export const GATE_DIMENSIONS = AUDITORS.flatMap((a) => a.dimensions);
/** The dimensions that only make sense for a product with a user interface. */
export const UI_DIMENSIONS = AUDITORS.filter((a) => a.ui).flatMap((a) => a.dimensions);

/** A product choice behind a finding, as the person reads it. */
type ProductDecision = Omit<Question, "multiSelect">;

/** What one auditor answers. The floor auditor also fills hard_floor, exit_check and commands. */
export const AuditOutput = z.object({
  applicable: z.boolean().default(true),
  findings: z
    .array(
      Finding.omit({ artifact: true }).extend({
        /** Only when a person must decide before anyone can fix it. */
        decision: z
          .object({
            header: z.string().max(40).default(""),
            question: z.string().min(1).max(1500),
            options: z.array(z.object({ label: z.string().min(1).max(200), description: z.string().max(500).default(""), preview: z.string().optional() })).min(2).max(4),
          })
          .optional(),
      }),
    )
    .max(100),
  summary: z.string().max(1000).default(""),
  /** The screens it photographed, for the person who follows the project. */
  screens: z.array(z.object({ file: z.string().max(500), title: z.string().max(160).default("") })).max(40).default([]),
  hard_floor: HardFloor.optional(),
  exit_check: z.object({ passed: z.boolean(), evidence: z.string().max(4000).default("") }).optional(),
  commands: Commands.optional(),
});
const FloorOutput = AuditOutput.required({ hard_floor: true, exit_check: true });

/** The auditors a gate runs for its dimensions: the floor always, the others when one of their dimensions is asked. */
export function auditorsFor(dimensions: readonly string[]) {
  return AUDITORS.filter((a) => a.floor || a.dimensions.some((d) => dimensions.includes(d)));
}

/**
 * Who runs in this round. A first round runs the whole team. A later one runs
 * the floor and whoever found something medium or worse the round before; with
 * nothing that serious (the gate failed on its score), whoever found anything.
 * Whoever the round before did not reach runs too.
 */
export function teamOfRound(team: readonly Auditor[], input: Pick<z.infer<typeof GateInput>, "round" | "previousFindings"> & { previousDeferred?: string[] }) {
  if (input.round < 2) return [...team];
  const serious = input.previousFindings.filter((f) => f.severity !== "low");
  const waiting = input.previousDeferred ?? [];
  const dims = new Set([...(serious.length || waiting.length ? serious : input.previousFindings).map((f) => f.dimension), ...waiting]);
  return team.filter((a) => a.floor || a.dimensions.some((d) => dims.has(d)));
}

/** What a gate's auditors are told about the changes, so none of them has to collect it. */
export interface GateChanges {
  log: string;
  files: string;
  /** The diff itself when it is small; else the file it was saved to. */
  diff?: string;
  diffFile?: string;
  /** The project declares dependencies and the changes touched none of the files that do. */
  depsUntouched?: boolean;
}

function changesBlock(c: GateChanges) {
  return [
    "## Changes (already collected: do not run git to list them again)",
    `Commits:\n${c.log || "-"}`,
    `Files:\n${c.files || "-"}`,
    c.diffFile ? `The whole diff is in ${c.diffFile}: read or search it.` : `Diff:\n\`\`\`diff\n${c.diff ?? ""}\n\`\`\``,
  ].join("\n\n");
}

/** The model of an auditor's tier; a repeated step keeps the model it was given (the escalation one). */
export function auditorModel(a: Auditor, base: string | undefined, attempt: number, strategy: ModelStrategy = BALANCED_STRATEGY) {
  if (attempt > 1) return base;
  const m = strategy.models;
  const tiered = a.tier === "deep" ? m.auditDeep : a.tier === "light" ? m.auditLight : "";
  return tiered || base;
}

/**
 * What every auditor of a gate is told, word for word: it goes in the cached
 * part of the system prompt, so the first one pays for it and the others read it.
 */
export function gateContext(input: z.infer<typeof GateInput>, base: string, changes?: GateChanges, documents = docsBlock("Project documents", input.sources)) {
  const release = input.scope === "release";
  const unit = release ? "release" : "milestone";
  return [
    release
      ? `You audit the whole release (${input.milestone.title}) for its release gate, the Quality phase of Auto Pilot, round ${input.round}. Other auditors cover the other dimensions at the same time.`
      : `You audit milestone ${input.milestone.label} (${input.milestone.title}) for the QA gate of Auto Pilot, round ${input.round}. Other auditors cover the other dimensions at the same time.`,
    "The current folder is the release branch as it is now (a detached worktree). Do not edit or create files of the project; you only judge.",
    `The changes of this ${unit}: \`git diff ${base}..HEAD\` (and \`git log ${base}..HEAD\`).`,
    release
      ? "Each milestone of this release already passed its own gate. Look for what only shows with all of them together: a milestone that broke what another delivered, flows that cross milestones, PRD stories of this release that do not work end to end, and parts that disagree with each other. Wherever your brief says milestone, read release."
      : "",
    "Severity: critical = unsafe, loses data or breaks a core flow; high = wrong or missing behaviour of an acceptance criterion, or a real risk; medium = should fix; low = polish.",
    "Do not invent problems: good work gets few or no findings.",
    "decision: only when the documents leave open a product choice that nobody but the product owner can make, so no fix is possible before it. Give the question and 2 to 4 options, the recommended one first. Never use it for a technical choice, or for something decided below.",
    ASKING,
    "summary is one sentence for the person who follows the project: what you checked and the verdict.",
    LANGUAGE(input.language),
    `## ${release ? "Release" : "Milestone"}\nGoal: ${input.milestone.goal || "-"}\nExit check: ${input.milestone.exit_check || `the ${unit} goal is met`}`,
    `## Tasks of the ${unit}\n${input.tasks.map((t) => `- ${t.key} ${t.title}${t.acceptance.length ? `: ${t.acceptance.join("; ")}` : ""}`).join("\n") || "-"}`,
    decisionsBlock(input.decisions ?? []),
    changes ? changesBlock(changes) : "",
    documents,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** What is this auditor's own: its focus and what it is told of it. */
export function auditorPrompt(a: Auditor, input: z.infer<typeof GateInput>, suite?: SuiteCheck) {
  const previous = input.previousFindings.filter((f) => a.dimensions.includes(f.dimension));
  // The items the tasks name, for the one that traces them.
  const named = a.id === "audspec" && onDemand(input.sources) ? cited(input.sources, input.tasks.flatMap((t) => [t.title, t.description, ...t.acceptance]).join("\n")) : "";
  return [
    a.brief,
    `Report findings only for your dimension(s): ${a.dimensions.join(", ")}. Each finding names its dimension, the file (with line when you can), a short title, what is wrong (detail) and a concrete suggestion. Ids are ${a.prefix}-1, ${a.prefix}-2...`,
    a.docs && onDemand(input.sources) ? `Of the project documents, your focus is in: ${a.docs.join(", ")}. Read their sections about what changed; leave the others unless a finding needs them.` : "",
    // The round before stopped at the floor: this auditor has not seen the milestone yet.
    input.round > 1 && !(input.previousDeferred ?? []).some((d) => a.dimensions.includes(d) && !previous.length) ? "From round 2, report the previous findings that are still there (keep their ids) and only new findings of medium or worse." : "",
    a.floor ? commandsBlock(input.commands) : "",
    previous.length ? findingsBlock(previous).replace("Findings to address", "Findings of the previous round") : "",
    a.floor && suite ? suiteBlock(suite) : "",
    named,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** What was already decided, for auditors and tasks alike. */
export function decisionsBlock(decisions: readonly Decision[]) {
  return decisions.length ? `## Decisions already taken (they hold over the documents)\n${decisions.map((d) => `- ${d.question}\n  Decided: ${d.answer}`).join("\n")}` : "";
}

function commandsBlock(c: { build?: string; test?: string }) {
  const lines = commandLines(c);
  return lines.length ? `Commands the project uses (run these):\n${lines.join("\n")}` : "";
}

/**
 * A step context whose Claude lines are tagged as one auditor's ("#audsec read: …"),
 * so the step page shows each auditor as a member of the team, with its own actions.
 */
function auditorContext(ctx: StepContext, a: Auditor): StepContext {
  const tagged = new Set(["tool_use", "tool_result", "assistant_text"]);
  return { ...ctx, progress: undefined, emit: (kind: string, text: string) => ctx.emit(kind as never, tagged.has(kind) ? `#${a.id} ${text}` : text) } as StepContext;
}

/**
 * The hard floor Auto Pilot can state by itself: the build ran and failed, or the
 * suite ran and tests failed. Anything less clear (no command, stopped, nothing
 * read as a failed test) is left to the auditor, which can find out why.
 */
export function suiteFailure(c: SuiteCheck | undefined): z.infer<typeof HardFloor> | undefined {
  const ran = (r: { ok: boolean; code: number | null } | undefined) => !!r && !r.ok && r.code !== null && r.code > 0 && r.code < 126;
  const build = ran(c?.build);
  const tests = ran(c?.suite) && !!c?.suite?.tests?.failed;
  if (!build && !tests) return;
  return { build_ok: !build, tests_ok: false, secrets_found: false, evidence: suiteBlock(c!).slice(-4000) };
}

/** Runs at most `limit` jobs at a time, keeping the order of the results. */
async function pool<T, R>(items: readonly T[], limit: number, job: (item: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = { status: "fulfilled", value: await job(items[i]!) };
      } catch (e) {
        out[i] = { status: "rejected", reason: e };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Screens of a gate kept for the person. */
const SCREENS_KEPT = 6;
/** Auditors at once in one gate. */
export const AUDIT_PARALLEL = 4;

/**
 * Runs the gate's auditors in `dir` and merges their answers. The floor auditor
 * failing fails the gate step (it is retried as any step); another auditor
 * failing becomes a high finding of its dimension, so the gate cannot pass
 * without that review.
 */
export async function runAudits(ctx: StepContext, claude: Runner, input: z.infer<typeof GateInput>, dir: string, base: string, changes?: GateChanges, suite?: SuiteCheck, documents?: string, map?: ProjectMap) {
  const asked = auditorsFor(input.dimensions);
  const due = teamOfRound(asked, input);
  const idle = asked.filter((a) => !due.includes(a));
  // No manifest or lock file changed, and nothing was open about them: there is nothing to audit.
  const noDeps = !!changes?.depsUntouched && !input.previousFindings.some((f) => f.dimension === "dependencies");
  if (noDeps && due.some((a) => a.id === "auddeps")) ctx.emit("log", "Dependências: nenhum manifesto ou arquivo de travas mudou");
  const team = due.filter((a) => !(noDeps && a.id === "auddeps"));
  const lang = input.language.toLowerCase().startsWith("pt") ? "pt" : "en";
  const baseModel = ctx.claudeModel?.();
  if (idle.length) ctx.emit("log", `Rodada ${input.round}: rodam ${team.length} de ${asked.length} auditores; os outros não tinham achado médio ou pior`);
  const suitePassed = !!suite?.suite?.ok;
  const context = gateContext(input, base, changes, documents);
  const modelFor = (a: Auditor) => auditorModel(a, baseModel, ctx.step.attempt, ctx.modelStrategy);
  const audit = async (a: Auditor, onReply?: () => void) => {
    const actx = auditorContext(ctx, a);
    ctx.emit("tool_use", `agent#${a.id}: ${a.label[lang]}`);
    const opts: ClaudeRunOptions = { tools: ["Read", "Glob", "Grep", "Bash"], autoAnswer: true, cwd: dir, allowBash: true, neverAsk: true, model: modelFor(a), context, onReply,
      commands: input.commands, map, testScopes: a.floor && !suitePassed ? ["all", "paths"] : ["paths"], role: changes ? ROLE_TEXT.audit : undefined };
    try {
      const r = await claude(actx, auditorPrompt(a, input, suite), a.floor ? FloorOutput : AuditOutput, opts);
      ctx.emit("tool_result", `agent#${a.id} ok`);
      return { output: AuditOutput.parse(r.output), usage: r.usage };
    } catch (e) {
      ctx.emit("tool_result", `agent#${a.id} falhou: ${(e as Error).message.slice(0, 500)}`);
      throw e;
    }
  };
  // Auto Pilot's own build or suite failed: that is the floor's answer, and it needs no auditor to say it again.
  const broken = suiteFailure(suite);
  const floorTeam = team.filter((a) => a.floor);
  // The floor comes first: code that does not build, pass its tests or meet the exit check changes before the others look at it.
  const [first] = broken ? [] : await pool(floorTeam, 1, (a) => audit(a));
  if (first?.status === "rejected") throw first.reason;
  const f = first?.value.output;
  const holds = !!f?.hard_floor?.build_ok && f.hard_floor.tests_ok && !f.hard_floor.secrets_found && !!f.exit_check?.passed;
  let others = team.filter((a) => !a.floor);
  // The interface is judged running: without a command that starts the app there is nothing to look at.
  const noApp = holds && !input.commands.run && !f?.commands?.run ? others.filter((a) => a.id === "audux") : [];
  if (noApp.length) ctx.emit("log", "Usabilidade e visual: o projeto não tem um comando que suba o app");
  others = others.filter((a) => !noApp.includes(a));
  const later = holds ? [] : broken ? team : others;
  if (broken) ctx.emit("log", "Build ou testes reprovaram: a correção vem antes de qualquer auditor");
  else if (later.length) ctx.emit("log", `Build, testes ou critério de saída reprovaram: ${later.length} auditores ficam para depois da correção`);
  // One auditor per model goes first; the others of that model start once it was answered, and read what it sent from the cache.
  const sent = new Map<string, Promise<void>>();
  const warmed = async (a: Auditor) => {
    const key = modelFor(a) ?? "";
    const ahead = sent.get(key);
    if (ahead) return ahead.then(() => audit(a));
    let done!: () => void;
    sent.set(key, new Promise<void>((resolve) => (done = resolve)));
    try {
      return await audit(a, done);
    } finally {
      done();
    }
  };
  const leaders = others.filter((a, i) => others.findIndex((x) => modelFor(x) === modelFor(a)) === i);
  const order = [...leaders, ...others.filter((a) => !leaders.includes(a))];
  const answered = holds ? await pool(order, AUDIT_PARALLEL, warmed) : [];
  const results = [...(first ? [first] : []), ...(holds ? others.map((a) => answered[order.indexOf(a)]!) : [])];
  const ran = team.filter((a) => !later.includes(a) && !noApp.includes(a)).sort((a, b) => Number(!!b.floor) - Number(!!a.floor));

  const findings: (Finding & { decision?: ProductDecision })[] = [];
  const skipped: string[] = [];
  const photos: { file: string; title: string }[] = [];
  const summary: string[] = [];
  let floor: z.infer<typeof FloorOutput> | undefined;
  const usage: StepUsage = { costUsd: 0, durationMs: 0, turns: 0, tokens: 0 };
  results.forEach((r, i) => {
    const a = ran[i]!;
    if (r.status === "rejected") {
      const why = (r.reason as Error)?.message?.split("\n")[0]?.slice(0, 300) ?? "";
      findings.push({
        id: `${a.prefix}-0`,
        dimension: a.dimensions[0]!,
        severity: "high",
        artifact: "code",
        section: "",
        title: lang === "pt" ? `A auditoria de ${a.label.pt.toLowerCase()} não terminou` : `The ${a.label.en.toLowerCase()} audit did not finish`,
        detail: why,
        suggestion: lang === "pt" ? "Rodar o gate de novo." : "Run the gate again.",
      } as Finding);
      summary.push(`- **${a.label[lang]}:** ${lang === "pt" ? "não terminou" : "did not finish"}`);
      return;
    }
    const { output: o, usage: u } = r.value;
    usage.costUsd! += u?.costUsd ?? 0;
    usage.durationMs = Math.max(usage.durationMs!, u?.durationMs ?? 0);
    usage.turns! += u?.turns ?? 0;
    usage.tokens! += u?.tokens ?? 0;
    (usage.auditors ??= {})[a.id] = { costUsd: u?.costUsd ?? 0, turns: u?.turns ?? 0, tokens: u?.tokens ?? 0 };
    Object.assign(usage, modelsOf(usage, u), spendOfBoth(usage, u));
    if (a.floor) floor = o as z.infer<typeof FloorOutput>;
    if (!o.applicable && !a.floor) skipped.push(...a.dimensions);
    for (const f of o.findings) findings.push({ ...f, dimension: a.dimensions.includes(f.dimension) ? f.dimension : a.dimensions[0]!, artifact: "code" } as Finding);
    if (a.id === "audux") photos.push(...o.screens.slice(0, SCREENS_KEPT));
    const line = o.summary.replace(/\s+/g, " ").trim();
    if (line) summary.push(`- **${a.label[lang]}:** ${line}`);
  });
  for (const s of photos) await keepShot(ctx, dir, s.file, s.title);
  // Who did not run again keeps what it had left open (lows) and what it could not judge, so the score stays honest.
  const idleDims = new Set(idle.flatMap((a) => a.dimensions));
  const deferred = later.flatMap((a) => a.dimensions);
  // What the ones left for later had found is theirs to look at again, not something to fix twice.
  const carried = input.previousFindings.filter((x) => deferred.includes(x.dimension));
  findings.push(...input.previousFindings.filter((f) => idleDims.has(f.dimension)));
  skipped.push(...input.previousSkipped.filter((d) => idleDims.has(d)));
  skipped.push(...noApp.flatMap((a) => a.dimensions), ...(noDeps && asked.some((a) => a.id === "auddeps") ? ["dependencies"] : []));
  if (idle.length) summary.push(`- **${lang === "pt" ? "Não rodaram de novo" : "Did not run again"}:** ${idle.map((a) => a.label[lang]).join(", ")}`);
  if (later.length) summary.push(`- **${lang === "pt" ? "Ficam para a próxima rodada" : "Left for the next round"}:** ${later.map((a) => a.label[lang]).join(", ")}`);
  const decisions = await decide(ctx, findings, input.askDecisions ?? false, lang);
  if (broken) {
    floor = { applicable: true, findings: [], summary: "", screens: [], hard_floor: broken, exit_check: { passed: false, evidence: "not checked: the build or the tests failed first" }, commands: {} };
    summary.unshift(lang === "pt" ? "- **Build e testes:** reprovaram; os auditores ficam para depois da correção" : "- **Build and tests:** failed; the auditors wait for the fix");
  }
  if (!floor?.hard_floor || !floor.exit_check) throw new Error("the floor auditor did not report the build, the tests and the exit check");
  const output: z.infer<typeof GateOutput> = GateOutput.parse({
    hard_floor: floor.hard_floor,
    exit_check: floor.exit_check,
    findings: findings.slice(0, 200),
    summary: summary.join("\n").slice(0, 4000),
    commands: floor.commands ?? {},
    skipped,
    deferred,
    carried,
    decisions,
    suite_failed: !!broken,
  });
  return { output: output as Record<string, unknown>, usage };
}

/**
 * Findings that wait for the product owner: asked once, all together, or settled
 * by the recommended option when the project decides alone. The answer goes into
 * the finding, so its fix is something a task can finish.
 */
async function decide(ctx: StepContext, findings: (Finding & { decision?: ProductDecision })[], ask: boolean, lang: "pt" | "en"): Promise<Decision[]> {
  const open = findings.filter((f) => f.decision);
  if (!open.length) return [];
  const byQuestion = new Map<string, Question>();
  for (const f of open) {
    const { header, question, options } = f.decision!;
    if (!byQuestion.has(question)) byQuestion.set(question, { question, header: header || (lang === "pt" ? "Decisão" : "Decision"), multiSelect: false, options: options.map(({ preview, ...o }) => (preview && preview.length <= SKETCH_CHARS ? { ...o, preview } : o)) });
  }
  const questions = [...byQuestion.values()];
  const answers: Record<string, string> = {};
  // A card takes a few questions at a time.
  for (let i = 0; ask && i < questions.length; i += 4) Object.assign(answers, (await ctx.askQuestions(questions.slice(i, i + 4))).answers);
  for (const f of open) {
    const { question, options } = f.decision!;
    const answer = (answers[question] ||= options[0]!.label);
    f.detail = `${f.detail}\n\n${lang === "pt" ? "Decidido" : "Decided"}: ${question} ${answer}`.trim().slice(-4000);
    delete f.decision;
  }
  if (!ask) {
    ctx.emit("log", `decidido pela política: ${questions.map((q) => `${q.question} ${answers[q.question]}`).join("; ")}`);
    await ctx.answeredByPolicy?.(questions, answers);
  }
  return questions.slice(0, 20).map((q) => ({ question: q.question, answer: answers[q.question]!.slice(0, 6000) }));
}
