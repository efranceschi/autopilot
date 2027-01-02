import { AllowRule } from "../allow-rules.js";
import { ASK_FILES_MAX, askFiles, putInFolder } from "../ask-files.js";
import { openReview, RELEASE_ASK } from "./delivery.js";
import type { FastifyReply } from "fastify";
import { AUTONOMY_MAX, AUTONOMY_MIN, autonomyFromPresence, presenceOf, type Autonomy } from "../lifecycle/autonomy.js";
import { raiseOffer } from "../lifecycle/raise.js";
import { answerCalibration, calibration } from "../calibration.js";
import { courseReport, loadCourse, logCourse, TOP } from "../course.js";
import { z } from "zod";
import { AUTO_DIAGRAM_KINDS, DIAGRAM_KINDS, DiagramKind, DocKind, ReviewTarget } from "@auto-pilot/protocol";
import { DIAGRAM_STEMS } from "../diagrams/drawio.js";
import { requireUser, type AppContext } from "../app.js";
import { awaitingStart } from "../lifecycle/planning.js";
import { CURRENT_RELEASE, TASK_ROW } from "./project-data.js";
import { MOCKUP_STAGES, showFix, STAGES } from "../lifecycle/flow.js";
import { MAX_IMAGES } from "../ideas.js";
import { IntakeError, IntakeInput } from "../intake.js";
import { TAKE_OVER } from "../lifecycle/flow.js";
import { complete, Requirements, WAITS } from "../requirements.js";
import { suggestOrigin } from "../issue-origin.js";
import { AGENT_LINE_STYLE, COMMAND_STYLE, FINDING_STYLE, oneLineOf, SUMMARY_ASK, type SummaryKind } from "../summaries.js";
import { CHAT_START, EngineError, checkpointOptions, confirmedChange, mockupPages, mockupVersions } from "../lifecycle/engine.js";
import { mockupPage } from "../lifecycle/mockup-page.js";
import { projectAccess, type Req } from "./projects.js";
import { canProject } from "../permissions.js";
import { audit, EVENT_TAIL_LIST, loadStep } from "../steps-repo.js";
import { MAX_PARALLEL_LIMIT } from "../server-settings.js";
import { readTests } from "../runner/project-commands.js";
import { toDecide } from "../lifecycle/review.js";
import { dimensionMin } from "../lifecycle/scoring.js";
import { pathFor } from "../runner/executor.js";
import { projectFiles } from "../runner/lifecycle-executors.js";
import { DiagnoseOutput, FindingRetold, MAX_COMMAND, MAX_DIFF, type OpenFinding } from "@auto-pilot/protocol";
import { checkoutChanges, createBranch, deleteBranches, detectBase, diff, ensureRepo, folderChanges, GitError, NEW_BRANCH, pruneOwnBranches, quitOperation, readConflict, resolveBase, resolveConflict, settleCheckout, taskStart, withLock, worktreeDir } from "../runner/git.js";
import { offlineMessage, projectRemote } from "../runner/workspace.js";
import { baseConflict, DirtyCheckoutError, listBranches, mergeBase, pullBase, pushBase, repoStatus, resolveBaseConflict } from "../runner/repo-sync.js";
import { gitCommit, gitLog, gitOverview, LOG_REF } from "../runner/git-view.js";
import { GitHubError, prStatus } from "../runner/github.js";
import { IsolationSettings } from "../isolation.js";
import { NO_FOLDER } from "../project-folder.js";
import { DEVKIT_IMPORT_LAST_DAY, DevkitImportError, devkitImportOpen, hasDevkit, parseDevkit, readDevkit } from "../lifecycle/devkit-import.js";
import { ModelStrategy, STRATEGIES, strategyFrom } from "../tuning.js";
import { phaseTimes } from "../lifecycle/phase-times.js";
import { answerAdvice, strategyAdvice } from "../strategy-advice.js";

/** How the Diagramas tab lists the kinds: the overview first, then the product, the data and the details. */
const DIAGRAM_ORDER = ["architecture", "flow", "data", "states", "deploy", "components", "integrations", "permissions", "events", "sequence", "dataflow"];

type Params = { Params: { projectId: string } };

/** The request for a maintenance-only project: study the code so issues and hotfixes are done right. */
export const OPERATE =
  "Manter o projeto existente: estudar o código (stack, estrutura, como rodar e testar) para corrigir bugs e fazer melhorias pedidas por issues. Não há produto novo a definir.";

/** Folders that alone do not make a project: Auto Pilot's own docs and caches. */
const OWN_FOLDERS = new Set(["docs", "__pycache__"]);

