/**
 * The lifecycle engine. It owns the project's stages and is the only code that
 * moves them; it decides the next step from the database alone, so a restart
 * or a second server instance picks up where the last one stopped. Every
 * decision runs in one transaction holding the project row lock.
 */
import {
  Assumptions,
  DIAGRAMS_OF,
  DrawDiagramsOutput,
  ImportConventionsOutput,
  InterviewOutput,
  MockupPages,
  ReviewOutput,
  WriteArtifactOutput,
  WriteMockupOutput,
  WritePlanOutput,
  type DiagramKind,
  type DocKind,
  type OpenFinding,
  type SourceDoc,
} from "@auto-pilot/protocol";
import type { z } from "zod";
import type { Client, Db } from "../db/db.js";
import { audit } from "../steps-repo.js";
import { currentPayer, withPayer } from "../payer.js";
import { autonomyPolicy, presenceOf, type Autonomy } from "./autonomy.js";
import { raiseOffer } from "./raise.js";
import { MOCKUP_STAGES, PROTOTYPE_SKIPS, STAGES, TAKE_OVER, producerOf, stageByKey, type Stage } from "./flow.js";
import { applyChoices, concerns, counted, fixable, lineChanges, questions, settleFindings, toRevise, type FindingChoice } from "./review.js";
import { scoreReview, type Preset } from "./scoring.js";
import { strategyFrom } from "../tuning.js";
import { announceAdvice } from "../strategy-advice.js";
import { storeDiagrams } from "./diagrams.js";
import { attachToIssue, giveImages, ideaTalk, imageIds, lastDrawing, MAX_IMAGES, shownWith } from "../ideas.js";
import { importNotes } from "../conventions.js";
import { projectHistory } from "./history.js";
import {
  ANSWERS,
  CONSTRUCTION_STAGES,
  Construction,
  ConstructionOutputError,
  type IssueClass,
  type IssueRow,
  type NewIssue,
  instructionTask,
  PRODUCT_ASK,
  type ProjectSettings,
  STOPPED_AT_GATE,
  type StepRow,
} from "./construction.js";
import { asSaid, stillThere } from "../assumptions.js";
import { tookSuggestion } from "../runner/asking.js";
import { answered, type Found, type Requirement, requirementsMarkdown } from "../requirements.js";
import { awaitingStart, nextPlanned, poolKeys, releaseUnderWay, deleteRelease, moveItem, organizeInput, PlanningError, renameRelease, type MoveTarget } from "./planning.js";
import { NO_FOLDER } from "../project-folder.js";
import { applyDevkit, type DevkitImport, type ImportCounts } from "./devkit-import.js";

/** Ideas tried at the same time in one project. */
const MAX_OPEN_IDEAS = 20;
/** The longest change request a document's author takes (WriteArtifactInput). */
const CHANGE_CHARS = 19_000;

export interface EngineDeps {
  db: Db;
  isOnline: (machineId: string) => boolean;
  dispatch: (projectId: string, stepId: string) => Promise<unknown>;
  /** Tells open pages that the project's lifecycle changed. */
  changed: (projectId: string) => void;
  /** Most tasks a project may run together (the server's limit, set by administrators). */
  maxParallel?: () => number;
  /** Looks at what was asked before it is built; without it requests go on as they come. */
  requirements?: { check(projectId: string): void };
}

interface ProjectRow {
  id: string;
  key: string;
  phase: string;
  quality_preset: Preset;
  presence: "supervised" | "unattended";
  autonomy: number;
  language: string;
  idea: string | null;
  start_mode: "idea" | "existing" | "operate" | null;
  engine: string;
  engine_note: string | null;
  settings: ProjectSettings;
}

interface StageRow {
  stage: string;
  seq: number;
  status: string;
  round: number;
  data: StageData;
}

interface StageData {
  /** Documents still to revise before the next review round. */
  revise?: DocKind[];
  /** Findings of the last failed round (handed to the revisions and the next review). */
  findings?: OpenFinding[];
  /** A person's change request for the producing stage. */
  changeRequest?: string;
  /** The pictures that came with it. */
  images?: string[];
  extraRounds?: number;
  /** Rounds already used before a person reopened the stage; the round limit counts from here. */
  baseRound?: number;
  forced?: boolean;
  error?: string;
  /** Findings a person dismissed: they do not count and do not come back. */
  dismissed?: OpenFinding[];
  /** A finished review's findings left as they are: the plan covers them. */
  accepted?: OpenFinding[];
  /** Version of each document the last failed round read. */
  seen?: Partial<Record<DocKind, number>>;
  /** The version of the requirements the person had confirmed, once this review changed them. */
  confirmed?: number;
}

export const CHECKPOINT_OPTIONS = {
  confirm: [
    { id: "approve", label: "Aprovar" },
    { id: "request_changes", label: "Pedir mudanças" },
  ],
  rounds_exhausted: [
    { id: "accept", label: "Aceitar como está" },
    { id: "another_round", label: "Tentar mais uma vez" },
    { id: "stop", label: "Parar" },
  ],
  release: [
    { id: "approve", label: "Aprovar" },
    { id: "reject", label: "Pedir mudanças" },
  ],
} as const;
export type CheckpointKind = keyof typeof CHECKPOINT_OPTIONS;

/** On a document review that needs a choice or ran out of rounds, the person settles the findings instead of just trying again. */
const REVIEW_OPTIONS = [
  { id: "fix", label: "Corrigir os achados" },
  { id: "accept", label: "Aceitar como está" },
  { id: "stop", label: "Parar" },
] as const;

/** The person tried the mockup: it is ready, it is redrawn as they ask (as many times as it takes), or the project stops here. */
const MOCKUP_OPTIONS = [
  { id: "approve", label: "Confirmar mockup" },
  { id: "request_changes", label: "Pedir mudança" },
  { id: "stop", label: "Parar por aqui" },
] as const;

/** What a checkpoint offers. Decided by its stage, so one opened by an older version offers the same. */
export function checkpointOptions(kind: CheckpointKind, stage: string): readonly { id: string; label: string }[] {
  if (stage === "mockup_checkpoint") return MOCKUP_OPTIONS;
  return kind === "rounds_exhausted" && !stage.includes(":") ? REVIEW_OPTIONS : CHECKPOINT_OPTIONS[kind];
}

/**
 * Where this person's conversation in the Pilot box starts: their last "Nova conversa"
 * (SQL, with the project as $1 and the person as $2).
 */
export const CHAT_START =
  "COALESCE((SELECT max(at) FROM audit_log WHERE project_id = $1 AND actor_user_id = $2 AND action = 'pilot.cleared'), '-infinity'::timestamptz)";

/** How long after its step ended a task still "in progress" counts as stuck (the result is normally stored within seconds). */
export const ORPHAN_GRACE_MS = 2 * 60_000;

export class EngineError extends Error {
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

export class Engine {
  private readonly construction: Construction;

  constructor(private readonly deps: EngineDeps) {
    this.construction = new Construction({
      createStep: (c, projectId, stage, type, input, meta, payer) => this.createStep(c, projectId, stage, type, input, meta, payer),
      sources: buildSources,
      openCheckpoint: (c, projectId, stage, kind, summary, decided) => openCheckpoint(c, projectId, stage, kind, summary, decided),
      maxParallel: () => this.deps.maxParallel?.() ?? 6,
      asksRequirements: () => !!this.deps.requirements,
      setEngine: async (c, projectId, engine, note) => {
        await c.query("UPDATE projects SET engine = $2, engine_note = $3 WHERE id = $1", [projectId, engine, note]);
      },
    });
  }

  /** The permission a checkpoint needs: releases are approved by approvers, the rest by the product owner. */
  async checkpointAction(projectId: string, checkpointId: string) {
    const kind = await this.deps.db.tx(projectId, async (c) =>
      (await c.query("SELECT kind FROM checkpoints WHERE id = $1 AND project_id = $2", [checkpointId, projectId])).rows[0]?.kind as string | undefined,
    );
    return kind === "release" ? ("approve_release" as const) : ("confirm_checkpoints" as const);
  }

  // ---- entry points ------------------------------------------------------------

