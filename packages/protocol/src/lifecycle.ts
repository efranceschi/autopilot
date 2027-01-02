/**
 * Inputs and outputs of the lifecycle step types. The server builds the
 * inputs; the agent validates them before running, and the server validates
 * the outputs before it stores anything.
 */
import { z } from "zod";

export const DOC_KINDS = ["brief", "mockup", "prd", "architecture", "ux", "ui", "plan"] as const;
export const DocKind = z.enum(DOC_KINDS);
export type DocKind = z.infer<typeof DocKind>;

export const REVIEW_TARGETS = ["prd", "design", "plan"] as const;
export const ReviewTarget = z.enum(REVIEW_TARGETS);
export type ReviewTarget = z.infer<typeof ReviewTarget>;

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export const Severity = z.enum(SEVERITIES);
export type Severity = z.infer<typeof Severity>;

/** A document handed to a step as context. */
export const SourceDoc = z.object({ kind: DocKind, version: z.number().int().min(1), content: z.string().max(400_000) });
export type SourceDoc = z.infer<typeof SourceDoc>;

/** What a reviewer found. `artifact` says which document must change. */
export const Finding = z.object({
  id: z.string().min(1).max(40),
  dimension: z.string().min(1).max(40),
  severity: Severity,
  /** The document that must change, or "code" for findings of a QA gate. */
  artifact: z.enum([...DOC_KINDS, "code"]),
  /** For code findings: the file (and line) it points at. */
  file: z.string().max(500).optional(),
  section: z.string().max(200).default(""),
  title: z.string().min(1).max(300),
  detail: z.string().max(4000).default(""),
  suggestion: z.string().max(4000).default(""),
});
export type Finding = z.infer<typeof Finding>;

/** One way to solve a finding, for the person to pick. */
export const FindingOption = z.object({
  label: z.string().min(1).max(200),
  description: z.string().max(500).default(""),
  /** A quick drawing of it, as in a Question. */
  preview: z.string().optional(),
});

/** A finding told to a person who is busy with other things: a title, what is going on in plain words, and the question. */
export const FindingFrame = z.object({
  /** The part of the product and the feature in it, in the user's words ("Conta", "Esqueci a senha"). */
  area: z.string().max(120).default(""),
  feature: z.string().max(120).default(""),
  /** The subject in a few plain words ("O e-mail de senha que chega atrasado"); `title` stays the reviewer's own. */
  headline: z.string().max(200).default(""),
  /** How it works, an example and what is left to decide: short paragraphs of Markdown. */
  context: z.string().max(3000).default(""),
  /** What the person decides, by its effect on who uses the product. */
  question: z.string().max(400).default(""),
});
export type FindingFrame = z.infer<typeof FindingFrame>;

/** What a small model answers for a finding that came without it: the same, and its options in plain words, in their order. */
export const FindingRetold = FindingFrame.extend({ options: z.array(FindingOption).max(4).default([]) });