export function registerLifecycleRoutes({ app, db, engine, relay, summaries, intake, analyst, serverSettings, haiku, credentials }: AppContext) {
  const P = "/api/projects/:projectId";

  const guard = async (req: Req, reply: FastifyReply, action: Parameters<typeof projectAccess>[4]) => {
    if (!requireUser(req, reply)) return null;
    return projectAccess(db, req, reply, (req.params as { projectId: string }).projectId, action);
  };

  const run = async (reply: FastifyReply, fn: () => Promise<unknown>) => {
    try {
      await fn();
      return true;
    } catch (e) {
      if (e instanceof EngineError) {
        void reply.code(e.status).send({ error: e.message });
        return false;
      }
      throw e;
    }
  };

  /**
   * What every tab of the project page needs about the lifecycle, in one call. Kept small for
   * large projects: the backlog, issues and quality come from their own routes (project-data.ts).
   */
  app.get<Params>(`${P}/lifecycle`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const projectId = req.params.projectId;
    return db.tx(req.params.projectId, async (c) => {
      const p = (
        await c.query(
          `SELECT id, key, name, phase, engine, engine_note, presence, autonomy, quality_preset, language, idea, start_mode, lifecycle_started_at, settings
             FROM projects WHERE id = $1`,
          [projectId],
        )
      ).rows[0];
      const rows = (await c.query("SELECT stage, status, round, data, updated_at FROM project_stages WHERE project_id = $1 ORDER BY seq", [projectId])).rows;
      // A mockup that does not apply is not part of the project's way: nobody misses it there.
      const stages = rows.filter((r) => !(r.status === "skipped" && MOCKUP_STAGES.includes(r.stage))).map((r) => {
        const def = STAGES.find((s) => s.key === r.stage)!;
        return { key: r.stage, label: def.label, phase: def.phase, kind: def.kind, status: r.status, round: r.round, error: r.data.error, forced: !!r.data.forced, updatedAt: r.updated_at };
      });
      const fix = (
        await c.query(
          `SELECT stage, stage_meta->>'revise' AS doc, created_at AS since FROM steps
            WHERE project_id = $1 AND stage_meta->>'revise' IS NOT NULL AND state IN ('queued','dispatched','waiting') ORDER BY created_at DESC LIMIT 1`,
          [projectId],
        )
      ).rows[0] ?? null;
      const checkpoints = (
        await c.query(
          `SELECT c.id, c.stage, c.kind, c.summary, c.options, c.status, c.decision, c.note, c.decided_by_policy AS "byPolicy",
                  c.decided_at AS "decidedAt", c.created_at AS "createdAt", u.name AS "decidedBy"
             FROM checkpoints c LEFT JOIN users u ON u.id = c.decided_by
            WHERE c.project_id = $1 ORDER BY c.created_at DESC LIMIT 20`,
          [projectId],
        )
      ).rows;
      const artifacts = (
        await c.query(
          `SELECT DISTINCT ON (kind) kind, version, title, summary, created_at AS "createdAt", data->'assumptions'->'decided' AS decided
             FROM artifacts WHERE project_id = $1 ORDER BY kind, version DESC`,
          [projectId],
        )
      ).rows;
      // The board's release only (and blocked tasks anywhere): the backlog loads the rest by release.
      const current = (await c.query(CURRENT_RELEASE, [projectId])).rows[0] ?? null;
      const plan = current
        ? [
            ...(
              await c.query(
                `SELECT ${TASK_ROW}
                   FROM milestones m JOIN releases r ON r.id = m.release_id LEFT JOIN tasks t ON t.milestone_id = m.id
                  WHERE m.project_id = $1 AND m.release_id = $2
                  ORDER BY m.seq, t.priority DESC, t.seq`,
                [projectId, current.id],
              )
            ).rows,
            ...(
              await c.query(
                `SELECT ${TASK_ROW}
                   FROM tasks t JOIN milestones m ON m.id = t.milestone_id JOIN releases r ON r.id = m.release_id
                  WHERE t.project_id = $1 AND t.status = 'blocked' AND m.release_id <> $2
                  ORDER BY r.seq, m.seq, t.priority DESC, t.seq`,
                [projectId, current.id],
              )
            ).rows,
          ]
        : [];
      const releases = (
        await c.query(
          `SELECT id, seq, title, kind, status, version, tag, deploy, pr, started_at AS "startedAt", released_at AS "releasedAt"
             FROM releases WHERE project_id = $1 ORDER BY seq`,
          [projectId],
        )
      ).rows;
      const counts = (
        await c.query(
          `SELECT count(*) FILTER (WHERE status = 'open')::int AS "openIssues",
                  count(*) FILTER (WHERE status = 'open' AND class <> 'change' AND requirements IS NOT NULL)::int AS "maintainableIssues",
                  count(*) FILTER (WHERE status = 'open' AND class = 'change')::int AS "queuedChanges",
                  (SELECT coalesce(jsonb_agg(x.key ORDER BY x.seq), '[]') FROM (SELECT i.key, i.seq FROM issues i WHERE i.project_id = $1 AND ${WAITS} = 'answers' ORDER BY i.seq LIMIT 20) x) AS "openRequirements"
             FROM issues WHERE project_id = $1`,
          [projectId],
        )
      ).rows[0];
      counts.newRules = (await c.query("SELECT count(*)::int AS n FROM convention_rules WHERE project_id = $1 AND status = 'pending'", [projectId])).rows[0].n;
      // Quality shows in the menu only while a milestone's latest tests did not pass.
      counts.failedGates = (
        await c.query(
          `SELECT count(*)::int AS n FROM milestones m
            WHERE m.project_id = $1 AND m.status <> 'closed'
              AND (SELECT g.passed FROM gates g WHERE g.milestone_id = m.id ORDER BY g.round DESC LIMIT 1) = false`,
          [projectId],
        )
      ).rows[0].n;
      // Cost and time per stage, from what the machines reported.
      const costs = (
        await c.query(
          `SELECT stage, steps, round(cost_usd, 4)::float AS "costUsd", duration_ms AS "durationMs", tokens::float AS tokens
             FROM step_costs WHERE project_id = $1 AND steps > 0 ORDER BY cost_usd DESC, stage`,
          [projectId],
        )
      ).rows;
      // A "rounds exhausted" decision shows the scores and the open findings of the last round, not only the text summary.
      const openCheckpoint = checkpoints.find((x) => x.status === "open") ?? null;
      // The release being planned, which a person starts when it has all they want in it.
      const next = await awaitingStart(c, projectId);
      const awaiting = next && (
        await c.query(
          `SELECT r.id, r.seq, r.title, r.awaiting_since AS since, count(DISTINCT m.id) FILTER (WHERE m.kind <> 'loose')::int AS milestones, count(t.id)::int AS items,
                  (SELECT count(*)::int FROM tasks x WHERE x.project_id = r.project_id AND x.milestone_id IS NULL) AS "poolTasks"
             FROM releases r JOIN milestones m ON m.release_id = r.id JOIN tasks t ON t.milestone_id = m.id WHERE r.id = $1 GROUP BY r.id`,
          [next.id],
        )
      ).rows[0];
      if (openCheckpoint) {
        openCheckpoint.options = checkpointOptions(openCheckpoint.kind, openCheckpoint.stage);
        if (openCheckpoint.stage === "mockup_checkpoint") {
          openCheckpoint.mockup = { version: artifacts.find((a) => a.kind === "mockup")?.version ?? 1 };
        }
        // Requirements a later review changed: the page shows what is different from what the person confirmed.
        if (openCheckpoint.kind === "release") {
          openCheckpoint.delivery = (await c.query("SELECT delivery FROM releases WHERE project_id = $1 AND 'release:' || id = $2", [projectId, openCheckpoint.stage])).rows[0]?.delivery ?? null;
        }
        openCheckpoint.change = await confirmedChange(c, projectId, rows.find((r) => r.stage === openCheckpoint.stage)?.data.confirmed);
      }
      if (openCheckpoint?.kind === "rounds_exhausted") {
        openCheckpoint.review = await lastRound(c, projectId, openCheckpoint.stage);
        openCheckpoint.raise = await raiseOffer(c, projectId, openCheckpoint.stage);
        if (openCheckpoint.stage.startsWith("gate:")) openCheckpoint.diagnosis = await diagnosisOf(c, projectId, openCheckpoint.id);
      }
      // The system's diagrams (the draw.io files come from GET diagrams/:kind).
      const diagrams = (
        await c.query(
          `SELECT kind, version, title, basis, updated_at AS "updatedAt" FROM diagrams WHERE project_id = $1
            ORDER BY array_position($2::text[], kind)`,
          [projectId, DIAGRAM_ORDER],
        )
      ).rows;
      // The last time a person asked for the diagrams: still running, or how it ended.
      const diagramsStep =
        (await c.query("SELECT id, state FROM steps WHERE project_id = $1 AND stage = 'draw_diagrams' ORDER BY created_at DESC LIMIT 1", [projectId])).rows[0] ?? null;
      // When each phase started and ended, for the phase line.
      const phaseLog = (await c.query("SELECT phase, at FROM project_phase_log WHERE project_id = $1 ORDER BY at", [projectId])).rows;
      const shownRelease = releases.find((r) => r.seq === current?.seq) ?? releases[releases.length - 1] ?? null;
      const phases = phaseTimes({ phase: p.phase, startedAt: p.lifecycle_started_at, log: phaseLog, stages, release: shownRelease });
      // Proposals to raise the model or effort, from failures that keep coming back (strategy-advice.ts).
      const advice = (await strategyAdvice(c, projectId)).map(({ strategy, ...a }) => a);
      // One level up, down or back, from the milestones that just closed (calibration.ts).
      const calibrationOffer = await calibration(c, projectId);
      // Whether the project's agent can isolate its commands; null without an agent.
      const isolates = (await c.query("SELECT bool_and(coalesce(m.info->>'isolate' = 'true', false)) AS able FROM machine_projects mp JOIN machines m ON m.id = mp.machine_id WHERE mp.project_id = $1 AND m.revoked_at IS NULL", [projectId])).rows[0].able as boolean | null;
      // maxParallel: the server's limit on tasks at once; the project's form offers no more than that.
      return { project: p, strategy: strategyFrom(p.settings?.strategy, p.settings?.economy ? "prototype" : p.quality_preset), strategyId: p.settings?.economy ? "prototype" : p.quality_preset, costs, releases, stages: showFix(stages, fix), openCheckpoint, checkpoints, artifacts, plan, currentReleaseSeq: current?.seq ?? null, awaitingStart: awaiting ?? null, counts, diagrams, diagramsStep, phases, advice, calibration: calibrationOffer, isolates, maxParallel: serverSettings.maxParallel };
    });
  });

  /** Claude draws the diagrams again (or for the first time): every kind, or the ones asked for. */
  app.post<{ Params: { projectId: string }; Body: { kinds?: unknown } }>(`${P}/diagrams/draw`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    const kinds = z.array(DiagramKind).min(1).max(DIAGRAM_KINDS.length).optional().safeParse(req.body?.kinds);
    if (!kinds.success) return reply.code(400).send({ error: "tipo de diagrama inválido" });
    const list = kinds.data ? [...new Set(kinds.data)] : [...AUTO_DIAGRAM_KINDS];
    if (!(await run(reply, () => engine.drawDiagrams(req.params.projectId, req.user!.id, list)))) return;
    return reply.code(202).send({ ok: true });
  });

  /** A diagram as a draw.io file: shown by the page's viewer, or downloaded (?download=1). */
  app.get<{ Params: { projectId: string; kind: string }; Querystring: { download?: string; v?: string } }>(`${P}/diagrams/:kind`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const kind = DiagramKind.safeParse(req.params.kind);
    if (!kind.success) return reply.code(404).send({ error: "diagrama não encontrado" });
    const d = await db.tx(req.params.projectId, async (c) =>
      (
        await c.query(
          "SELECT d.drawio, d.version, p.key FROM diagrams d JOIN projects p ON p.id = d.project_id WHERE d.project_id = $1 AND d.kind = $2",
          [req.params.projectId, kind.data],
        )
      ).rows[0],
    );
    if (!d) return reply.code(404).send({ error: "diagrama não encontrado" });
    // A versioned address (?v=) never changes: the viewer opens it again from the cache.
    reply.header("cache-control", req.query.v ? "private, max-age=31536000, immutable" : "no-store");
    if (req.query.download) {
      const name = `${String(d.key).replace(/[^A-Za-z0-9._-]+/g, "-")}-${DIAGRAM_STEMS[kind.data]}.drawio`;
      reply.header("content-disposition", `attachment; filename="${name}"`);
    }
    return reply.type("application/vnd.jgraph.mxfile; charset=utf-8").send(d.drawio);
  });

  app.get<{ Params: { projectId: string; kind: string; version: string } }>(`${P}/artifacts/:kind/:version`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const kind = DocKind.safeParse(req.params.kind);
    const version = Number(req.params.version);
    if (!kind.success || !Number.isInteger(version) || version < 1) return reply.code(404).send({ error: "documento não encontrado" });
    const a = await db.tx(req.params.projectId, async (c) =>
      (
        await c.query(
          `SELECT kind, version, title, content, summary, created_at AS "createdAt",
                  (SELECT max(version) FROM artifacts b WHERE b.project_id = a.project_id AND b.kind = a.kind) AS latest
             FROM artifacts a WHERE project_id = $1 AND kind = $2 AND version = $3`,
          [req.params.projectId, kind.data, version],
        )
      ).rows[0],
    );
    return a ?? reply.code(404).send({ error: "documento não encontrado" });
  });

  app.get<{ Params: { projectId: string; target: string; round: string } }>(`${P}/reviews/:target/:round`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const target = ReviewTarget.safeParse(req.params.target);
    const round = Number(req.params.round);
    if (!target.success || !Number.isInteger(round)) return reply.code(404).send({ error: "revisão não encontrada" });
    const r = await db.tx(req.params.projectId, async (c) =>
      (
        await c.query(
          `SELECT target, round, overall, cutoff, passed, scores, reasons, summary, findings, artifact_versions AS "artifactVersions"
             FROM reviews WHERE project_id = $1 AND target = $2 AND round = $3`,
          [req.params.projectId, target.data, round],
        )
      ).rows[0],
    );
    return r ?? reply.code(404).send({ error: "revisão não encontrada" });
  });

  /** What one round of a milestone's tests found. */
  app.get<{ Params: { projectId: string; milestoneId: string; round: string } }>(`${P}/gates/:milestoneId/:round`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const milestone = z.string().uuid().safeParse(req.params.milestoneId);
    const round = z.coerce.number().int().min(1).max(1_000_000).safeParse(req.params.round);
    if (!milestone.success || !round.success) return reply.code(404).send({ error: "revisão não encontrada" });
    const g = await db.tx(req.params.projectId, async (c) =>
      (
        await c.query("SELECT round, overall, cutoff, passed, findings FROM gates WHERE project_id = $1 AND milestone_id = $2 AND round = $3", [
          req.params.projectId,
          milestone.data,
          round.data,
        ])
      ).rows[0],
    );
    return g ?? reply.code(404).send({ error: "revisão não encontrada" });
  });

  /**
   * Makes the project's folder a git repository (with a first commit) before
   * anything runs there, so a folder git cannot use stops the start with a
   * clear reason instead of blocking the construction later. Returns that
   * reason, or null (ready, or the agent is not reachable now: the
   * construction prepares the folder itself then).
   */
  /** True when the project has an agent but no folder of its own there: it does not start or go on. */
  const folderMissing = async (projectId: string) =>
    (
      await db.pool.query(
        `SELECT 1 FROM machine_projects mp JOIN machines m ON m.id = mp.machine_id
          WHERE mp.project_id = $1 AND m.revoked_at IS NULL AND coalesce(mp.path, '') = ''`,
        [projectId],
      )
    ).rowCount! > 0;
  const refuseWithoutFolder = async (projectId: string, reply: FastifyReply) => {
    if (!(await folderMissing(projectId))) return false;
    reply.code(409).send({ error: NO_FOLDER, noFolder: true });
    return true;
  };

  const prepareFolder = async (projectId: string) => {
    const signal = AbortSignal.timeout(120_000);
    try {
      const r = await projectRemote(db, relay, projectId, signal);
      if ("offline" in r) return null;
      const base = await db.tx(projectId, async (c) =>
        (await c.query<{ base: string | null }>("SELECT settings->>'baseBranch' AS base FROM projects WHERE id = $1", [projectId])).rows[0]?.base,
      );
      await withLock(r, r.cwd, () => ensureRepo(r, r.cwd, base || undefined));
      return null;
    } catch (e) {
      return e instanceof GitError ? e.message : null;
    }
  };

  /**
   * What is in the project's folder on its agent, before the lifecycle starts:
   * "empty" (a new project), "existing" (there is code: the page asks whether to
   * start from an idea or take it over) or "unknown" (no agent, or it is offline).
   */
  app.get<Params>(`${P}/lifecycle/workspace`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const projectId = req.params.projectId;
    const found = await db.tx(projectId, async (c) => {
      const p = (await c.query<{ key: string }>("SELECT key FROM projects WHERE id = $1", [projectId])).rows[0];
      const machines = (
        await c.query<{ id: string; path: string | null }>(
          `SELECT m.id, mp.path FROM machine_projects mp JOIN machines m ON m.id = mp.machine_id
            WHERE mp.project_id = $1 AND m.revoked_at IS NULL ORDER BY m.paired_at`,
          [projectId],
        )
      ).rows;
      return { key: p?.key, machine: machines.find((m) => relay.isOnline(m.id)) ?? null, assigned: machines.length > 0 };
    });
    if (!found.key) return reply.code(404).send({ error: "projeto não encontrado" });
    if (!found.machine) return { state: "unknown", reason: found.assigned ? "offline" : "no_agent" };
    if (!found.machine.path) return { state: "unknown", reason: "no_folder" };
    const signal = AbortSignal.timeout(30_000);
    try {
      const machine = relay.machine(found.machine.id, null);
      const ws = await machine.call("workspace", { projectKey: found.key, ...(found.machine.path ? { path: found.machine.path } : {}) }, { signal });
      // A project the dev-kit built: offered to import while the dev-kit is still supported.
      if (devkitImportOpen() && (await hasDevkit({ machine, path: pathFor(ws.platform), signal, cwd: ws.path }))) {
        return { state: "existing", devkit: { until: DEVKIT_IMPORT_LAST_DAY } };
      }
      // A visible folder at the top (src, app...) already says there is a project: one cheap listing.
      const top = await machine.call("folders", { path: ws.path }, { signal }).catch(() => null);
      if (top?.folders.some((f) => !OWN_FOLDERS.has(f))) return { state: "existing" };
      const files = await projectFiles({ machine, cwd: ws.path, path: pathFor(ws.platform), signal }, 1);
      return { state: files.length ? "existing" : "empty" };
    } catch {
      return { state: "unknown", reason: "error" };
    }
  });

  app.post<Params>(`${P}/lifecycle/start`, async (req, reply) => {
    const body = z
      .object({
        // From an idea: the idea itself. Taking over existing code: what to change, optional.
        // operate: maintenance only (issues and hotfixes on existing code, no PRD or plan).
        mode: z.enum(["idea", "existing", "operate"]).optional(),
        idea: z.string().trim().max(20_000).default(""),
        // How much the project decides by itself, 1 to 4; the older two-way presence still works.
        autonomy: z.number().int().min(AUTONOMY_MIN).max(AUTONOMY_MAX).optional(),
        presence: z.enum(["supervised", "unattended"]).optional(),
        preset: z.enum(["prototype", "standard", "premium"]).default("standard"),
        language: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/).default("pt-BR"),
      })
      .safeParse(req.body);
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    if (!body.success || (body.data.mode !== "existing" && body.data.mode !== "operate" && body.data.idea.length < 10)) {
      return reply.code(400).send({ error: "descreva a ideia com pelo menos 10 caracteres" });
    }
    const { presence, autonomy, ...fields } = body.data;
    const data = { ...fields, autonomy: (autonomy ?? autonomyFromPresence(presence)) as Autonomy, idea: body.data.idea || (body.data.mode === "operate" ? OPERATE : TAKE_OVER) };
    if (await refuseWithoutFolder(req.params.projectId, reply)) return;
    const problem = await prepareFolder(req.params.projectId);
    if (problem) return reply.code(409).send({ error: problem });
    if (!(await run(reply, () => engine.start(req.params.projectId, req.user!.id, data)))) return;
    return reply.code(201).send({ ok: true });
  });

  /** Imports a project built with the dev-kit from its `.dev/` folder (offered until DEVKIT_IMPORT_LAST_DAY). */
  app.post<Params>(`${P}/lifecycle/import-devkit`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    if (!devkitImportOpen()) return reply.code(410).send({ error: "A importação de projetos do dev-kit não está mais disponível." });
    const projectId = req.params.projectId;
    if (await refuseWithoutFolder(projectId, reply)) return;
    const remote = await projectRemote(db, relay, projectId, AbortSignal.timeout(120_000)).catch(() => null);
    if (!remote) return reply.code(502).send({ error: "O agente do projeto não respondeu." });
    if ("offline" in remote) return reply.code(409).send({ error: offlineMessage(remote) });
    let imp;
    try {
      if (!(await hasDevkit(remote))) return reply.code(404).send({ error: "A pasta do projeto não tem um projeto do dev-kit." });
      imp = parseDevkit(await readDevkit(remote));
    } catch (e) {
      if (e instanceof DevkitImportError) return reply.code(e.status).send({ error: e.message });
      throw e;
    }
    const problem = await prepareFolder(projectId);
    if (problem) return reply.code(409).send({ error: problem });
    let counts;
    if (!(await run(reply, async () => (counts = await engine.importDevkit(projectId, req.user!.id, imp))))) return;
    return reply.code(201).send({ ok: true, ...counts! });
  });

  app.patch<Params>(`${P}/settings`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    // A command may be a script of several lines.
    const Cmd = z.string().trim().max(MAX_COMMAND).optional();
    const body = z
      .object({
        // The project's name as people see it (the key in addresses does not change).
        name: z.string().trim().min(1).max(120).optional(),
        parallel: z.number().int().min(1).max(MAX_PARALLEL_LIMIT).optional(),
        // run: starts the project's own app (Iniciar on the page).
        commands: z.object({ setup: Cmd, build: Cmd, test: Cmd, run: Cmd }).optional(),
        // Deploy after each approved release. The command itself lives on the machine (autopilot-agent deploy).
        deploy: z.object({ enabled: z.boolean() }).optional(),
        // The branch releases come from and merge into (learned from the repository when not set).
        // Spending limit for the project (0: none); past it no new step starts.
        budget: z.object({ limitUsd: z.number().min(0).max(1_000_000) }).optional(),
        // How much the project decides by itself (1 to 4); presence is the older two-way form.
        autonomy: z.number().int().min(AUTONOMY_MIN).max(AUTONOMY_MAX).optional(),
        presence: z.enum(["supervised", "unattended"]).optional(),
        // Models per kind of work and escalation (Configurações › Modelos).
        strategy: ModelStrategy.optional(),
        // How demanding the reviews and tests are.
        preset: z.enum(["prototype", "standard", "premium"]).optional(),
        // On call: developers may also authorize risky commands and unblock the project.
        oncall: z.boolean().optional(),
        // Releases become pull requests on GitHub and are published by merging them (gh on the machine).
        github: z.object({ enabled: z.boolean() }).optional(),
        // The code index on the agent (explore); on when absent.
        codeSearch: z.object({ enabled: z.boolean() }).optional(),
        // Auto Pilot's own tools instead of bash; on ("strict") when absent.
        tools: z.object({ mode: z.enum(["off", "strict"]) }).optional(),
        // The project's conventions, read and noted by every step (conventions.ts); on when absent.
        conventions: z.object({ enabled: z.boolean() }).optional(),
        // Commands see only the project's folder and the ones freed here; off when absent.
        isolation: IsolationSettings.optional(),
        // "Permitir sempre" rules; the page sends the list without the ones removed.
        allowRules: z.array(AllowRule).max(100).optional(),
        // Empty: the repository's default branch.
        baseBranch: z.union([z.literal(""), z.string().trim().regex(/^[A-Za-z0-9._/-]{1,120}$/).refine((b) => !b.includes("..") && !b.startsWith("-"))]).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const { presence, autonomy, preset, name, ...rest } = body.data;
    const level = autonomy ?? (presence ? autonomyFromPresence(presence) : undefined);
    // A prototype takes a shorter path: once started, it leaves it only by Promover (which writes the specs it skipped).
    // A started project that comes down to Econômico keeps its path and takes only the strategy's values (settings.economy).
    let economy = false;
    if (preset) {
      const cur = await db.tx(req.params.projectId, async (c) => (await c.query("SELECT quality_preset, engine FROM projects WHERE id = $1", [req.params.projectId])).rows[0]);
      if (cur && cur.engine !== "idle" && cur.quality_preset === "prototype" && preset !== "prototype")
        return reply.code(409).send({ error: "o Econômico não muda depois do início: use Passar para Equilibrado" });
      economy = !!cur && cur.engine !== "idle" && cur.quality_preset !== "prototype" && preset === "prototype";
    }
    if (rest.isolation?.enabled && !rest.isolation.auto) {
      // Turned on only where it works: a project that can't run its commands would stop at its next step.
      const on = (await db.tx(req.params.projectId, (c) => c.query("SELECT (settings->'isolation'->>'enabled')::boolean AND NOT settings->'isolation' ? 'auto' AS on FROM projects WHERE id = $1", [req.params.projectId]))).rows[0]?.on;
      const agents = (
        await db.pool.query("SELECT m.info->>'isolate' = 'true' AS able FROM machine_projects mp JOIN machines m ON m.id = mp.machine_id WHERE mp.project_id = $1 AND m.revoked_at IS NULL", [req.params.projectId])
      ).rows;
      if (!on && agents.some((m) => !m.able)) return reply.code(409).send({ error: "O agente deste projeto não consegue isolar os comandos. Atualize o agente; no Linux, ele também precisa do bubblewrap." });
    }
    const settings = await db.tx(req.params.projectId, async (c) => {
      if (level) await c.query("UPDATE projects SET autonomy = $2, presence = $3 WHERE id = $1", [req.params.projectId, level, presenceOf(level)]);
      // Another strategy starts from its ready-made values; adjustments sent with it apply over them.
      if (economy)
        await c.query("UPDATE projects SET settings = settings || jsonb_build_object('economy', true, 'strategy', $2::jsonb) WHERE id = $1", [
          req.params.projectId,
          JSON.stringify(STRATEGIES.prototype),
        ]);
      else if (preset)
        await c.query(
          `UPDATE projects SET quality_preset = $2,
                  settings = CASE WHEN quality_preset::text IS DISTINCT FROM $2::text OR settings ? 'economy' THEN settings - 'strategy' - 'economy' ELSE settings END
            WHERE id = $1`,
          [req.params.projectId, preset],
        );
      if (name) await c.query("UPDATE projects SET name = $2 WHERE id = $1", [req.params.projectId, name]);
      // The commands merge with those saved (the gate learns some of them by itself).
      const r = await c.query(
        `UPDATE projects SET settings = settings || $2::jsonb
                || CASE WHEN $3::jsonb IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('commands', COALESCE(settings->'commands', '{}'::jsonb) || $3::jsonb) END
          WHERE id = $1 RETURNING settings`,
        // A new strategy starts its history again (strategy-advice.ts looks only at what ran under it).
        [req.params.projectId, JSON.stringify({ ...rest, commands: undefined, ...(rest.strategy || preset ? { strategyAt: new Date().toISOString() } : {}) }), rest.commands ? JSON.stringify(rest.commands) : null],
      );
      await audit(c, req.params.projectId, "project.settings", { userId: req.user!.id, target: req.params.projectId, detail: body.data });
      return r.rows[0].settings;
    });
    return settings;
  });

  // ---- automatic course correction of model and effort (course.ts) ----
  app.get<Params>(`${P}/course`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    return db.tx(req.params.projectId, (c) => courseReport(c, req.params.projectId));
  });
  app.put<Params & { Body: unknown }>(`${P}/course`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    const Step = z.number().int().min(1).max(TOP);
    const body = z
      .object({ on: z.boolean(), floor: Step, ceiling: Step, budgetUsd: z.number().min(0).max(1_000_000), up: z.number().int().min(1).max(20), down: z.number().int().min(1).max(50), locked: z.boolean() })
      .partial()
      .strict()
      .safeParse(req.body);
    if (!body.success || (body.data.floor ?? 1) > (body.data.ceiling ?? TOP)) return reply.code(400).send({ error: "dados inválidos" });
    const projectId = req.params.projectId;
    return db.tx(projectId, async (c) => {
      await c.query("SELECT 1 FROM projects WHERE id = $1 FOR UPDATE", [projectId]);
      const { locked, ...set } = body.data;
      const before = await loadCourse(c, projectId);
      const lock = locked === undefined ? {} : { lock: locked ? before.level : null };
      await c.query("UPDATE projects SET settings = jsonb_set(settings, '{course}', COALESCE(settings->'course', '{}'::jsonb) || $2::jsonb) WHERE id = $1", [projectId, JSON.stringify({ ...set, ...lock })]);
      if (locked !== undefined && locked !== !!before.config.lock) await logCourse(c, projectId, null, before.level, before.level, locked ? "locked" : "unlocked");
      await audit(c, projectId, "project.course", { userId: req.user!.id, target: projectId, detail: body.data });
      return courseReport(c, projectId);
    });
  });

  // ---- proposals to raise the model or effort (strategy-advice.ts): the person accepts or turns them down ----
  app.post<Params & { Body: unknown }>(`${P}/advice`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    const body = z.object({ id: z.string().max(100), accept: z.boolean() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const projectId = req.params.projectId;
    const out = await db.tx(projectId, async (c) => {
      const a = (await strategyAdvice(c, projectId)).find((x) => x.id === body.data.id);
      if (!a) return null;
      if (body.data.accept)
        await c.query("UPDATE projects SET settings = settings || jsonb_build_object('strategy', $2::jsonb, 'strategyAt', now()) WHERE id = $1", [projectId, JSON.stringify(a.strategy)]);
      await answerAdvice(c, projectId, a.work, !body.data.accept);
      await audit(c, projectId, body.data.accept ? "strategy.advice_accepted" : "strategy.advice_dismissed", { userId: req.user!.id, target: projectId, detail: { id: a.id, change: a.change } });
      return a;
    });
    if (!out) return reply.code(409).send({ error: "a proposta não vale mais" });
    return { ok: true };
  });

  // ---- calibration when a milestone closes (calibration.ts): the person accepts or turns it down ----
  app.post<Params & { Body: unknown }>(`${P}/calibration`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    const body = z.object({ id: z.string().max(100), accept: z.boolean() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const projectId = req.params.projectId;
    const out = await db.tx(projectId, async (c) => {
      const a = await calibration(c, projectId);
      if (!a || a.id !== body.data.id) return null;
      await answerCalibration(c, projectId, a, body.data.accept);
      await audit(c, projectId, body.data.accept ? "strategy.calibrated" : "strategy.calibration_dismissed", { userId: req.user!.id, target: projectId, detail: { ...a } });
      return a;
    });
    if (!out) return reply.code(409).send({ error: "a proposta não vale mais" });
    return { ok: true };
  });

  // ---- plain-words summaries of dense screens (a small model; best effort) ----
  app.get<{ Params: { projectId: string; kind: string }; Querystring: { ref?: string; detail?: string; lang?: string } }>(`${P}/summary/:kind`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const kind = req.params.kind as SummaryKind;
    if (!(kind in SUMMARY_ASK)) return reply.code(404).send({ error: "resumo desconhecido" });
    if (!summaries) return { text: null };
    const projectId = req.params.projectId;
    const ref = String(req.query.ref ?? "");
    const built = await summaryMaterial(projectId, kind, ref);
    if (!built) return { text: null };
    const payer = (req as Req).user.id;
    // A subagent's line is a label of the interface: written in the reader's language, one short line.
    if (kind === "agent" || kind === "agent_result") {
      const lang = req.query.lang === "en" ? "en" : "pt-BR";
      const language = lang === "en" ? "English" : "Brazilian Portuguese";
      return { text: oneLineOf(await summaries.get(projectId, `${kind}:${ref}:${lang}`, { ask: SUMMARY_ASK[kind], material: built.material, language, style: AGENT_LINE_STYLE(kind, language) }, payer)) };
    }
    // Fields for the card, not text: a reply that is not what was asked counts as none.
    if (kind === "finding") return { text: frameOf(await summaries.get(projectId, `finding:${ref}`, { ask: SUMMARY_ASK.finding, ...built, style: FINDING_STYLE(built.language) }, payer)) };
    const detailed = req.query.detail === "1";
    return { text: await summaries.get(projectId, `${kind}:${ref}${detailed ? ":detail" : ""}`, { ask: SUMMARY_ASK[kind], ...built, detailed, style: kind === "command" ? COMMAND_STYLE(built.language) : undefined }, payer) };
  });

  /** Another question about what "Me explique" explains: the person goes on asking until it is clear. */
  app.post<{ Params: { projectId: string; kind: string } }>(`${P}/summary/:kind/question`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const kind = req.params.kind as SummaryKind;
    if (!(kind in SUMMARY_ASK)) return reply.code(404).send({ error: "resumo desconhecido" });
    const body = z
      .object({ ref: z.string().max(300).default(""), question: z.string().trim().min(2).max(1000), said: z.array(z.object({ q: z.string().max(1000), a: z.string().max(4000) })).max(8).default([]) })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const built = summaries && (await summaryMaterial(req.params.projectId, kind, body.data.ref));
    if (!built) return { text: null };
    return { text: await summaries!.reply(req.params.projectId, { ask: SUMMARY_ASK[kind], ...built }, body.data.said, body.data.question, (req as Req).user.id) };
  });

  /** The data each summary is written from, as text; null when there is nothing to summarize. */
  async function summaryMaterial(projectId: string, kind: SummaryKind, ref: string): Promise<{ material: string; language: string } | null> {
    const p = await db.tx(projectId, async (c) => (await c.query("SELECT engine, engine_note, language FROM projects WHERE id = $1", [projectId])).rows[0]);
    if (!p) return null;
    const language = p.language as string;
    if (kind === "blocked") {
      if (p.engine !== "blocked") return null;
      return db.tx(projectId, async (c) => {
        const tasks = (await c.query("SELECT key, title, blocked_reason FROM tasks WHERE project_id = $1 AND status = 'blocked' ORDER BY seq LIMIT 10", [projectId])).rows;
        const failed = (
          await c.query("SELECT id, type, error FROM steps WHERE project_id = $1 AND state IN ('failed', 'timed_out') ORDER BY created_at DESC LIMIT 1", [projectId])
        ).rows[0];
        const tail = failed
          ? (await c.query("SELECT kind, text FROM step_events WHERE step_id = $1 ORDER BY seq DESC LIMIT 20", [failed.id])).rows.reverse()
          : [];
        return {
          language,
          material: [
            `Why the engine stopped: ${p.engine_note ?? "(no note)"}`,
            tasks.length ? `Blocked tasks:\n${tasks.map((t) => `- ${t.key} ${t.title}: ${t.blocked_reason ?? "?"}`).join("\n")}` : "",
            failed ? `Last failed step (${failed.type}): ${failed.error ?? "?"}` : "",
            tail.length ? `Its last log lines:\n${tail.map((e) => `[${e.kind}] ${String(e.text).slice(0, 600)}`).join("\n")}` : "",
            `Options on the screen: "Continuar" (try again from where it stopped, after fixing the cause), per task "Tentar de novo" with a note, "Já fiz à mão", "Pular", "Resolver conflito" when tasks conflict, and "Resolver alterações" when the project's folder has uncommitted changes (see them, then keep them aside with git stash, commit them, or discard them; the release then goes on by itself).`,
          ]
            .filter(Boolean)
            .join("\n\n"),
        };
      });
    }
    if (kind === "checkpoint") {
      return db.tx(projectId, async (c) => {
        const cp = (await c.query("SELECT stage, kind, summary, options FROM checkpoints WHERE project_id = $1 AND id = $2 AND status = 'open'", [projectId, ref])).rows[0];
        if (!cp) return null;
        const r = cp.kind === "rounds_exhausted" ? await lastRound(c, projectId, cp.stage) : null;
        const findings = (r?.findings ?? []).slice(0, 30);
        const raise = cp.kind === "rounds_exhausted" ? await raiseOffer(c, projectId, cp.stage) : null;
        const found = cp.stage.startsWith("gate:") ? await diagnosisOf(c, projectId, ref) : null;
        const labels = [...(found?.state === "done" ? found.options : []).map((o) => o.label), ...(raise?.model ? ["Subir o modelo"] : []), ...(raise?.effort ? ["Subir o esforço"] : []), ...checkpointOptions(cp.kind, cp.stage).map((o) => o.label)];
        return {
          language,
          material: [
            cp.summary,
            found?.state === "done" ? `Why it does not pass, as the AI found out: ${found.cause}\n${found.options.map((o) => `- "${o.label}": ${o.description}`).join("\n")}` : "",
            r ? `Score ${r.overall} (minimum ${r.cutoff}) after ${r.round} round(s). Dimensions below their minimum: ${r.scores.filter((d) => !d.ok).map((d) => `${d.dimension} ${d.score}/${d.min}`).join(", ") || "none"}.` : "",
            findings.length
              ? `Open findings:\n${findings.map((f) => `- [${f.severity}] ${f.title}${f.detail ? `: ${f.detail.slice(0, 400)}` : ""}`).join("\n")}`
              : "",
            `Options on the screen: ${labels.map((l) => `"${l}"`).join(", ")}.`,
          ]
            .filter(Boolean)
            .join("\n\n"),
        };
      });
    }
    if (kind === "finding") {
      // ref is "<checkpointId>/<findingId>": a finding whose review did not put it as a question.
      const at = ref.indexOf("/");
      if (at < 0) return null;
      return db.tx(projectId, async (c) => {
        const cp = (await c.query("SELECT stage FROM checkpoints WHERE project_id = $1 AND id::text = $2 AND status = 'open' AND kind = 'rounds_exhausted'", [projectId, ref.slice(0, at)])).rows[0];
        const f = cp && (await lastRound(c, projectId, cp.stage))?.findings.find((x) => x.id === ref.slice(at + 1));
        if (!f) return null;
        const options = f.options?.length ? f.options : f.suggestion ? [{ label: f.suggestion, description: "" }] : [];
        return { language, material: [f.title, f.detail, f.section ? `Section: ${f.section}` : "", options.length ? `Options:\n${options.map((o: { label: string; description?: string }) => `- ${o.label}${o.description ? `: ${o.description}` : ""}`).join("\n")}` : ""].filter(Boolean).join("\n\n") };
      });
    }
    if (kind === "command") {
      // ref is "<stepId>/<seq>": the event that called the command.
      const [stepId, seqText] = ref.split("/");
      const seq = Number(seqText);
      if (!stepId || !/^[0-9a-f-]{36}$/.test(stepId) || !Number.isInteger(seq) || seq < 0) return null;
      return db.tx(projectId, async (c) => {
        const s = (await c.query("SELECT type, input FROM steps WHERE project_id = $1 AND id = $2", [projectId, stepId])).rows[0];
        if (!s) return null;
        const e = (await c.query("SELECT text FROM step_events WHERE step_id = $1 AND seq = $2 AND kind = 'tool_use'", [stepId, seq])).rows[0];
        const m = e ? /^(?:#[A-Za-z0-9]{1,8} )?(?:mcp__\w+__)?bash(?:\[([^\]]*)\])?: ([\s\S]*)$/i.exec(String(e.text)) : null;
        if (!m) return null;
        const before = (await c.query("SELECT text FROM step_events WHERE step_id = $1 AND seq < $2 AND kind = 'assistant_text' ORDER BY seq DESC LIMIT 4", [stepId, seq])).rows.reverse();
        const after = (await c.query("SELECT text FROM step_events WHERE step_id = $1 AND seq > $2 AND kind IN ('tool_result', 'stderr') ORDER BY seq LIMIT 3", [stepId, seq])).rows;
        const task = s.input?.task;
        return {
          language,
          material: [
            `Step: ${s.type}${task ? ` — task ${task.key ?? ""} ${task.title ?? ""}\n${String(task.description ?? "").slice(0, 1500)}` : ""}`,
            before.length ? `What the agent said just before:\n${before.map((r) => r.text).join("\n").slice(-3000)}` : "",
            m[1] ? `The agent's own description of the command: ${m[1]}` : "",
            `The command:\n${(m[2] ?? "").slice(0, 12_000)}`,
            after.length ? `What came back:\n${after.map((r) => String(r.text).slice(0, 800)).join("\n")}` : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
        };
      });
    }
    if (kind === "agent" || kind === "agent_result") {
      // ref is "<stepId>/<agentId>": the subagent's id as the step's events carry it ("agent#<id>").
      const [stepId, agentId] = ref.split("/");
      if (!stepId || !/^[0-9a-f-]{36}$/.test(stepId) || !agentId || !/^[A-Za-z0-9]{1,8}$/.test(agentId)) return null;
      return db.tx(projectId, async (c) => {
        const s = (await c.query("SELECT type, input FROM steps WHERE project_id = $1 AND id = $2", [projectId, stepId])).rows[0];
        if (!s) return null;
        const tag = `#${agentId} `;
        const start = (await c.query("SELECT text FROM step_events WHERE step_id = $1 AND kind = 'tool_use' AND text ~ $2 ORDER BY seq LIMIT 1", [stepId, `^(#[A-Za-z0-9]{1,8} )?agent#${agentId}: `])).rows[0];
        const task = s.input?.task;
        const head = `Step: ${s.type}${task ? ` — task ${task.key ?? ""} ${task.title ?? ""}` : ""}${start ? `\nThe subagent's task, as its caller described it: ${String(start.text).replace(/^(#\S+ )?agent#\S+: /, "")}` : ""}`;
        if (kind === "agent") {
          // Its first actions only, so the line is written once and stays the same while it works.
          const first = (await c.query("SELECT text FROM step_events WHERE step_id = $1 AND kind IN ('tool_use', 'assistant_text') AND starts_with(text, $2) ORDER BY seq LIMIT 4", [stepId, tag])).rows;
          if (!start && !first.length) return null;
          return { language: "", material: [head, first.length ? `Its first actions:\n${first.map((r) => `- ${String(r.text).slice(tag.length, tag.length + 400)}`).join("\n")}` : ""].filter(Boolean).join("\n\n") };
        }
        const end = (await c.query("SELECT text FROM step_events WHERE step_id = $1 AND kind = 'tool_result' AND text ~ $2 ORDER BY seq DESC LIMIT 1", [stepId, `^(#[A-Za-z0-9]{1,8} )?agent#${agentId} (ok|falhou)`])).rows[0];
        if (!end) return null;
        const said = (await c.query("SELECT text FROM step_events WHERE step_id = $1 AND kind = 'assistant_text' AND starts_with(text, $2) ORDER BY seq DESC LIMIT 2", [stepId, tag])).rows.reverse();
        const failed = /^(#\S+ )?agent#\S+ falhou/.test(String(end.text));
        return {
          language: "",
          material: [
            head,
            failed ? `It failed: ${String(end.text).replace(/^(#\S+ )?agent#\S+ falhou:?\s*/, "").slice(0, 1500)}` : "It finished.",
            said.length ? `Its final message:\n${said.map((r) => String(r.text).slice(tag.length)).join("\n").slice(-6000)}` : "",
          ].filter(Boolean).join("\n\n"),
        };
      });
    }
    if (kind === "ask") {
      const [stepId, askId] = ref.split("/");
      if (!stepId || !askId || !/^[0-9a-f-]{36}$/.test(stepId)) return null;
      return db.tx(projectId, async (c) => {
        const a = (await c.query("SELECT kind, payload FROM step_asks WHERE project_id = $1 AND step_id = $2 AND ask_id = $3 AND answered_at IS NULL", [projectId, stepId, askId])).rows[0];
        if (!a) return null;
        const s = (await c.query("SELECT type, input FROM steps WHERE id = $1", [stepId])).rows[0];
        const recent = (await c.query("SELECT text FROM step_events WHERE step_id = $1 AND kind = 'assistant_text' ORDER BY seq DESC LIMIT 6", [stepId])).rows.reverse();
        const task = s?.input?.task;
        const payload = a.payload as { questions?: { question: string; options: { label: string; description?: string }[] }[]; tool?: string; detail?: string; risk?: { title: string; command?: string } };
        return {
          language,
          material: [
            `Step: ${s?.type ?? "?"}${task ? ` — task ${task.key ?? ""} ${task.title ?? ""}\n${String(task.description ?? "").slice(0, 1500)}` : ""}`,
            recent.length ? `What the agent said just before:\n${recent.map((e) => e.text).join("\n").slice(-4000)}` : "",
            a.kind === "permission"
              ? [`Permission asked for tool "${payload.tool}":\n${String(payload.detail ?? "").slice(0, 6000)}`, payload.risk ? `Flagged risk: ${payload.risk.title}${payload.risk.command ? ` (${payload.risk.command})` : ""}` : "", `Options on the screen: "Permitir", "Negar" (the agent is told it was denied and tries another way).`].filter(Boolean).join("\n")
              : `Questions:\n${(payload.questions ?? []).map((q) => `- ${q.question}\n${q.options.map((o) => `  * ${o.label}${o.description ? `: ${o.description}` : ""}`).join("\n")}`).join("\n")}\nThe person can also answer in their own words.`,
          ]
            .filter(Boolean)
            .join("\n\n"),
        };
      });
    }
    // conflict: ref is the task key
    if (!/^T-[0-9]{3,7}$/.test(ref)) return null;
    const t = await conflictBranches(projectId, ref);
    if (!t) return null;
    const info = await db.tx(projectId, async (c) => (await c.query("SELECT title, description FROM tasks WHERE project_id = $1 AND key = $2", [projectId, ref])).rows[0]);
    const remote = await projectRemote(db, relay, projectId, AbortSignal.timeout(60_000)).catch(() => null);
    if (!remote || "offline" in remote) return null;
    const conflict = await readConflict(remote, remote.cwd, `release/R${t.seq}`, `task/${ref}`).catch(() => null);
    if (!conflict || !conflict.files.length) return null;
    const parts = conflict.files.map((f) => {
      if (f.kind !== "content" || !f.segments) return `File ${f.path}: ${f.ours ? "kept" : "deleted"} by what is already merged, ${f.theirs ? "kept" : "deleted"} by this task.`;
      const hunks = f.segments
        .filter((s) => !("same" in s))
        .map((s: any) => `<already_merged>\n${s.ours.join("\n")}\n</already_merged>\n<this_task>\n${s.theirs.join("\n")}\n</this_task>`);
      return `File ${f.path}:\n${hunks.join("\n")}`;
    });
    return {
      language,
      material: [
        `This task: ${ref} ${info?.title ?? ""}${info?.description ? `\n${String(info.description).slice(0, 800)}` : ""}`,
        parts.join("\n\n"),
        `Options on the screen: "Escolher o que fica" (pick, stretch by stretch), "Refazer a tarefa" (Claude redoes it on top of what is merged), "Descartar esta tarefa".`,
      ].join("\n\n"),
    };
  }

  // ---- changes: what a task or a release changed in the code ----
  app.get<{ Params: { projectId: string; key: string } }>(`${P}/tasks/:key/changes`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    if (!/^T-[0-9]{3,7}$/.test(req.params.key)) return reply.code(404).send({ error: "tarefa não encontrada" });
    const t = await db.tx(req.params.projectId, async (c) =>
      (
        await c.query(
          `SELECT t.key, t.title, t.status, t.summary, t.commit, t.files, t.diff, r.seq AS "releaseSeq"
             FROM tasks t JOIN milestones m ON m.id = t.milestone_id LEFT JOIN releases r ON r.id = m.release_id
            WHERE t.project_id = $1 AND t.key = $2`,
          [req.params.projectId, req.params.key],
        )
      ).rows[0],
    );
    if (!t) return reply.code(404).send({ error: "tarefa não encontrada" });
    const { releaseSeq, ...task } = t;
    if (task.commit || task.status !== "doing") return task;
    // Still being built: what its copy holds right now, saved or not.
    const remote = await projectRemote(db, relay, req.params.projectId, AbortSignal.timeout(60_000)).catch(() => null);
    if (!remote || "offline" in remote) return task;
    const dir = worktreeDir(remote, remote.cwd, task.key);
    try {
      if (!(await remote.machine.call("stat", { path: dir })).exists) return task;
      const now = await folderChanges(remote, dir, await taskStart(remote, dir, releaseSeq), { live: true, max: MAX_DIFF });
      return { ...task, files: now.files.map((f) => f.path), diff: now.diff, live: true };
    } catch {
      return task;
    }
  });

  /** A release's changes, read live from the project's agent: base...release while it is open, the merge once it is out. */
  app.get<{ Params: { projectId: string; releaseId: string } }>(`${P}/releases/:releaseId/changes`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    if (!z.string().uuid().safeParse(req.params.releaseId).success) return reply.code(404).send({ error: "release não encontrada" });
    const rel = await db.tx(req.params.projectId, async (c) =>
      (
        await c.query(
          `SELECT r.seq, r.status, r.main_commit, p.settings->>'baseBranch' AS base
             FROM releases r JOIN projects p ON p.id = r.project_id WHERE r.id = $1 AND r.project_id = $2`,
          [req.params.releaseId, req.params.projectId],
        )
      ).rows[0],
    );
    if (!rel) return reply.code(404).send({ error: "release não encontrada" });
    const remote = await projectRemote(db, relay, req.params.projectId, AbortSignal.timeout(60_000)).catch(() => null);
    if (!remote) return reply.code(409).send({ error: "Não foi possível falar com o agente do projeto." });
    if ("offline" in remote) return reply.code(409).send({ error: offlineMessage(remote) });
    try {
      let range: string;
      if (rel.main_commit) range = `${rel.main_commit}^1..${rel.main_commit}`;
      else {
        const base = await resolveBase(remote, remote.cwd, rel.base || undefined);
        range = `${base}...release/R${rel.seq}`;
      }
      return { diff: await diff(remote, remote.cwd, range, MAX_DIFF) };
    } catch (e) {
      if (e instanceof GitError) return reply.code(409).send({ error: "As mudanças ainda não existem no repositório." });
      throw e;
    }
  });

  /** A person steers one task: try again with a note, done by hand, skip, edit or put first. */
  app.post<{ Params: { projectId: string; key: string } }>(`${P}/tasks/:key/action`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "run_steps"))) return;
    const body = z
      .object({
        action: z.enum(["retry", "done", "skip", "edit", "prioritize"]),
        note: z.string().max(20_000).optional(),
        title: z.string().trim().min(3).max(300).optional(),
        description: z.string().max(8000).optional(),
        acceptance: z.array(z.string().trim().min(1).max(1000)).max(30).optional(),
      })
      .safeParse(req.body);
    if (!body.success || !/^T-[0-9]{3,7}$/.test(req.params.key)) return reply.code(400).send({ error: "dados inválidos" });
    if (!(await run(reply, () => engine.taskAction(req.params.projectId, req.params.key, req.user!.id, body.data)))) return;
    return { ok: true };
  });

  /** A blocked task's branches: where it is integrated and its own. */
  const conflictBranches = async (projectId: string, key: string) =>
    db.tx(projectId, async (c) =>
      (
        await c.query<{ title: string; status: string; seq: number }>(
          `SELECT t.title, t.status, r.seq FROM tasks t JOIN milestones m ON m.id = t.milestone_id JOIN releases r ON r.id = m.release_id
            WHERE t.project_id = $1 AND t.key = $2`,
          [projectId, key],
        )
      ).rows[0],
    );

  /**
   * Why a task could not be integrated, side by side: for each file in
   * conflict, what is already integrated, what the task did and (when known)
   * the code both started from. Read live from the project's agent.
   */
  app.get<{ Params: { projectId: string; key: string } }>(`${P}/tasks/:key/conflict`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    if (!/^T-[0-9]{3,7}$/.test(req.params.key)) return reply.code(404).send({ error: "tarefa não encontrada" });
    const t = await conflictBranches(req.params.projectId, req.params.key);
    if (!t) return reply.code(404).send({ error: "tarefa não encontrada" });
    const remote = await projectRemote(db, relay, req.params.projectId, AbortSignal.timeout(60_000)).catch(() => null);
    if (!remote) return reply.code(409).send({ error: "Não foi possível falar com o agente do projeto." });
    if ("offline" in remote) return reply.code(409).send({ error: offlineMessage(remote) });
    try {
      return await readConflict(remote, remote.cwd, `release/R${t.seq}`, `task/${req.params.key}`);
    } catch (e) {
      if (e instanceof GitError) return reply.code(409).send({ error: "As mudanças desta tarefa não estão mais no repositório. Peça para refazer a tarefa." });
      throw e;
    }
  });

  /** Integrates a blocked task with a person's choice for each file in conflict; the task is then done. */
  app.post<{ Params: { projectId: string; key: string } }>(`${P}/tasks/:key/resolve`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "run_steps"))) return;
    const sha = z.string().regex(/^[0-9a-f]{40,64}$/);
    const path = z.string().min(1).max(4096).refine((p) => !p.split("/").includes("..") && !p.startsWith("/"));
    const body = z
      .object({
        target: sha,
        source: sha,
        files: z
          .array(z.union([z.object({ path, content: z.string().max(2_000_000) }), z.object({ path, take: z.enum(["ours", "theirs"]) })]))
          .max(200),
      })
      .safeParse(req.body);
    if (!body.success || !/^T-[0-9]{3,7}$/.test(req.params.key)) return reply.code(400).send({ error: "dados inválidos" });
    const key = req.params.key;
    const t = await conflictBranches(req.params.projectId, key);
    if (!t) return reply.code(404).send({ error: "tarefa não encontrada" });
    if (t.status !== "blocked") return reply.code(409).send({ error: "A tarefa não está mais bloqueada." });
    const remote = await projectRemote(db, relay, req.params.projectId, AbortSignal.timeout(120_000)).catch(() => null);
    if (!remote) return reply.code(409).send({ error: "Não foi possível falar com o agente do projeto." });
    if ("offline" in remote) return reply.code(409).send({ error: offlineMessage(remote) });
    let merge;
    try {
      merge = await resolveConflict(remote, remote.cwd, {
        target: `release/R${t.seq}`,
        source: `task/${key}`,
        expect: { target: body.data.target, source: body.data.source },
        choices: body.data.files,
        message: `Integra ${key}: ${t.title} (conflito resolvido por ${req.user!.name || req.user!.email})`,
        name: `resolve-${key}`,
      });
    } catch (e) {
      if (e instanceof GitError) return reply.code(409).send({ error: `Não deu para integrar: ${e.message}. Abra o conflito de novo.` });
      throw e;
    }
    if (!(await run(reply, () => engine.taskAction(req.params.projectId, key, req.user!.id, { action: "resolved", merge: { ...merge, diff: merge.patch } })))) return;
    // The task's work is in the release now: its branch would only pile up.
    await withLock(remote, remote.cwd, () => deleteBranches(remote, remote.cwd, [`task/${key}`])).catch(() => {});
    return { ok: true };
  });

  /** Uncommitted changes in the project's folder (they block publishing a release), read live from its agent. */
  app.get<Params>(`${P}/checkout`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const remote = await projectRemote(db, relay, req.params.projectId, AbortSignal.timeout(60_000)).catch(() => null);
    if (!remote) return reply.code(409).send({ error: "Não foi possível falar com o agente do projeto." });
    if ("offline" in remote) return reply.code(409).send({ error: offlineMessage(remote) });
    try {
      return await checkoutChanges(remote, remote.cwd, MAX_DIFF);
    } catch (e) {
      if (e instanceof GitError) return reply.code(409).send({ error: e.message });
      throw e;
    }
  });

  /** A person's choice for those changes, done by the agent: commit, stash or discard. Then the project goes on. */
  app.post<Params>(`${P}/checkout`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "resume"))) return;
    const path = z.string().min(1).max(4096).refine((p) => !p.split("/").includes("..") && !p.startsWith("/") && !p.startsWith("-"));
    const body = z
      .object({ action: z.enum(["commit", "stash", "discard"]), files: z.array(path).min(1).max(5000), message: z.string().trim().max(500).optional() })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const remote = await projectRemote(db, relay, req.params.projectId, AbortSignal.timeout(120_000)).catch(() => null);
    if (!remote) return reply.code(409).send({ error: "Não foi possível falar com o agente do projeto." });
    if ("offline" in remote) return reply.code(409).send({ error: offlineMessage(remote) });
    const who = req.user!.name || req.user!.email;
    const message =
      body.data.message || (body.data.action === "commit" ? `Alterações da pasta do projeto (salvas por ${who} no Auto Pilot)` : `Auto Pilot: guardado por ${who} antes de continuar`);
    try {
      await withLock(remote, remote.cwd, () => settleCheckout(remote, remote.cwd, { action: body.data.action, files: body.data.files, message }));
    } catch (e) {
      if (e instanceof GitError) return reply.code(409).send({ error: `Não deu: ${e.message}. Abra as alterações de novo.` });
      throw e;
    }
    await db.tx(req.params.projectId, (c) =>
      audit(c, req.params.projectId, "checkout.settled", { userId: req.user!.id, target: req.params.projectId, detail: { action: body.data.action, files: body.data.files.slice(0, 50) } }),
    );
    const blocked = await db.tx(req.params.projectId, async (c) => (await c.query("SELECT engine FROM projects WHERE id = $1", [req.params.projectId])).rows[0]?.engine === "blocked");
    if (blocked && !(await run(reply, () => engine.resume(req.params.projectId, req.user!.id)))) return;
    return { ok: true, resumed: blocked };
  });

  // ---- the base branch against the remote: see where it stands, update, join, send ----
  const repoContext = async (projectId: string, reply: FastifyReply, timeoutMs = 120_000) => {
    const remote = await projectRemote(db, relay, projectId, AbortSignal.timeout(timeoutMs)).catch(() => null);
    if (!remote) return void reply.code(409).send({ error: "Não foi possível falar com o agente do projeto." });
    if ("offline" in remote) return void reply.code(409).send({ error: offlineMessage(remote) });
    const saved = await db.tx(projectId, async (c) => (await c.query<{ base: string | null }>("SELECT settings->>'baseBranch' AS base FROM projects WHERE id = $1", [projectId])).rows[0]?.base);
    return { remote, base: saved || (await detectBase(remote, remote.cwd)) };
  };
  const repoFailed = (reply: FastifyReply, e: unknown) => {
    if (e instanceof DirtyCheckoutError) return reply.code(409).send({ error: "A pasta do projeto tem alterações não salvas.", dirty: true });
    if (e instanceof GitError) return reply.code(409).send({ error: e.message.charAt(0).toUpperCase() + e.message.slice(1) });
    throw e;
  };
  const repoAudit = (projectId: string, userId: string, action: string, detail: Record<string, unknown>) =>
    db.tx(projectId, (c) => audit(c, projectId, `repo.${action}`, { userId, target: projectId, detail }));
  const who = (req: Req) => req.user!.name || req.user!.email;

  /** Where the base branch stands against the remote; reads the remote at most every five minutes (`?refresh=1`: now). */
  app.get<Params & { Querystring: { refresh?: string } }>(`${P}/repo`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const ctx = await repoContext(req.params.projectId, reply, 90_000);
    if (!ctx) return;
    try {
      return await repoStatus(ctx.remote, ctx.remote.cwd, { key: req.params.projectId, base: ctx.base, refresh: req.query.refresh === "1" });
    } catch (e) {
      return repoFailed(reply, e);
    }
  });

  /** The branches that can be picked as the base, and the one used when none is picked. */
  app.get<Params>(`${P}/repo/branches`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const ctx = await repoContext(req.params.projectId, reply, 30_000);
    if (!ctx) return;
    return listBranches(ctx.remote, ctx.remote.cwd);
  });

  // ---- the Git page: the checkout, branches, tags and stashes; the history with its graph; one commit ----
  /** Where the checkout stands and every branch. `{ repo: false }` when the folder is not a repository yet. */
  app.get<Params>(`${P}/git`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const ctx = await repoContext(req.params.projectId, reply, 60_000);
    if (!ctx) return;
    try {
      const o = await gitOverview(ctx.remote, ctx.remote.cwd, ctx.base);
      if (!o) return { repo: false };
      // How many of Auto Pilot's branches a clean-up would delete now.
      const keepReleases = await openReleaseBranches(req.params.projectId);
      const prunable = (await pruneOwnBranches(ctx.remote, ctx.remote.cwd, { base: ctx.base, keepReleases, dryRun: true }).catch(() => [])).length;
      return { repo: true, ...o, prunable };
    } catch (e) {
      return repoFailed(reply, e);
    }
  });

  /** The history, newest first, with each commit's parents (`ref`: one branch or tag; none: all). */
  app.get<Params & { Querystring: { ref?: string; skip?: string; limit?: string } }>(`${P}/git/log`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const q = z
      .object({ ref: z.string().regex(LOG_REF).optional(), skip: z.coerce.number().int().min(0).max(1_000_000).default(0), limit: z.coerce.number().int().min(1).max(2000).default(150) })
      .safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: "Filtro inválido." });
    const ctx = await repoContext(req.params.projectId, reply, 60_000);
    if (!ctx) return;
    try {
      return await gitLog(ctx.remote, ctx.remote.cwd, q.data);
    } catch (e) {
      if (e instanceof GitError && /unknown revision|bad revision|ambiguous argument/i.test(e.message)) return reply.code(404).send({ error: "Esta branch não existe mais." });
      return repoFailed(reply, e);
    }
  });

  /** One commit: its whole message and what it changed. */
  app.get<Params & { Params: { hash: string } }>(`${P}/git/commits/:hash`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const hash = (req.params as { hash: string }).hash;
    if (!/^[0-9a-f]{7,64}$/.test(hash)) return reply.code(400).send({ error: "Commit inválido." });
    const ctx = await repoContext(req.params.projectId, reply, 60_000);
    if (!ctx) return;
    try {
      return await gitCommit(ctx.remote, ctx.remote.cwd, hash, MAX_DIFF);
    } catch (e) {
      if (e instanceof GitError && /unknown revision|bad object|bad revision|ambiguous argument/i.test(e.message)) return reply.code(404).send({ error: "Este commit não está no repositório." });
      return repoFailed(reply, e);
    }
  });

  /** Releases still open: their branch stays even when it has nothing of its own yet. */
  const openReleaseBranches = async (projectId: string) =>
    new Set(
      (await db.tx(projectId, (c) => c.query<{ seq: number }>("SELECT seq FROM releases WHERE project_id = $1 AND main_commit IS NULL", [projectId]))).rows.map(
        (r) => `release/R${r.seq}`,
      ),
    );

  /** Deletes Auto Pilot's branches that were already integrated (tasks in their release, published releases in the base). */
  app.post<Params>(`${P}/git/prune`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "resume"))) return;
    const ctx = await repoContext(req.params.projectId, reply);
    if (!ctx) return;
    try {
      const keepReleases = await openReleaseBranches(req.params.projectId);
      const gone = await withLock(ctx.remote, ctx.remote.cwd, () => pruneOwnBranches(ctx.remote, ctx.remote.cwd, { base: ctx.base, keepReleases }));
      if (gone.length) await repoAudit(req.params.projectId, req.user!.id, "prune", { count: gone.length, branches: gone.slice(0, 50) });
      return { deleted: gone.length };
    } catch (e) {
      return repoFailed(reply, e);
    }
  });

  /** Ends an operation git stopped half way in the folder (merge, rebase, cherry-pick, revert), keeping the files as they are. */
  app.post<Params>(`${P}/git/operation/quit`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "resume"))) return;
    const body = z.object({ operation: z.enum(["merge", "rebase", "cherry-pick", "revert"]) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const ctx = await repoContext(req.params.projectId, reply);
    if (!ctx) return;
    try {
      await withLock(ctx.remote, ctx.remote.cwd, () => quitOperation(ctx.remote, ctx.remote.cwd, body.data.operation));
      await repoAudit(req.params.projectId, req.user!.id, "quit", body.data);
      return { ok: true };
    } catch (e) {
      return repoFailed(reply, e);
    }
  });

  /** A new branch from a branch, remote branch or tag; `checkout`: the project's folder moves to it. */
  app.post<Params>(`${P}/git/branches`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "resume"))) return;
    const body = z.object({ name: z.string().trim().regex(NEW_BRANCH), from: z.string().regex(LOG_REF), checkout: z.boolean().default(false) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "Nome de branch inválido." });
    const ctx = await repoContext(req.params.projectId, reply);
    if (!ctx) return;
    try {
      await withLock(ctx.remote, ctx.remote.cwd, () => createBranch(ctx.remote, ctx.remote.cwd, body.data));
      await repoAudit(req.params.projectId, req.user!.id, "branch", body.data);
      return { ok: true, name: body.data.name };
    } catch (e) {
      return repoFailed(reply, e);
    }
  });

  /** Brings the remote's commits into the base, by fast-forward only. */
  app.post<Params>(`${P}/repo/pull`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "resume"))) return;
    const ctx = await repoContext(req.params.projectId, reply);
    if (!ctx) return;
    try {
      const r = await pullBase(ctx.remote, ctx.remote.cwd, req.params.projectId, ctx.base);
      await repoAudit(req.params.projectId, req.user!.id, "pull", { base: ctx.base, ...r });
      return r;
    } catch (e) {
      return repoFailed(reply, e);
    }
  });

  /** Joins the local base and the remote's with a merge (no rebase); on conflict nothing changes and the person picks what stays. */
  app.post<Params>(`${P}/repo/merge`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "resume"))) return;
    const ctx = await repoContext(req.params.projectId, reply);
    if (!ctx) return;
    try {
      const r = await mergeBase(ctx.remote, ctx.remote.cwd, req.params.projectId, ctx.base, who(req as Req));
      if (!r.conflict) await repoAudit(req.params.projectId, req.user!.id, "merge", { base: ctx.base, commit: r.commit });
      return { conflict: r.conflict };
    } catch (e) {
      return repoFailed(reply, e);
    }
  });

  /** The conflict between the local base and the remote's, side by side. */
  app.get<Params>(`${P}/repo/conflict`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const ctx = await repoContext(req.params.projectId, reply);
    if (!ctx) return;
    try {
      return await baseConflict(ctx.remote, ctx.remote.cwd, ctx.base);
    } catch (e) {
      return repoFailed(reply, e);
    }
  });

  /** Joins both sides with a person's choice for each file in conflict. */
  app.post<Params>(`${P}/repo/resolve`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "resume"))) return;
    const sha = z.string().regex(/^[0-9a-f]{40,64}$/);
    const path = z.string().min(1).max(4096).refine((p) => !p.split("/").includes("..") && !p.startsWith("/"));
    const body = z
      .object({
        target: sha,
        source: sha,
        files: z.array(z.union([z.object({ path, content: z.string().max(2_000_000) }), z.object({ path, take: z.enum(["ours", "theirs"]) })])).max(200),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const ctx = await repoContext(req.params.projectId, reply);
    if (!ctx) return;
    try {
      const r = await resolveBaseConflict(ctx.remote, ctx.remote.cwd, {
        base: ctx.base,
        expect: { target: body.data.target, source: body.data.source },
        choices: body.data.files,
        who: who(req as Req),
      });
      await repoAudit(req.params.projectId, req.user!.id, "merge", { base: ctx.base, commit: r.commit, files: body.data.files.map((f) => f.path).slice(0, 50) });
      return { ok: true };
    } catch (e) {
      return repoFailed(reply, e);
    }
  });

  /** Sends the base and its release tags to the remote (never forced). A push is a risky command: the click is the person's approval. */
  app.post<Params>(`${P}/repo/push`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "authorize_sensitive"))) return;
    const ctx = await repoContext(req.params.projectId, reply);
    if (!ctx) return;
    try {
      await pushBase(ctx.remote, ctx.remote.cwd, req.params.projectId, ctx.base);
      await repoAudit(req.params.projectId, req.user!.id, "push", { base: ctx.base });
      return { ok: true };
    } catch (e) {
      return repoFailed(reply, e);
    }
  });

  /** A person edits a document by hand (a new version). */
  app.put<{ Params: { projectId: string; kind: string } }>(`${P}/artifacts/:kind`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "edit_specs"))) return;
    const kind = DocKind.safeParse(req.params.kind);
    const body = z.object({ title: z.string().max(200).optional(), content: z.string().trim().min(1).max(400_000) }).safeParse(req.body);
    if (!kind.success || kind.data === "plan" || kind.data === "mockup") return reply.code(404).send({ error: "documento não encontrado" });
    if (!body.success) return reply.code(400).send({ error: "o documento não pode ficar vazio" });
    let version = 0;
    if (!(await run(reply, async () => (version = await engine.editDoc(req.params.projectId, kind.data, req.user!.id, body.data))))) return;
    return { version };
  });

  /** The release's pull request as GitHub sees it now: state, checks and review. */
  app.get<{ Params: { projectId: string; releaseId: string } }>(`${P}/releases/:releaseId/pr`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    if (!z.string().uuid().safeParse(req.params.releaseId).success) return reply.code(404).send({ error: "release não encontrada" });
    const pr = await db.tx(req.params.projectId, async (c) =>
      (await c.query("SELECT pr FROM releases WHERE id = $1 AND project_id = $2", [req.params.releaseId, req.params.projectId])).rows[0]?.pr as { number: number } | undefined,
    );
    if (!pr) return reply.code(404).send({ error: "a release não tem PR" });
    const remote = await projectRemote(db, relay, req.params.projectId, AbortSignal.timeout(60_000)).catch(() => null);
    if (!remote) return reply.code(409).send({ error: "Não foi possível falar com o agente do projeto." });
    if ("offline" in remote) return reply.code(409).send({ error: offlineMessage(remote) });
    try {
      return await prStatus(remote, remote.cwd, pr.number);
    } catch (e) {
      if (e instanceof GitHubError) return reply.code(409).send({ error: e.message });
      throw e;
    }
  });

  /** A change asked from a task's diff: a fix task in the release being built. */
  app.post<{ Params: { projectId: string; key: string } }>(`${P}/tasks/:key/adjust`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "run_steps"))) return;
    const body = z.object({ note: z.string().trim().min(3).max(20_000) }).safeParse(req.body);
    if (!body.success || !/^T-[0-9]{3,7}$/.test(req.params.key)) return reply.code(400).send({ error: "descreva o ajuste" });
    let out: unknown;
    if (!(await run(reply, async () => (out = await engine.adjustTask(req.params.projectId, req.params.key, req.user!.id, body.data.note))))) return;
    return reply.code(201).send(out);
  });

  /** "Diga ao Pilot o que fazer": a person's own request, built as a task like any other. */
  app.post<Params>(`${P}/instructions`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "run_steps"))) return;
    const body = z.object({ text: z.string().trim().min(3).max(20_000) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "diga ao Cap. Tom o que fazer" });
    let out: unknown;
    if (!(await run(reply, async () => (out = await engine.instruct(req.params.projectId, req.user!.id, body.data.text))))) return;
    return reply.code(201).send(out);
  });

  /** A message in the Pilot box: a one-off step in the project's folder, answered in the box. */
  app.post<Params>(`${P}/chat`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "run_steps"))) return;
    const body = z.object({ text: z.string().trim().min(2).max(20_000), language: z.string().max(10).optional() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "escreva a mensagem para o Cap. Tom" });
    let out: unknown;
    if (!(await run(reply, async () => (out = await engine.chat(req.params.projectId, req.user!.id, body.data.text, body.data.language))))) return;
    return reply.code(201).send(out);
  });

  /** This person's conversation in the Pilot box, since their last "Nova conversa" (oldest first). */
  app.get<Params>(`${P}/chat`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    return db.tx(req.params.projectId, async (c) => {
      const ids = (
        await c.query(
          `SELECT id FROM steps WHERE project_id = $1 AND stage = 'pilot_chat' AND created_by = $2 AND created_at > ${CHAT_START}
            ORDER BY created_at DESC LIMIT 20`,
          [req.params.projectId, req.user!.id],
        )
      ).rows;
      const items = [];
      for (const r of ids.reverse()) {
        const st = await loadStep(c, r.id, EVENT_TAIL_LIST);
        if (st) items.push({ ...st, live: relay.liveInfo(st.stepId, st.machineId) });
      }
      return { items };
    });
  });

  /** "Nova conversa": the next message starts without the earlier ones. */
  app.post<Params>(`${P}/chat/clear`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "run_steps"))) return;
    if (!(await run(reply, () => engine.clearChat(req.params.projectId, req.user!.id)))) return;
    return { ok: true };
  });

  /** "Novo pedido": the next round of the interview (questions with options), or the finished card to review. */
  app.post<Params>(`${P}/issues/interview`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "comment"))) return;
    const body = IntakeInput.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "descreva o pedido em pelo menos 10 letras" });
    if (!intake) return reply.code(409).send({ error: "O Cap. Tom não está disponível neste servidor." });
    try {
      return await intake.next(req.params.projectId, req.user!.id, body.data);
    } catch (e) {
      if (e instanceof IntakeError) return reply.code(e.status).send({ error: e.message });
      throw e;
    }
  });

  // ---- issues (phase 4) ----
  app.post<Params>(`${P}/issues`, async (req, reply) => {
    const r = await guard(req as Req, reply, "comment");
    if (!r) return;
    const body = z
      .object({
        title: z.string().trim().min(3).max(300),
        description: z.string().max(20_000).default(""),
        kind: z.enum(["bug", "improvement", "change"]),
        severity: z.enum(["critical", "high", "medium", "low"]).optional(),
        class: z.enum(["expedite", "current", "standard", "intangible", "change"]).optional(),
        requirements: Requirements.optional(),
        /** The questions of the interview behind it, and how many took the suggestion. */
        asked: z.object({ n: z.number().int().min(1).max(40), suggested: z.number().int().min(0).max(40) }).refine((a) => a.suggested <= a.n).optional(),
        images: z.array(z.uuid()).max(MAX_IMAGES).optional(),
        ideaId: z.uuid().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    // A list with gaps is as good as none: the analyst looks at the request itself.
    const prototype = body.data.requirements && (await db.tx(req.params.projectId, (c) => c.query("SELECT quality_preset = 'prototype' AS yes FROM projects WHERE id = $1", [req.params.projectId]))).rows[0]?.yes;
    if (body.data.requirements && !complete(body.data.requirements, prototype)) delete body.data.requirements;
    // Only who manages the project may pick the class; others get dev-kit's proposal.
    if (body.data.class && !canProject(r.admin, r.roles, "manage_project")) return reply.code(403).send({ error: "só quem gerencia o projeto escolhe a classe" });
    const { asked, ...asks } = body.data;
    let issue: { id: string; kind: string } | undefined;
    if (!(await run(reply, async () => (issue = await engine.reportIssue(req.params.projectId, req.user!.id, asks))))) return;
    if (asked) await db.tx(req.params.projectId, (c) => audit(c, req.params.projectId, "questions.answered", { userId: req.user!.id, target: issue!.id, detail: asked }));
    // Nobody waits for it: the bug already has the last release as its origin until the model says better.
    if (haiku && issue?.kind === "bug") void suggestOrigin({ db, credentials, haiku }, req.params.projectId, req.user!.id, issue.id).catch((e) => app.log.warn(e, "bug origin not suggested"));
    return reply.code(201).send(issue);
  });

  /** What was missing in a request, answered by who asked for it or who manages the project. `again`: the analyst looks once more. */
  app.post<{ Params: { projectId: string; issueId: string } }>(`${P}/issues/:issueId/requirements`, async (req, reply) => {
    const r = await guard(req as Req, reply, "comment");
    if (!r) return;
    const { projectId, issueId } = req.params;
    const body = z.union([z.object({ answers: z.record(z.string(), z.string().max(5000)) }), z.object({ again: z.literal(true) })]).safeParse(req.body);
    if (!body.success || !z.string().uuid().safeParse(issueId).success) return reply.code(400).send({ error: "dados inválidos" });
    const issue = (await db.tx(projectId, (c) => c.query("SELECT reported_by FROM issues WHERE id = $1 AND project_id = $2", [issueId, projectId]))).rows[0];
    if (!issue) return reply.code(404).send({ error: "issue não encontrada" });
    if (issue.reported_by !== req.user!.id && !canProject(r.admin, r.roles, "manage_project")) return reply.code(403).send({ error: "só quem pediu ou quem gerencia o projeto responde" });
    if ("again" in body.data) {
      analyst?.retry(projectId, issueId);
      return reply.code(202).send({ ok: true });
    }
    const { answers } = body.data;
    let opened: string | null = null;
    if (!(await run(reply, async () => (opened = await engine.answerRequirements(projectId, issueId, req.user!.id, answers))))) return;
    return { ok: true, opened };
  });

  app.patch<{ Params: { projectId: string; issueId: string } }>(`${P}/issues/:issueId`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    const body = z
      .object({ class: z.enum(["expedite", "current", "standard", "intangible", "change"]).optional(), reject: z.boolean().optional() })
      .safeParse(req.body);
    if (!body.success || !z.string().uuid().safeParse(req.params.issueId).success) return reply.code(400).send({ error: "dados inválidos" });
    if (!(await run(reply, () => engine.reclassify(req.params.projectId, req.params.issueId, req.user!.id, body.data)))) return;
    return { ok: true };
  });

  app.post<Params>(`${P}/maintenance`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    if (!(await run(reply, () => engine.openMaintenance(req.params.projectId, req.user!.id)))) return;
    return reply.code(201).send({ ok: true });
  });

  // ---- planning by hand (the Backlog board) ----
  const Seq = z.coerce.number().int().min(1).max(1_000_000);
  const MoveBody = z.object({
    key: z.string().regex(/^[IT]-[0-9]{3,7}$/),
    to: z.union([
      z.object({ pool: z.literal(true) }),
      z.object({ release: Seq, milestone: Seq.optional() }),
      z.object({ newRelease: z.literal(true), title: z.string().trim().max(200).optional() }),
    ]),
  });

  /** Drags an item to "Sem release", to a release that has not started (or one of its milestones) or to a new release. */
  app.post<Params>(`${P}/backlog/move`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    const body = MoveBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    let out: unknown;
    if (!(await run(reply, async () => (out = await engine.moveBacklogItem(req.params.projectId, req.user!.id, body.data.key, body.data.to))))) return;
    return out;
  });

  app.patch<{ Params: { projectId: string; seq: string } }>(`${P}/backlog/releases/:seq`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    const seq = Seq.safeParse(req.params.seq);
    const body = z.object({ title: z.string().trim().min(1).max(200) }).safeParse(req.body);
    if (!seq.success || !body.success) return reply.code(400).send({ error: "dê um nome à release" });
    if (!(await run(reply, () => engine.renameRelease(req.params.projectId, req.user!.id, seq.data, body.data.title)))) return;
    return { ok: true };
  });

  /** Removes a release that has not started; its items go back to "Sem release". */
  app.delete<{ Params: { projectId: string; seq: string } }>(`${P}/backlog/releases/:seq`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    const seq = Seq.safeParse(req.params.seq);
    if (!seq.success) return reply.code(400).send({ error: "release inválida" });
    if (!(await run(reply, () => engine.deleteRelease(req.params.projectId, req.user!.id, seq.data)))) return;
    return { ok: true };
  });

  /** Claude groups the release's loose items into milestones now (it happens anyway when the release starts). */
  app.post<{ Params: { projectId: string; seq: string } }>(`${P}/backlog/releases/:seq/organize`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    const seq = Seq.safeParse(req.params.seq);
    if (!seq.success) return reply.code(400).send({ error: "release inválida" });
    if (!(await run(reply, () => engine.organizeRelease(req.params.projectId, req.user!.id, seq.data)))) return;
    return reply.code(202).send({ ok: true });
  });

  /** The scope changes waiting in the queue go to planning, all together. */
  app.post<Params>(`${P}/changes/start`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    if (!(await run(reply, () => engine.startChanges(req.params.projectId, req.user!.id)))) return;
    return { ok: true };
  });

  /** A prototype becomes a standard project: specs written from the code, then the work the standard level asks for. */
  app.post<Params>(`${P}/promote`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    if (!(await run(reply, () => engine.promote(req.params.projectId, req.user!.id)))) return;
    return { ok: true };
  });

  /** A person starts the release being planned. */
  app.post<Params>(`${P}/backlog/start`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    if (!(await run(reply, () => engine.startPlanned(req.params.projectId, req.user!.id, { all: (req.body as { all?: unknown } | null)?.all === true })))) return;
    return { ok: true };
  });

  app.post<Params>(`${P}/lifecycle/resume`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "resume"))) return;
    if (await refuseWithoutFolder(req.params.projectId, reply)) return;
    if (!(await run(reply, () => engine.resume(req.params.projectId, req.user!.id)))) return;
    return { ok: true };
  });

  /** The versions of the mockup and what was said about each; the screens by name only (they come from mockup/:version). */
  app.get<Params>(`${P}/mockup`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    return db.tx(req.params.projectId, (c) => mockupVersions(c, req.params.projectId));
  });

  /** The mockup's screens as a page of their own: shown in a frame, or opened on a phone to show it to someone. */
  app.get<{ Params: { projectId: string; version: string } }>(`${P}/mockup/:version`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const version = Number(req.params.version);
    if (!Number.isInteger(version) || version < 1) return reply.code(404).send({ error: "documento não encontrado" });
    const { pages, language } = await db.tx(req.params.projectId, async (c) => ({
      pages: await mockupPages(c, req.params.projectId, version),
      language: String((await c.query("SELECT language FROM projects WHERE id = $1", [req.params.projectId])).rows[0]?.language ?? ""),
    }));
    if (!pages) return reply.code(404).send({ error: "documento não encontrado" });
    const { html, headers } = mockupPage(pages, language);
    return reply.headers(headers).type("text/html; charset=utf-8").send(html);
  });

  /** The person does not want a mockup: the requirements come next. */
  app.post<Params>(`${P}/lifecycle/mockup/skip`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "confirm_checkpoints"))) return;
    let active: string[] = [];
    if (!(await run(reply, async () => (active = await engine.skipMockup(req.params.projectId, req.user!.id))))) return;
    for (const id of active) await relay.cancel(req.params.projectId, id, `${req.user!.name || req.user!.email} (mockup)`);
    return { ok: true };
  });

  // Pause: nothing new starts. now: the steps running are stopped too.
  app.post<Params>(`${P}/lifecycle/pause`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "resume"))) return;
    const now = z.object({ now: z.boolean().default(false) }).safeParse(req.body ?? {});
    if (!now.success) return reply.code(400).send({ error: "dados inválidos" });
    const active = await engine.pause(req.params.projectId, req.user!.id, now.data.now);
    if (now.data.now) for (const id of active) await relay.cancel(req.params.projectId, id, `${req.user!.name || req.user!.email} (pausa)`);
    return { ok: true, stopped: now.data.now ? active.length : 0 };
  });
  app.post<Params>(`${P}/lifecycle/unpause`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "resume"))) return;
    if (await refuseWithoutFolder(req.params.projectId, reply)) return;
    if (!(await run(reply, () => engine.unpause(req.params.projectId, req.user!.id)))) return;
    return { ok: true };
  });

  /** The files that go with a change asked on a release, put in the project's folder first: it is never taken without them. */
  const sentFiles = async (projectId: string, checkpointId: string, ids: string[]) => {
    const list = await db.tx(projectId, async (c) => {
      const review = await openReview(c, projectId, checkpointId);
      return review && askFiles(c, review.stepId, RELEASE_ASK, ids);
    });
    if (!list) return { status: 400, error: "arquivo não encontrado" };
    try {
      const remote = await projectRemote(db, relay, projectId, AbortSignal.timeout(30_000));
      if ("offline" in remote) return { status: 409, error: offlineMessage(remote) };
      const out: { name: string; path: string }[] = [];
      for (const f of list) {
        const path = await putInFolder(remote.machine, remote.path, remote.cwd, f);
        await db.tx(projectId, (c) => c.query("UPDATE ask_files SET path = $2 WHERE id = $1", [f.id, path]));
        out.push({ name: f.name, path });
      }
      return out;
    } catch {
      return { status: 409, error: "Não foi possível enviar os arquivos para o agente. Tente de novo." };
    }
  };

  app.post<{ Params: { projectId: string; checkpointId: string } }>(`${P}/checkpoints/:checkpointId/decide`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const body = z.object({ decision: z.string().min(1).max(40), note: z.string().max(20_000).optional(), findings: FindingChoices.optional(), files: z.array(z.string().uuid()).max(ASK_FILES_MAX).default([]) }).safeParse(req.body);
    if (!body.success || !z.string().uuid().safeParse(req.params.checkpointId).success) return reply.code(400).send({ error: "dados inválidos" });
    // Releases are approved by approvers; the other checkpoints by the product owner.
    const action = await engine.checkpointAction(req.params.projectId, req.params.checkpointId);
    if (!(await guard(req as Req, reply, action))) return;
    const sent = body.data.files.length ? await sentFiles(req.params.projectId, req.params.checkpointId, body.data.files) : [];
    if ("error" in sent) return reply.code(sent.status).send({ error: sent.error });
    const ok = await run(reply, () =>
      engine.decide(req.params.projectId, req.params.checkpointId, req.user!.id, body.data.decision, body.data.note, body.data.findings, sent),
    );
    if (!ok) return;
    // Decided before the diagnosis came: nobody waits for it anymore.
    for (const id of await db.tx(req.params.projectId, async (c) =>
      (await c.query("SELECT id FROM steps WHERE project_id = $1 AND stage = 'diagnose_gate' AND stage_meta->>'checkpointId' = $2 AND state IN ('queued','dispatched','waiting')", [req.params.projectId, req.params.checkpointId])).rows.map((r) => r.id as string),
    )) await relay.cancel(req.params.projectId, id, `${req.user!.name || req.user!.email} (decisão)`);
    return { ok: true };
  });

  /** The AI finds out why the milestone behind this decision does not pass (it starts by itself; this asks again). */
  app.post<{ Params: { projectId: string; checkpointId: string } }>(`${P}/checkpoints/:checkpointId/diagnose`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "confirm_checkpoints"))) return;
    if (!z.string().uuid().safeParse(req.params.checkpointId).success) return reply.code(400).send({ error: "dados inválidos" });
    if (!(await run(reply, () => engine.diagnose(req.params.projectId, req.params.checkpointId, req.user!.id)))) return;
    return { ok: true };
  });
}