  async start(
    projectId: string,
    userId: string,
    opts: { idea: string; autonomy: Autonomy; preset: Preset; language: string; mode?: "idea" | "existing" | "operate" },
  ) {
    await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      if (p.engine !== "idle") throw new EngineError("o ciclo de vida deste projeto já começou");
      await c.query(
        // Another strategy than the one adjusted before the start: its own ready-made values (tuning.ts).
        `UPDATE projects SET idea = $2, presence = $7, autonomy = $3, quality_preset = $4, language = $5, start_mode = $6, engine = 'running',
                settings = CASE WHEN quality_preset::text IS DISTINCT FROM $4::text THEN settings - 'strategy' ELSE settings END,
                engine_note = NULL, phase = 'conception', lifecycle_started_at = now() WHERE id = $1`,
        [projectId, opts.idea, opts.autonomy, opts.preset, opts.language, opts.mode ?? null, presenceOf(opts.autonomy)],
      );
      let seq = 0;
      for (const s of STAGES) {
        await c.query("INSERT INTO project_stages(project_id, stage, seq) VALUES ($1,$2,$3)", [projectId, s.key, seq++]);
      }
      // A prototype goes the short way: a short interview, a quick plan and its confirmation.
      if (opts.preset === "prototype" && opts.mode !== "operate") {
        await c.query("UPDATE project_stages SET status = 'skipped' WHERE project_id = $1 AND stage = ANY($2)", [projectId, PROTOTYPE_SKIPS]);
      }
      await audit(c, projectId, "lifecycle.started", { userId, target: projectId, detail: { autonomy: opts.autonomy, preset: opts.preset, mode: opts.mode ?? null } });
    });
    return this.advance(projectId);
  }

  /**
   * Brings in a project built with the dev-kit (its `.dev/` folder, already read
   * and parsed): documents, stages, releases, milestones, tasks and issues.
   * The project stays paused until a person resumes it.
   */
  async importDevkit(projectId: string, userId: string, imp: DevkitImport): Promise<ImportCounts> {
    const counts = await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      if (p.engine !== "idle") throw new EngineError("o ciclo de vida deste projeto já começou");
      return applyDevkit(c, projectId, userId, imp);
    });
    await this.advance(projectId);
    return counts;
  }

  /** Unblocks a project: a failed stage runs again, a missing machine is looked up again. */
  async resume(projectId: string, userId: string) {
    await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      if (p.engine !== "blocked") throw new EngineError("o projeto não está bloqueado");
      await this.unblock(c, projectId, userId);
    });
    return this.advance(projectId);
  }

  /** What Retomar does, inside the caller's transaction (the project locked). */
  private async unblock(c: Client, projectId: string, userId: string | null) {
    await c.query(
      `UPDATE project_stages SET status = 'pending', data = data - 'error', updated_at = now()
        WHERE project_id = $1 AND status = 'failed'`,
      [projectId],
    );
    await this.construction.resume(c, projectId);
    await c.query("UPDATE projects SET engine = 'running', engine_note = NULL WHERE id = $1", [projectId]);
    await audit(c, projectId, "lifecycle.resumed", { userId, target: projectId });
  }

  /**
   * Pauses the project: no new step starts. With `now`, the steps running are stopped too (the caller cancels them);
   * otherwise they finish. Returns the steps still active, for the caller to stop when `now`.
   */
  async pause(projectId: string, userId: string, now: boolean): Promise<string[]> {
    return this.deps.db.tx(projectId, async (c) => {
      await lockProject(c, projectId);
      const paused = { by: userId, at: new Date().toISOString(), now };
      await c.query("UPDATE projects SET settings = jsonb_set(settings, '{paused}', $2::jsonb) WHERE id = $1", [projectId, JSON.stringify(paused)]);
      await audit(c, projectId, "lifecycle.paused", { userId, target: projectId, detail: { now } });
      return (await c.query("SELECT id FROM steps WHERE project_id = $1 AND state IN ('queued', 'dispatched', 'waiting')", [projectId])).rows.map((r) => r.id as string);
    });
  }

  /** Lifts a pause. A project left blocked by the steps the pause stopped is resumed too. */
  async unpause(projectId: string, userId: string) {
    const blocked = await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      await c.query("UPDATE projects SET settings = settings - 'paused' WHERE id = $1", [projectId]);
      await audit(c, projectId, "lifecycle.unpaused", { userId, target: projectId });
      return p.engine === "blocked";
    });
    if (blocked) return this.resume(projectId, userId);
    return this.advance(projectId);
  }

  /**
   * A person goes on to the requirements without a mockup. Returns the steps still working on it, for the caller to stop.
   * Once it is ready there is nothing to skip: the decision on it is open.
   */
  async skipMockup(projectId: string, userId: string): Promise<string[]> {
    const steps = await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      const row = await stageRow(c, projectId, "mockup");
      if (!row || !["pending", "running", "failed"].includes(row.status)) throw new EngineError("não há mockup para pular");
      await skipStages(c, projectId, MOCKUP_STAGES);
      if (row.status === "failed" && p.engine === "blocked") await c.query("UPDATE projects SET engine = 'running', engine_note = NULL WHERE id = $1", [projectId]);
      await audit(c, projectId, "mockup.skipped", { userId, target: projectId });
      return (await c.query("SELECT id FROM steps WHERE project_id = $1 AND stage = 'mockup' AND state IN ('queued', 'dispatched', 'waiting')", [projectId])).rows.map((r) => r.id as string);
    });
    await this.advance(projectId);
    return steps;
  }

  /** A person settles the open checkpoint. */
  async decide(projectId: string, checkpointId: string, userId: string, decision: string, note?: string, choices: FindingChoice[] = [], files: { name: string; path: string }[] = []) {
    await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      const cp = (
        await c.query("SELECT id, stage, kind, status FROM checkpoints WHERE id = $1 AND project_id = $2", [checkpointId, projectId])
      ).rows[0];
      if (!cp) throw new EngineError("checkpoint não encontrado", 404);
      if (cp.status !== "open") throw new EngineError("checkpoint já decidido");
      const valid = checkpointOptions(cp.kind, cp.stage).map((o) => o.id);
      const raise = cp.kind === "rounds_exhausted" ? await raiseOffer(c, projectId, cp.stage) : null;
      if (raise?.model) valid.push("raise_model");
      if (raise?.effort) valid.push("raise_effort");
      // A milestone's gate also takes the person's (or the diagnosis') guidance, or just tests again.
      const gate = cp.kind === "rounds_exhausted" && cp.stage.startsWith("gate:");
      if (gate) valid.push("guide", "rerun");
      if (!valid.includes(decision)) throw new EngineError("decisão inválida", 400);
      if (decision === "guide" && !note?.trim()) throw new EngineError("escreva a orientação", 400);
      if (decision === "guide" && note!.length > 4000) throw new EngineError("a orientação passa de 4.000 caracteres", 400);
      if ((decision === "request_changes" || decision === "reject") && !note?.trim()) throw new EngineError("descreva as mudanças pedidas", 400);
      // Settled first: applying it may open the next one, and a project has one open at a time.
      await c.query(
        "UPDATE checkpoints SET status = 'decided', decision = $2, note = $3, decided_by = $4, decided_at = now() WHERE id = $1",
        [checkpointId, decision, note ?? null, userId],
      );
      if (cp.stage.includes(":")) await this.construction.decide(c, p, cp.stage, decision, note, files);
      else await this.applyDecision(c, projectId, cp.stage, cp.kind, decision, note, choices);
      // "Parar por aqui": the project is paused, and going on brings the same decision back.
      if (cp.stage === "mockup_checkpoint" && decision === "stop") {
        const paused = { by: userId, at: new Date().toISOString(), now: false };
        await c.query("UPDATE projects SET settings = jsonb_set(settings, '{paused}', $2::jsonb), engine_note = NULL WHERE id = $1", [projectId, JSON.stringify(paused)]);
        await audit(c, projectId, "lifecycle.paused", { userId, target: projectId, detail: { now: false } });
      }
      await c.query("UPDATE projects SET engine = CASE WHEN engine = 'waiting' THEN 'running'::engine_state ELSE engine END WHERE id = $1", [projectId]);
      await audit(c, projectId, "checkpoint.decided", { userId, target: checkpointId, detail: { stage: cp.stage, decision } });
    });
    return this.advance(projectId);
  }

  // ---- operation (phase 4) ---------------------------------------------------------

  async reportIssue(projectId: string, userId: string, i: NewIssue) {
    const issue = await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      if (p.engine === "idle") throw new EngineError("inicie o ciclo de vida do projeto antes de abrir issues");
      // Without a PRD there is no scope to reopen: a change waits for maintenance like an improvement.
      if (p.start_mode === "operate" && (i.class === "change" || (!i.class && i.kind === "change"))) i = { ...i, class: "standard" };
      const planned = await awaitingStart(c, projectId);
      const issue = await this.construction.reportIssue(c, projectId, userId, i);
      if (!(await attachToIssue(c, projectId, userId, issue.id, i))) throw new EngineError("esta ideia já foi decidida ou ainda está sendo desenhada");
      await this.afterRouting(c, p, issue, !!planned);
      await this.joinPlanned(c, projectId, userId, issue, planned);
      return (await c.query("SELECT * FROM issues WHERE id = $1", [issue.id])).rows[0];
    });
    await this.advance(projectId);
    return issue;
  }

  /** The analyst found nothing missing in a request, or a person answered what was: it goes on. */
  async settle(projectId: string, issueId: string, requirements: Requirement[], userId: string | null = null) {
    await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      const issue = (await c.query("SELECT * FROM issues WHERE id = $1 AND requirements IS NULL AND status <> 'rejected' FOR UPDATE", [issueId])).rows[0] as IssueRow | undefined;
      if (!issue) return;
      const answers = requirementsMarkdown(requirements.filter((r) => r.how === "answered"), p.language);
      const next = { ...issue, requirements, description: answers ? `${issue.description.trim()}\n\n${answers}`.trim() : issue.description };
      await c.query("UPDATE issues SET requirements = $2, missing = NULL, description = $3 WHERE id = $1", [issueId, JSON.stringify(requirements), next.description]);
      if (userId) await audit(c, projectId, "issue.requirements_answered", { userId, target: issueId, detail: { key: issue.key } });
      if (issue.status !== "open") return;
      const planned = await awaitingStart(c, projectId);
      await this.construction.route(c, projectId, next);
      await this.afterRouting(c, p, next, !!planned);
      await this.joinPlanned(c, projectId, userId ?? issue.reported_by, next, planned);
    });
    await this.advance(projectId);
  }

  /** The analyst's questions about a request: it waits for a person. */
  async missing(projectId: string, issueId: string, found: Found) {
    await this.deps.db.tx(projectId, (c) =>
      c.query("UPDATE issues SET missing = $2 WHERE id = $1 AND requirements IS NULL", [issueId, JSON.stringify({ ...found, at: new Date().toISOString() })]),
    );
    this.deps.changed(projectId);
  }

  /**
   * A person answers what was missing in a request. For a hotfix that is out already, an answer other than what was
   * built is an improvement of its own, which says enough to be built. Returns its key, if one was opened.
   */
  async answerRequirements(projectId: string, issueId: string, userId: string, answers: Record<string, string>) {
    const found = await this.deps.db.tx(projectId, async (c) => {
      const i = (
        await c.query("SELECT i.key, i.title, i.status, i.missing, p.language FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = $1 AND i.project_id = $2 AND i.requirements IS NULL", [issueId, projectId])
      ).rows[0] as { key: string; title: string; status: string; missing: (Found & { at?: string }) | null; language: string } | undefined;
      if (!i?.missing) throw new EngineError("não há perguntas abertas neste pedido");
      return { ...i, missing: i.missing };
    });
    const given = answered(found.missing.missing, answers, found.language);
    if (!given) throw new EngineError("responda a todas as perguntas", 400);
    const requirements = [...found.missing.settled, ...given];
    await this.settle(projectId, issueId, requirements, userId);
    await this.deps.db.tx(projectId, (c) =>
      audit(c, projectId, "questions.answered", {
        userId, target: issueId,
        detail: {
          n: found.missing.missing.length,
          suggested: found.missing.missing.filter((q) => tookSuggestion(answers[q.question]!, q.options[0]!.label)).length,
          ...(found.missing.at ? { waitMs: Math.max(0, Date.now() - Date.parse(found.missing.at)) } : {}),
        },
      }),
    );
    if (found.status !== "done") return null;
    const different = given.filter((g, n) => {
      const q = found.missing.missing[n]!;
      return g.how === "answered" && !tookSuggestion(answers[q.question]!, q.options[0]!.label);
    });
    if (!different.length) return null;
    const pt = found.language.toLowerCase().startsWith("pt");
    const issue = await this.reportIssue(projectId, userId, {
      title: `${pt ? "Ajustar" : "Adjust"} ${found.key}: ${found.title}`.slice(0, 300),
      description: `${pt ? `O hotfix ${found.key} já foi publicado, mas deve funcionar de outro jeito.` : `The hotfix ${found.key} is out, but it should work differently.`}\n\n${requirementsMarkdown(different, found.language)}`,
      kind: "improvement",
      requirements,
    });
    return issue.key as string;
  }

  /** A person changes an open issue's class, or rejects it. */
  async reclassify(projectId: string, issueId: string, userId: string, change: { class?: IssueClass; reject?: boolean }) {
    await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      const issue = (await c.query("SELECT * FROM issues WHERE id = $1 AND project_id = $2", [issueId, projectId])).rows[0] as IssueRow | undefined;
      if (!issue) throw new EngineError("issue não encontrada", 404);
      if (issue.status !== "open") throw new EngineError("só issues na fila podem mudar");
      if (change.reject) {
        await c.query("UPDATE issues SET status = 'rejected', closed_at = now() WHERE id = $1", [issueId]);
        await audit(c, projectId, "issue.rejected", { userId, target: issueId });
        return;
      }
      if (!change.class) return;
      // A scope change sent to the backlog is an improvement; an improvement sent to planning is a scope change.
      const kind: IssueRow["kind"] = change.class === "change" ? "change" : issue.kind === "change" ? "improvement" : issue.kind;
      await c.query("UPDATE issues SET class = $2, kind = $3 WHERE id = $1", [issueId, change.class, kind]);
      await audit(c, projectId, "issue.reclassified", { userId, target: issueId, detail: { from: issue.class, to: change.class } });
      const updated = { ...issue, class: change.class, kind };
      const planned = await awaitingStart(c, projectId);
      await this.construction.route(c, projectId, updated);
      await this.afterRouting(c, p, updated, !!planned);
    });
    await this.advance(projectId);
  }

  /** A person asks for a change to a built task, from its diff. */
  async adjustTask(projectId: string, key: string, userId: string, note: string) {
    const r = await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      const r = await this.construction.adjust(c, projectId, key, note, userId);
      if ("error" in r) throw new EngineError(r.error);
      if (p.engine === "done") await c.query("UPDATE projects SET engine = 'running', engine_note = NULL, phase = 'construction' WHERE id = $1", [projectId]);
      return r;
    });
    await this.advance(projectId);
    return r;
  }

  /**
   * "Diga ao Claude o que fazer". With a release being built or planned, the
   * request is a task in it. Otherwise it is an issue in the queue, for the
   * next release a person starts.
   */
  async instruct(projectId: string, userId: string, text: string): Promise<{ task?: string; issue?: string; queued: boolean }> {
    const r = await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      const planned = await awaitingStart(c, projectId);
      if (p.engine === "idle" || (!planned && !["construction", "quality", "stable"].includes(p.phase))) {
        throw new EngineError("Os pedidos ao Cap. Tom ficam disponíveis quando a construção começar.");
      }
      // A person asking for work on a stopped project means "go on": the request would otherwise wait
      // behind the very problem it may be about (the same as Retomar, which tries what failed again).
      if (p.engine === "blocked") await this.unblock(c, projectId, userId);
      // With an analyst it joins the milestone being built only once it says enough.
      const asks = !!this.deps.requirements;
      const t = asks ? null : await this.construction.instruct(c, projectId, text, userId);
      if (t) {
        if (p.engine === "done") await c.query("UPDATE projects SET engine = 'running', engine_note = NULL, phase = 'construction' WHERE id = $1", [projectId]);
        return { task: t.key, queued: !!planned };
      }
      const { title, description } = instructionTask(text);
      const issue = await this.construction.reportIssue(c, projectId, userId, { title, description, kind: "improvement", class: asks ? "current" : "standard" });
      return { issue: issue.key, queued: true };
    });
    await this.advance(projectId);
    return r;
  }

  /** A person steers one task (try again with a note, done by hand, skip, edit, put first). A stopped construction goes on. */
  async taskAction(projectId: string, key: string, userId: string, a: Parameters<Construction["taskAction"]>[4]) {
    await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      const err = await this.construction.taskAction(c, projectId, key, userId, a);
      if (err) throw new EngineError(err);
      // Blocked only by tasks (no failed stage): the person's action is what it waited for.
      const failedStage = (await c.query("SELECT 1 FROM project_stages WHERE project_id = $1 AND status = 'failed' LIMIT 1", [projectId])).rowCount;
      if (p.engine === "blocked" && !failedStage && a.action !== "edit" && a.action !== "prioritize") {
        await c.query("UPDATE projects SET engine = 'running', engine_note = NULL WHERE id = $1", [projectId]);
      }
    });
    await this.advance(projectId);
  }

  /** A person edits a document by hand: a new version that every later step reads. */
  async editDoc(projectId: string, kind: DocKind, userId: string, d: { title?: string; content: string }) {
    return this.deps.db.tx(projectId, async (c) => {
      await lockProject(c, projectId);
      const prev = await c.query("SELECT title, data FROM artifacts WHERE project_id = $1 AND kind = $2 ORDER BY version DESC LIMIT 1", [projectId, kind]);
      if (!prev.rowCount) throw new EngineError("documento não encontrado", 404);
      const { assumptions, ...data } = prev.rows[0].data;
      const v = await insertArtifact(
        c,
        projectId,
        kind,
        {
          title: d.title?.trim() || prev.rows[0].title, content: d.content, summary: "Editado à mão.",
          data: { ...data, editedBy: userId, ...(assumptions ? { assumptions: { ...assumptions, decided: stillThere(assumptions.decided, d.content) } } : {}) },
        },
        null,
      );
      await audit(c, projectId, "artifact.edited", { userId, target: projectId, detail: { kind, version: v } });
      return v;
    });
  }

  async openMaintenance(projectId: string, userId: string) {
    await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      if (p.engine === "idle") throw new EngineError("inicie o ciclo de vida do projeto antes");
      const id = await this.construction.openMaintenance(c, projectId, userId);
      if (!id) throw new EngineError("não há issues na fila");
      if (p.engine === "done") await c.query("UPDATE projects SET engine = 'running', engine_note = NULL, phase = 'construction' WHERE id = $1", [projectId]);
    });
    await this.advance(projectId);
  }

  // ---- planning by hand (the Backlog board) ----------------------------------------

  private async planning<T>(projectId: string, fn: (c: Client, p: ProjectRow) => Promise<T>): Promise<T> {
    const out = await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      if (p.engine === "idle") throw new EngineError("inicie o ciclo de vida do projeto antes");
      try {
        const awaiting = await awaitingStart(c, projectId);
        const r = await fn(c, p);
        // What waits for a start may have changed: the engine looks again.
        if (p.engine === "done" || awaiting) await c.query("UPDATE projects SET engine = 'running', engine_note = NULL WHERE id = $1", [projectId]);
        return r;
      } catch (e) {
        if (e instanceof PlanningError) throw new EngineError(e.message, e.status);
        throw e;
      }
    });
    await this.advance(projectId);
    return out;
  }

  /** Drags an item (T-012 or I-034) to the pool, to a release that has not started or to a new release. */
  async moveBacklogItem(projectId: string, userId: string, key: string, to: MoveTarget) {
    return this.planning(projectId, (c) => moveItem(c, projectId, userId, key, to));
  }

  async renameRelease(projectId: string, userId: string, seq: number, title: string) {
    return this.planning(projectId, (c) => renameRelease(c, projectId, userId, seq, title));
  }

  /** Removes a release that has not started; its items go back to the pool. */
  async deleteRelease(projectId: string, userId: string, seq: number) {
    return this.planning(projectId, (c) => deleteRelease(c, projectId, userId, seq));
  }

  /** A person asks Claude to group a planned release's loose items into milestones now (it happens anyway when the release starts). */
  async organizeRelease(projectId: string, userId: string, seq: number) {
    const id = await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      if (p.engine === "idle") throw new EngineError("inicie o ciclo de vida do projeto antes");
      const r = (await c.query("SELECT id, status, kind, start_confirmed_at FROM releases WHERE project_id = $1 AND seq = $2", [projectId, seq])).rows[0];
      if (!r) throw new EngineError("release não encontrada", 404);
      if (r.status !== "planned" || r.kind === "hotfix" || r.start_confirmed_at) throw new EngineError("a release já começou");
      if (await this.construction.hasRunning(c, projectId, "organize_release", "releaseId", r.id)) throw new EngineError("o Cap. Tom já está organizando esta release");
      const input = await organizeInput(c, projectId, r.id, p.language, await buildSources(c, projectId), p.quality_preset);
      if (!input) throw new EngineError("não há itens a organizar nesta release");
      // No machine or no budget: nothing changes (the transaction rolls back), the person is told why.
      const step = await this.createStep(c, projectId, "organize_release", "organize_release", input, { releaseId: r.id });
      if (!step) throw new EngineError("Não foi possível chamar o Cap. Tom agora: verifique o agente e o orçamento do projeto.");
      await audit(c, projectId, "release.organize_requested", { userId, target: r.id, detail: { seq } });
      return step;
    });
    await this.deps.dispatch(projectId, id);
    this.deps.changed(projectId);
  }

  /** A person asks Claude for the system's diagrams again (or for the first time): every kind or the ones chosen. */
  async drawDiagrams(projectId: string, userId: string, kinds: DiagramKind[]) {
    const id = await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      if (await this.diagramsRunning(c, projectId)) throw new EngineError("o Cap. Tom já está gerando os diagramas");
      const brief = (await c.query("SELECT data FROM artifacts WHERE project_id = $1 AND kind = 'brief' ORDER BY version DESC LIMIT 1", [projectId])).rows[0];
      const input = { language: p.language, autoAnswer: true, kinds, existing: Boolean(brief?.data?.existing), sources: await latestDocs(c, projectId, ["brief", "prd", "architecture"]) };
      // No machine or no budget: nothing changes (the transaction rolls back), the person is told why.
      const step = await this.createStep(c, projectId, "draw_diagrams", "draw_diagrams", input, { kinds });
      if (!step) throw new EngineError("Não foi possível chamar o Cap. Tom agora: verifique o agente e o orçamento do projeto.");
      await audit(c, projectId, "diagrams.requested", { userId, target: step, detail: { kinds } });
      return step;
    });
    await this.deps.dispatch(projectId, id);
    this.deps.changed(projectId);
  }

  /** A person wants to try an idea before asking for it: the Pilot draws it as a clickable prototype. */
  async tryIdea(projectId: string, userId: string, i: { text: string; kind?: IssueRow["kind"]; images: string[] }) {
    const id = await this.deps.db.tx(projectId, async (c) => {
      if ((await lockProject(c, projectId)).engine === "idle") throw new EngineError("inicie o ciclo de vida do projeto antes");
      const open = (await c.query("SELECT count(*)::int AS n FROM ideas WHERE project_id = $1 AND status = 'open'", [projectId])).rows[0].n as number;
      if (open >= MAX_OPEN_IDEAS) throw new EngineError("há muitas ideias em prova: decida algumas antes");
      const idea = (await c.query("INSERT INTO ideas(project_id, text, kind, created_by) VALUES ($1,$2,$3,$4) RETURNING id", [projectId, i.text, i.kind ?? null, userId])).rows[0].id as string;
      await giveImages(c, projectId, userId, i.images, idea);
      return { idea, step: await this.drawIdea(c, projectId, userId, idea, "") };
    });
    await this.deps.dispatch(projectId, id.step);
    this.deps.changed(projectId);
    return id.idea;
  }

  /** Draws the idea again with what the person asks; with nothing asked, tries again the drawing that failed. */
  async redrawIdea(projectId: string, userId: string, ideaId: string, note: string) {
    const step = await this.deps.db.tx(projectId, async (c) => {
      await lockProject(c, projectId);
      const talk = await ideaTalk(c, projectId, ideaId);
      if (!talk) throw new EngineError("ideia não encontrada", 404);
      if (talk.status !== "open") throw new EngineError("esta ideia já foi decidida");
      if (talk.state === "drawing") throw new EngineError("o Cap. Tom já está desenhando esta ideia");
      if (!note && talk.state !== "failed") throw new EngineError("diga o que mudar");
      return this.drawIdea(c, projectId, userId, ideaId, note || talk.pending);
    });
    await this.deps.dispatch(projectId, step);
    this.deps.changed(projectId);
  }

  private async drawIdea(c: Client, projectId: string, userId: string, ideaId: string, request: string) {
    const p = await lockProject(c, projectId);
    const idea = (await c.query("SELECT text FROM ideas WHERE id = $1", [ideaId])).rows[0].text as string;
    const previous = await lastDrawing(c, ideaId);
    const history = (await c.query("SELECT request FROM idea_versions WHERE idea_id = $1 AND request <> '' ORDER BY version DESC LIMIT 30", [ideaId])).rows.map((r) => r.request as string).reverse();
    const input = {
      language: p.language,
      autoAnswer: true,
      idea,
      images: await imageIds(c, { idea: ideaId }),
      sources: await latestDocs(c, projectId, ["brief", "prd", "ux", "ui"]),
      history,
      ...(previous ? { previous, changeRequest: request } : {}),
    };
    // No machine or no budget: nothing changes (the transaction rolls back), the person is told why.
    const step = await this.createStep(c, projectId, "idea", "write_mockup", input, { ideaId, request }, userId);
    if (!step) throw new EngineError("Não foi possível chamar o Cap. Tom agora: verifique o agente e o orçamento do projeto.");
    return step;
  }

  /** The idea did not convince: it leaves the Backlog. Returns the step still drawing it, for the caller to stop. */
  async discardIdea(projectId: string, userId: string, ideaId: string): Promise<string | null> {
    const step = await this.deps.db.tx(projectId, async (c) => {
      await lockProject(c, projectId);
      const talk = await ideaTalk(c, projectId, ideaId);
      if (!talk) throw new EngineError("ideia não encontrada", 404);
      if (talk.status !== "open") throw new EngineError("esta ideia já foi decidida");
      await c.query("UPDATE ideas SET status = 'discarded' WHERE id = $1", [ideaId]);
      await audit(c, projectId, "idea.discarded", { userId, target: ideaId });
      return talk.state === "drawing" ? talk.stepId : null;
    });
    this.deps.changed(projectId);
    return step;
  }

  /**
   * The AI finds out why a milestone does not pass its gate, for the decision card behind `checkpointId`.
   * It starts by itself when the decision opens (no user); a person can ask for it again when it failed.
   */
  async diagnose(projectId: string, checkpointId: string, userId: string | null) {
    const id = await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      const cp = (await c.query("SELECT stage FROM checkpoints WHERE id = $1 AND project_id = $2 AND status = 'open' AND kind = 'rounds_exhausted' AND stage LIKE 'gate:%'", [checkpointId, projectId])).rows[0];
      if (!cp) throw new EngineError("checkpoint não encontrado", 404);
      const busy = await c.query("SELECT 1 FROM steps WHERE project_id = $1 AND stage = 'diagnose_gate' AND stage_meta->>'checkpointId' = $2 AND state IN ('queued','dispatched','waiting') LIMIT 1", [projectId, checkpointId]);
      if (busy.rowCount) throw new EngineError("o Cap. Tom já está investigando");
      const input = await this.construction.diagnoseInput(c, p, cp.stage.slice(5));
      if (!input) throw new EngineError("não há teste para investigar");
      const step = await this.createStep(c, projectId, "diagnose_gate", "diagnose_gate", input, { checkpointId, milestoneId: cp.stage.slice(5) }, userId ?? undefined);
      // No machine or no budget: nothing changes (the transaction rolls back), the person is told why.
      if (!step) throw new EngineError("Não foi possível chamar o Cap. Tom agora: verifique o agente e o orçamento do projeto.");
      return step;
    });
    await this.deps.dispatch(projectId, id);
    this.deps.changed(projectId);
  }

  /** A gate just ran out of rounds: its decision comes with a diagnosis. */
  private async diagnoseOpenGate(projectId: string) {
    const cp = await this.deps.db.tx(projectId, async (c) =>
      (
        await c.query(
          `SELECT id FROM checkpoints k WHERE project_id = $1 AND status = 'open' AND kind = 'rounds_exhausted' AND stage LIKE 'gate:%'
              AND NOT EXISTS (SELECT 1 FROM steps s WHERE s.project_id = $1 AND s.stage = 'diagnose_gate' AND s.stage_meta->>'checkpointId' = k.id::text)`,
          [projectId],
        )
      ).rows[0]?.id as string | undefined,
    );
    if (!cp) return;
    // The decision is open either way: without a diagnosis the card offers to ask for one.
    await this.diagnose(projectId, cp, null).catch((e) => {
      if (!(e instanceof EngineError)) throw e;
    });
  }

  /** A person asks for what the project already shows (code, documents, history) to be added to its conventions. */
  async importConventions(projectId: string, userId: string) {
    const id = await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      const busy = await c.query("SELECT 1 FROM steps WHERE project_id = $1 AND stage = 'import_conventions' AND state IN ('queued','dispatched','waiting') LIMIT 1", [projectId]);
      if (busy.rowCount) throw new EngineError("o Cap. Tom já está importando as convenções");
      if (p.settings?.conventions?.enabled === false) throw new EngineError("ligue a Torre de Comando antes de importar");
      const input = {
        language: p.language,
        autoAnswer: true,
        sources: await latestDocs(c, projectId, ["brief", "prd", "architecture", "ux", "ui"]),
        history: await projectHistory(c, projectId),
      };
      const step = await this.createStep(c, projectId, "import_conventions", "import_conventions", input, {}, userId);
      // No machine or no budget: nothing changes (the transaction rolls back), the person is told why.
      if (!step) throw new EngineError("Não foi possível chamar o Cap. Tom agora: verifique o agente e o orçamento do projeto.");
      await audit(c, projectId, "conventions.import_requested", { userId, target: step });
      return step;
    });
    await this.deps.dispatch(projectId, id);
    this.deps.changed(projectId);
  }

  /**
   * What Auto Pilot knows about the project right now, in plain lines for Pilot: the
   * state, the tasks in progress or stopped, the steps not finished (and why they wait),
   * and a provider that refused. The folder alone cannot tell it ("what is running now?").
   */
  private async statusForPilot(c: Client, p: { id: string; phase: string; engine: string; engine_note: string | null }) {
    const lines = [`Project: phase ${p.phase}, engine ${p.engine}${p.engine_note ? ` (${p.engine_note.replace(/\s+/g, " ").slice(0, 300)})` : ""}.`];
    const tasks = (
      await c.query(
        `SELECT key, title, status, blocked_reason FROM tasks WHERE project_id = $1 AND status IN ('doing', 'blocked') ORDER BY seq LIMIT 20`,
        [p.id],
      )
    ).rows as { key: string; title: string; status: string; blocked_reason: string | null }[];
    for (const t of tasks)
      lines.push(`Task ${t.key} "${t.title}": ${t.status === "doing" ? "in progress" : `stopped (${(t.blocked_reason ?? "").replace(/\s+/g, " ").slice(0, 200)})`}.`);
    const failing = (
      await c.query(
        `SELECT m.label, m.title, r.seq, g.round, g.reasons, g.hard_floor->>'evidence' AS evidence
           FROM milestones m JOIN releases r ON r.id = m.release_id
           JOIN LATERAL (SELECT * FROM gates WHERE milestone_id = m.id ORDER BY round DESC LIMIT 1) g ON NOT g.passed
          WHERE m.project_id = $1 AND m.status IN ('active', 'qa') ORDER BY g.created_at DESC LIMIT 1`,
        [p.id],
      )
    ).rows[0] as { label: string; title: string; seq: number; round: number; reasons: string[]; evidence: string | null } | undefined;
    if (failing)
      lines.push(
        `Milestone ${failing.label} "${failing.title}" did not pass round ${failing.round} of its tests: ${(failing.reasons ?? []).join("; ").slice(0, 600)}. ` +
          `Its code is on the branch release/R${failing.seq}, usually not the one checked out here. When the person asks to fix it, work on that branch in a git worktree of your own under .autopilot/worktrees and commit there: that request includes the commit, and a change left anywhere else does not reach the milestone. ` +
          `Run only the tests that failed, never the whole suite. Then remove your worktree and tell the person to choose "Já corrigi: testar de novo" on the decision card, or to resume the project.` +
          (failing.evidence ? `\nWhat its build and tests said (end):\n${failing.evidence.slice(-3000)}` : ""),
      );
    const steps = (
      await c.query(
        `SELECT type, state, created_at, machine_id, created_by, stage_meta->>'key' AS key FROM steps
          WHERE project_id = $1 AND state IN ('queued', 'dispatched', 'waiting') ORDER BY created_at LIMIT 20`,
        [p.id],
      )
    ).rows as { type: string; state: string; created_at: Date; machine_id: string; created_by: string | null; key: string | null }[];
    if (!steps.length) lines.push("Steps: none running or waiting.");
    const payers = new Set<string>();
    for (const s of steps) {
      if (s.created_by) payers.add(s.created_by);
      const where = s.state === "queued" ? "waiting for its agent" : s.state === "waiting" ? "waiting for a person's answer" : "running";
      lines.push(
        `Step ${s.type}${s.key ? ` for ${s.key}` : ""}: ${where} since ${s.created_at.toISOString()}; agent ${this.deps.isOnline(s.machine_id) ? "online" : "OFFLINE"}.`,
      );
    }
    if (payers.size) {
      const paused = (
        await this.deps.db.pool.query("SELECT paused_at, paused_note FROM model_provider WHERE user_id = ANY($1::uuid[]) AND paused_at IS NOT NULL", [[...payers]])
      ).rows as { paused_at: Date; paused_note: string | null }[];
      for (const r of paused)
        lines.push(
          `Model provider PAUSED since ${r.paused_at.toISOString()}: it refused the requests (${(r.paused_note ?? "").slice(0, 300)}). Steps wait and check it again by themselves every 10 minutes; the person can also continue in Model provider (account menu).`,
        );
    }
    return lines.join("\n");
  }

  /**
   * A message in the Pilot box: a one-off step in the project's folder, outside the plan
   * (no task, no release). It runs even when the project is stopped, which is often what it is about.
   */
  async chat(projectId: string, userId: string, text: string, language?: string) {
    const id = await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      const history = (
        await c.query(
          `SELECT input->>'text' AS text, output->>'answer_markdown' AS answer FROM steps
            WHERE project_id = $1 AND stage = 'pilot_chat' AND created_by = $2 AND state = 'succeeded' AND output ? 'answer_markdown'
              AND created_at > ${CHAT_START}
            ORDER BY created_at DESC LIMIT 4`,
          [projectId, userId],
        )
      ).rows.reverse().map((m) => ({ text: String(m.text).slice(0, 4000), answer: String(m.answer).slice(0, 4000) }));
      const input = {
        language: language ?? p.language,
        autoAnswer: true,
        text,
        history,
        blocked: p.engine === "blocked" ? (p.engine_note ?? "").slice(0, 4000) || null : null,
        status: (await this.statusForPilot(c, p)).slice(0, 8000),
      };
      const step = await this.createStep(c, projectId, "pilot_chat", "pilot_chat", input, {}, userId);
      // No machine or no budget: nothing changes (the transaction rolls back), the person is told why.
      if (!step) throw new EngineError("Não foi possível chamar o Cap. Tom agora: verifique o agente e o orçamento do projeto.");
      // It has places of its own on the agent (relay.ts); this puts it first among the steps an absent agent finds when it returns.
      await c.query("UPDATE steps SET priority = 1000 WHERE id = $1", [step]);
      await audit(c, projectId, "pilot.chat", { userId, target: step });
      return step;
    });
    await this.deps.dispatch(projectId, id);
    this.deps.changed(projectId);
    return { stepId: id };
  }

  /** "Nova conversa": what this person said before is left out of the next messages' context and of the box. */
  async clearChat(projectId: string, userId: string) {
    await this.deps.db.tx(projectId, async (c) => {
      await lockProject(c, projectId);
      await audit(c, projectId, "pilot.cleared", { userId });
    });
    this.deps.changed(projectId);
  }

  async diagramsRunning(c: Client, projectId: string) {
    return !!(await c.query("SELECT 1 FROM steps WHERE project_id = $1 AND stage = 'draw_diagrams' AND state IN ('queued','dispatched','waiting') LIMIT 1", [projectId])).rowCount;
  }

  /** A person starts the release being planned: from here on it is closed to new items and gets built. */
  async startPlanned(projectId: string, userId: string, opts: { all?: boolean } = {}) {
    await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      const r = await awaitingStart(c, projectId);
      if (!r) throw new EngineError(p.engine === "done" ? "não há releases planejadas" : "o projeto já está trabalhando");
      // What waits without a release goes with it, when the person says so.
      if (opts.all) for (const key of await poolKeys(c, projectId)) await moveItem(c, projectId, userId, key, { release: r.seq });
      await c.query("UPDATE releases SET start_confirmed_at = now() WHERE id = $1", [r.id]);
      await c.query("UPDATE projects SET engine = 'running', engine_note = NULL WHERE id = $1", [projectId]);
      await audit(c, projectId, "backlog.started", { userId, target: r.id, detail: { seq: r.seq } });
    });
    await this.advance(projectId);
  }

  /**
   * A release is being planned: a request that says enough joins it (a person can still drag it out).
   * One with open questions joins when they are answered; a scope change goes to planning.
   */
  private async joinPlanned(c: Client, projectId: string, userId: string | null, issue: IssueRow, planned: { seq: number } | null) {
    if (!planned || !issue.requirements || !["standard", "intangible", "current"].includes(issue.class)) return;
    await moveItem(c, projectId, userId, issue.key, { release: planned.seq });
  }

  /**
   * After an issue is routed: work wakes a finished project. A scope change only
   * waits in the queue: planning starts when a person says so (startChanges), so
   * they can file every request first and the replan sees them all at once.
   */
  private async afterRouting(c: Client, p: ProjectRow, issue: IssueRow, planning: boolean) {
    if (!issue.requirements && issue.class !== "expedite") return; // it waits for its answers, not for a release
    const queued = (await c.query("SELECT status FROM issues WHERE id = $1", [issue.id])).rows[0]?.status === "open";
    if (queued && p.engine === "done") {
      const n = (await c.query("SELECT count(*)::int AS n FROM issues WHERE project_id = $1 AND status = 'open' AND class <> 'change' AND requirements IS NOT NULL", [p.id])).rows[0].n;
      await c.query("UPDATE projects SET engine_note = $2 WHERE id = $1", [p.id, `Todas as releases foram entregues. ${n} item(ns) sem release: arraste para uma release no Backlog.`]);
    }
    if (issue.class === "expedite" && (p.engine === "done" || p.engine === "waiting")) {
      // Waiting projects go back to their checkpoint by themselves; done ones start working again.
      // A hotfix is built also while the next release is being planned; the planning goes on when it is out.
      await c.query("UPDATE projects SET engine = 'running', phase = CASE WHEN phase = 'stable' OR $2 THEN 'construction'::project_phase ELSE phase END WHERE id = $1", [p.id, planning]);
    }
  }

  /**
   * A person starts planning the scope changes waiting in the queue: all of them
   * reopen conception together, in one replan.
   */
  async startChanges(projectId: string, userId: string) {
    await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      if (p.engine === "idle") throw new EngineError("inicie o ciclo de vida do projeto antes");
      const changes = (await c.query("SELECT * FROM issues WHERE project_id = $1 AND status = 'open' AND class = 'change' ORDER BY seq", [projectId])).rows as IssueRow[];
      // They are replanned together: one with open questions holds the others, or it would need a second replan.
      if (changes.some((i) => !i.requirements)) throw new EngineError("Há mudanças de escopo esperando respostas. Responda antes de planejar.");
      if (!changes.length) throw new EngineError("não há mudanças de escopo na fila");
      const stages = await stageRows(c, projectId);
      if (stages.some((s) => s.status !== "done" && s.status !== "skipped")) throw new EngineError("o planejamento já está em andamento");
      await this.reopenForChange(c, projectId, changes, userId);
      if (p.engine === "done" || p.engine === "waiting") {
        await c.query("UPDATE projects SET engine = 'running', engine_note = NULL, phase = CASE WHEN phase = 'stable' THEN 'construction'::project_phase ELSE phase END WHERE id = $1", [projectId]);
      }
    });
    await this.advance(projectId);
  }

  /**
   * A prototype becomes a standard project: the specs it skipped are written from what was
   * built (the code is in the workspace), reviewed and confirmed; then the plan adds what the
   * standard level asks for (tests, hardening, docs), built and gated as any standard release.
   */
  async promote(projectId: string, userId: string) {
    await this.deps.db.tx(projectId, async (c) => {
      const p = await lockProject(c, projectId);
      if (p.quality_preset !== "prototype") throw new EngineError("o projeto não é um protótipo");
      if (p.engine === "idle") throw new EngineError("inicie o ciclo de vida do projeto antes");
      const stages = await stageRows(c, projectId);
      if (stages.some((s) => s.status !== "done" && s.status !== "skipped")) throw new EngineError("espere o planejamento terminar");
      const building = (await c.query("SELECT 1 FROM releases WHERE project_id = $1 AND status <> 'released' LIMIT 1", [projectId])).rowCount;
      if (building) throw new EngineError("espere a release em andamento terminar");
      await c.query("UPDATE projects SET quality_preset = 'standard', settings = settings - 'strategy' WHERE id = $1", [projectId]);
      const brief = (await c.query("SELECT data FROM artifacts WHERE project_id = $1 AND kind = 'brief' ORDER BY version DESC LIMIT 1", [projectId])).rows[0];
      const hasUi = brief?.data?.has_ui !== false;
      const built =
        "O produto já existe como protótipo, no código do projeto. Descreva-o como ele foi construído (leia o código) e acrescente o que o nível Padrão pede: testes de verdade, tratamento de erros, segurança e documentação.";
      const from = STAGES.findIndex((s) => s.key === "prd");
      for (const st of STAGES.slice(from)) {
        const row = await stageRow(c, projectId, st.key);
        if (!row) continue;
        if (st.kind === "produce" && st.uiOnly && !hasUi) continue;
        let data: StageData = {};
        if (st.kind === "produce")
          data = {
            changeRequest:
              st.doc === "plan"
                ? `${built}\n\nPlaneje só o trabalho que falta para o nível Padrão, como novas releases; o que já foi construído fica como está.`
                : built,
          };
        else if (st.kind === "review") data = { baseRound: row.round };
        await setStage(c, projectId, st.key, { status: "pending", data });
      }
      await audit(c, projectId, "lifecycle.promoted", { userId, target: projectId, detail: { from: "prototype", to: "standard" } });
      await c.query("UPDATE projects SET engine = 'running', engine_note = NULL WHERE id = $1", [projectId]);
    });
    await this.advance(projectId);
  }

  /**
   * A scope change: the PRD is revised with the change requests, and every
   * stage after it (specs, reviews, plan, confirmations) runs again on top of
   * the current documents. The plan keeps what was built and adds the new work.
   */
  private async reopenForChange(c: Client, projectId: string, issues: IssueRow[], userId: string) {
    let what = issues.map((issue) => `Mudança de escopo ${issue.key}: ${issue.title}\n\n${issue.description}`).join("\n\n---\n\n");
    const images: string[] = [];
    for (const issue of issues) {
      const shown = await shownWith(c, issue.id);
      images.push(...shown.images);
      const tried = shown.idea && `\n\n---\n\n${issue.key} foi provada antes com este protótipo, aprovado por quem pediu:\n\n${shown.idea.content}`;
      if (tried && what.length + tried.length <= CHANGE_CHARS) what += tried;
    }
    const keys = issues.map((i) => i.key).join(", ");
    const titles = issues.map((i) => `${i.key}: ${i.title}`).join("; ");
    const from = STAGES.findIndex((s) => s.key === "prd");
    for (const st of STAGES.slice(from)) {
      const row = await stageRow(c, projectId, st.key);
      if (!row) continue;
      if (row.status === "skipped") continue; // UX/UI come back if the revised PRD has an interface
      let data: StageData = {};
      if (st.kind === "produce") {
        data = {
          ...(st.doc === "prd" && images.length ? { images: images.slice(0, MAX_IMAGES) } : {}),
          changeRequest:
            st.doc === "prd"
              ? what
              : st.doc === "plan"
                ? `${what}\n\nPlaneje só o trabalho que esta mudança pede, como novas releases, inclusive remover ou adaptar o que já foi construído e saiu do escopo; o resto do que foi construído fica como está.`
                : issues.length === 1
                  ? `Atualize este documento para refletir a mudança ${issues[0]!.key}, já incorporada ao PRD: ${issues[0]!.title}`
                  : `Atualize este documento para refletir as mudanças ${keys}, já incorporadas ao PRD: ${titles}`,
        };
      } else if (st.kind === "review") {
        data = { baseRound: row.round };
      }
      await setStage(c, projectId, st.key, { status: "pending", data });
    }
    await c.query("UPDATE issues SET status = 'scheduled' WHERE id = ANY($1::uuid[])", [issues.map((i) => i.id)]);
    await audit(c, projectId, "lifecycle.reopened", { userId, target: projectId, detail: { issues: issues.map((i) => i.key) } });
  }

  /** Called by the relay when a step reaches a final state. What starts next is paid by whoever paid for this step. */
  async onStepFinal(projectId: string, stepId: string) {
    return withPayer(await this.payerOfStep(projectId, stepId), () => this.stepFinal(projectId, stepId));
  }

  /**
   * Guardrail: a task "in progress" always has a step working on it. One whose step
   * ended without moving it (the engine failed while storing the result, a notice was
   * lost) gets its step's result stored again; if it still does not move, it stops with
   * the reason, so the board, the project's state and the "Agora" card agree.
   * Returns how many tasks it settled.
   */
  async reconcileTasks(graceMs = ORPHAN_GRACE_MS) {
    const rows = (await this.deps.db.pool.query("SELECT project_id, task_id, step_id, step_state FROM orphan_doing_tasks(make_interval(secs => $1))", [graceMs / 1000]))
      .rows as { project_id: string; task_id: string; step_id: string | null; step_state: string | null }[];
    let settled = 0;
    for (const r of rows) {
      if (r.step_id) await this.onStepFinal(r.project_id, r.step_id).catch(() => {});
      const blocked = await this.deps.db.tx(r.project_id, async (c) => {
        const still = (await c.query("SELECT 1 FROM orphan_doing_tasks(make_interval(secs => $1)) WHERE task_id = $2", [graceMs / 1000, r.task_id])).rowCount;
        if (!still) return false;
        const why = r.step_id
          ? `A tarefa ficou em andamento sem nenhum passo trabalhando nela (o último passo terminou como ${r.step_state}). Tente de novo.`
          : "A tarefa ficou em andamento sem nenhum passo trabalhando nela. Tente de novo.";
        await c.query("UPDATE tasks SET status = 'blocked', blocked_reason = $2 WHERE id = $1 AND status = 'doing'", [r.task_id, why]);
        await audit(c, r.project_id, "task.orphan_blocked", { target: r.task_id, detail: { step: r.step_id, state: r.step_state } });
        return true;
      });
      if (blocked) await this.advance(r.project_id).catch(() => {});
      settled++;
    }
    return settled;
  }

  /** A step waits for a person: the work that does not depend on it goes on, paid by whoever paid for that step. */
  async onStepWaiting(projectId: string, stepId: string) {
    return withPayer(await this.payerOfStep(projectId, stepId), () => this.advance(projectId));
  }

  private async payerOfStep(projectId: string, stepId: string) {
    return this.deps.db.tx(projectId, async (c) => (await c.query("SELECT created_by FROM steps WHERE id = $1", [stepId])).rows[0]?.created_by as string | null | undefined);
  }

  private async stepFinal(projectId: string, stepId: string) {
    // The project shows something new, though it does not move.
    let drawn = false;
    let gateEnded = false;
    const moved = await this.deps.db.tx(projectId, async (c) => {
      const s = (
        await c.query("SELECT id, project_id, type, stage, stage_meta, state, input, output, error, created_by FROM steps WHERE id = $1", [stepId])
      ).rows[0];
      if (!s?.stage) return null;
      // Diagrams asked for by a person: stored when they come; the project does not move.
      if (s.stage === "draw_diagrams") {
        const o = s.state === "succeeded" ? DrawDiagramsOutput.safeParse(s.output) : null;
        if (o?.success) await storeDiagrams(c, s.project_id, s.id, o.data.basis, o.data.diagrams, s.stage_meta?.kinds);
        drawn = true;
        return null;
      }
      // A prototype of an idea: kept as its next version; the project does not move.
      if (s.stage === "idea") {
        const o = s.state === "succeeded" ? WriteMockupOutput.safeParse(s.output) : null;
        // The same end told twice adds nothing: the version is written once.
        if (o?.success && s.stage_meta?.version == null) {
          const { title, content_markdown, summary, changes, styles, screens } = o.data;
          const v = (
            await c.query(
              `INSERT INTO idea_versions(project_id, idea_id, version, title, content, summary, request, changes, data)
               SELECT $1, i.id, (SELECT coalesce(max(version), 0) + 1 FROM idea_versions WHERE idea_id = i.id), $3, $4, $5, $6, $7, $8 FROM ideas i WHERE i.id = $2 RETURNING version`,
              [s.project_id, s.stage_meta.ideaId, title, content_markdown, summary, s.stage_meta.request ?? "", changes, JSON.stringify({ styles, screens })],
            )
          ).rows[0]?.version as number | undefined;
          await c.query("UPDATE steps SET stage_meta = stage_meta || $2 WHERE id = $1", [s.id, JSON.stringify({ version: v ?? 0 })]);
        } else if (s.state === "succeeded" && s.stage_meta?.version == null) await c.query("UPDATE steps SET stage_meta = stage_meta || $2 WHERE id = $1", [s.id, JSON.stringify({ version: 0 })]);
        drawn = true;
        return null;
      }
      // Conventions asked for by a person: added when they come; the project does not move.
      if (s.stage === "import_conventions") {
        const o = s.state === "succeeded" ? ImportConventionsOutput.safeParse(s.output) : null;
        // The same end told twice adds nothing: the count is written once.
        if (o?.success && !s.stage_meta?.added) {
          const added = await importNotes(c, s.project_id, o.data.notes, { pt: "importado do projeto", en: "imported from the project" });
          await c.query("UPDATE steps SET stage_meta = coalesce(stage_meta, '{}') || $2 WHERE id = $1", [s.id, JSON.stringify({ added })]);
          await audit(c, s.project_id, "conventions.imported", { target: s.id, detail: added });
        }
        drawn = true;
        return null;
      }
      // Why a gate does not pass: the decision card reads it from the step; the project does not move.
      if (s.stage === "diagnose_gate") {
        drawn = true;
        return null;
      }
      gateEnded = s.stage === "qa_gate";
      const p = await lockProject(c, s.project_id);
      // A message to Pilot: the project does not move, but a stopped one tries again once Pilot did its part.
      if (s.stage === "pilot_chat") {
        // Stopped by a person on a milestone's decision: it goes on, and tests again, only when they say so.
        if (s.state !== "succeeded" || p.engine !== "blocked" || p.engine_note === STOPPED_AT_GATE) return null;
        await this.unblock(c, s.project_id, s.created_by ?? null);
        return s.project_id as string;
      }
      if ((CONSTRUCTION_STAGES as readonly string[]).includes(s.stage)) {
        try {
          if (!(await this.construction.absorb(c, p, s as StepRow))) return null;
        } catch (e) {
          if (!(e instanceof ConstructionOutputError)) throw e;
          // The task whose result could not be stored stops with the reason, not "in progress" with nothing working on it.
          if (s.stage === "implement" && s.stage_meta?.taskId) {
            await c.query("UPDATE tasks SET status = 'blocked', blocked_reason = $2 WHERE id = $1 AND status = 'doing'", [s.stage_meta.taskId, e.message.slice(0, 500)]);
          }
          await c.query("UPDATE projects SET engine = 'blocked', engine_note = $2 WHERE id = $1", [s.project_id, e.message]);
        }
        return s.project_id as string;
      }
      const st = await stageRow(c, s.project_id, s.stage);
      // Only the step the stage is waiting for may move it (a late or duplicated result changes nothing).
      if (!st || st.status !== "running" || (await currentStepOf(c, s.project_id, s.stage)) !== stepId) return null;
      if (s.state !== "succeeded") {
        await this.fail(c, s.project_id, s.stage, s.error ?? (s.state === "cancelled" ? "passo cancelado" : "passo falhou"));
        return s.project_id as string;
      }
      try {
        await this.absorb(c, s.project_id, stageByKey(s.stage), st, s);
      } catch (e) {
        await this.fail(c, s.project_id, s.stage, e instanceof OutputError ? e.message : "resultado inválido");
      }
      return s.project_id as string;
    });
    if (moved) await this.advance(moved);
    if (moved && gateEnded) await this.diagnoseOpenGate(moved);
    if (drawn) this.deps.changed(projectId);
  }

  /**
   * Moves the project as far as it can go without a machine or a person:
   * starts the next step, opens a checkpoint, or changes phase.
   */
  async advance(projectId: string) {
    const toDispatch = await this.deps.db.tx(projectId, async (c) => {
      const out: string[] = [];
      for (let guard = 0; guard < 50; guard++) {
        const p = await lockProject(c, projectId);
        if (p.engine !== "running") break;
        // Paused: what runs finishes, nothing new starts.
        if (p.settings?.paused) break;
        // A hotfix skips the line: it goes before conception work and before other releases.
        if (await this.construction.hasOpenHotfix(c, projectId)) {
          const r = await this.construction.act(c, p);
          out.push(...r.dispatch);
          if (r.stop) break;
          continue;
        }
        const stages = await stageRows(c, projectId);
        const next = stages.find((s) => s.status !== "done" && s.status !== "skipped");
        if (!next) {
          const waits = !(await releaseUnderWay(c, projectId)) && (await nextPlanned(c, projectId));
          if (!waits && (p.phase === "conception" || p.phase === "planning")) {
            await c.query("UPDATE projects SET phase = 'construction', engine_note = NULL WHERE id = $1", [projectId]);
            await audit(c, projectId, "lifecycle.planning_done", { target: projectId });
          }
          const r = await this.construction.act(c, p);
          out.push(...r.dispatch);
          if (r.stop) break;
          continue;
        }
        if (next.status === "waiting") {
          await c.query("UPDATE projects SET engine = 'waiting', engine_note = $2 WHERE id = $1", [projectId, `Aguardando: ${stageByKey(next.stage).label}`]);
          break;
        }
        if (next.status === "running") break;
        if (next.status === "failed") {
          await c.query("UPDATE projects SET engine = 'blocked' WHERE id = $1", [projectId]);
          break;
        }
        const stage = stageByKey(next.stage);
        if (p.phase !== stage.phase) {
          await c.query("UPDATE projects SET phase = $2 WHERE id = $1", [projectId, stage.phase]);
          await audit(c, projectId, "lifecycle.phase", { target: projectId, detail: { phase: stage.phase } });
        }
        const r = await this.act(c, p, stage, next);
        // "continue": a stage finished without a step (skipped, or decided by policy); keep going.
        if (r === "continue") continue;
        if (r !== "blocked") out.push(r);
        break;
      }
      return out;
    });
    for (const id of toDispatch) await this.deps.dispatch(projectId, id);
    this.deps.changed(projectId);
    this.deps.requirements?.check(projectId);
  }

  // ---- internals ---------------------------------------------------------------

  /** Starts work for a pending stage. Returns a step id to dispatch, "continue" or "blocked". */
  private async act(c: Client, p: ProjectRow, stage: Stage, row: StageRow): Promise<string | "continue" | "blocked"> {
    const common = { language: p.language, autoAnswer: autonomyPolicy(p.autonomy).interview, preset: p.quality_preset };
    const prototype = p.quality_preset === "prototype";
    const changed = await scopeChanges(c, p.id);
    const scope = changed ? { scope: changed } : {};
    if (stage.kind === "produce") {
      const previous = await latestDoc(c, p.id, stage.doc);
      if (stage.doc === "brief") {
        // Maintenance only: the interview studies the code and asks nothing; no PRD, design or plan follow.
        if (p.start_mode === "operate") return this.newStep(c, p, stage.key, "interview", { ...common, autoAnswer: true, idea: p.idea ?? "", mode: "existing" }, {});
        return this.newStep(c, p, stage.key, "interview", { ...common, idea: p.idea ?? "", requirements: prototype ? "short" : "full", ...(p.idea === TAKE_OVER ? { ideaIsOurs: true } : {}), ...(prototype ? { maxRounds: 1 } : {}), ...(p.start_mode ? { mode: p.start_mode } : {}) }, {});
      }
      if (stage.doc === "mockup") {
        // Nobody is there to look at it: the project decides its documents by itself.
        if (autonomyPolicy(p.autonomy).documents && !row.data.changeRequest) {
          await skipStages(c, p.id, MOCKUP_STAGES);
          return "continue";
        }
        const input = { ...common, sources: await latestDocs(c, p.id, stage.sources) };
        const revision = row.data.changeRequest && previous ? { previous: { ...previous, ...(await mockupPages(c, p.id, previous.version)) }, changeRequest: row.data.changeRequest } : {};
        const history = previous ? (await mockupVersions(c, p.id)).versions.flatMap((v) => v.request ?? []).slice(-30) : [];
        return this.newStep(c, p, stage.key, "write_mockup", { ...input, ...revision, history }, {});
      }
      // Without the specs a prototype skips, its quick plan is written from the brief.
      const sources = await latestDocs(c, p.id, prototype && stage.doc === "plan" ? ["brief", ...stage.sources] : stage.sources);
      const input = {
        ...common,
        ...scope,
        sources,
        // A change request revises the current version; a document written for the first time (a promoted prototype's specs) gets it as a note.
        ...(row.data.changeRequest ? { ...(previous ? { previous } : {}), changeRequest: row.data.changeRequest, ...(stage.doc === "plan" ? {} : { images: row.data.images ?? [] }) } : {}),
      };
      if (stage.doc === "plan") {
        const delivered = await deliveredSummary(c, p.id);
        return this.newStep(c, p, stage.key, "write_plan", { ...input, accepted: await acceptedFindings(c, p.id), ...(delivered ? { delivered } : {}) }, {});
      }
      // The person asked for this document, or for a change in it: they can be asked again about what it assumes.
      const check = stage.doc === "prd" ? { check: { ...(await whatWasSaid(c, p)), asked: 0 } } : {};
      return this.newStep(c, p, stage.key, "write_artifact", { ...input, ...check, kind: stage.doc }, {});
    }

    if (stage.kind === "review") {
      const docs = await latestDocs(c, p.id, stage.docs);
      if (!docs.length) {
        await setStage(c, p.id, stage.key, { status: "skipped" });
        return "continue";
      }
      const revise = row.data.revise ?? [];
      if (revise.length) {
        const kind = revise[0]!;
        const previous = await latestDoc(c, p.id, kind);
        const producer = producerOf(kind);
        if (producer.kind !== "produce") throw new Error("producer");
        const findings = (row.data.findings ?? []).filter((f) => concerns(f, kind));
        const input = { ...common, ...scope, sources: await latestDocs(c, p.id, producer.sources), previous, findings };
        if (kind === "plan") return this.newStep(c, p, stage.key, "write_plan", { ...input, accepted: await acceptedFindings(c, p.id) }, { revise: kind });
        // The person confirmed the requirements: what this review changes in them goes back to the person at its end.
        if (kind === "prd" && stage.target !== "prd" && row.data.confirmed === undefined && previous)
          await setStage(c, p.id, stage.key, { data: { ...row.data, confirmed: previous.version } });
        // A document revised because of later ones reads them.
        const later = stage.docs.includes(kind) ? [] : docs;
        const check = kind === "prd" ? { check: await whatWasSaid(c, p) } : {};
        return this.newStep(c, p, stage.key, "write_artifact", { ...input, ...check, later, kind }, { revise: kind });
      }
      const round = row.round + 1;
      const input = {
        ...common,
        ...scope,
        target: stage.target,
        round,
        dimensions: stage.dimensions,
        artifacts: docs,
        // The requirements answer to the mockup the person approved, too.
        sources: await latestDocs(c, p.id, stage.target === "prd" ? [...stage.sources, "mockup"] : stage.sources),
        previousFindings: row.data.findings ?? [],
        ...(row.data.seen ? { changes: await changesSince(c, p.id, row.data.seen) } : {}),
        dismissed: row.data.dismissed ?? [],
        accepted: stage.target === "plan" ? await acceptedFindings(c, p.id) : [],
      };
      return this.newStep(c, p, stage.key, "review_artifact", input, { round });
    }

    // checkpoint
    const doc = await latestDoc(c, p.id, stage.doc);
    const summary = stage.doc === "plan" ? await planSummary(c, p.id) : ((await artifactSummary(c, p.id, stage.doc)) ?? "");
    const review = (
      await c.query(
        "SELECT overall, cutoff FROM reviews WHERE project_id = $1 AND target = $2 ORDER BY round DESC LIMIT 1",
        [p.id, stage.doc],
      )
    ).rows[0];
    const text = [
      [`**${stage.label}** · versão ${doc?.version ?? "?"}`, review ? `nota da revisão ${review.overall} (corte ${review.cutoff})` : ""].filter(Boolean).join(" · "),
      summary,
    ]
      .filter(Boolean)
      .join("\n\n");
    if (autonomyPolicy(p.autonomy).documents) {
      await openCheckpoint(c, p.id, stage.key, "confirm", text, { decision: "approve", note: "aprovado pela política (modo autônomo)" });
      await this.applyDecision(c, p.id, stage.key, "confirm", "approve");
      return "continue";
    }
    await openCheckpoint(c, p.id, stage.key, "confirm", text);
    await setStage(c, p.id, stage.key, { status: "waiting" });
    await c.query("UPDATE projects SET engine = 'waiting', engine_note = $2 WHERE id = $1", [p.id, `Aguardando: ${stage.label}`]);
    return "blocked";
  }

  private async newStep(c: Client, p: ProjectRow, stage: string, type: string, input: object, meta: object): Promise<string | "blocked"> {
    const id = await this.createStep(c, p.id, stage, type, input, meta);
    if (!id) return "blocked";
    await setStage(c, p.id, stage, { status: "running" });
    return id;
  }

  /** Creates a step on the project's machine (an online one first). Returns null and blocks the project when there is none. */
  private async createStep(c: Client, projectId: string, stage: string, type: string, input: object, meta: object, payer?: string): Promise<string | null> {
    const p = { id: projectId };
    // A spending limit (settings.budget.limitUsd): no new step past it; the project waits for a person.
    const limit = Number((await c.query("SELECT settings->'budget'->>'limitUsd' AS l FROM projects WHERE id = $1", [projectId])).rows[0]?.l ?? 0);
    if (limit > 0) {
      const spent = Number((await c.query("SELECT coalesce(sum(cost_usd), 0) AS n FROM step_costs WHERE project_id = $1", [projectId])).rows[0].n);
      if (spent >= limit) {
        const brl = (n: number) => `US$ ${n.toFixed(2).replace(".", ",")}`;
        await c.query("UPDATE projects SET engine = 'blocked', engine_note = $2 WHERE id = $1", [
          projectId,
          `O orçamento de ${brl(limit)} foi atingido (gasto: ${brl(spent)}). Aumente o limite em Configurações e continue.`,
        ]);
        await audit(c, projectId, "budget.reached", { target: projectId, detail: { limit, spent } });
        return null;
      }
    }
    const assigned = (
      await c.query<{ id: string; path: string | null }>(
        `SELECT m.id, mp.path FROM machine_projects mp JOIN machines m ON m.id = mp.machine_id
          WHERE mp.project_id = $1 AND m.revoked_at IS NULL ORDER BY m.paired_at`,
        [p.id],
      )
    ).rows;
    const machines = assigned.map((r) => r.id);
    const machineId = machines.find((id) => this.deps.isOnline(id)) ?? machines[0];
    if (!machineId) {
      await c.query("UPDATE projects SET engine = 'blocked', engine_note = $2 WHERE id = $1", [
        p.id,
        "Nenhuma máquina atribuída ao projeto. Atribua uma e continue.",
      ]);
      return null;
    }
    // Never in the agent's whole shared folder: the project waits until it has a folder of its own.
    if (!assigned.find((r) => r.id === machineId)?.path) {
      await c.query("UPDATE projects SET engine = 'blocked', engine_note = $2 WHERE id = $1", [p.id, NO_FOLDER]);
      return null;
    }
    const id = (
      await c.query(
        // Its payer: the task's requester, else the person (or step) that caused it, else the project's latest payer.
        `INSERT INTO steps(project_id, machine_id, type, input, stage, stage_meta, created_by)
         VALUES ($1,$2,$3,$4,$5,$6, coalesce($7::uuid, project_payer($1))) RETURNING id`,
        [p.id, machineId, type, JSON.stringify(input), stage, JSON.stringify(meta), payer ?? currentPayer() ?? null],
      )
    ).rows[0].id as string;
    const label = STAGES.find((x) => x.key === stage)?.label;
    if (label) await c.query("UPDATE projects SET engine_note = $2 WHERE id = $1", [p.id, label]);
    await audit(c, projectId, "step.created", { target: id, detail: { type, stage, machineId, by: "engine" } });
    return id;
  }

  /** Stores what a successful step produced and moves its stage. */
  private async absorb(c: Client, projectId: string, stage: Stage, row: StageRow, s: { id: string; type: string; stage_meta: { revise?: DocKind; round?: number }; output: unknown }) {
    switch (s.type) {
      case "interview": {
        const o = parse(InterviewOutput, s.output);
        // Brownfield: the survey of the code travels with the brief, so every later document sees it.
        const existing = o.codebase_markdown.trim();
        const content = existing ? `${o.brief_markdown.trimEnd()}\n\n---\n\n# Código existente\n\n${existing}` : o.brief_markdown;
        await insertArtifact(c, projectId, "brief", { title: o.title, content, summary: "", data: { has_ui: o.has_ui, existing: Boolean(existing) } }, s.id);
        if (!o.has_ui || !o.mockup || existing) await skipStages(c, projectId, MOCKUP_STAGES);
        if (existing) await storeDiagrams(c, projectId, s.id, "built", o.diagrams);
        // The survey found how the app starts: Iniciar shows on the page, unless a person set a command already.
        const run = o.run_command.trim();
        if (existing && run && !run.includes("\n"))
          await c.query(
            `UPDATE projects SET settings = settings || jsonb_build_object('commands', COALESCE(settings->'commands', '{}'::jsonb) || jsonb_build_object('run', $2::text))
              WHERE id = $1 AND COALESCE(settings->'commands'->>'run', '') = ''`,
            [projectId, run],
          );
        await setStage(c, projectId, stage.key, { status: "done", data: {} });
        const mode = (await c.query("SELECT start_mode FROM projects WHERE id = $1", [projectId])).rows[0]?.start_mode;
        if (mode === "operate") {
          // Maintenance only: the rest of conception and planning does not apply; the project is ready for issues.
          await c.query("UPDATE project_stages SET status = 'skipped', updated_at = now() WHERE project_id = $1 AND stage <> $2 AND status = 'pending'", [projectId, stage.key]);
          await c.query("UPDATE projects SET phase = 'stable' WHERE id = $1", [projectId]);
        }
        return;
      }
      case "write_mockup": {
        const o = parse(WriteMockupOutput, s.output);
        await insertArtifact(c, projectId, "mockup", { title: o.title, content: o.content_markdown, summary: o.summary, data: { styles: o.styles, screens: o.screens, changes: o.changes, ...(row.data.changeRequest ? { request: row.data.changeRequest } : {}) } }, s.id);
        await setStage(c, projectId, stage.key, { status: "done", data: {} });
        return;
      }
      case "write_artifact":
      case "write_plan": {
        let kind: DocKind;
        if (s.type === "write_plan") {
          const o = parse(WritePlanOutput, s.output);
          kind = "plan";
          const version = await insertArtifact(c, projectId, "plan", { title: "Plano", content: o.plan_markdown, summary: o.summary, data: {} }, s.id);
          await writePlan(c, projectId, version, o);
        } else {
          const o = parse(WriteArtifactOutput, s.output);
          kind = (s.stage_meta.revise ?? (stage.kind === "produce" ? stage.doc : undefined)) as DocKind;
          await insertArtifact(c, projectId, kind, { title: o.title, content: o.content_markdown, summary: o.summary, data: { ...(o.has_ui === undefined ? {} : { has_ui: o.has_ui }), ...(o.assumptions ? { assumptions: o.assumptions } : {}) } }, s.id);
          if (kind === "prd" && o.has_ui !== undefined) await setUi(c, projectId, o.has_ui);
          const drawn = DIAGRAMS_OF[kind];
          if (drawn) await storeDiagrams(c, projectId, s.id, "planned", o.diagrams, drawn);
        }
        if (stage.kind === "review") {
          const rest = (row.data.revise ?? []).filter((k) => k !== kind);
          await setStage(c, projectId, stage.key, { status: "pending", data: { ...row.data, revise: rest } });
        } else {
          await setStage(c, projectId, stage.key, { status: "done", data: {} });
        }
        return;
      }
      case "review_artifact": {
        if (stage.kind !== "review") throw new OutputError("revisão fora de uma etapa de revisão");
        const o = parse(ReviewOutput, s.output);
        const p = await lockProject(c, projectId);
        const docs = await latestDocs(c, projectId, stage.docs);
        const present = await latestDocs(c, projectId, fixable(stage));
        const kinds = present.map((d) => d.kind);
        const findings = settleFindings(o.findings, {
          kinds,
          fallback: docs[0]!.kind,
          previous: row.data.findings ?? [],
          dismissed: row.data.dismissed ?? [],
          verifies: !!row.data.seen,
        });
        const round = s.stage_meta.round ?? row.round + 1;
        const result = scoreReview(stage.dimensions, counted(findings), strategyFrom(p.settings.strategy, p.quality_preset).cutoffs.review);
        await c.query(
          `INSERT INTO reviews(project_id, target, round, artifact_versions, findings, scores, overall, cutoff, passed, reasons, summary, step_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT (project_id, target, round) DO NOTHING`,
          [
            projectId, stage.target, round,
            JSON.stringify(Object.fromEntries(docs.map((d) => [d.kind, d.version]))),
            JSON.stringify(findings), JSON.stringify(result.scores), result.overall, result.cutoff, result.passed,
            JSON.stringify(result.reasons), o.summary, s.id,
          ],
        );
        await audit(c, projectId, result.passed ? "review.passed" : "review.failed", { target: projectId, detail: { target: stage.target, round, overall: result.overall } });
        await announceAdvice(c, projectId, (action, detail) => audit(c, projectId, action, { target: projectId, detail }));
        if (result.passed) {
          await setStage(c, projectId, stage.key, { round });
          await this.closeReview(c, p, stage, { ...row.data, findings }, false);
          return;
        }
        const data: StageData = { ...row.data, revise: toRevise(stage, findings, kinds), findings, seen: Object.fromEntries(present.map((d) => [d.kind, d.version])) };
        const { reviewRounds } = strategyFrom(p.settings.strategy, p.quality_preset).escalation;
        const unattended = autonomyPolicy(p.autonomy).documents;
        // A real choice goes to the person as soon as it appears. The rest is fixed without them, so it gets as many rounds again before it bothers them.
        const asks = unattended ? 0 : questions(findings).length;
        const limit = reviewRounds * (unattended ? 1 : 2) + (row.data.extraRounds ?? 0);
        if (!asks && round - (row.data.baseRound ?? 0) < limit) {
          await setStage(c, projectId, stage.key, { status: "pending", round, data });
          return;
        }
        await setStage(c, projectId, stage.key, { status: "waiting", round, data });
        const text = asks ? `${stage.label}: ${asks === 1 ? "1 decisão" : `${asks} decisões`} para você.\n\n${questions(findings).map((f) => `- ${f.question}`).join("\n")}` : `${stage.label}: não passou em ${round} ${round === 1 ? "tentativa" : "tentativas"}. Nota ${result.overall} de ${result.cutoff} necessários.\n\n${result.reasons.join("\n")}`;
        if (unattended) {
          const critical = counted(findings).some((f) => f.severity === "critical");
          const decision = critical ? "stop" : "accept";
          await openCheckpoint(c, projectId, stage.key, "rounds_exhausted", text, { decision, note: "decidido pela política (modo autônomo)" });
          await this.applyDecision(c, projectId, stage.key, "rounds_exhausted", decision);
          return;
        }
        await openCheckpoint(c, projectId, stage.key, "rounds_exhausted", text);
        await c.query("UPDATE projects SET engine = 'waiting', engine_note = $2 WHERE id = $1", [projectId, `Aguardando decisão: ${stage.label}`]);
        return;
      }
      default:
        throw new OutputError(`tipo de passo ${s.type} não pertence ao ciclo de vida`);
    }
  }

  /**
   * Ends a review that passed, or that the person accepted as it is (`forced`). What stays open goes on to the plan.
   * When the review changed requirements the person had confirmed, the person confirms them once more first.
   */
  private async closeReview(c: Client, p: ProjectRow, stage: Extract<Stage, { kind: "review" }>, data: StageData, forced: boolean) {
    const accepted = (data.findings ?? []).filter((f) => forced || f.advisory);
    const done: StageData = {
      ...(forced ? { forced } : {}),
      ...(accepted.length ? { accepted } : {}),
      ...(data.dismissed?.length ? { dismissed: data.dismissed } : {}),
    };
    const change = await confirmedChange(c, p.id, data.confirmed);
    if (!change) return setStage(c, p.id, stage.key, { status: "done", data: done });
    const text = `**Requisitos** · versão ${change.to}\n\nA ${stage.label.toLowerCase()} mudou os requisitos que você confirmou.`;
    if (autonomyPolicy(p.autonomy).documents) {
      await openCheckpoint(c, p.id, stage.key, "confirm", text, { decision: "approve", note: "aprovado pela política (modo autônomo)" });
      return setStage(c, p.id, stage.key, { status: "done", data: done });
    }
    await setStage(c, p.id, stage.key, { status: "waiting", data: { ...done, confirmed: change.from } });
    await openCheckpoint(c, p.id, stage.key, "confirm", text);
    await c.query("UPDATE projects SET engine = 'waiting', engine_note = $2 WHERE id = $1", [p.id, "Aguardando: Confirmar requisitos"]);
  }

  /** The person settled the findings: dismissed ones stop counting, the rest is fixed with their notes and reviewed once more. */
  private async fixFindings(c: Client, projectId: string, stage: Extract<Stage, { kind: "review" }>, row: StageRow, choices: readonly FindingChoice[]) {
    const p = await lockProject(c, projectId);
    const findings = row.data.findings ?? [];
    if (choices.some((x) => !findings.some((f) => f.id === x.id))) throw new EngineError("achado não encontrado", 400);
    const { open, dismissed, dismissedIds } = applyChoices(findings, row.data.dismissed ?? [], choices);
    const data: StageData = { ...row.data, findings: open, dismissed };
    if (dismissedIds.length) {
      const result = scoreReview(stage.dimensions, counted(open), strategyFrom(p.settings.strategy, p.quality_preset).cutoffs.review);
      const all = findings.map((f) => (dismissedIds.includes(f.id) ? { ...f, dismissed: true } : f));
      await c.query("UPDATE reviews SET findings = $4, scores = $5, overall = $6, passed = $7, reasons = $8 WHERE project_id = $1 AND target = $2 AND round = $3", [
        projectId, stage.target, row.round, JSON.stringify(all), JSON.stringify(result.scores), result.overall, result.passed, JSON.stringify(result.reasons),
      ]);
      await audit(c, projectId, "review.dismissed", { target: projectId, detail: { target: stage.target, round: row.round, findings: dismissedIds.length } });
      // Nothing left that fails it, and nothing the person asked to change.
      if (result.passed && !open.some((f) => f.note)) return this.closeReview(c, p, stage, data, false);
    }
    const extra = row.data.extraRounds ?? 0;
    // A round of an older version did not say which source document was wrong: it is reviewed again before anything is revised.
    if (!row.data.seen) return setStage(c, projectId, stage.key, { status: "pending", data: { ...data, revise: [], extraRounds: extra + 2 } });
    const present = (await latestDocs(c, projectId, fixable(stage))).map((d) => d.kind);
    return setStage(c, projectId, stage.key, { status: "pending", data: { ...data, revise: toRevise(stage, open, present), extraRounds: extra + 1 } });
  }

  private async applyDecision(c: Client, projectId: string, stageKey: string, kind: string, decision: string, note?: string, choices: readonly FindingChoice[] = []) {
    const stage = stageByKey(stageKey);
    const row = await stageRow(c, projectId, stageKey);
    if (!row) throw new EngineError("etapa não encontrada");
    if (stageKey === "mockup_checkpoint") {
      if (decision === "request_changes") {
        const mockup = await stageRow(c, projectId, "mockup");
        await setStage(c, projectId, "mockup", { status: "pending", round: (mockup?.round ?? 0) + 1, data: { changeRequest: note ?? "" } });
      }
      // What the person wrote while approving goes to the requirements.
      if (decision === "approve" && note?.trim()) await setStage(c, projectId, "prd", { data: { changeRequest: note } });
      await setStage(c, projectId, stageKey, { status: decision === "approve" ? "done" : "pending", data: {} });
      return;
    }
    if (kind === "confirm") {
      if (decision === "approve") {
        const { confirmed: _, ...data } = row.data;
        await setStage(c, projectId, stageKey, { status: "done", data });
        return;
      }
      if (stage.kind === "review") {
        // The requirements this review changed: they are revised as asked, and the review runs again on them.
        await setStage(c, projectId, "prd", { status: "pending", data: { changeRequest: note ?? "" } });
        const { confirmed, dismissed } = row.data;
        await setStage(c, projectId, stageKey, { status: "pending", data: { baseRound: row.round, ...(confirmed ? { confirmed } : {}), ...(dismissed ? { dismissed } : {}) } });
        return;
      }
      if (stage.kind !== "checkpoint") throw new Error("confirm outside checkpoint");
      const [producer, review] = stage.reopen;
      if (!review) throw new Error("checkpoint without a review");
      const reviewRow = await stageRow(c, projectId, review);
      await setStage(c, projectId, producer, { status: "pending", data: { changeRequest: note ?? "" } });
      await setStage(c, projectId, review, { status: "pending", data: { baseRound: reviewRow?.round ?? 0, ...(reviewRow?.data.dismissed ? { dismissed: reviewRow.data.dismissed } : {}) } });
      await setStage(c, projectId, stageKey, { status: "pending", data: {} });
      return;
    }
    // rounds_exhausted
    if (stage.kind !== "review") throw new Error("rounds outside a review");
    if (decision === "accept") await this.closeReview(c, await lockProject(c, projectId), stage, row.data, true);
    else if (decision === "fix") await this.fixFindings(c, projectId, stage, row, choices);
    else await this.fail(c, projectId, stageKey, "parado por decisão na revisão");
  }

  private async fail(c: Client, projectId: string, stageKey: string, error: string) {
    const row = await stageRow(c, projectId, stageKey);
    await setStage(c, projectId, stageKey, { status: "failed", data: { ...(row?.data ?? {}), error } });
    await c.query("UPDATE projects SET engine = 'blocked', engine_note = $2 WHERE id = $1", [projectId, `${stageByKey(stageKey).label}: ${error}`]);
    await audit(c, projectId, "lifecycle.blocked", { target: projectId, detail: { stage: stageKey, error } });
  }
}