/** A finding of a document review, as the reviewer reports it. Only one that takes a person's choice has a `question`. */
export const ReviewFinding = Finding.extend({
  ...FindingFrame.shape,
  /** Other documents that must change with `artifact` for it to be solved. */
  also: z.array(DocKind).max(7).default([]),
  /** Ways to solve it, the recommended one (what `suggestion` says) first. */
  options: z.array(FindingOption).max(4).default([]),
  /** The id of the previous or dismissed finding this one is about; empty for a new problem. */
  repeats: z.string().max(40).default(""),
  /** A new problem in text that did not change since the previous round. */
  unchanged: z.boolean().default(false),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

/** A finding of a document review as it is kept until it is solved. */
export const OpenFinding = Finding.extend({
  ...FindingFrame.partial().shape,
  also: z.array(DocKind).max(7).optional(),
  options: z.array(FindingOption).max(4).optional(),
  /** What the person said about how to solve it. */
  note: z.string().max(4000).optional(),
  /** Does not count for the score: a late finding about text an earlier round had already read. */
  advisory: z.boolean().optional(),
});
export type OpenFinding = z.infer<typeof OpenFinding>;

/** Scope changes the person asked for after the brief: they win over it. */
const Scope = { scope: z.string().max(100_000).optional() };

const Common = {
  language: z.string().max(10).default("pt-BR"),
  /** When true the executor never waits for a person: it picks the recommended option itself. */
  autoAnswer: z.boolean().default(false),
  /**
   * The project's quality level, so the step picks that level's model and effort; "prototype" also
   * asks for the shortest path to something that works (a quick plan, happy-path tests, a minimal gate).
   */
  preset: z.enum(["prototype", "standard", "premium"]).optional(),
};

// ---- diagrams ----------------------------------------------------------------------
/**
 * The diagrams of the system being built (as dev-kit's /dev-kit:diagram): the
 * author of the architecture (or of the study of existing code) also writes what
 * the system is made of; the server draws it, always the same way, as a draw.io
 * file. architecture: users, clients, services, stores and outside
 * services; data: entities and relationships; deploy: where it runs; flow: the
 * user's main journey (screens, decisions); states: the lifecycle of the entities that have one.
 */
export const DIAGRAM_KINDS = [
  "architecture", "data", "deploy", "flow", "states",
  "components", "integrations", "permissions", "events", "sequence", "dataflow",
] as const;
export const DiagramKind = z.enum(DIAGRAM_KINDS);
export type DiagramKind = z.infer<typeof DiagramKind>;
/** Drawn by the documents and the study of the code, without anyone asking. */
export const AUTO_DIAGRAM_KINDS = ["architecture", "data", "deploy", "flow", "states"] as const satisfies readonly DiagramKind[];
/** Drawn only when a person picks them (each costs a run of Claude). */
export const ON_DEMAND_DIAGRAM_KINDS = ["components", "integrations", "permissions", "events", "sequence", "dataflow"] as const satisfies readonly DiagramKind[];
export const NODE_KINDS = ["actor", "client", "service", "worker", "database", "storage", "queue", "cache", "external", "network", "component", "entity", "screen", "action", "decision", "state", "terminal"] as const;
export const EDGE_STYLES = ["sync", "async", "data", "relation", "transition", "reply"] as const;

const DiagramId = z.string().min(1).max(41);
export const DiagramNode = z.object({
  id: DiagramId,
  label: z.string().min(1).max(60),
  kind: z.enum(NODE_KINDS).default("component"),
  /** Framework or product with its major version. */
  tech: z.string().max(60).default(""),
  /** Entities only: "PK id uuid", "FK order_id", "total numeric"; at most 12. */
  fields: z.array(z.string().max(60)).max(16).default([]),
});
export const DiagramLayer = z.object({ id: DiagramId, label: z.string().min(1).max(50), nodes: z.array(DiagramNode).min(1).max(10) });
export const DiagramEdge = z.object({
  from: DiagramId,
  to: DiagramId,
  label: z.string().max(40).default(""),
  style: z.enum(EDGE_STYLES).default("sync"),
  both: z.boolean().default(false),
});
export const DiagramModel = z.object({
  kind: DiagramKind,
  title: z.string().min(1).max(100),
  subtitle: z.string().max(140).default(""),
  layers: z.array(DiagramLayer).min(1).max(10),
  edges: z.array(DiagramEdge).max(100).default([]),
});
export type DiagramModel = z.infer<typeof DiagramModel>;

/** Which document draws which diagrams (the study of existing code draws them all). */
export const DIAGRAMS_OF: Partial<Record<DocKind, readonly DiagramKind[]>> = { architecture: ["architecture", "data", "states", "deploy"], ux: ["flow"] };

/** Up to one model per kind; only the architecture and the study of existing code carry them. */
const Diagrams = { diagrams: z.array(DiagramModel).max(DIAGRAM_KINDS.length).optional() };

/**
 * draw_diagrams: a person asks for the diagrams again (or for the first time, when
 * the project has none), one kind or all. Claude studies the code and the documents
 * and describes the kinds asked for; a kind that does not apply is left out.
 */
export const DrawDiagramsInput = z.object({
  ...Common,
  kinds: z.array(DiagramKind).min(1).max(DIAGRAM_KINDS.length),
  /** The folder has code: draw what is built; otherwise what the documents plan. */
  existing: z.boolean().default(false),
  sources: z.array(SourceDoc).max(10).default([]),
});
export const DrawDiagramsOutput = z.object({
  diagrams: z.array(DiagramModel).max(DIAGRAM_KINDS.length).default([]),
  /** Set by the executor (never by Claude): whether it drew the code as built or the plan. */
  basis: z.enum(["planned", "built"]).default("planned"),
});

// ---- import_conventions --------------------------------------------------------
/**
 * A person asks for what a project already says about itself (its code, its
 * documents, what happened in it) to be added to its conventions.
 */
export const ImportConventionsInput = z.object({
  ...Common,
  sources: z.array(SourceDoc).max(10).default([]),
  /** Decisions, findings and bugs Auto Pilot kept of the project, in plain lines. */
  history: z.string().max(20_000).default(""),
});
export const ImportConventionsOutput = z.object({
  notes: z
    .array(
      z.object({
        subject: z.enum(["rules", "decisions", "business", "code", "pitfalls", "environment", "quality"]),
        /** One of the document's own sections, as written in it; empty when it has none. */
        section: z.string().max(80).default(""),
        title: z.string().min(1).max(120),
        text: z.string().min(1).max(1200),
      }),
    )
    .max(60)
    .default([]),
});

// ---- pilot_chat ----------------------------------------------------------------
/**
 * pilot_chat: a person's message in the Pilot box. A one-off task in the project's
 * folder (not a task of the project's plan): Pilot answers, or does what was asked.
 */
export const PilotChatInput = z.object({
  ...Common,
  text: z.string().min(1).max(20_000),
  /** The last messages of the conversation, oldest first, so a follow-up makes sense. */
  history: z.array(z.object({ text: z.string(), answer: z.string() })).max(6).default([]),
  /** Why the project stopped, when it did: the message is often about it. */
  blocked: z.string().max(4000).nullable().default(null),
  /** What Auto Pilot itself knows right now (project state, tasks in progress, steps and why they wait): the folder cannot show it. */
  status: z.string().max(8000).nullable().default(null),
});
export const PilotChatOutput = z.object({ answer_markdown: z.string() });

// ---- interview ---------------------------------------------------------------
export const InterviewInput = z.object({
  ...Common,
  idea: z.string().min(1).max(20_000),
  maxRounds: z.number().int().min(1).max(10).default(4),
  /** idea: a new product; existing: take over the code in the folder. Absent: decided from the folder's contents. */
  mode: z.enum(["idea", "existing"]).optional(),
  /** What the brief must settle with the person before it goes on: every point, or the short list of a prototype. */
  requirements: z.enum(["full", "short"]).optional(),
  /** The idea is Auto Pilot's own text, not something the person wrote. */
  ideaIsOurs: z.boolean().optional(),
});
/** The project's commands: setup (makes a fresh copy of the repository ready), build, tests, and run (starts the app for development, Iniciar on the page). */
/** A command may be a script of several lines (preparing the environment, then the command itself). */
export const MAX_COMMAND = 4000;
export const Commands = z.object({ setup: z.string().max(MAX_COMMAND).optional(), build: z.string().max(MAX_COMMAND).optional(), test: z.string().max(MAX_COMMAND).optional(), run: z.string().max(MAX_COMMAND).optional() });

/** The build and test commands as Markdown lines for a prompt; a script of several lines goes in a code block. */
export function commandLines(c: { build?: string; test?: string }) {
  const one = (name: string, cmd?: string) => {
    const t = cmd?.trim();
    if (!t) return "";
    return t.includes("\n") ? `- ${name} (a script: run all of its lines together, in one shell):\n\n\`\`\`sh\n${t}\n\`\`\`` : `- ${name}: \`${t}\``;
  };
  return [one("build", c.build), one("test", c.test)].filter(Boolean);
}

export const InterviewOutput = z.object({
  title: z.string().min(1).max(200),
  brief_markdown: z.string().min(1).max(200_000),
  has_ui: z.boolean(),
  /** New products only: seeing a few screens would help the person decide, so a mockup comes before the requirements. */
  mockup: z.boolean().default(false),
  /**
   * Brownfield: what the survey of the existing code found (stack, structure,
   * features, data, tests, how to run). Empty for a new project.
   */
  codebase_markdown: z.string().max(200_000).default(""),
  /** Brownfield: the command that starts the app for development (empty: none, or a new project). */
  run_command: z.string().max(500).default(""),
  /** Brownfield: the diagrams of the system as it is. */
  ...Diagrams,
});

/** Pictures the person sent with a request (request_images), shown to the model with the prompt. */
const ImageIds = z.array(z.uuid()).max(6).default([]);

// ---- write_mockup --------------------------------------------------------------
export const MockupScreen = z.object({
  /** Links between screens are `href="#<id>"`. */
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  title: z.string().min(1).max(60),
  /** The content of the screen's body: static HTML with made-up data, no scripts. */
  html: z.string().min(1).max(80_000),
});
export type MockupScreen = z.infer<typeof MockupScreen>;
/** What the person looks at: the screens and the style sheet they share. */
export const MockupPages = z.object({
  styles: z.string().max(80_000).default(""),
  screens: z
    .array(MockupScreen)
    .min(1)
    .max(6)
    .refine((s) => new Set(s.map((x) => x.id)).size === s.length, "repeated screen id"),
});
export type MockupPages = z.infer<typeof MockupPages>;
/**
 * write_mockup: a few screens of the main flow, for the person to see whether the idea is worth
 * building before anything is specified. The next documents read what it shows; its HTML is never the product's code.
 */
export const WriteMockupInput = z.object({
  ...Common,
  /** A request being tried before it is made, in the product that exists; absent: the mockup of a whole new product. */
  idea: z.string().max(5000).optional(),
  images: ImageIds,
  sources: z.array(SourceDoc).max(10),
  /** What the person already asked for in earlier versions, oldest first: a new request does not undo it. */
  history: z.array(z.string().max(20_000)).max(30).default([]),
  /** The current version when the person asked for changes. */
  previous: MockupPages.extend({ version: z.number().int().min(1), content: z.string().max(400_000) }).optional(),
  changeRequest: z.string().max(20_000).optional(),
});
export const WriteMockupOutput = MockupPages.extend({
  title: z.string().min(1).max(200),
  /** The mockup in words, for the documents that follow. */
  content_markdown: z.string().min(1).max(100_000),
  summary: z.string().max(4000).default(""),
  /** A revision's answer to the person's request: what changed, or why something did not. */
  changes: z.string().max(4000).default(""),
});

// ---- write_artifact (prd, architecture, ux, ui) ---------------------------------
/** What the requirements say that nobody asked for, and what became of it (apps/server/src/assumptions.ts). */
export const Assumption = z.object({
  /** The rule in one plain sentence. */
  text: z.string().min(1).max(500),
  /** Where the document says it, copied from it. */
  quote: z.string().max(2000).default(""),
});
export type Assumption = z.infer<typeof Assumption>;
export const Assumptions = z.object({
  /** What the person answered about the ones that weigh. */
  answers: z.array(z.object({ question: z.string().max(6000), answer: z.string().max(10_000) })).max(200).default([]),
  /** The others: the AI decided, and the person may correct. */
  decided: z.array(Assumption).max(200).default([]),
  /** Questions already put to the person about this document since they last asked for it. */
  asked: z.number().int().min(0).default(0),
});
export type Assumptions = z.infer<typeof Assumptions>;

export const WritableKind = z.enum(["prd", "architecture", "ux", "ui"]);
export const WriteArtifactInput = z.object({
  ...Common,
  ...Scope,
  kind: WritableKind,
  sources: z.array(SourceDoc).max(10),
  /** The current version when this is a revision. */
  previous: SourceDoc.optional(),
  /** Findings to fix, or a person's change request. */
  findings: z.array(OpenFinding).max(200).default([]),
  /** Documents written after this one, when what they decided is why it changes. */
  later: z.array(SourceDoc).max(6).default([]),
  changeRequest: z.string().max(20_000).optional(),
  /** Requirements only: what the person said so far, to tell it from what the author made up. */
  check: Assumptions.extend({ said: z.array(z.string().max(100_000)).max(300) }).optional(),
  images: ImageIds,
});
export const WriteArtifactOutput = z.object({
  title: z.string().min(1).max(200),
  content_markdown: z.string().min(1).max(400_000),
  summary: z.string().max(4000).default(""),
  /** PRD only: whether the product has a user interface (decides if UX/UI run). */
  has_ui: z.boolean().optional(),
  /** Architecture and UX only (DIAGRAMS_OF): the diagrams of the system they describe. */
  ...Diagrams,
  /** Set by the executor (never by Claude). */
  assumptions: Assumptions.optional(),
});
export type WriteArtifactOutput = z.infer<typeof WriteArtifactOutput>;

// ---- review_artifact -------------------------------------------------------------
export const ReviewInput = z.object({
  ...Common,
  ...Scope,
  target: ReviewTarget,
  round: z.number().int().min(1),
  dimensions: z.array(z.string().min(1).max(40)).min(1).max(40),
  artifacts: z.array(SourceDoc).min(1).max(6),
  sources: z.array(SourceDoc).max(10),
  /** Findings of the previous round, so the reviewer can check they were fixed. */
  previousFindings: z.array(OpenFinding).max(200).default([]),
  /** What changed in the documents since the previous round. Set (even empty) when this round only verifies that one. */
  changes: z.string().max(400_000).optional(),
  /** Findings the person dismissed: not to be reported again. */
  dismissed: z.array(OpenFinding).max(200).default([]),
  /** Findings accepted as they are, which the plan has to cover. */
  accepted: z.array(OpenFinding).max(200).default([]),
});
export const ReviewOutput = z.object({
  findings: z.array(ReviewFinding).max(200),
  summary: z.string().max(4000).default(""),
});

// ---- write_plan ------------------------------------------------------------------
export const PlanTask = z.object({
  title: z.string().min(1).max(300),
  description: z.string().max(8000).default(""),
  acceptance: z.array(z.string().max(1000)).max(30).default([]),
  class: z.enum(["current", "standard", "intangible"]).default("standard"),
  estimate: z.enum(["S", "M", "L"]).default("M"),
  /** Titles of tasks (same plan) that must finish first. */
  depends_on: z.array(z.string().max(300)).max(20).default([]),
});
export const PlanMilestone = z.object({
  title: z.string().min(1).max(200),
  goal: z.string().max(2000).default(""),
  exit_check: z.string().max(2000).default(""),
  tasks: z.array(PlanTask).min(1).max(60),
});
export const PlanRelease = z.object({
  title: z.string().min(1).max(200),
  goal: z.string().max(2000).default(""),
  milestones: z.array(PlanMilestone).min(1).max(20),
});
export const WritePlanInput = z.object({
  ...Common,
  ...Scope,
  sources: z.array(SourceDoc).max(10),
  /** What was already built or started (kept as is); a replan plans only the rest. */
  delivered: z.string().max(100_000).optional(),
  previous: SourceDoc.optional(),
  findings: z.array(OpenFinding).max(200).default([]),
  /** Findings of the earlier reviews accepted as they are: the plan covers them. */
  accepted: z.array(OpenFinding).max(200).default([]),
  changeRequest: z.string().max(20_000).optional(),
});
export const WritePlanOutput = z.object({
  plan_markdown: z.string().min(1).max(400_000),
  summary: z.string().max(4000).default(""),
  releases: z.array(PlanRelease).min(1).max(12),
});

export const LIFECYCLE_IO = {
  interview: { input: InterviewInput, output: InterviewOutput },
  write_mockup: { input: WriteMockupInput, output: WriteMockupOutput },
  write_artifact: { input: WriteArtifactInput, output: WriteArtifactOutput },
  review_artifact: { input: ReviewInput, output: ReviewOutput },
  write_plan: { input: WritePlanInput, output: WritePlanOutput },
} as const;
export type LifecycleStepType = keyof typeof LIFECYCLE_IO;

// ---- construction (phase 3) --------------------------------------------------------
/** Git layout the agent keeps in the project workspace: <base> <- release/R<n> <- task/<key>. */
export const GitRef = z.string().regex(/^[A-Za-z0-9._/-]{1,120}$/).refine((s) => !s.includes("..") && !s.startsWith("-"), "invalid ref");
/** The project's default branch (main, master, trunk, develop...). Empty: the agent detects it. */
const BaseBranch = { baseBranch: GitRef.optional() };
/** A task's or release's changes as a unified diff, cut at this many characters. */
export const MAX_DIFF = 400_000;

export const TaskSpec = z.object({
  key: z.string().regex(/^T-[0-9]{3,7}$/),
  title: z.string().min(1).max(300),
  description: z.string().max(8000).default(""),
  acceptance: z.array(z.string().max(1000)).max(30).default([]),
  kind: z.enum(["feature", "fix"]).default("feature"),
  /** For fix tasks: the gate findings to fix. */
  findings: z.array(Finding).max(50).default([]),
  /** The task is to make the build or the suite pass, so it may run the whole suite. */
  suite: z.boolean().optional(),
});

/** A product decision a person (or the project's policy) already took: nobody asks for it again. */
export const Decision = z.object({ question: z.string().max(1500), answer: z.string().max(6000) });
export type Decision = z.infer<typeof Decision>;
/** What the last gates kept finding, one entry per dimension: the next tasks check it before they finish. */
export const Recurring = z.object({ dimension: z.string().max(40), titles: z.array(z.string().max(300)).max(5) });

export const ImplementInput = z.object({
  ...Common,
  ...BaseBranch,
  releaseBranch: GitRef,
  milestone: z.object({ label: z.string().max(40), title: z.string().max(200), goal: z.string().max(2000).default("") }),
  task: TaskSpec,
  sources: z.array(SourceDoc).max(10),
  commands: Commands.default({}),
  decisions: z.array(Decision).max(30).default([]),
  recurring: z.array(Recurring).max(20).default([]),
  images: ImageIds,
  /** The prototype the person tried and approved before asking for this, in words. */
  prototype: z.string().max(100_000).optional(),
});
/** How many changed files a task keeps in its record. */
export const MAX_TASK_FILES = 500;
export const ImplementOutput = z.object({
  summary: z.string().min(1).max(4000),
  tests: z.string().max(4000).default(""),
  /** What a fresh copy of the repository needs before it builds, as the task found out. */
  setup_command: z.string().max(MAX_COMMAND).default(""),
  /** Filled by the agent, not by Claude. */
  commit: z.string().max(64).optional(),
  /** The files the task changed, cut at MAX_TASK_FILES (a task that adds a whole dependency folder must not stop the project). */
  files: z.preprocess(
    (v) => (Array.isArray(v) ? v.filter((f) => typeof f === "string" && f.length <= 500).slice(0, MAX_TASK_FILES) : v),
    z.array(z.string().max(500)).max(MAX_TASK_FILES),
  ).optional(),
  /** The task's own changes (unified diff against where it started), for review. */
  diff: z.string().max(MAX_DIFF + 200).optional(),
  /** The branch releases come from, as the agent found it. */
  baseBranch: GitRef.optional(),
});
/** What Claude itself returns for an implementation (the agent adds commit and files). */
export const ImplementClaudeOutput = ImplementOutput.pick({ summary: true, tests: true, setup_command: true });

export const HardFloor = z.object({
  build_ok: z.boolean(),
  tests_ok: z.boolean(),
  secrets_found: z.boolean(),
  evidence: z.string().max(8000).default(""),
});
export const GateInput = z.object({
  ...Common,
  ...BaseBranch,
  releaseBranch: GitRef,
  baseCommit: z.string().max(64).optional(),
  milestone: z.object({ label: z.string().max(40), title: z.string().max(200), goal: z.string().max(2000).default(""), exit_check: z.string().max(2000).default("") }),
  /** milestone: the gate that closes one milestone. release: the Quality phase, the whole release checked together. */
  scope: z.enum(["milestone", "release"]).default("milestone"),
  round: z.number().int().min(1),
  dimensions: z.array(z.string().min(1).max(40)).min(1).max(40),
  tasks: z.array(TaskSpec).max(500),
  sources: z.array(SourceDoc).max(10),
  previousFindings: z.array(Finding).max(200).default([]),
  /** Dimensions the previous round found nothing to judge in. */
  previousSkipped: z.array(z.string().max(40)).max(20).default([]),
  /** Dimensions the previous round did not reach, because the build, the tests or the exit check failed first. */
  previousDeferred: z.array(z.string().max(40)).max(40).default([]),
  commands: Commands.default({}),
  decisions: z.array(Decision).max(30).default([]),
  /** A decision only a person can take is asked; otherwise the recommended option is taken. */
  askDecisions: z.boolean().default(false),
  /** A task that had to make the suite pass has just ended: its own failed run on this same code is taken as it is. */
  afterSuiteFix: z.boolean().default(false),
});
export const GateOutput = z.object({
  hard_floor: HardFloor,
  exit_check: z.object({ passed: z.boolean(), evidence: z.string().max(4000).default("") }),
  findings: z.array(Finding).max(200),
  summary: z.string().max(4000).default(""),
  /** Commands the gate used, so later rounds and tasks run the same ones. */
  commands: Commands.default({}),
  /** Dimensions whose auditor found nothing to judge (no data layer, no app to open...): left out of the score. */
  skipped: z.array(z.string().max(40)).max(20).default([]),
  /** Dimensions left for the next round: the build, the tests or the exit check failed first. */
  deferred: z.array(z.string().max(40)).max(40).default([]),
  /** Findings of the deferred dimensions from the round before, for their auditors to look at again. */
  carried: z.array(Finding).max(200).default([]),
  /** The decisions taken in this gate. */
  decisions: z.array(Decision).max(20).default([]),
  /** Auto Pilot's own build or suite failed, so no auditor looked at anything. */
  suite_failed: z.boolean().default(false),
});

/**
 * diagnose_gate: a gate ran out of rounds and a person has to decide. The AI finds
 * out why it does not pass and proposes the ways out; it changes nothing.
 */
export const DiagnoseInput = z.object({
  ...Common,
  ...BaseBranch,
  releaseBranch: GitRef,
  milestone: GateInput.shape.milestone,
  round: z.number().int().min(1),
  /** Why the last round did not pass, and what its build and tests said. */
  reasons: z.array(z.string().max(1000)).max(40).default([]),
  evidence: z.string().max(8000).default(""),
  findings: z.array(Finding).max(200).default([]),
  /** The corrections already tried in this milestone, oldest first. */
  tried: z.array(z.object({ key: z.string().max(20), title: z.string().max(300), summary: z.string().max(4000).default("") })).max(30).default([]),
  sources: z.array(SourceDoc).max(10).default([]),
  commands: Commands.default({}),
  decisions: z.array(Decision).max(30).default([]),
});
export const DiagnoseOutput = z.object({
  /** Why it does not pass, for a person who does not read the code. */
  cause: z.string().min(1).max(800),
  /** The ways out, the recommended one first. */
  options: z
    .array(
      z.object({
        label: z.string().min(1).max(90),
        description: z.string().max(240).default(""),
        /** fix: a correction follows `guidance`. rerun: a person puts something right outside the code, then the tests run again. */
        action: z.enum(["fix", "rerun"]),
        /** What the correction has to do, for who writes the code. */
        guidance: z.string().max(3000).default(""),
      }),
    )
    .min(1)
    .max(3),
});
export type Diagnosis = z.infer<typeof DiagnoseOutput>;

export const ReleaseReviewInput = z.object({
  ...Common,
  ...BaseBranch,
  releaseBranch: GitRef,
  release: z.object({
    seq: z.number().int(),
    title: z.string().max(200),
    goal: z.string().max(2000).default(""),
    kind: z.enum(["normal", "hotfix", "maintenance"]).default("normal"),
  }),
  milestones: z.array(z.object({ label: z.string(), title: z.string(), gate: z.string().max(2000).default("") })).max(50),
  sources: z.array(SourceDoc).max(10),
  previousVersion: z.string().max(40).optional(),
  /** The product has screens: they are photographed before and after. */
  captures: z.boolean().default(false),
  commands: Commands.default({}),
  /** What the AI answered for the person while it built this release. */
  decided: z.array(Decision).max(30).default([]),
  rejection: z.string().max(20_000).optional(),
  /** Push the release branch and open (or update) its pull request on GitHub, from the machine. */
  github: z.boolean().default(false),
});
/**
 * What a release delivers, for the person who approves it: in their words, with the screens before and after.
 * Claude names the picture files; the server keeps them and puts the id of each in their place.
 */
export const Delivery = z.object({
  headline: z.string().min(1).max(160),
  story: z.string().max(1200).default(""),
  shots: z.array(z.object({ title: z.string().max(160).default(""), before: z.string().max(500).default(""), after: z.string().max(500), note: z.string().max(300).default("") })).max(8).default([]),
  /** What nobody was asked about and changes what people see or can do. */
  chosen: z.array(z.object({ what: z.string().max(300), why: z.string().max(400).default("") })).max(10).default([]),
  checked: z.array(z.string().max(300)).max(10).default([]),
  unchecked: z.array(z.object({ what: z.string().max(300), why: z.string().max(400).default("") })).max(10).default([]),
});
export type Delivery = z.infer<typeof Delivery>;
const PrRef = z.object({ number: z.number().int().min(1), url: z.string().max(500) });
export const ReleaseReviewOutput = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  review_markdown: z.string().min(1).max(200_000),
  summary: z.string().max(4000).default(""),
  delivery: Delivery.optional(),
  /** Filled by the agent when the project publishes through GitHub. */
  pr: PrRef.optional(),
});
/** What Claude itself returns for a release review. */
export const ReleaseReviewClaudeOutput = ReleaseReviewOutput.omit({ pr: true });

