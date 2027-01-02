/**
 * Construction and releases (phase 3), as in dev-kit 3.x: the milestones of a
 * release are built one after the other; inside a milestone, tasks run in
 * dependency order, a few at once; a QA gate closes the milestone (hard floor,
 * exit check, scored review) or creates fix tasks; when every milestone of a
 * release is closed, the release enters the Quality phase: a release gate checks
 * it as a whole (fix tasks and another round when it fails), then a release
 * review waits for an approver, and approval merges it into main and tags it.
 *
 * Everything here runs inside the engine's transaction, with the project row
 * locked; nothing is kept in memory.
 */
import { withFiles } from "../runner/asking.js";
import { shownWith } from "../ideas.js";
import { DeployOutput, FinalizeOutput, GateOutput, ImplementOutput, OrganizeOutput, ReleaseReviewOutput, type Decision, type Finding } from "@auto-pilot/protocol";
import type { z } from "zod";
import type { Client } from "../db/db.js";
import { audit } from "../steps-repo.js";
import { currentPayer } from "../payer.js";
import { autonomyPolicy } from "./autonomy.js";
import { applyOrganize, nextPlanned, organizeInput, releaseUnderWay } from "./planning.js";
import { dimensionMin, GATE_DIMENSIONS, RELEASE_GATE_DIMENSIONS, scoreReview, UI_DIMENSIONS, type Preset } from "./scoring.js";
import { fixGroups } from "./fix-groups.js";
import { strategyFrom } from "../tuning.js";
import { announceAdvice } from "../strategy-advice.js";
import { raiseOffer } from "./raise.js";
import { LAST_RELEASED } from "../issue-origin.js";
import type { Requirement } from "../requirements.js";
import { afterFailedGate, afterMilestone, milestoneLevel } from "../course.js";

/** Keeps the command that makes a fresh copy ready, the first time one is found; never over one that is set. */
async function learnSetup(c: Client, projectId: string, command: string | undefined) {
  if (!command?.trim()) return;
  await c.query(
    `UPDATE projects SET settings = settings || jsonb_build_object('commands', COALESCE(settings->'commands', '{}'::jsonb) || jsonb_build_object('setup', $2::text))
      WHERE id = $1 AND COALESCE(settings->'commands'->>'setup', '') = '' AND COALESCE(project_map->'map'->>'install', '') <> $2::text`,
    [projectId, command.trim()],
  );
}

export const CONSTRUCTION_STAGES = ["organize_release", "implement", "qa_gate", "release_review", "finalize_release", "deploy_release"] as const;

export interface ConstructionProject {
  id: string;
  autonomy: number;
  quality_preset: Preset;
  language: string;
  settings: ProjectSettings;
}

export interface ProjectSettings {
  /** The project\'s conventions (conventions.ts): on unless turned off. */
  conventions?: { enabled?: boolean };
  parallel?: number;
  commands?: { setup?: string; build?: string; test?: string; run?: string };
  deploy?: { enabled?: boolean };
  /** The branch releases come from and merge into; learned from the repository on the first task. */
  baseBranch?: string;
  /** Releases go to GitHub as pull requests and are published by merging them (gh on the machine). */
  github?: { enabled?: boolean };
  /** Paused by a person: no new step starts until someone resumes it. */
  paused?: { by: string; at: string; now: boolean };
  /** Models per kind of work and escalation (tuning.ts strategyFrom); absent: balanced. */
  strategy?: unknown;
}

/** The base branch for step inputs, when the project knows it (the agent detects it otherwise). */
const baseOf = (p: ConstructionProject) => (p.settings.baseBranch ? { baseBranch: p.settings.baseBranch } : {});

/** What the engine gives this module. */
export interface Host {
  /** `payer`: who pays for the step (default: the person or step that caused it). */
  createStep(c: Client, projectId: string, stage: string, type: string, input: object, meta: object, payer?: string): Promise<string | null>;
  sources(c: Client, projectId: string): Promise<{ kind: string; version: number; content: string }[]>;
  openCheckpoint(c: Client, projectId: string, stage: string, kind: "rounds_exhausted" | "release", summary: string, decided?: { decision: string; note: string }): Promise<void>;
  setEngine(c: Client, projectId: string, engine: "running" | "waiting" | "blocked" | "done", note: string | null): Promise<void>;
  /** Most tasks a project may run together: the server's limit caps the project's own choice. */
  maxParallel(): number;
  /** A requirements analyst looks at each request before it is built. */
  asksRequirements(): boolean;
}

export type ActResult = { dispatch: string[]; stop: boolean };

const releaseBranch = (seq: number) => `release/R${seq}`;

/** Release statuses that belong to the Quality phase (after the release gate passed). */
const QUALITY_STATUSES = ["reviewing", "awaiting_approval", "finalizing", "deploying"];

/** The milestone that holds the release gate: its goal and exit check say what "the whole release" means. */
const QUALITY_MILESTONE = {
  title: (seq: number) => `Qualidade da release R${seq}`,
  goal: "A release inteira funciona junta: os marcos não quebraram uns aos outros e as histórias dos requisitos fecham de ponta a ponta.",
  exitCheck: "O build e a suíte inteira passam na branch da release, e cada história dos requisitos entregue nesta release funciona de ponta a ponta.",
};

/** A gate that runs only its floor: every gate of a prototype, and the release gate of a hotfix (one fix, already gated). */
const floorOnly = (p: { quality_preset: Preset }, release: { kind: string }, ms: { kind: string }) =>
  p.quality_preset === "prototype" || (ms.kind === "quality" && release.kind === "hotfix");

/** The task that has to make the build and the suite pass. */
export const SUITE_FIX_TITLE = "Fazer o build e os testes passarem";
/** What a fix task is told when a person said how to go on: their words first, whole. */
export const guidedFix = (guidance: string, evidence: string) => `Decisão de quem cuida do projeto, que vale mais que o resto:\n${guidance}\n\n${evidence}`.slice(0, 8000);

export class Construction {
  constructor(private readonly host: Host) {}