class OutputError extends Error {}

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw new OutputError(`resultado fora do formato: ${r.error.issues[0]?.path.join(".") ?? ""} ${r.error.issues[0]?.message ?? ""}`.trim());
  return r.data;
}

async function lockProject(c: Client, projectId: string): Promise<ProjectRow> {
  const p = (
    await c.query(
      "SELECT id, key, phase, quality_preset, presence, autonomy, language, idea, start_mode, engine, engine_note, settings FROM projects WHERE id = $1 FOR UPDATE",
      [projectId],
    )
  ).rows[0];
  if (!p) throw new EngineError("projeto não encontrado", 404);
  return p as ProjectRow;
}

async function stageRows(c: Client, projectId: string): Promise<StageRow[]> {
  return (await c.query("SELECT stage, seq, status, round, data FROM project_stages WHERE project_id = $1 ORDER BY seq", [projectId])).rows;
}

async function stageRow(c: Client, projectId: string, stage: string): Promise<StageRow | undefined> {
  return (await c.query("SELECT stage, seq, status, round, data FROM project_stages WHERE project_id = $1 AND stage = $2", [projectId, stage])).rows[0];
}

async function currentStepOf(c: Client, projectId: string, stage: string) {
  return (
    await c.query("SELECT id FROM steps WHERE project_id = $1 AND stage = $2 ORDER BY created_at DESC LIMIT 1", [projectId, stage])
  ).rows[0]?.id as string | undefined;
}