/** The latest diagnosis for a gate's decision: running, done (with the cause and the ways out) or failed; null when none was asked. */
async function diagnosisOf(c: { query: (q: string, v: unknown[]) => Promise<{ rows: any[] }> }, projectId: string, checkpointId: string) {
  const s = (
    await c.query("SELECT id, state, output FROM steps WHERE project_id = $1 AND stage = 'diagnose_gate' AND stage_meta->>'checkpointId' = $2 ORDER BY created_at DESC LIMIT 1", [projectId, checkpointId])
  ).rows[0];
  if (!s) return null;
  if (["queued", "dispatched", "waiting"].includes(s.state)) return { stepId: s.id as string, state: "running" as const };
  const o = s.state === "succeeded" ? DiagnoseOutput.safeParse(s.output) : null;
  return o?.success ? { stepId: s.id as string, state: "done" as const, ...o.data } : { stepId: s.id as string, state: "failed" as const };
}

/** What the person decided about each finding of a document review: a note on how to fix it, or that it is dismissed. */
const FindingChoices = z.array(z.object({ id: z.string().min(1).max(40), note: z.string().max(4000).optional(), dismiss: z.boolean().optional() })).max(200);

const SEVERITY_ORDER = ["critical", "high", "medium", "low"];

/** The question a small model wrote about a finding, as JSON for the page; null when it is not one. */
function frameOf(text: string | null): string | null {
  const json = text && /\{[\s\S]*\}/.exec(text)?.[0];
  if (!json) return null;
  try {
    const frame = FindingRetold.safeParse(JSON.parse(json));
    return frame.success && frame.data.question && frame.data.context ? JSON.stringify(frame.data) : null;
  } catch {
    return null;
  }
}