export const FinalizeInput = z.object({
  ...BaseBranch,
  releaseBranch: GitRef,
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  notes: z.string().max(200_000).default(""),
  /** Publish through the release's pull request (GitHub merges it, with its checks and protection). */
  github: z.object({ pr: z.number().int().min(1) }).optional(),
  /** GitHub issues the release resolves: closed with a comment after publishing. */
  closeIssues: z.array(z.object({ number: z.number().int().min(1), key: z.string().max(20) })).max(500).default([]),
});
export const FinalizeOutput = z.object({ tag: z.string().max(80), mainCommit: z.string().max(64) });

// ---- operation (phase 4) -------------------------------------------------------------
/**
 * Deploys a released version. The command, health check and rollback are set
 * on the machine itself (autopilot-agent deploy ...), never sent by the server.
 */
export const DeployInput = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/), tag: z.string().max(80), previousTag: z.string().max(80).optional() });
export const DeployOutput = z.object({
  deployed: z.boolean(),
  skipped: z.boolean().default(false),
  healthy: z.boolean().optional(),
  rolledBack: z.boolean().default(false),
  log: z.string().max(20_000).default(""),
});

// ---- planning by hand ----------------------------------------------------------------
/**
 * A release a person filled by dragging items into it: Claude groups the loose items
 * into milestones (goal and exit check each) and sets their dependencies, before the
 * release is built or when the person asks.
 */