async function setStage(c: Client, projectId: string, stage: string, v: { status?: string; round?: number; data?: StageData }) {
  await c.query(
    `UPDATE project_stages SET status = coalesce($3::stage_status, status), round = coalesce($4, round),
            data = coalesce($5::jsonb, data), updated_at = now()
      WHERE project_id = $1 AND stage = $2`,
    [projectId, stage, v.status ?? null, v.round ?? null, v.data === undefined ? null : JSON.stringify(v.data)],
  );
}

/** Stages that do not apply; one already done stays as it is. */
async function skipStages(c: Client, projectId: string, keys: readonly string[]) {
  await c.query("UPDATE project_stages SET status = 'skipped', data = '{}', updated_at = now() WHERE project_id = $1 AND stage = ANY($2) AND status <> 'done'", [projectId, keys]);
}

/** The conversation about the mockup: each version, what the person asked for it and what the author answered, oldest first. */
export async function mockupVersions(c: Client, projectId: string) {
  const rows = (
    await c.query("SELECT version, summary, data, created_at FROM artifacts WHERE project_id = $1 AND kind = 'mockup' ORDER BY version", [projectId])
  ).rows as { version: number; summary: string; data: MockupPages & { request?: string; changes?: string }; created_at: Date }[];
  const stage = await stageRow(c, projectId, "mockup");
  return {
    versions: rows.map((r) => ({
      version: r.version,
      request: r.data.request ?? null,
      answer: r.data.changes || r.summary,
      createdAt: r.created_at,
      screens: r.data.screens.map((s) => ({ id: s.id, title: s.title })),
    })),
    /** Being drawn now. */
    pending: stage && stage.status !== "done" && stage.status !== "skipped" ? (stage.data.changeRequest ?? null) : null,
  };
}