  /** One move of construction. `stop` ends the engine loop. */
  async act(c: Client, p: ConstructionProject): Promise<ActResult> {
    const release = (
      await c.query(
        `SELECT * FROM releases WHERE project_id = $1 AND status <> 'released' AND (kind = 'hotfix' OR status <> 'planned' OR start_confirmed_at IS NOT NULL)
          ORDER BY (kind = 'hotfix') DESC, seq LIMIT 1`,
        [p.id],
      )
    ).rows[0];
    if (!release) {
      // The next release is being planned: it takes new items until a person starts it.
      const next = await nextPlanned(c, p.id);
      if (next) {
        const moved = await c.query("UPDATE projects SET phase = 'planning' WHERE id = $1 AND phase <> 'planning'", [p.id]);
        if (moved.rowCount) await audit(c, p.id, "lifecycle.phase", { target: p.id, detail: { phase: "planning" } });
        await c.query("UPDATE releases SET awaiting_since = coalesce(awaiting_since, now()) WHERE id = $1", [next.id]);
        await this.host.setEngine(c, p.id, "waiting", `Aguardando: começar a release R${next.seq}`);
        return { dispatch: [], stop: true };
      }
      const queued = await queuedIssues(c, p.id);
      await c.query("UPDATE projects SET phase = 'stable' WHERE id = $1", [p.id]);
      const any = (await c.query("SELECT 1 FROM releases WHERE project_id = $1 LIMIT 1", [p.id])).rowCount;
      const head = any ? "Todas as releases foram entregues." : "Pronto para issues e hotfixes.";
      await this.host.setEngine(c, p.id, "done", queued.length ? `${head} ${queued.length} item(ns) sem release: arraste para uma release no Backlog.` : head);
      await audit(c, p.id, "lifecycle.construction_done", { target: p.id });
      return { dispatch: [], stop: true };
    }
    const branch = releaseBranch(release.seq);
    // A release being built means the project is building, not "stable"; once its milestones are done it is in Quality.
    if (QUALITY_STATUSES.includes(release.status)) await this.setPhase(c, p.id, "quality");

    switch (release.status) {
      case "planned": {
        // Items a person dropped in the release: Claude groups them into milestones first.
        const loose = (await c.query("SELECT 1 FROM milestones WHERE release_id = $1 AND kind = 'loose' LIMIT 1", [release.id])).rowCount;
        if (loose) {
          if (await this.hasRunning(c, p.id, "organize_release", "releaseId", release.id)) return { dispatch: [], stop: true };
          const input = await organizeInput(c, p.id, release.id, p.language, await this.host.sources(c, p.id), p.quality_preset);
          if (input) {
            const id = await this.host.createStep(c, p.id, "organize_release", "organize_release", input, { releaseId: release.id });
            if (id) await this.host.setEngine(c, p.id, "running", `R${release.seq}: organizando os itens em marcos`);
            return this.started(id);
          }
        }
        // A release left without items is not built.
        await c.query("DELETE FROM milestones m WHERE m.release_id = $1 AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.milestone_id = m.id)", [release.id]);
        if (!(await c.query("SELECT 1 FROM milestones WHERE release_id = $1 LIMIT 1", [release.id])).rowCount) {
          await c.query("UPDATE issues SET release_id = NULL WHERE release_id = $1", [release.id]);
          await c.query("DELETE FROM releases WHERE id = $1", [release.id]);
          await audit(c, p.id, "release.dropped_empty", { target: release.id, detail: { seq: release.seq } });
          return { dispatch: [], stop: false };
        }
        await c.query("UPDATE releases SET status = 'building', started_at = now() WHERE id = $1", [release.id]);
        await audit(c, p.id, "release.started", { target: release.id, detail: { seq: release.seq } });
        return { dispatch: [], stop: false };
      }
      case "awaiting_approval":
        await this.host.setEngine(c, p.id, "waiting", `Aguardando aprovação da release R${release.seq}`);
        return { dispatch: [], stop: true };
      case "reviewing":
      case "finalizing":
      case "deploying": {
        const stage = ({ reviewing: "release_review", finalizing: "finalize_release", deploying: "deploy_release" } as const)[release.status as "reviewing"];
        if (await this.hasRunning(c, p.id, stage, "releaseId", release.id)) return { dispatch: [], stop: true };
        const previousTag = (
          await c.query("SELECT tag FROM releases WHERE project_id = $1 AND status = 'released' AND tag IS NOT NULL ORDER BY released_at DESC LIMIT 1", [p.id])
        ).rows[0]?.tag as string | undefined;
        const input =
          stage === "release_review"
            ? await this.releaseReviewInput(c, p, release, branch)
            : stage === "finalize_release"
              ? await this.finalizeInput(c, p, release, branch)
              : { version: release.version, tag: release.tag, ...(previousTag ? { previousTag } : {}) };
        return this.started(await this.host.createStep(c, p.id, stage, stage, input, { releaseId: release.id }));
      }
    }

    // building
    const ms = (
      await c.query("SELECT * FROM milestones WHERE release_id = $1 AND status <> 'closed' ORDER BY seq LIMIT 1", [release.id])
    ).rows[0];
    if (!ms) {
      // Every milestone passed its gate: the release gate checks them together, again after any later milestone (fixes, requests).
      // A release of one milestone that passed its gate needs no second look: that gate already judged the whole release branch.
      const last = (await c.query("SELECT kind FROM milestones WHERE release_id = $1 ORDER BY seq DESC LIMIT 1", [release.id])).rows[0];
      const built = (
        await c.query(
          "SELECT count(*) FILTER (WHERE kind <> 'quality')::int AS n FROM milestones WHERE release_id = $1",
          [release.id],
        )
      ).rows[0] as { n: number };
      if (last && last.kind !== "quality" && built.n > 1) {
        await this.openQuality(c, p.id, release);
        return { dispatch: [], stop: false };
      }
      await this.setPhase(c, p.id, "quality");
      await c.query("UPDATE releases SET status = 'reviewing' WHERE id = $1", [release.id]);
      return { dispatch: [], stop: false };
    }
    const quality = ms.kind === "quality";
    await this.setPhase(c, p.id, quality ? "quality" : "construction");
    // Milestones count without the release gates: M1.1, M1.2, Q1, M1.3.
    const label =
      ms.label ??
      (quality
        ? `Q${release.seq}`
        : `M${release.seq}.${(await c.query("SELECT count(*)::int AS n FROM milestones WHERE release_id = $1 AND kind <> 'quality' AND seq <= $2", [release.id, ms.seq])).rows[0].n}`);
    if (ms.status === "planned") {
      await c.query("UPDATE milestones SET status = 'active', label = $2, started_at = now() WHERE id = $1", [ms.id, label]);
      await audit(c, p.id, "milestone.started", { target: ms.id, detail: { label } });
      return { dispatch: [], stop: false };
    }
    const milestone = { label, title: ms.title, goal: ms.goal };

    if (ms.status === "qa") {
      if (await this.hasRunning(c, p.id, "qa_gate", "milestoneId", ms.id)) return { dispatch: [], stop: true };
      const round = ms.fix_round + 1;
      // The release gate looks at every task of the release; a milestone gate at its own.
      const tasks = (
        quality
          ? await c.query(
              `SELECT t.key, t.title, t.description, t.acceptance, t.kind FROM tasks t JOIN milestones m ON m.id = t.milestone_id
                WHERE m.release_id = $1 AND t.status <> 'skipped' ORDER BY m.seq, t.seq LIMIT 500`,
              [release.id],
            )
          : await c.query("SELECT key, title, description, acceptance, kind FROM tasks WHERE milestone_id = $1 ORDER BY seq", [ms.id])
      ).rows;
      const previous = (
        await c.query("SELECT g.findings, s.output->'skipped' AS skipped, s.output->'deferred' AS deferred, s.output->'carried' AS carried FROM gates g LEFT JOIN steps s ON s.id = g.step_id WHERE g.milestone_id = $1 ORDER BY g.round DESC LIMIT 1", [ms.id])
      ).rows[0];
      const input = {
        language: p.language,
        autoAnswer: true,
        preset: p.quality_preset,
        ...baseOf(p),
        releaseBranch: branch,
        ...(ms.base_commit ? { baseCommit: ms.base_commit } : {}),
        milestone: { ...milestone, exit_check: ms.exit_check },
        scope: quality ? "release" : "milestone",
        round,
        dimensions: await this.gateDimensions(c, p, floorOnly(p, release, ms), release, ms),
        tasks: tasks.map((t) => ({ key: t.key, title: t.title, description: t.description, acceptance: t.acceptance, kind: t.kind })),
        sources: await this.host.sources(c, p.id),
        previousFindings: [...(previous?.findings ?? []), ...(previous?.carried ?? [])].slice(0, 200),
        previousSkipped: previous?.skipped ?? [],
        previousDeferred: previous?.deferred ?? [],
        decisions: await decisionsOf(c, p.id),
        askDecisions: !autonomyPolicy(p.autonomy).interview,
        commands: p.settings.commands ?? {},
        // The correction of the suite ends by running it: when that run failed on this same code, it is the answer.
        afterSuiteFix: !!(
          await c.query("SELECT 1 FROM tasks WHERE milestone_id = $1 AND kind = 'fix' AND status = 'done' AND origin->>'suite' = 'true' AND (origin->>'gateRound')::int = $2 LIMIT 1", [ms.id, ms.fix_round])
        ).rowCount,
      };
      const gateId = await this.host.createStep(c, p.id, "qa_gate", "qa_gate", input, { milestoneId: ms.id, round });
      if (gateId && quality) await this.host.setEngine(c, p.id, "running", `${label}: testando a release inteira`);
      return this.started(gateId);
    }

    // active: start the tasks whose dependencies are done, up to the parallel limit.
    const tasks = (await c.query("SELECT * FROM tasks WHERE milestone_id = $1 ORDER BY priority DESC, seq", [ms.id])).rows;
    // A skipped task counts as settled for the tasks that depend on it.
    const doneKeys = new Set(
      (await c.query("SELECT key FROM tasks WHERE project_id = $1 AND status IN ('done', 'skipped')", [p.id])).rows.map((r) => r.key as string),
    );
    const running = tasks.filter((t) => t.status === "doing").length;
    // A task waiting for a person (a risky command to authorize, a question) holds no place:
    // the tasks that do not depend on it go on meanwhile.
    const paused = (
      await c.query(
        `SELECT count(DISTINCT stage_meta->>'taskId')::int AS n FROM steps
          WHERE project_id = $1 AND stage = 'implement' AND state = 'waiting' AND stage_meta->>'taskId' = ANY($2)`,
        [p.id, tasks.filter((t) => t.status === "doing").map((t) => String(t.id))],
      )
    ).rows[0].n as number;
    const slots = Math.max(0, Math.min(this.host.maxParallel(), p.settings.parallel ?? 2) - (running - paused));
    const runnable = tasks.filter((t) => t.status === "todo" && (t.depends_on as string[]).every((k) => doneKeys.has(k))).slice(0, slots);
    const dispatch: string[] = [];
    const sources = runnable.length ? await this.host.sources(c, p.id) : [];
    const decisions = runnable.length ? await decisionsOf(c, p.id) : [];
    const recurring = runnable.length ? await recurringFindings(c, p.id) : [];
    // The milestone's step on the ladder of model and effort (course.ts).
    const course = runnable.length ? await milestoneLevel(c, p.id, ms.id) : null;
    for (const t of runnable) {
      const input = {
        language: p.language,
        // A prototype is about speed: it takes the recommended answers too.
        autoAnswer: autonomyPolicy(p.autonomy).taskQuestions || p.quality_preset === "prototype",
        preset: p.quality_preset,
        ...baseOf(p),
        releaseBranch: branch,
        milestone,
        task: { key: t.key, title: t.title, description: t.description, acceptance: t.acceptance, kind: t.kind, findings: t.origin?.findings ?? [], ...(t.origin?.suite ? { suite: true } : {}) },
        sources,
        decisions,
        recurring,
        commands: p.settings.commands ?? {},
        // What the person showed when they asked: pictures and the prototype they tried.
        ...(await askedWith(c, t.issue_id)),
        // A stronger model or more effort a person chose for this milestone's corrections.
        ...(t.kind === "fix" && (ms.raised_model || ms.raised_effort) ? { raised: { model: ms.raised_model, effort: ms.raised_effort } } : {}),
        ...(course ? { course } : {}),
      };
      const id = await this.host.createStep(c, p.id, "implement", "implement_task", input, { taskId: t.id, key: t.key }, t.requested_by ?? undefined);
      if (!id) return { dispatch, stop: true };
      await c.query("UPDATE tasks SET status = 'doing', blocked_reason = NULL, started_at = coalesce(started_at, now()) WHERE id = $1", [t.id]);
      dispatch.push(id);
    }
    if (dispatch.length) {
      await this.host.setEngine(c, p.id, "running", `${label}: construindo ${runnable.map((t) => t.key).join(", ")}`);
      return { dispatch, stop: true };
    }
    if (running) return { dispatch: [], stop: true };
    if (tasks.every((t) => t.status === "done" || t.status === "skipped")) {
      await c.query("UPDATE milestones SET status = 'qa' WHERE id = $1", [ms.id]);
      return { dispatch: [], stop: false };
    }
    const blocked = tasks.filter((t) => t.status === "blocked");
    const waiting = tasks.filter((t) => t.status === "todo");
    const note = blocked.length
      ? `${label}: tarefas bloqueadas: ${blocked.map((t) => `${t.key} (${t.blocked_reason ?? "?"})`).join("; ")}`
      : `${label}: ${waiting.map((t) => t.key).join(", ")} dependem de tarefas que não estão prontas`;
    await this.host.setEngine(c, p.id, "blocked", note);
    return { dispatch: [], stop: true };
  }