/** The names of the tests that failed, read from what the gate kept of the run; null when the build and the tests passed. */
function failedTests(floor: { build_ok?: boolean; tests_ok?: boolean; evidence?: string } | null): string[] | null {
  if (!floor || (floor.build_ok !== false && floor.tests_ok !== false)) return null;
  const listed = /(?:^|\n)Failures:\n((?:- .*(?:\n|$))+)/.exec(floor.evidence ?? "")?.[1];
  const names = listed ? listed.trim().split("\n").map((l) => l.slice(2)) : (readTests(floor.evidence ?? "")?.failures ?? []).map((f) => `${f.name}${f.message ? `: ${f.message}` : ""}`);
  return names.slice(0, 50).map((n) => n.slice(0, 300));
}

/** Scores and findings of the last round behind a checkpoint: a document review, or the QA gate of a milestone ("gate:<id>"). */
async function lastRound(c: { query: (q: string, v: unknown[]) => Promise<{ rows: any[] }> }, projectId: string, stage: string) {
  const gate = stage.startsWith("gate:");
  const def = STAGES.find((s) => s.key === stage);
  const target = gate || !def || def.kind !== "review" ? null : def.target;
  if (!gate && !target) return null;
  const row = gate
    ? (await c.query("SELECT round, overall, cutoff, scores, findings, hard_floor FROM gates WHERE project_id = $1 AND milestone_id = $2 ORDER BY round DESC LIMIT 1", [projectId, stage.slice(5)])).rows[0]
    : (await c.query("SELECT round, overall, cutoff, scores, findings FROM reviews WHERE project_id = $1 AND target = $2 ORDER BY round DESC LIMIT 1", [projectId, target])).rows[0];
  if (!row) return null;
  const scores = Object.entries((row.scores ?? {}) as Record<string, number>).map(([dimension, score]) => {
    const min = dimensionMin(dimension);
    return { dimension, score, min, ok: score >= min };
  });
  const findings = ((row.findings ?? []) as OpenFinding[])
    .slice()
    .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
  // The findings the card puts to the person, one at a time (a gate's become tasks by themselves).
  return { round: row.round, overall: row.overall, cutoff: row.cutoff, scores, findings, decide: gate ? [] : toDecide(findings).map((f) => f.id), ...(gate ? { failures: failedTests(row.hard_floor) } : {}) };
}