export const OrganizeInput = z.object({
  ...Common,
  release: z.object({ seq: z.number().int(), title: z.string().max(200), goal: z.string().max(2000).default("") }),
  /** Milestones the release already has, which the new ones follow. */
  milestones: z.array(z.object({ title: z.string().max(200), goal: z.string().max(2000).default("") })).max(50).default([]),
  tasks: z
    .array(z.object({ key: z.string().regex(/^T-[0-9]{3,7}$/), title: z.string().max(300), description: z.string().max(8000).default(""), estimate: z.string().max(4).nullish() }))
    .min(1)
    .max(300),
  sources: z.array(SourceDoc).max(10),
});
export const OrganizeOutput = z.object({
  milestones: z
    .array(
      z.object({
        title: z.string().min(1).max(200),
        goal: z.string().max(2000).default(""),
        exit_check: z.string().max(2000).default(""),
        tasks: z.array(z.string().max(20)).max(300),
      }),
    )
    .min(1)
    .max(20),
  /** Task key -> keys of the tasks it needs first (only keys of this release). */
  depends_on: z.array(z.object({ key: z.string().max(20), on: z.array(z.string().max(20)).max(50) })).max(300).default([]),
});

export const CONSTRUCTION_IO = {
  implement_task: { input: ImplementInput, output: ImplementOutput },
  qa_gate: { input: GateInput, output: GateOutput },
  diagnose_gate: { input: DiagnoseInput, output: DiagnoseOutput },
  release_review: { input: ReleaseReviewInput, output: ReleaseReviewOutput },
  finalize_release: { input: FinalizeInput, output: FinalizeOutput },
  deploy_release: { input: DeployInput, output: DeployOutput },
  organize_release: { input: OrganizeInput, output: OrganizeOutput },
} as const;