  /** Stores the result of a construction step. Returns false when the step is stale (nothing changed). */
  async absorb(c: Client, p: ConstructionProject, s: StepRow): Promise<boolean> {
    if (!(await this.isCurrent(c, p.id, s))) return false;
    const ok = s.state === "succeeded";
    const err = s.error ?? (s.state === "cancelled" ? "passo cancelado" : "passo falhou");
    switch (s.stage) {
      case "organize_release": {
        // Without Claude's grouping the loose items become one milestone: the release is never held up.
        const o = ok ? OrganizeOutput.safeParse(s.output) : null;
        await applyOrganize(c, p.id, s.stage_meta.releaseId!, o?.success ? o.data : null);
        return true;
      }
      case "implement": {
        if (!ok) {
          await c.query("UPDATE tasks SET status = 'blocked', blocked_reason = $2 WHERE id = $1", [s.stage_meta.taskId, err.slice(0, 500)]);
          await audit(c, p.id, "task.blocked", { target: s.stage_meta.taskId, detail: { key: s.stage_meta.key, error: err } });
          return true;
        }
        const o = parse(ImplementOutput, s.output);
        await learnSetup(c, p.id, o.setup_command);
        await c.query("UPDATE tasks SET status = 'done', commit = $2, summary = $3, files = $4, diff = $5, done_at = now() WHERE id = $1", [
          s.stage_meta.taskId, o.commit ?? null, o.summary, JSON.stringify(o.files ?? []), o.diff ?? null,
        ]);
        if (o.baseBranch && !p.settings.baseBranch) {
          await c.query("UPDATE projects SET settings = settings || jsonb_build_object('baseBranch', $2::text) WHERE id = $1", [p.id, o.baseBranch]);
          p.settings.baseBranch = o.baseBranch;
        }
        await audit(c, p.id, "task.done", { target: s.stage_meta.taskId, detail: { key: s.stage_meta.key, commit: o.commit } });
        return true;
      }
      case "qa_gate":
        if (!ok) return this.blockOn(c, p.id, `Gate: ${err}`);
        return this.absorbGate(c, p, s, parse(GateOutput, s.output));
      case "release_review": {
        if (!ok) return this.blockOn(c, p.id, `Revisão da release: ${err}`);
        const o = parse(ReleaseReviewOutput, s.output);
        const r = (await c.query("SELECT seq FROM releases WHERE id = $1", [s.stage_meta.releaseId])).rows[0];
        await c.query("UPDATE releases SET status = 'awaiting_approval', version = $2, review_markdown = $3, pr = coalesce($4::jsonb, pr), delivery = $5 WHERE id = $1", [
          s.stage_meta.releaseId, o.version, o.review_markdown, o.pr ? JSON.stringify(o.pr) : null, o.delivery ? JSON.stringify(o.delivery) : null,
        ]);
        const summary = `**Release R${r.seq}** · versão ${o.version}\n\n${o.summary}`;
        // Highest autonomy: a release whose milestones all passed their gates (none accepted with findings) is approved by the policy.
        const forced = (await c.query("SELECT 1 FROM milestones WHERE release_id = $1 AND forced LIMIT 1", [s.stage_meta.releaseId])).rowCount;
        // A prototype's release goes out by itself: what it delivers is tried, not approved.
        const prototype = p.quality_preset === "prototype";
        if ((autonomyPolicy(p.autonomy).releases || prototype) && !forced) {
          const note = prototype ? "aprovada sozinha (protótipo)" : "aprovada pela política (autonomia máxima)";
          await this.host.openCheckpoint(c, p.id, `release:${s.stage_meta.releaseId}`, "release", summary, { decision: "approve", note });
          await this.decide(c, p, `release:${s.stage_meta.releaseId}`, "approve");
          return true;
        }
        await this.host.openCheckpoint(c, p.id, `release:${s.stage_meta.releaseId}`, "release", summary);
        await this.host.setEngine(c, p.id, "waiting", `Aguardando aprovação da release R${r.seq}`);
        return true;
      }
      case "finalize_release": {
        if (!ok) return this.blockOn(c, p.id, `Publicação da release: ${err}`);
        const o = parse(FinalizeOutput, s.output);
        await c.query("UPDATE releases SET tag = $2, main_commit = $3 WHERE id = $1", [s.stage_meta.releaseId, o.tag, o.mainCommit]);
        if (p.settings.deploy?.enabled) {
          await c.query("UPDATE releases SET status = 'deploying' WHERE id = $1", [s.stage_meta.releaseId]);
          return true;
        }
        await this.markReleased(c, p.id, s.stage_meta.releaseId!, o.tag);
        return true;
      }
      case "deploy_release": {
        if (!ok) return this.blockOn(c, p.id, `Deploy: ${err}`);
        const o = parse(DeployOutput, s.output);
        const r = (await c.query("UPDATE releases SET deploy = $2 WHERE id = $1 RETURNING seq, tag", [s.stage_meta.releaseId, JSON.stringify(o)])).rows[0];
        await audit(c, p.id, o.skipped ? "deploy.skipped" : o.deployed ? "deploy.succeeded" : "deploy.failed", {
          target: s.stage_meta.releaseId,
          detail: { tag: r.tag, healthy: o.healthy, rolledBack: o.rolledBack },
        });
        await this.markReleased(c, p.id, s.stage_meta.releaseId!, r.tag);
        if (!o.deployed && !o.skipped) {
          // A failed deploy is a critical bug in delivered work: it becomes an expedite issue (a hotfix).
          await this.reportIssue(c, p.id, null, {
            title: `Deploy de ${r.tag} falhou${o.rolledBack ? " (revertido)" : ""}`,
            description: o.log.slice(-4000),
            kind: "bug",
            severity: "critical",
          });
        }
        return true;
      }
    }
    return false;
  }

  /** A person (or the policy) settles a gate or release checkpoint. */
  async decide(c: Client, p: ConstructionProject, stage: string, decision: string, note?: string, files: { name: string; path: string }[] = []) {
    const [kind, id] = stage.split(":") as [string, string];
    if (kind === "gate") {
      if (decision === "accept") {
        await c.query("UPDATE milestones SET status = 'closed', forced = true, closed_at = now() WHERE id = $1", [id]);
        await audit(c, p.id, "milestone.closed", { target: id, detail: { forced: true } });
        await afterMilestone(c, p.id, id);
      } else if (decision === "another_round" || decision === "guide" || decision === "raise_model" || decision === "raise_effort") {
        if (decision === "raise_model" || decision === "raise_effort") {
          const offer = (await raiseOffer(c, p.id, stage))!;
          const what = decision === "raise_model" ? "model" : "effort";
          await c.query(`UPDATE milestones SET raised_${what} = $2 WHERE id = $1`, [id, offer[what]]);
          await audit(c, p.id, "milestone.raised", { target: id, detail: { what, from: offer.now[what], to: offer[what] } });
        }
        const gate = (
          await c.query(
            `SELECT g.*, coalesce((s.output->>'suite_failed')::boolean, false) AS "exitUnchecked" FROM gates g LEFT JOIN steps s ON s.id = g.step_id
              WHERE g.milestone_id = $1 ORDER BY g.round DESC LIMIT 1`,
            [id],
          )
        ).rows[0];
        await c.query("UPDATE milestones SET extra_rounds = extra_rounds + 1 WHERE id = $1", [id]);
        await this.createFixTasks(c, p.id, id, gate, decision === "guide" ? note?.trim() : undefined);
      } else if (decision === "rerun") {
        // Something was put right by hand: the next round tests it, with no correction before.
        await this.nextRound(c, id);
        await c.query("UPDATE milestones SET extra_rounds = extra_rounds + 1 WHERE id = $1", [id]);
      } else {
        // Going on after the stop tests again, as a round of its own.
        await this.nextRound(c, id);
        await this.blockOn(c, p.id, STOPPED_AT_GATE);
      }
      return;
    }
    if (kind === "release") {
      if (decision === "approve") {
        await c.query("UPDATE releases SET status = 'finalizing' WHERE id = $1", [id]);
        await audit(c, p.id, "release.approved", { target: id });
        return;
      }
      // Rejected: a fixes milestone in the same release, then the release comes back for approval.
      const r = (await c.query("SELECT seq FROM releases WHERE id = $1", [id])).rows[0];
      const seq = (await c.query("SELECT coalesce(max(seq), 0) + 1 AS n FROM milestones WHERE release_id = $1", [id])).rows[0].n as number;
      const ms = (
        await c.query(
          `INSERT INTO milestones(project_id, release_id, seq, title, goal, exit_check, kind)
           VALUES ($1,$2,$3,$4,$5,$6,'fixes') RETURNING id`,
          [p.id, id, seq, `Correções da release R${r.seq}`, "Atender ao que foi pedido na rejeição da release", "As mudanças pedidas estão feitas e testadas"],
        )
      ).rows[0].id as string;
      await insertTask(c, p.id, ms, { title: `Mudanças pedidas na release R${r.seq}`, description: withFiles(note ?? "", files), kind: "fix", origin: { rejection: true } });
      await c.query("UPDATE releases SET status = 'building', version = NULL, review_markdown = NULL, delivery = NULL WHERE id = $1", [id]);
      await audit(c, p.id, "release.rejected", { target: id, detail: { note } });
    }
  }