/** The screens of a version of the mockup, and the style sheet they share. */
export async function mockupPages(c: Client, projectId: string, version: number): Promise<MockupPages | null> {
  const data = (await c.query("SELECT data FROM artifacts WHERE project_id = $1 AND kind = 'mockup' AND version = $2", [projectId, version])).rows[0]?.data;
  return data ? MockupPages.parse(data) : null;
}

async function setUi(c: Client, projectId: string, hasUi: boolean) {
  const ui = STAGES.filter((s) => s.kind === "produce" && s.uiOnly).map((s) => s.key);
  if (hasUi) {
    await c.query("UPDATE project_stages SET status = 'pending' WHERE project_id = $1 AND stage = ANY($2) AND status = 'skipped'", [projectId, ui]);
  } else {
    await c.query("UPDATE project_stages SET status = 'skipped' WHERE project_id = $1 AND stage = ANY($2) AND status = 'pending'", [projectId, ui]);
  }
}

async function openCheckpoint(c: Client, projectId: string, stage: string, kind: CheckpointKind, summary: string, decided?: { decision: string; note: string }) {
  await c.query(
    `INSERT INTO checkpoints(project_id, stage, kind, summary, options, status, decision, note, decided_by_policy, decided_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $9 THEN now() END)`,
    [projectId, stage, kind, summary, JSON.stringify(checkpointOptions(kind, stage)), decided ? "decided" : "open", decided?.decision ?? null, decided?.note ?? null, !!decided],
  );
  if (decided) await audit(c, projectId, "checkpoint.decided_by_policy", { target: projectId, detail: { stage, decision: decided.decision } });
}