  // ---- operation (phase 4): issues -------------------------------------------------

  /**
   * Records an issue and routes it by class of service: expedite opens a hotfix
   * release; current joins the milestone being built; standard and intangible
   * wait for the next maintenance release; change is handled by the engine
   * (it reopens conception). Returns the issue.
   */
  async reportIssue(
    c: Client,
    projectId: string,
    userId: string | null,
    i: NewIssue,
  ) {
    const cls: IssueClass = i.class ?? proposeClass(i.kind, i.severity);
    const n = (await c.query("SELECT coalesce(max(seq), 0) + 1 AS n FROM issues WHERE project_id = $1", [projectId])).rows[0].n as number;
    const issue = (
      await c.query(
        `INSERT INTO issues(project_id, key, seq, title, description, kind, severity, class, reported_by, requirements, origin_release_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, CASE WHEN $6 = 'bug' THEN ${LAST_RELEASED} END) RETURNING *`,
        [projectId, `I-${String(n).padStart(3, "0")}`, n, i.title, i.description, i.kind, i.severity ?? null, cls, userId,
          // What Auto Pilot files by itself, or a server without an analyst, has nobody to ask.
          i.requirements ? JSON.stringify(i.requirements) : userId && this.host.asksRequirements() ? null : "[]"],
      )
    ).rows[0] as IssueRow;
    await audit(c, projectId, "issue.reported", { userId, target: issue.id, detail: { key: issue.key, class: cls } });
    await this.route(c, projectId, issue);
    return issue;
  }

  /** Applies an issue's class (also after a person reclassifies it). */
  async route(c: Client, projectId: string, issue: IssueRow) {
    if (issue.class === "expedite") return this.openHotfix(c, projectId, issue);
    if (!issue.requirements) return;
    if (issue.class === "current") {
      const ms = (
        await c.query(
          `SELECT m.id, m.release_id FROM milestones m JOIN releases r ON r.id = m.release_id
            WHERE m.project_id = $1 AND m.status = 'active' AND r.status = 'building' ORDER BY r.seq, m.seq LIMIT 1`,
          [projectId],
        )
      ).rows[0];
      if (ms) {
        const taskId = await insertTask(c, projectId, ms.id, { title: `${issue.key}: ${issue.title}`, description: issue.description, kind: issue.kind === "bug" ? "fix" : "feature", origin: { issue: issue.key }, issueId: issue.id });
        await c.query("UPDATE issues SET status = 'scheduled', task_id = $2, release_id = $3 WHERE id = $1", [issue.id, taskId, ms.release_id]);
      }
      // No milestone being built: it waits in the queue like a standard issue.
    }
  }

  /** A hotfix: its own release (one milestone, one task), built ahead of everything else, released as a patch. */
  private async openHotfix(c: Client, projectId: string, issue: IssueRow) {
    const seq = (await c.query("SELECT coalesce(max(seq), 0) + 1 AS n FROM releases WHERE project_id = $1", [projectId])).rows[0].n as number;
    const plan = (await c.query("SELECT coalesce(max(plan_version), 1) AS v FROM releases WHERE project_id = $1", [projectId])).rows[0].v as number;
    const rid = (
      await c.query(
        "INSERT INTO releases(project_id, seq, title, goal, plan_version, kind) VALUES ($1,$2,$3,$4,$5,'hotfix') RETURNING id",
        [projectId, seq, `Hotfix ${issue.key}`, issue.title, plan],
      )
    ).rows[0].id as string;
    const ms = (
      await c.query(
        `INSERT INTO milestones(project_id, release_id, seq, title, goal, exit_check)
         VALUES ($1,$2,1,$3,$4,$5) RETURNING id`,
        [projectId, rid, `Hotfix ${issue.key}`, issue.title, "O problema não acontece mais e um teste automatizado prova isso"],
      )
    ).rows[0].id as string;
    const taskId = await insertTask(c, projectId, ms, { title: `${issue.key}: ${issue.title}`, description: issue.description, kind: "fix", origin: { issue: issue.key }, issueId: issue.id });
    await c.query("UPDATE issues SET status = 'scheduled', task_id = $2, release_id = $3 WHERE id = $1", [issue.id, taskId, rid]);
    await audit(c, projectId, "release.hotfix_opened", { target: rid, detail: { issue: issue.key } });
  }

  /**
   * A maintenance release with the queued standard and intangible issues, one milestone. Who opens it starts it,
   * unless another release comes first: then it is planned like the others. Returns null when the queue is empty.
   */
  async openMaintenance(c: Client, projectId: string, userId: string | null) {
    const queued = await queuedIssues(c, projectId);
    if (!queued.length) return null;
    const starts = !(await releaseUnderWay(c, projectId)) && !(await nextPlanned(c, projectId));
    const seq = (await c.query("SELECT coalesce(max(seq), 0) + 1 AS n FROM releases WHERE project_id = $1", [projectId])).rows[0].n as number;
    const plan = (await c.query("SELECT coalesce(max(plan_version), 1) AS v FROM releases WHERE project_id = $1", [projectId])).rows[0].v as number;
    const rid = (
      await c.query(
        "INSERT INTO releases(project_id, seq, title, goal, plan_version, kind, start_confirmed_at) VALUES ($1,$2,'Manutenção',$3,$4,'maintenance', CASE WHEN $5 THEN now() END) RETURNING id",
        [projectId, seq, `${queued.length} issue(s) da fila`, plan, starts],
      )
    ).rows[0].id as string;
    const ms = (
      await c.query(
        `INSERT INTO milestones(project_id, release_id, seq, title, goal, exit_check)
         VALUES ($1,$2,1,'Manutenção',$3,'Cada issue da fila está resolvida e coberta por teste') RETURNING id`,
        [projectId, rid, queued.map((q) => q.key).join(", ")],
      )
    ).rows[0].id as string;
    for (const q of queued) {
      const taskId = await insertTask(c, projectId, ms, { title: `${q.key}: ${q.title}`, description: q.description, kind: q.kind === "bug" ? "fix" : "feature", origin: { issue: q.key }, issueId: q.id, cls: q.class === "intangible" ? "intangible" : "standard" });
      await c.query("UPDATE issues SET status = 'scheduled', task_id = $2, release_id = $3 WHERE id = $1", [q.id, taskId, rid]);
    }
    await audit(c, projectId, "release.maintenance_opened", { userId, target: rid, detail: { issues: queued.map((q) => q.key) } });
    return rid;
  }

  async hasOpenHotfix(c: Client, projectId: string) {
    return !!(await c.query("SELECT 1 FROM releases WHERE project_id = $1 AND kind = 'hotfix' AND status <> 'released' LIMIT 1", [projectId])).rowCount;
  }

  private async markReleased(c: Client, projectId: string, releaseId: string, tag: string) {
    await c.query("UPDATE releases SET status = 'released', released_at = now() WHERE id = $1", [releaseId]);
    await c.query("UPDATE issues SET status = 'done', closed_at = now() WHERE release_id = $1 AND status = 'scheduled'", [releaseId]);
    await audit(c, projectId, "release.released", { target: releaseId, detail: { tag } });
  }

  /**
   * A person asks for a change to a built task (from its diff): a fix task in
   * the milestone being built of the same release, or in a new "Ajustes"
   * milestone when the release already left construction for its review.
   * Returns the new task's key, or a reason it cannot be done.
   */
  async adjust(c: Client, projectId: string, key: string, note: string, userId: string): Promise<{ key: string } | { error: string }> {
    const t = (
      await c.query(
        `SELECT t.id, t.key, t.title, t.status, t.milestone_id, m.release_id, r.status AS release_status, r.seq AS release_seq
           FROM tasks t JOIN milestones m ON m.id = t.milestone_id JOIN releases r ON r.id = m.release_id
          WHERE t.project_id = $1 AND t.key = $2`,
        [projectId, key],
      )
    ).rows[0];
    if (!t) return { error: "tarefa não encontrada" };
    if (t.release_status === "released") return { error: "Essa release já foi publicada: abra uma issue." };
    if (!["building", "reviewing"].includes(t.release_status)) return { error: "A release espera aprovação: peça as mudanças ao rejeitá-la." };
    let ms = (
      await c.query(
        `SELECT id FROM milestones WHERE release_id = $1 AND status IN ('active', 'planned')
          ORDER BY (id = $2) DESC, (status = 'active') DESC, seq LIMIT 1`,
        [t.release_id, t.milestone_id],
      )
    ).rows[0]?.id as string | undefined;
    if (!ms) {
      const seq = (await c.query("SELECT coalesce(max(seq), 0) + 1 AS n FROM milestones WHERE release_id = $1", [t.release_id])).rows[0].n as number;
      ms = (
        await c.query(
          `INSERT INTO milestones(project_id, release_id, seq, title, goal, exit_check, kind)
           VALUES ($1,$2,$3,$4,$5,$6,'fixes') RETURNING id`,
          [projectId, t.release_id, seq, `Ajustes da release R${t.release_seq}`, "Atender aos ajustes pedidos na revisão do código", "Os ajustes pedidos estão feitos e testados"],
        )
      ).rows[0].id as string;
      // A release review under way is for code that is about to change: it is dropped (its result will be stale).
      await c.query("UPDATE releases SET status = 'building' WHERE id = $1", [t.release_id]);
    }
    const first = note.trim().split("\n")[0]!.slice(0, 120);
    const id = await insertTask(c, projectId, ms, {
      title: `Ajuste em ${t.key}: ${first}`,
      description: `Ajuste pedido na revisão das mudanças da tarefa ${t.key} (${t.title}):\n\n${note.trim()}`,
      kind: "fix",
      origin: { adjust: t.key },
    });
    const newKey = (await c.query("SELECT key FROM tasks WHERE id = $1", [id])).rows[0].key as string;
    await audit(c, projectId, "task.adjust_requested", { userId, target: id, detail: { of: t.key, key: newKey } });
    return { key: newKey };
  }

  /**
   * "Diga ao Claude o que fazer": a person's own request becomes a task of the
   * release being built, or else of the next planned one (in its active
   * milestone, or a new "Pedidos" milestone when the release is already in
   * review), so it is built in a worktree and
   * goes through the milestone's gate like any other task. Returns null when no
   * release is being built: the engine makes it an issue then.
   */
  async instruct(c: Client, projectId: string, text: string, userId: string): Promise<{ key: string } | null> {
    const rel = (
      await c.query(
        `SELECT id, seq FROM releases WHERE project_id = $1 AND status IN ('building', 'reviewing', 'planned')
          ORDER BY (status = 'planned'), (kind = 'hotfix') DESC, (status = 'building') DESC, seq LIMIT 1`,
        [projectId],
      )
    ).rows[0] as { id: string; seq: number } | undefined;
    if (!rel) return null;
    let ms = (
      await c.query("SELECT id FROM milestones WHERE release_id = $1 AND status IN ('active', 'planned') ORDER BY (status = 'active') DESC, seq LIMIT 1", [rel.id])
    ).rows[0]?.id as string | undefined;
    if (!ms) {
      const seq = (await c.query("SELECT coalesce(max(seq), 0) + 1 AS n FROM milestones WHERE release_id = $1", [rel.id])).rows[0].n as number;
      ms = (
        await c.query(
          `INSERT INTO milestones(project_id, release_id, seq, title, goal, exit_check, kind)
           VALUES ($1,$2,$3,$4,$5,$6,'fixes') RETURNING id`,
          [projectId, rel.id, seq, `Pedidos da release R${rel.seq}`, "Atender aos pedidos feitos ao Cap. Tom", "Os pedidos estão feitos e testados"],
        )
      ).rows[0].id as string;
      await c.query("UPDATE releases SET status = 'building' WHERE id = $1 AND status = 'reviewing'", [rel.id]);
    }
    const id = await insertTask(c, projectId, ms, { ...instructionTask(text), origin: { instruction: true } });
    const key = (await c.query("SELECT key FROM tasks WHERE id = $1", [id])).rows[0].key as string;
    await audit(c, projectId, "task.instructed", { userId, target: id, detail: { key } });
    return { key };
  }

  /**
   * A person steers one task: try again with a note, mark it done (they did it
   * by hand on the release branch), skip it, edit it, or put it first.
   */
  async taskAction(
    c: Client,
    projectId: string,
    key: string,
    userId: string,
    a: {
      action: "retry" | "done" | "skip" | "edit" | "prioritize" | "resolved";
      note?: string;
      title?: string;
      description?: string;
      acceptance?: string[];
      /** "resolved": the merge a person made in the UI, and what the task changed. */
      merge?: { commit: string; files: string[]; diff: string };
    },
  ): Promise<string | null> {
    const t = (
      await c.query(
        `SELECT t.id, t.status, t.description, t.milestone_id, r.status AS release_status
           FROM tasks t JOIN milestones m ON m.id = t.milestone_id JOIN releases r ON r.id = m.release_id
          WHERE t.project_id = $1 AND t.key = $2`,
        [projectId, key],
      )
    ).rows[0];
    if (!t) return "tarefa não encontrada";
    const open = t.status === "todo" || t.status === "blocked";
    if (!open) return t.status === "doing" ? "A tarefa está em andamento: pare o passo antes." : "A tarefa já terminou.";
    if (t.release_status === "released") return "Essa release já foi publicada.";
    const note = a.note?.trim();
    switch (a.action) {
      case "retry":
        // Whoever asks for another try pays for it.
        await c.query("UPDATE tasks SET status = 'todo', blocked_reason = NULL, description = $2, requested_by = $3 WHERE id = $1", [
          t.id, note ? `${t.description}\n\nNota de quem pediu de novo: ${note}`.trim() : t.description, userId,
        ]);
        break;
      case "done":
        await c.query("UPDATE tasks SET status = 'done', blocked_reason = NULL, summary = $2, done_at = now() WHERE id = $1", [
          t.id, `Feita manualmente${note ? `: ${note}` : "."}`,
        ]);
        break;
      case "resolved":
        if (!a.merge) return "faltou o merge";
        await c.query("UPDATE tasks SET status = 'done', blocked_reason = NULL, commit = $2, files = $3, diff = $4, summary = coalesce(summary, $5), done_at = now() WHERE id = $1", [
          t.id, a.merge.commit, JSON.stringify(a.merge.files), a.merge.diff, "Integrada depois de resolver um conflito na interface.",
        ]);
        break;
      case "skip":
        await c.query("UPDATE tasks SET status = 'skipped', blocked_reason = NULL, summary = $2, done_at = now() WHERE id = $1", [
          t.id, `Pulada${note ? `: ${note}` : "."}`,
        ]);
        break;
      case "edit": {
        if (t.status !== "todo" && t.status !== "blocked") return "Só tarefas a fazer ou bloqueadas mudam.";
        await c.query(
          "UPDATE tasks SET title = coalesce($2, title), description = coalesce($3, description), acceptance = coalesce($4::jsonb, acceptance) WHERE id = $1",
          [t.id, a.title?.trim() || null, a.description ?? null, a.acceptance ? JSON.stringify(a.acceptance) : null],
        );
        break;
      }
      case "prioritize":
        await c.query("UPDATE tasks SET priority = (SELECT coalesce(max(priority), 0) + 1 FROM tasks WHERE milestone_id = $2) WHERE id = $1", [t.id, t.milestone_id]);
        break;
    }
    await audit(c, projectId, `task.${a.action}`, { userId, target: t.id, detail: { key, ...(note ? { note } : {}) } });
    return null;
  }

  /** Blocked tasks of the open milestone get another try, paid by whoever unblocked the project. */
  async resume(c: Client, projectId: string) {
    await c.query("UPDATE tasks SET status = 'todo', requested_by = coalesce($2, requested_by) WHERE project_id = $1 AND status = 'blocked'", [projectId, currentPayer() ?? null]);
  }

  // ---- internals ---------------------------------------------------------------