async function insertArtifact(c: Client, projectId: string, kind: DocKind, a: { title: string; content: string; summary: string; data: object }, stepId: string | null) {
  const v = (
    await c.query(
      `INSERT INTO artifacts(project_id, kind, version, title, content, summary, data, step_id)
       SELECT $1, $2, coalesce(max(version), 0) + 1, $3, $4, $5, $6, $7 FROM artifacts WHERE project_id = $1 AND kind = $2
       RETURNING version`,
      [projectId, kind, a.title, a.content, a.summary, JSON.stringify(a.data), stepId],
    )
  ).rows[0].version as number;
  await audit(c, projectId, "artifact.created", { target: projectId, detail: { kind, version: v } });
  return v;
}

export async function latestDoc(c: Client, projectId: string, kind: DocKind): Promise<SourceDoc | undefined> {
  const r = (
    await c.query("SELECT kind, version, content FROM artifacts WHERE project_id = $1 AND kind = $2 ORDER BY version DESC LIMIT 1", [projectId, kind])
  ).rows[0];
  return r ? { kind: r.kind, version: r.version, content: r.content } : undefined;
}

/** What builders and organizers read: the specs, or a prototype's brief and quick plan when it has none. */
async function buildSources(c: Client, projectId: string) {
  const specs = await latestDocs(c, projectId, ["prd", "architecture", "ux", "ui"]);
  return specs.length ? specs : latestDocs(c, projectId, ["brief", "plan"]);
}