  private async absorbGate(c: Client, p: ConstructionProject, s: StepRow, o: z.infer<typeof GateOutput>) {
    const msId = s.stage_meta.milestoneId!;
    const ms = (await c.query("SELECT * FROM milestones WHERE id = $1", [msId])).rows[0];
    const release = (await c.query("SELECT id, kind FROM releases WHERE id = $1", [ms.release_id])).rows[0];
    const floorGate = floorOnly(p, release, ms);
    const round = s.stage_meta.round ?? ms.fix_round + 1;
    const findings: Finding[] = o.findings.map((f) => ({ ...f, artifact: "code" as const }));
    // A dimension its auditor found nothing to judge in (no data layer, no app to open) stays out of the score.
    // What this round was asked for, which the release may have changed since.
    const asked = (s.input as { dimensions?: string[] } | undefined)?.dimensions ?? (await this.gateDimensions(c, p, floorGate, release, ms));
    const dims = asked.filter((d) => !o.skipped.includes(d) && !o.deferred.includes(d));
    const scored = scoreReview(dims, findings, strategyFrom(p.settings.strategy, p.quality_preset).cutoffs.gate);
    // Nobody looked at anything when the build or the suite failed: no score to show but zero.
    const result = o.suite_failed ? { ...scored, scores: { tests: 0 }, overall: 0, reasons: [] } : scored;
    const floor: string[] = [];
    if (!o.hard_floor.build_ok) floor.push("o build falhou");
    if (!o.hard_floor.tests_ok) floor.push("os testes falharam");
    if (o.hard_floor.secrets_found) floor.push("há segredo no código");
    if (!o.exit_check.passed && !o.suite_failed) floor.push("o critério de saída não foi cumprido");
    // A floor gate (a prototype's, a hotfix's release gate) passes on its floor: it builds, its tests pass, no secret, the exit check holds. No score.
    const reasons = floorGate ? floor : [...floor, ...result.reasons];
    const passed = reasons.length === 0;
    await c.query(
      `INSERT INTO gates(project_id, milestone_id, round, hard_floor, exit_check, findings, scores, overall, cutoff, passed, reasons, summary, step_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (milestone_id, round) DO NOTHING`,
      [p.id, msId, round, JSON.stringify(o.hard_floor), JSON.stringify(o.exit_check), JSON.stringify(findings), JSON.stringify(result.scores),
        result.overall, result.cutoff, passed, JSON.stringify(reasons), o.summary, s.id],
    );
    // The gate learns the build and test commands once; later tasks and rounds use them.
    // The command that starts the app, once, never over one a person set.
    const { run, setup, ...buildTest } = o.commands;
    await learnSetup(c, p.id, setup);
    // What the project's map says is not frozen in the settings: it follows the project.
    const mapped = (await c.query("SELECT coalesce(project_map->'map'->>'test', '') <> '' AS yes FROM projects WHERE id = $1", [p.id])).rows[0]?.yes === true;
    if (!mapped && !p.settings.commands?.test && (buildTest.test || buildTest.build)) {
      await c.query("UPDATE projects SET settings = settings || jsonb_build_object('commands', COALESCE(settings->'commands', '{}'::jsonb) || $2::jsonb) WHERE id = $1", [p.id, JSON.stringify(buildTest)]);
    }
    if (run?.trim() && !run.includes("\n")) {
      await c.query(
        `UPDATE projects SET settings = settings || jsonb_build_object('commands', COALESCE(settings->'commands', '{}'::jsonb) || jsonb_build_object('run', $2::text))
          WHERE id = $1 AND COALESCE(settings->'commands'->>'run', '') = ''`,
        [p.id, run.trim()],
      );
    }
    await audit(c, p.id, passed ? "gate.passed" : "gate.failed", { target: msId, detail: { round, overall: result.overall, reasons } });
    // Failures that keep coming back become a proposal to raise the model or effort (once, as news).
    await announceAdvice(c, p.id, (action, detail) => audit(c, p.id, action, { target: p.id, detail }));
    if (passed) {
      await c.query("UPDATE milestones SET status = 'closed', closed_at = now() WHERE id = $1", [msId]);
      await audit(c, p.id, "milestone.closed", { target: msId, detail: { round } });
      await afterMilestone(c, p.id, msId);
      return true;
    }
    const gate = { findings, hard_floor: o.hard_floor, exit_check: o.exit_check, round, exitUnchecked: o.suite_failed };
    // A round that stopped at the build, the tests or the exit check cost little and most auditors have not looked yet: the first ones do not count.
    const early = (
      await c.query("SELECT count(*)::int AS n FROM gates g JOIN steps s ON s.id = g.step_id WHERE g.milestone_id = $1 AND jsonb_array_length(coalesce(s.output->'deferred', '[]')) > 0", [msId])
    ).rows[0].n as number;
    const outOfRounds = round >= strategyFrom(p.settings.strategy, p.quality_preset).escalation.reviewRounds + ms.extra_rounds + Math.min(early, EARLY_ROUNDS);
    // This round is the try a person asked for on the decision: it failed too, so it goes back to them at once, whatever rounds the strategy has.
    const personsTry = !!(
      await c.query(
        `SELECT 1 FROM checkpoints WHERE project_id = $1 AND stage = $2 AND status = 'decided' AND decision <> 'accept' AND NOT decided_by_policy
            AND decided_at > (SELECT created_at FROM gates WHERE milestone_id = $3 AND round < $4 ORDER BY round DESC LIMIT 1) LIMIT 1`,
        [p.id, `gate:${msId}`, msId, round],
      )
    ).rowCount;
    // The corrections go a step up; out of rounds, there may be one last attempt there.
    const lastTry = !personsTry && (await afterFailedGate(c, p.id, msId, { round, outOfRounds }));
    if (!personsTry && (!outOfRounds || lastTry)) {
      await this.createFixTasks(c, p.id, msId, gate);
      return true;
    }
    const text = `Testes de ${ms.title ?? ms.label}: não passou em ${round} ${round === 1 ? "tentativa" : "tentativas"}. Nota ${result.overall} de ${result.cutoff} necessários.\n\n${reasons.join("\n")}`;
    // The policy accepts only what dev-kit would: no critical or high open, hard floor met, security at its minimum.
    const safe =
      !findings.some((f) => f.severity === "critical" || f.severity === "high") &&
      floor.length === 0 &&
      (result.scores.security ?? 100) >= dimensionMin("security");
    if (autonomyPolicy(p.autonomy).gateRounds && safe) {
      await this.host.openCheckpoint(c, p.id, `gate:${msId}`, "rounds_exhausted", text, { decision: "accept", note: "decidido pela política (modo autônomo)" });
      await this.decide(c, p, `gate:${msId}`, "accept");
      return true;
    }
    await c.query("UPDATE milestones SET status = 'qa' WHERE id = $1", [msId]);
    await this.host.openCheckpoint(c, p.id, `gate:${msId}`, "rounds_exhausted", text);
    await this.host.setEngine(c, p.id, "waiting", `Aguardando decisão: gate de ${ms.label ?? ms.title}`);
    return true;
  }

  /** Fix tasks for a failed gate: the findings in groups (fix-groups.ts), and one per hard-floor failure. */
  private async createFixTasks(c: Client, projectId: string, msId: string, gate: { findings: Finding[]; hard_floor: z.infer<typeof GateOutput>["hard_floor"]; exit_check: { passed: boolean; evidence: string }; round: number; exitUnchecked?: boolean }, guidance?: string) {
    const fixes: { title: string; description: string; findings: Finding[]; suite?: true }[] = fixGroups(gate.findings);
    const hf = gate.hard_floor;
    if (!hf.build_ok || !hf.tests_ok) fixes.push({ title: SUITE_FIX_TITLE, description: hf.evidence, findings: [], suite: true });
    if (hf.secrets_found) fixes.push({ title: "Remover segredos do código", description: hf.evidence, findings: [] });
    if (!gate.exit_check.passed && !gate.exitUnchecked) fixes.push({ title: "Cumprir o critério de saída do marco", description: gate.exit_check.evidence, findings: [] });
    if (!fixes.length) fixes.push({ title: "Subir a nota do gate", description: "O gate não passou no corte; veja os achados.", findings: gate.findings });
    // What the person decided comes first, whole; what is cut to fit is the evidence.
    const told = (d: string) => (guidance ? guidedFix(guidance, d) : d);
    for (const f of fixes) await insertTask(c, projectId, msId, { title: f.title, description: told(f.description), kind: "fix", origin: { gateRound: gate.round, findings: f.findings, ...(f.suite ? { suite: true } : {}) } });
    await c.query("UPDATE milestones SET status = 'active', fix_round = $2 WHERE id = $1", [msId, gate.round]);
    await audit(c, projectId, "gate.fix_tasks", { target: msId, detail: { round: gate.round, count: fixes.length } });
  }

  /** The milestone's next gate is a new round, not the last one again. */
  private async nextRound(c: Client, msId: string) {
    await c.query("UPDATE milestones SET fix_round = greatest(fix_round, (SELECT coalesce(max(round), 0) FROM gates WHERE milestone_id = $1)) WHERE id = $1", [msId]);
  }

  /** What the AI needs to find out why a milestone does not pass its gate. */
  async diagnoseInput(c: Client, p: ConstructionProject, msId: string) {
    const ms = (await c.query("SELECT m.*, r.seq AS release_seq FROM milestones m JOIN releases r ON r.id = m.release_id WHERE m.id = $1", [msId])).rows[0];
    const gate = (await c.query("SELECT * FROM gates WHERE milestone_id = $1 ORDER BY round DESC LIMIT 1", [msId])).rows[0];
    if (!ms || !gate) return null;
    const tried = (await c.query("SELECT key, title, summary FROM tasks WHERE milestone_id = $1 AND kind = 'fix' AND status = 'done' ORDER BY seq DESC LIMIT 30", [msId])).rows.reverse();
    const evidence = [gate.hard_floor?.evidence, gate.exit_check?.passed === false ? gate.exit_check.evidence : ""].filter(Boolean).join("\n\n");
    return {
      language: p.language,
      autoAnswer: true,
      ...baseOf(p),
      releaseBranch: releaseBranch(ms.release_seq),
      milestone: { label: ms.label ?? "", title: ms.title, goal: ms.goal, exit_check: ms.exit_check },
      round: gate.round,
      reasons: ((gate.reasons ?? []) as string[]).slice(0, 40).map((r) => r.slice(0, 1000)),
      evidence: evidence.slice(-8000),
      findings: gate.findings ?? [],
      tried: tried.map((t) => ({ key: t.key, title: t.title, summary: t.summary ?? "" })),
      sources: await this.host.sources(c, p.id),
      commands: p.settings.commands ?? {},
      decisions: await decisionsOf(c, p.id),
    };
  }