async function docVersion(c: Client, projectId: string, kind: DocKind, version: number): Promise<string | undefined> {
  return (await c.query("SELECT content FROM artifacts WHERE project_id = $1 AND kind = $2 AND version = $3", [projectId, kind, version])).rows[0]?.content;
}

/** What changed in each document since the versions a round read. */
async function changesSince(c: Client, projectId: string, seen: NonNullable<StageData["seen"]>) {
  const out: string[] = [];
  for (const d of await latestDocs(c, projectId, Object.keys(seen) as DocKind[])) {
    const from = seen[d.kind]!;
    if (d.version === from) continue;
    const text = lineChanges((await docVersion(c, projectId, d.kind, from)) ?? "", d.content);
    if (text) out.push(`### ${d.kind} (version ${from} to ${d.version})\n${text}`);
  }
  return out.join("\n\n");
}

/** The versions between the requirements the person confirmed and the current ones, when they differ. */
export async function confirmedChange(c: Client, projectId: string, confirmed: number | undefined) {
  if (!confirmed) return null;
  const now = await latestDoc(c, projectId, "prd");
  if (!now || now.version === confirmed || now.content === (await docVersion(c, projectId, "prd", confirmed))) return null;
  return { kind: "prd" as const, from: confirmed, to: now.version };
}