  private async gateDimensions(c: Client, p: { id: string; quality_preset: Preset }, floorGate: boolean, release: { id: string; kind: string }, ms: { kind: string }) {
    // A prototype, and a hotfix's release gate, run only the floor auditor (build, tests, secrets, exit check).
    if (floorGate) return ["tests"];
    const projectId = p.id;
    const hasUi = (await c.query("SELECT 1 FROM artifacts WHERE project_id = $1 AND kind = 'ui' LIMIT 1", [projectId])).rowCount;
    // Some auditors rarely find anything serious in one milestone: they look once, at the release's gate,
    // when the release will have one (it has more than one milestone; a hotfix's runs only the floor).
    const later =
      p.quality_preset !== "premium" &&
      ms.kind !== "quality" &&
      release.kind !== "hotfix" &&
      (await c.query("SELECT count(*)::int AS n FROM milestones WHERE release_id = $1 AND kind <> 'quality'", [release.id])).rows[0].n > 1;
    // One auditor per group of dimensions (runner/auditors.ts); the interface ones only when the product has one.
    return GATE_DIMENSIONS.filter((d) => (hasUi || !UI_DIMENSIONS.includes(d)) && !(later && RELEASE_GATE_DIMENSIONS.includes(d)));
  }

  private async releaseReviewInput(c: Client, p: ConstructionProject, release: { id: string; seq: number; title: string; goal: string; kind: string }, branch: string) {
    const ms = (
      await c.query(
        `SELECT m.label, m.title, (SELECT 'nota ' || g.overall || ' / ' || g.cutoff || CASE WHEN g.passed THEN ' (passou)' ELSE ' (aceito sem passar)' END
                                    FROM gates g WHERE g.milestone_id = m.id ORDER BY g.round DESC LIMIT 1) AS gate
           FROM milestones m WHERE m.release_id = $1 ORDER BY m.seq`,
        [release.id],
      )
    ).rows;
    const prev = (await c.query("SELECT version FROM releases WHERE project_id = $1 AND status = 'released' ORDER BY seq DESC LIMIT 1", [p.id])).rows[0];
    const rejection = (
      await c.query("SELECT note FROM checkpoints WHERE stage = $1 AND decision = 'reject' ORDER BY decided_at DESC LIMIT 1", [`release:${release.id}`])
    ).rows[0];
    return {
      language: p.language,
      autoAnswer: true,
      preset: p.quality_preset,
      ...baseOf(p),
      releaseBranch: branch,
      release: { seq: release.seq, title: release.title, goal: release.goal, kind: release.kind },
      milestones: ms.map((m) => ({ label: m.label ?? "", title: m.title, gate: m.gate ?? "" })),
      sources: (await this.host.sources(c, p.id)).filter((d) => d.kind === "prd"),
      ...(prev?.version ? { previousVersion: prev.version } : {}),
      ...(rejection?.note ? { rejection: rejection.note } : {}),
      github: !!p.settings.github?.enabled,
      // A prototype goes out by itself: nobody looks at the pictures before it does.
      captures: p.quality_preset !== "prototype" && !!(await c.query("SELECT 1 FROM artifacts WHERE project_id = $1 AND kind = 'ui' LIMIT 1", [p.id])).rowCount,
      commands: p.settings.commands ?? {},
      decided: await decidedAlone(c, release.id),
    };
  }

  private async finalizeInput(c: Client, p: ConstructionProject, release: { id: string; version: string; review_markdown: string | null; pr: { number: number } | null }, branch: string) {
    const viaGitHub = p.settings.github?.enabled && release.pr?.number;
    // Issues imported from GitHub before the import was removed.
    const closeIssues = viaGitHub
      ? (
          await c.query(
            "SELECT key, (external->>'number')::int AS number FROM issues WHERE release_id = $1 AND external->>'source' = 'github' ORDER BY seq",
            [release.id],
          )
        ).rows
      : [];
    return {
      ...baseOf(p),
      releaseBranch: branch,
      version: release.version,
      notes: release.review_markdown ?? "",
      ...(viaGitHub ? { github: { pr: release.pr!.number }, closeIssues } : {}),
    };
  }

  /**
   * Opens the Quality phase of a release: the milestone of its release gate, straight to its gate.
   * After a later milestone (fixes, requests) the same one comes back to the end of the release
   * for another round, with a fresh budget of rounds.
   */
  private async openQuality(c: Client, projectId: string, release: { id: string; seq: number }) {
    const seq = (await c.query("SELECT coalesce(max(seq), 0) + 1 AS n FROM milestones WHERE release_id = $1", [release.id])).rows[0].n as number;
    const again = (
      await c.query(
        `UPDATE milestones m SET seq = $2, status = 'qa', closed_at = NULL, forced = false,
                fix_round = g.last, extra_rounds = g.last
           FROM (SELECT coalesce(max(round), 0) AS last FROM gates WHERE milestone_id = (SELECT id FROM milestones WHERE release_id = $1 AND kind = 'quality')) g
          WHERE m.release_id = $1 AND m.kind = 'quality' RETURNING m.id`,
        [release.id, seq],
      )
    ).rows[0]?.id as string | undefined;
    if (again) {
      await audit(c, projectId, "milestone.started", { target: again, detail: { label: `Q${release.seq}`, quality: true, again: true } });
      return;
    }
    const id = (
      await c.query(
        `INSERT INTO milestones(project_id, release_id, seq, title, goal, exit_check, kind, status, label, started_at)
         VALUES ($1,$2,$3,$4,$5,$6,'quality','qa',$7, now()) RETURNING id`,
        [projectId, release.id, seq, QUALITY_MILESTONE.title(release.seq), QUALITY_MILESTONE.goal, QUALITY_MILESTONE.exitCheck, `Q${release.seq}`],
      )
    ).rows[0].id as string;
    await audit(c, projectId, "milestone.started", { target: id, detail: { label: `Q${release.seq}`, quality: true } });
  }

  /** Construction, Quality and Stable follow the release; conception and planning are left alone (a hotfix can run during them). */
  private async setPhase(c: Client, projectId: string, phase: "construction" | "quality") {
    const r = await c.query(
      "UPDATE projects SET phase = $2::project_phase WHERE id = $1 AND phase IN ('construction', 'quality', 'stable') AND phase <> $2::project_phase",
      [projectId, phase],
    );
    if (r.rowCount) await audit(c, projectId, "lifecycle.phase", { target: projectId, detail: { phase } });
  }

  async hasRunning(c: Client, projectId: string, stage: string, metaKey: string, id: string) {
    return !!(
      await c.query(
        "SELECT 1 FROM steps WHERE project_id = $1 AND stage = $2 AND stage_meta->>$3 = $4 AND state IN ('queued','dispatched','waiting') LIMIT 1",
        [projectId, stage, metaKey, id],
      )
    ).rowCount;
  }

  /** The step is the latest one for its task, gate or release, and that thing still waits for it. */
  private async isCurrent(c: Client, projectId: string, s: StepRow) {
    const key = s.stage === "implement" ? "taskId" : s.stage === "qa_gate" ? "milestoneId" : "releaseId";
    const id = (s.stage_meta as Record<string, string>)[key];
    const latest = (
      await c.query("SELECT id FROM steps WHERE project_id = $1 AND stage = $2 AND stage_meta->>$3 = $4 ORDER BY created_at DESC LIMIT 1", [projectId, s.stage, key, id])
    ).rows[0]?.id;
    if (latest !== s.id) return false;
    const status =
      s.stage === "implement"
        ? (await c.query("SELECT status FROM tasks WHERE id = $1", [id])).rows[0]?.status === "doing"
        : s.stage === "qa_gate"
          ? (await c.query("SELECT status FROM milestones WHERE id = $1", [id])).rows[0]?.status === "qa"
          : s.stage === "organize_release"
            ? (await c.query("SELECT status FROM releases WHERE id = $1", [id])).rows[0]?.status === "planned"
            : ["reviewing", "finalizing", "deploying"].includes((await c.query("SELECT status FROM releases WHERE id = $1", [id])).rows[0]?.status);
    return status;
  }

  private async blockOn(c: Client, projectId: string, note: string) {
    await this.host.setEngine(c, projectId, "blocked", note);
    await audit(c, projectId, "lifecycle.blocked", { target: projectId, detail: { note } });
    return true;
  }

  private started(id: string | null): ActResult {
    return id ? { dispatch: [id], stop: true } : { dispatch: [], stop: true };
  }
}

export interface StepRow {
  id: string;
  stage: string;
  state: string;
  output: unknown;
  error: string | null;
  stage_meta: { taskId?: string; key?: string; milestoneId?: string; round?: number; releaseId?: string };
  input?: unknown;
}

class OutputError extends Error {}
export { OutputError as ConstructionOutputError };

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw new OutputError(`resultado fora do formato: ${r.error.issues[0]?.path.join(".") ?? ""} ${r.error.issues[0]?.message ?? ""}`.trim());
  return r.data;
}

async function askedWith(c: Client, issueId: string | null) {
  if (!issueId) return {};
  const { images, idea } = await shownWith(c, issueId);
  return { images, ...(idea ? { prototype: idea.content } : {}) };
}

async function insertTask(
  c: Client,
  projectId: string,
  milestoneId: string,
  t: { title: string; description: string; kind: "fix" | "feature"; origin: object; issueId?: string; cls?: string },
) {
  const n = (await c.query("SELECT coalesce(max(seq), 0) + 1 AS n FROM tasks WHERE project_id = $1", [projectId])).rows[0].n as number;
  // Who asked for it pays for building it: an issue's reporter, else the person (or step) that caused it now.
  return (
    await c.query(
      `INSERT INTO tasks(project_id, milestone_id, key, seq, title, description, class, kind, origin, issue_id, requested_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, coalesce((SELECT reported_by FROM issues WHERE id = $10), $11)) RETURNING id`,
      [projectId, milestoneId, `T-${String(n).padStart(3, "0")}`, n, t.title, t.description, t.cls ?? "current", t.kind, JSON.stringify(t.origin), t.issueId ?? null, currentPayer() ?? null],
    )
  ).rows[0].id as string;
}

/** Title and description of a task (or issue) made from a person's own request to Claude. */
export function instructionTask(text: string) {
  const first = text.trim().split("\n")[0]!.replace(/\s+/g, " ");
  return {
    title: first.length > 100 ? `${first.slice(0, 100)}…` : first,
    description: [
      "Pedido feito diretamente ao Cap. Tom por quem acompanha o projeto:",
      "",
      text.trim(),
      "",
      "Se o pedido for só uma pergunta ou uma investigação, responda no resumo, com o que encontrou, e não altere arquivos.",
    ].join("\n"),
    kind: "feature" as const,
  };
}

export interface NewIssue {
  title: string;
  description: string;
  kind: "bug" | "improvement" | "change";
  severity?: "critical" | "high" | "medium" | "low";
  class?: IssueClass;
  /** What the person said or confirmed of it (requirements.ts); without it the analyst looks before it is built. */
  requirements?: Requirement[] | null;
  /** Pictures sent with it (request_images). */
  images?: string[];
  /** The idea it was, already tried as a prototype. */
  ideaId?: string;
}

export type IssueClass = "expedite" | "current" | "standard" | "intangible" | "change";
export interface IssueRow {
  id: string;
  key: string;
  title: string;
  description: string;
  kind: "bug" | "improvement" | "change";
  severity: string | null;
  class: IssueClass;
  status: string;
  /** Null: it does not say enough yet, so it waits (a hotfix does not). */
  requirements: Requirement[] | null;
  reported_by: string | null;
}

/** dev-kit's proposal: a critical or high bug is a hotfix; other bugs and improvements wait for maintenance; a change reopens conception. */
export function proposeClass(kind: string, severity?: string | null): IssueClass {
  if (kind === "change") return "change";
  if (kind === "bug" && (severity === "critical" || severity === "high")) return "expedite";
  return "standard";
}

/** The queued requests that say enough to be built. */
async function queuedIssues(c: Client, projectId: string): Promise<IssueRow[]> {
  return (
    await c.query("SELECT * FROM issues WHERE project_id = $1 AND status = 'open' AND requirements IS NOT NULL AND class IN ('standard', 'intangible', 'current') ORDER BY seq", [projectId])
  ).rows;
}

/** Why a project stands still after "Parar" on a gate's decision. */
export const STOPPED_AT_GATE = "parado por decisão após esgotar as rodadas do gate";

/** How many rounds that stopped before the auditors a milestone gets for free. */
const EARLY_ROUNDS = 2;

/** SQL: the answers of an ask (step_asks a), by question. */
export const ANSWERS = "CASE WHEN jsonb_typeof(a.answer->'answers') = 'object' THEN a.answer->'answers' ELSE '{}'::jsonb END";
/** SQL: an answered question about the product, not Auto Pilot's own about a step that takes long. */
export const PRODUCT_ASK = "a.kind = 'question' AND a.answered_at IS NOT NULL AND coalesce(a.payload->'questions'->0->>'header', '') <> 'Passo longo'";

/** What the recommendation answered for the person while a release was built (corrected ones hold as corrected, and need no telling). */
async function decidedAlone(c: Client, releaseId: string): Promise<Decision[]> {
  const rows = (
    await c.query(
      `SELECT x.key AS question, x.value AS answer FROM step_asks a JOIN steps s ON s.id = a.step_id, jsonb_each_text(${ANSWERS}) x
        WHERE a.payload->>'policy' = 'true' AND ${PRODUCT_ASK} AND NOT coalesce(a.corrected ? x.key, false)
          AND (s.stage_meta->>'milestoneId' IN (SELECT id::text FROM milestones WHERE release_id = $1)
            OR s.stage_meta->>'taskId' IN (SELECT t.id::text FROM tasks t JOIN milestones m ON m.id = t.milestone_id WHERE m.release_id = $1))
        ORDER BY a.answered_at DESC LIMIT 30`,
      [releaseId],
    )
  ).rows as Decision[];
  return rows.map((d) => ({ question: d.question.slice(0, 1500), answer: d.answer.slice(0, 6000) }));
}

/**
 * The product decisions taken in the project's gates and while its tasks were built, by a person or by the
 * recommendation, the latest answer to each question. One a person corrected later (routes/project-accuracy.ts)
 * holds as corrected.
 */
export async function decisionsOf(c: Client, projectId: string): Promise<Decision[]> {
  const rows = (
    await c.query(
      `SELECT question, answer, files FROM (
         (SELECT d.value->>'question' AS question, d.value->>'answer' AS answer, s.created_at AS at, NULL::jsonb AS files
            FROM steps s, jsonb_array_elements(coalesce(s.output->'decisions', '[]')) d
           WHERE s.project_id = $1 AND s.stage = 'qa_gate' AND s.state = 'succeeded' ORDER BY s.created_at DESC LIMIT 100)
         UNION ALL
         (SELECT x.key, coalesce(a.corrected->>x.key, x.value), coalesce(a.corrected_at, a.answered_at), CASE WHEN a.corrected ? x.key THEN NULL ELSE a.answer->'files'->x.key END
            FROM step_asks a JOIN steps s ON s.id = a.step_id, jsonb_each_text(${ANSWERS}) x
           WHERE a.project_id = $1 AND s.stage IN ('implement', 'qa_gate') AND ${PRODUCT_ASK} ORDER BY 3 DESC LIMIT 100)
       ) d WHERE question <> '' AND answer <> '' ORDER BY at DESC`,
      [projectId],
    )
  ).rows as (Decision & { files: { name: string; path: string }[] | null })[];
  const byQuestion = new Map<string, Decision>();
  for (const d of rows) if (!byQuestion.has(d.question)) byQuestion.set(d.question, { question: d.question.slice(0, 1500), answer: withFiles(d.answer, d.files ?? []).slice(0, 6000) });
  // What a person decided about a milestone that did not pass wins over the documents too: the next gates do not ask for the opposite.
  const guided = (
    await c.query(
      `SELECT k.note, m.label, m.title FROM checkpoints k JOIN milestones m ON k.stage = 'gate:' || m.id
        WHERE k.project_id = $1 AND k.decision = 'guide' AND k.note IS NOT NULL ORDER BY k.decided_at DESC LIMIT 10`,
      [projectId],
    )
  ).rows.map((r): Decision => ({ question: `Como resolver o que reprovou o marco ${r.label ?? ""} (${r.title})?`.slice(0, 500), answer: String(r.note).slice(0, 2000) }));
  return [...guided, ...byQuestion.values()].slice(0, 30);
}

/** The dimensions with a finding of medium or worse in both of the last two milestones that went through a gate, with what was found last. */
export async function recurringFindings(c: Client, projectId: string) {
  const rows = (
    await c.query(
      `WITH last AS (SELECT milestone_id, max(created_at) AS at FROM gates WHERE project_id = $1 GROUP BY milestone_id ORDER BY at DESC LIMIT 2)
       SELECT g.milestone_id, f.value->>'dimension' AS dimension, f.value->>'title' AS title
         FROM gates g JOIN last USING (milestone_id), jsonb_array_elements(g.findings) f
        WHERE f.value->>'severity' <> 'low' ORDER BY g.created_at DESC`,
      [projectId],
    )
  ).rows as { milestone_id: string; dimension: string; title: string }[];
  const seen = new Map<string, { milestones: Set<string>; titles: string[] }>();
  for (const r of rows) {
    const x = seen.get(r.dimension) ?? { milestones: new Set<string>(), titles: [] };
    seen.set(r.dimension, x);
    x.milestones.add(r.milestone_id);
    if (x.titles.length < 3 && !x.titles.includes(r.title)) x.titles.push(r.title);
  }
  return [...seen].filter(([, x]) => x.milestones.size > 1).map(([dimension, x]) => ({ dimension, titles: x.titles })).slice(0, 20);
}