/** Every scope change planned so far, the latest first; undefined when the brief still says it all. */
async function changesAsked(c: Client, projectId: string) {
  const rows = (
    await c.query("SELECT key, title, description FROM issues WHERE project_id = $1 AND class = 'change' AND status IN ('scheduled', 'done') ORDER BY seq DESC", [projectId])
  ).rows;
  return rows.map((r) => `### ${r.key}: ${r.title}\n${r.description}`);
}

/** What the person decided after the brief, which wins over it: the scope changes and their answers about the requirements. */
async function scopeChanges(c: Client, projectId: string) {
  const answers = (await assumptionsOf(c, projectId)).answers.map((a) => `- ${a.question.trim().split(/\n\s*\n/).pop()} **${a.answer}**`);
  return [...(await changesAsked(c, projectId)), ...(answers.length ? [`### Answers about the requirements\n${answers.join("\n")}`] : [])].join("\n\n").slice(0, 100_000) || undefined;
}

/** What the person answered about the requirements, and what the AI decided in them. */
async function assumptionsOf(c: Client, projectId: string): Promise<Assumptions> {
  const a = (await c.query("SELECT data->'assumptions' AS a FROM artifacts WHERE project_id = $1 AND kind = 'prd' ORDER BY version DESC LIMIT 1", [projectId])).rows[0]?.a;
  return Assumptions.parse(a ?? {});
}

/** Everything the person said about the product so far: to tell it from what the author of the requirements made up. */
async function whatWasSaid(c: Client, p: ProjectRow) {
  const answers = (
    await c.query(
      `SELECT x.key AS question, x.value AS answer FROM step_asks a JOIN steps s ON s.id = a.step_id, jsonb_each_text(${ANSWERS}) x
        WHERE a.project_id = $1 AND s.stage = 'interview' AND ${PRODUCT_ASK} AND a.answered_by IS NOT NULL ORDER BY a.answered_at`,
      [p.id],
    )
  ).rows as { question: string; answer: string }[];
  const notes = (await c.query("SELECT note FROM checkpoints WHERE project_id = $1 AND stage IN ('mockup_checkpoint', 'prd_checkpoint', 'design_review') AND decided_by IS NOT NULL AND coalesce(note, '') <> '' ORDER BY decided_at", [p.id])).rows;
  return {
    ...(await assumptionsOf(c, p.id)),
    said: [...(p.idea && p.idea !== TAKE_OVER ? [p.idea] : []), ...answers.map(asSaid), ...notes.map((n) => n.note as string), ...(await changesAsked(c, p.id))].slice(0, 300),
  };
}

/** What the reviews before the plan left open. */
async function acceptedFindings(c: Client, projectId: string): Promise<OpenFinding[]> {
  const rows = (await c.query("SELECT data->'accepted' AS a FROM project_stages WHERE project_id = $1 AND stage IN ('prd_review', 'design_review') ORDER BY seq", [projectId])).rows;
  return rows.flatMap((r) => (r.a ?? []) as OpenFinding[]).slice(0, 200);
}

async function latestDocs(c: Client, projectId: string, kinds: readonly DocKind[]) {
  const out: SourceDoc[] = [];
  for (const k of kinds) {
    // Only the mockup the person approved says anything about the product.
    if (k === "mockup" && (await stageRow(c, projectId, "mockup_checkpoint"))?.status !== "done") continue;
    // Skipped stages (no UI) have no document; they simply are not sources.
    const d = await latestDoc(c, projectId, k);
    if (d) out.push(d);
  }
  return out;
}

async function artifactSummary(c: Client, projectId: string, kind: DocKind) {
  return (
    await c.query("SELECT summary FROM artifacts WHERE project_id = $1 AND kind = $2 ORDER BY version DESC LIMIT 1", [projectId, kind])
  ).rows[0]?.summary as string | undefined;
}

async function planSummary(c: Client, projectId: string) {
  const rows = (
    await c.query(
      `SELECT r.seq AS rseq, r.title AS release, m.seq AS mseq, m.title AS milestone, m.exit_check, count(t.id)::int AS tasks
         FROM releases r JOIN milestones m ON m.release_id = r.id LEFT JOIN tasks t ON t.milestone_id = m.id
        WHERE r.project_id = $1 GROUP BY r.seq, r.title, m.seq, m.title, m.exit_check ORDER BY r.seq, m.seq`,
      [projectId],
    )
  ).rows;
  return planMarkdown(rows);
}

/** "Release 1 — Base" → "Base": the plan often repeats the number in the title, which the summary already shows. */
function bareTitle(title: string, word: string, num: string) {
  const re = new RegExp(`^\\s*${word}\\s+${num.replace(".", "\\.")}\\s*[—–:-]\\s*`, "i");
  return String(title ?? "").replace(re, "").trim();
}

/** The plan as Markdown for the confirmation card: a heading per release, a line per milestone, its exit check under it. */
export function planMarkdown(rows: { rseq: number; release: string; mseq: number; milestone: string; exit_check?: string | null; tasks: number }[]) {
  const lines: string[] = [];
  let last = -1;
  for (const r of rows) {
    if (r.rseq !== last) {
      if (lines.length) lines.push("");
      lines.push(`### Release ${r.rseq} — ${bareTitle(r.release, "Release", String(r.rseq)) || r.release}`, "");
    }
    last = r.rseq;
    const num = `${r.rseq}.${r.mseq}`;
    const tasks = `${r.tasks} ${r.tasks === 1 ? "tarefa" : "tarefas"}`;
    lines.push(`- **${num} ${bareTitle(r.milestone, "Marco", num) || r.milestone}** · ${tasks}`);
    const exit = String(r.exit_check ?? "").replace(/\s+/g, " ").trim();
    if (exit) lines.push(`  - Saída: ${exit}`);
  }
  return lines.join("\n");
}

/**
 * Writes a plan version. Releases already started (and hotfix or maintenance
 * releases) are kept; the planned ones are replaced by the new plan, numbered
 * after the kept ones. Scope changes that came in are attached to the first
 * new release, so they close when it ships.
 */
async function writePlan(c: Client, projectId: string, version: number, plan: z.infer<typeof WritePlanOutput>) {
  // What a person placed on the Backlog board stays (pinned releases, tasks in the pool).
  await c.query("DELETE FROM releases WHERE project_id = $1 AND status = 'planned' AND kind = 'normal' AND NOT pinned AND start_confirmed_at IS NULL", [projectId]);
  const offset = (await c.query("SELECT coalesce(max(seq), 0) AS n FROM releases WHERE project_id = $1", [projectId])).rows[0].n as number;
  let n = (await c.query("SELECT coalesce(max(seq), 0) AS n FROM tasks WHERE project_id = $1", [projectId])).rows[0].n as number;
  let firstNew: string | undefined;
  const keyOf = new Map<string, string>();
  const pending: { id: string; deps: string[] }[] = [];
  for (const [ri, r] of plan.releases.entries()) {
    const releaseId = (
      await c.query("INSERT INTO releases(project_id, seq, title, goal, plan_version) VALUES ($1,$2,$3,$4,$5) RETURNING id", [
        projectId, offset + ri + 1, r.title, r.goal, version,
      ])
    ).rows[0].id;
    firstNew ??= releaseId;
    for (const [mi, m] of r.milestones.entries()) {
      const milestoneId = (
        await c.query("INSERT INTO milestones(project_id, release_id, seq, title, goal, exit_check) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [
          projectId, releaseId, mi + 1, m.title, m.goal, m.exit_check,
        ])
      ).rows[0].id;
      for (const t of m.tasks) {
        n++;
        const key = `T-${String(n).padStart(3, "0")}`;
        keyOf.set(t.title, key);
        const id = (
          await c.query(
            `INSERT INTO tasks(project_id, milestone_id, key, seq, title, description, acceptance, class, estimate)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
            [projectId, milestoneId, key, n, t.title, t.description, JSON.stringify(t.acceptance), t.class, t.estimate],
          )
        ).rows[0].id;
        pending.push({ id, deps: t.depends_on });
      }
    }
  }
  for (const p of pending) {
    const keys = p.deps.map((d) => keyOf.get(d)).filter((k): k is string => !!k);
    if (keys.length) await c.query("UPDATE tasks SET depends_on = $2 WHERE id = $1", [p.id, JSON.stringify(keys)]);
  }
  if (firstNew) {
    await c.query("UPDATE issues SET release_id = $2 WHERE project_id = $1 AND class = 'change' AND status = 'scheduled'", [projectId, firstNew]);
  }
}

/** What a replan must keep: releases already started or delivered, with their milestones and tasks. */
async function deliveredSummary(c: Client, projectId: string) {
  const rows = (
    await c.query(
      `SELECT r.seq, r.title, r.status, r.version, m.title AS milestone, string_agg(t.key || ' ' || t.title, '; ' ORDER BY t.seq) AS tasks
         FROM releases r JOIN milestones m ON m.release_id = r.id LEFT JOIN tasks t ON t.milestone_id = m.id
        WHERE r.project_id = $1 AND (r.status <> 'planned' OR r.kind <> 'normal' OR r.pinned OR r.start_confirmed_at IS NOT NULL)
        GROUP BY r.seq, r.title, r.status, r.version, m.seq, m.title ORDER BY r.seq, m.seq`,
      [projectId],
    )
  ).rows;
  const pool = (
    await c.query("SELECT key, title FROM tasks WHERE project_id = $1 AND milestone_id IS NULL ORDER BY seq LIMIT 500", [projectId])
  ).rows;
  const queued = (
    await c.query("SELECT key, title FROM issues WHERE project_id = $1 AND status = 'open' AND class IN ('standard','intangible','current') ORDER BY seq LIMIT 500", [projectId])
  ).rows;
  if (!rows.length && !pool.length && !queued.length) return undefined;
  const lines = rows.map((r) => `R${r.seq} ${r.title} (${r.status}${r.version ? ` ${r.version}` : ""}) — ${r.milestone}: ${r.tasks ?? ""}`);
  const waiting = [...pool, ...queued].map((t) => `${t.key} ${t.title}`);
  if (waiting.length) lines.push(`Backlog sem release (o Product Owner decide quando entram): ${waiting.join("; ")}`);
  return lines.join("\n");
}
