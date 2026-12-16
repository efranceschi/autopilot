import type { FastifyReply } from "fastify";
import { AUTONOMY_MAX, AUTONOMY_MIN, autonomyFromPresence, presenceOf, type Autonomy } from "../lifecycle/autonomy.js";
import { z } from "zod";
import { DiagramKind, DocKind, ReviewTarget } from "@auto-pilot/protocol";
import { DIAGRAM_STEMS } from "../diagrams/drawio.js";
import { requireUser, type AppContext } from "../app.js";
import { STAGES } from "../lifecycle/flow.js";
import { SUMMARY_ASK, type SummaryKind } from "../summaries.js";
import { EngineError } from "../lifecycle/engine.js";
import { projectAccess, type Req } from "./projects.js";
import { canProject } from "../permissions.js";
import { audit } from "../steps-repo.js";
import { DEFAULT_MIN, DIMENSION_MIN } from "../lifecycle/scoring.js";
import { pathFor } from "../runner/executor.js";
import { projectFiles } from "../runner/lifecycle-executors.js";
import { MAX_DIFF } from "@auto-pilot/protocol";
import { checkoutChanges, diff, ensureRepo, GitError, readConflict, resolveBase, resolveConflict, settleCheckout, withLock } from "../runner/git.js";
import { offlineMessage, projectRemote } from "../runner/workspace.js";
import { classifyLabels, GitHubError, openIssues, prStatus } from "../runner/github.js";

type Params = { Params: { projectId: string } };

/** The request for a maintenance-only project: study the code so issues and hotfixes are done right. */
export const OPERATE =
  "Manter o projeto existente: estudar o código (stack, estrutura, como rodar e testar) para corrigir bugs e fazer melhorias pedidas por issues. Não há produto novo a definir.";

/** Folders that alone do not make a project: Auto Pilot's own docs and caches. */
const OWN_FOLDERS = new Set(["docs", "__pycache__"]);

/** The request when the product owner takes over existing code without saying what to change. */
export const TAKE_OVER =
  "Assumir o projeto existente: entender o que ele faz hoje, documentar o estado atual e definir com o product owner os próximos passos.";

export function registerLifecycleRoutes({ app, db, engine, relay, summaries }: AppContext) {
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

  /** Everything the project page shows about the lifecycle, in one call. */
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
      const stages = rows.map((r) => {
        const def = STAGES.find((s) => s.key === r.stage)!;
        return { key: r.stage, label: def.label, phase: def.phase, kind: def.kind, status: r.status, round: r.round, error: r.data.error, forced: !!r.data.forced, updatedAt: r.updated_at };
      });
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
          `SELECT DISTINCT ON (kind) kind, version, title, summary, created_at AS "createdAt"
             FROM artifacts WHERE project_id = $1 ORDER BY kind, version DESC`,
          [projectId],
        )
      ).rows;
      const reviews = (
        await c.query(
          `SELECT target, round, overall, cutoff, passed, scores, reasons, summary, artifact_versions AS "artifactVersions",
                  jsonb_array_length(findings) AS "findingCount", created_at AS "createdAt", step_id AS "stepId"
             FROM reviews WHERE project_id = $1 ORDER BY created_at`,
          [projectId],
        )
      ).rows;
      const plan = (
        await c.query(
          `SELECT r.seq AS "releaseSeq", r.title AS release, r.goal AS "releaseGoal", r.status AS "releaseStatus", r.version,
                  m.seq AS "milestoneSeq", m.title AS milestone, m.label, m.status AS "milestoneStatus", m.kind AS "milestoneKind",
                  m.fix_round AS "fixRound", m.forced, m.goal AS "milestoneGoal", m.exit_check AS "exitCheck",
                  t.key, t.title, t.description, t.class, t.estimate, t.status, t.kind, t.blocked_reason AS "blockedReason", t.commit,
                  t.summary, (t.origin ? 'instruction') AS "instruction", t.acceptance, t.depends_on AS "dependsOn"
             FROM releases r JOIN milestones m ON m.release_id = r.id LEFT JOIN tasks t ON t.milestone_id = m.id
            WHERE r.project_id = $1 ORDER BY r.seq, m.seq, t.priority DESC, t.seq`,
          [projectId],
        )
      ).rows;
      const releases = (
        await c.query(
          `SELECT id, seq, title, kind, status, version, tag, deploy, pr, review_markdown AS review, started_at AS "startedAt", released_at AS "releasedAt"
             FROM releases WHERE project_id = $1 ORDER BY seq`,
          [projectId],
        )
      ).rows;
      const gates = (
        await c.query(
          `SELECT m.label, g.round, g.overall, g.cutoff, g.passed, g.reasons, g.scores, g.hard_floor AS "hardFloor",
                  g.exit_check AS "exitCheck", jsonb_array_length(g.findings) AS "findingCount", g.created_at AS "createdAt", g.step_id AS "stepId"
             FROM gates g JOIN milestones m ON m.id = g.milestone_id WHERE g.project_id = $1 ORDER BY g.created_at`,
          [projectId],
        )
      ).rows;
      const issues = (
        await c.query(
          `SELECT i.id, i.key, i.title, i.description, i.kind, i.severity, i.class, i.status, i.external, i.created_at AS "createdAt",
                  u.name AS "reportedBy", t.key AS "taskKey", r.seq AS "releaseSeq"
             FROM issues i LEFT JOIN users u ON u.id = i.reported_by LEFT JOIN tasks t ON t.id = i.task_id
             LEFT JOIN releases r ON r.id = i.release_id
            WHERE i.project_id = $1 ORDER BY i.seq DESC`,
          [projectId],
        )
      ).rows;
      // Cost and time per stage, from what the machines reported.
      const costs = (
        await c.query(
          `SELECT coalesce(stage, 'avulso') AS stage, count(*)::int AS steps,
                  round(coalesce(sum((usage->>'costUsd')::numeric), 0), 4)::float AS "costUsd",
                  coalesce(sum((usage->>'durationMs')::bigint), 0)::bigint AS "durationMs"
             FROM steps WHERE project_id = $1 GROUP BY 1 ORDER BY 3 DESC`,
          [projectId],
        )
      ).rows;
      // A "rounds exhausted" decision shows the scores and the open findings of the last round, not only the text summary.
      const openCheckpoint = checkpoints.find((x) => x.status === "open") ?? null;
      if (openCheckpoint?.kind === "rounds_exhausted") openCheckpoint.review = await lastRound(c, projectId, openCheckpoint.stage);
      // The system's diagrams (the draw.io files come from GET diagrams/:kind).
      const diagrams = (
        await c.query(
          `SELECT kind, version, title, basis, updated_at AS "updatedAt" FROM diagrams WHERE project_id = $1
            ORDER BY array_position(ARRAY['architecture','data','deploy'], kind)`,
          [projectId],
        )
      ).rows;
      return { project: p, issues, costs, releases, gates, stages, openCheckpoint, checkpoints, artifacts, reviews, plan, diagrams };
    });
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

  /**
   * Makes the project's folder a git repository (with a first commit) before
   * anything runs there, so a folder git cannot use stops the start with a
   * clear reason instead of blocking the construction later. Returns that
   * reason, or null (ready, or the agent is not reachable now: the
   * construction prepares the folder itself then).
   */
  const prepareFolder = async (projectId: string) => {
    const signal = AbortSignal.timeout(120_000);
    try {
      const r = await projectRemote(db, relay, projectId, signal);
      if ("offline" in r) return null;
      const base = await db.tx(projectId, async (c) =>
        (await c.query<{ base: string | null }>("SELECT settings->>'baseBranch' AS base FROM projects WHERE id = $1", [projectId])).rows[0]?.base,
      );
      await withLock(r, r.cwd, () => ensureRepo(r, r.cwd, base ?? undefined));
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
    const signal = AbortSignal.timeout(30_000);
    try {
      const machine = relay.machine(found.machine.id, null);
      const ws = await machine.call("workspace", { projectKey: found.key, ...(found.machine.path ? { path: found.machine.path } : {}) }, { signal });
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
    const problem = await prepareFolder(req.params.projectId);
    if (problem) return reply.code(409).send({ error: problem });
    if (!(await run(reply, () => engine.start(req.params.projectId, req.user!.id, data)))) return;
    return reply.code(201).send({ ok: true });
  });

  app.patch<Params>(`${P}/settings`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    const Cmd = z.string().trim().max(500).optional();
    const body = z
      .object({
        parallel: z.number().int().min(1).max(6).optional(),
        commands: z.object({ build: Cmd, test: Cmd }).optional(),
        // Deploy after each approved release. The command itself lives on the machine (autopilot-agent deploy).
        deploy: z.object({ enabled: z.boolean() }).optional(),
        // The branch releases come from and merge into (learned from the repository when not set).
        // Spending limit for the project (0: none); past it no new step starts.
        budget: z.object({ limitUsd: z.number().min(0).max(1_000_000) }).optional(),
        // How much the project decides by itself (1 to 4); presence is the older two-way form.
        autonomy: z.number().int().min(AUTONOMY_MIN).max(AUTONOMY_MAX).optional(),
        presence: z.enum(["supervised", "unattended"]).optional(),
        // On call: developers may also authorize risky commands and unblock the project.
        oncall: z.boolean().optional(),
        // Releases become pull requests on GitHub and are published by merging them (gh on the machine).
        github: z.object({ enabled: z.boolean() }).optional(),
        baseBranch: z.string().trim().regex(/^[A-Za-z0-9._/-]{1,120}$/).refine((b) => !b.includes("..") && !b.startsWith("-")).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    const { presence, autonomy, ...rest } = body.data;
    const level = autonomy ?? (presence ? autonomyFromPresence(presence) : undefined);
    const settings = await db.tx(req.params.projectId, async (c) => {
      if (level) await c.query("UPDATE projects SET autonomy = $2, presence = $3 WHERE id = $1", [req.params.projectId, level, presenceOf(level)]);
      const r = await c.query("UPDATE projects SET settings = settings || $2::jsonb WHERE id = $1 RETURNING settings", [
        req.params.projectId,
        JSON.stringify(rest),
      ]);
      await audit(c, req.params.projectId, "project.settings", { userId: req.user!.id, target: req.params.projectId, detail: body.data });
      return r.rows[0].settings;
    });
    return settings;
  });

  // ---- plain-words summaries of dense screens (a small model; best effort) ----
  app.get<{ Params: { projectId: string; kind: string }; Querystring: { ref?: string; detail?: string } }>(`${P}/summary/:kind`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const kind = req.params.kind as SummaryKind;
    if (!(kind in SUMMARY_ASK)) return reply.code(404).send({ error: "resumo desconhecido" });
    if (!summaries) return { text: null };
    const projectId = req.params.projectId;
    const ref = String(req.query.ref ?? "");
    const built = await summaryMaterial(projectId, kind, ref);
    if (!built) return { text: null };
    const detailed = req.query.detail === "1";
    return { text: await summaries.get(projectId, `${kind}:${ref}${detailed ? ":detail" : ""}`, { ask: SUMMARY_ASK[kind], ...built, detailed }) };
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
        return {
          language,
          material: [
            cp.summary,
            r ? `Score ${r.overall} (minimum ${r.cutoff}) after ${r.round} round(s). Dimensions below their minimum: ${r.scores.filter((d) => !d.ok).map((d) => `${d.dimension} ${d.score}/${d.min}`).join(", ") || "none"}.` : "",
            findings.length
              ? `Open findings:\n${findings.map((f) => `- [${f.severity}] ${f.title}${f.detail ? `: ${f.detail.slice(0, 400)}` : ""}`).join("\n")}`
              : "",
            `Options on the screen: ${(cp.options as { label: string }[]).map((o) => `"${o.label}"`).join(", ")}.`,
          ]
            .filter(Boolean)
            .join("\n\n"),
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
    if (!/^T-[0-9]{3,5}$/.test(ref)) return null;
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
    if (!/^T-[0-9]{3,5}$/.test(req.params.key)) return reply.code(404).send({ error: "tarefa não encontrada" });
    const t = await db.tx(req.params.projectId, async (c) =>
      (
        await c.query(
          "SELECT key, title, status, summary, commit, files, diff FROM tasks WHERE project_id = $1 AND key = $2",
          [req.params.projectId, req.params.key],
        )
      ).rows[0],
    );
    return t ?? reply.code(404).send({ error: "tarefa não encontrada" });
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
        const base = await resolveBase(remote, remote.cwd, rel.base ?? undefined);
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
    if (!body.success || !/^T-[0-9]{3,5}$/.test(req.params.key)) return reply.code(400).send({ error: "dados inválidos" });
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
    if (!/^T-[0-9]{3,5}$/.test(req.params.key)) return reply.code(404).send({ error: "tarefa não encontrada" });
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
    if (!body.success || !/^T-[0-9]{3,5}$/.test(req.params.key)) return reply.code(400).send({ error: "dados inválidos" });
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

  /** A person edits a document by hand (a new version). */
  app.put<{ Params: { projectId: string; kind: string } }>(`${P}/artifacts/:kind`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "edit_specs"))) return;
    const kind = DocKind.safeParse(req.params.kind);
    const body = z.object({ title: z.string().max(200).optional(), content: z.string().trim().min(1).max(400_000) }).safeParse(req.body);
    if (!kind.success || kind.data === "plan") return reply.code(404).send({ error: "documento não encontrado" });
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
    if (!body.success || !/^T-[0-9]{3,5}$/.test(req.params.key)) return reply.code(400).send({ error: "descreva o ajuste" });
    let out: unknown;
    if (!(await run(reply, async () => (out = await engine.adjustTask(req.params.projectId, req.params.key, req.user!.id, body.data.note))))) return;
    return reply.code(201).send(out);
  });

  /** "Diga ao Claude o que fazer": a person's own request, built as a task like any other. */
  app.post<Params>(`${P}/instructions`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "run_steps"))) return;
    const body = z.object({ text: z.string().trim().min(3).max(20_000) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "diga ao Claude o que fazer" });
    let out: unknown;
    if (!(await run(reply, async () => (out = await engine.instruct(req.params.projectId, req.user!.id, body.data.text))))) return;
    return reply.code(201).send(out);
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
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "dados inválidos" });
    // Only who manages the project may pick the class; others get dev-kit's proposal.
    if (body.data.class && !canProject(r.admin, r.roles, "manage_project")) return reply.code(403).send({ error: "só quem gerencia o projeto escolhe a classe" });
    let issue: unknown;
    if (!(await run(reply, async () => (issue = await engine.reportIssue(req.params.projectId, req.user!.id, body.data))))) return;
    return reply.code(201).send(issue);
  });

  /** Imports the repository's open GitHub issues (gh on the project's agent). */
  app.post<Params>(`${P}/issues/import`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "manage_project"))) return;
    const remote = await projectRemote(db, relay, req.params.projectId, AbortSignal.timeout(120_000)).catch(() => null);
    if (!remote) return reply.code(409).send({ error: "Não foi possível falar com o agente do projeto." });
    if ("offline" in remote) return reply.code(409).send({ error: offlineMessage(remote) });
    let list;
    try {
      list = await openIssues(remote, remote.cwd);
    } catch (e) {
      if (e instanceof GitHubError) return reply.code(409).send({ error: e.message });
      throw e;
    }
    const issues = list.map((i) => ({
      title: i.title.slice(0, 300).padEnd(3, "."),
      description: `${i.body.slice(0, 19_000)}\n\n${i.url}`.trim(),
      ...classifyLabels(i.labels),
      external: { source: "github" as const, number: i.number, url: i.url },
    }));
    let imported = 0;
    if (!(await run(reply, async () => (imported = await engine.importIssues(req.params.projectId, req.user!.id, issues))))) return;
    return { imported, found: list.length };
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

  app.post<Params>(`${P}/lifecycle/resume`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "resume"))) return;
    if (!(await run(reply, () => engine.resume(req.params.projectId, req.user!.id)))) return;
    return { ok: true };
  });

  app.post<{ Params: { projectId: string; checkpointId: string } }>(`${P}/checkpoints/:checkpointId/decide`, async (req, reply) => {
    if (!(await guard(req as Req, reply, "view"))) return;
    const body = z.object({ decision: z.string().min(1).max(40), note: z.string().max(20_000).optional() }).safeParse(req.body);
    if (!body.success || !z.string().uuid().safeParse(req.params.checkpointId).success) return reply.code(400).send({ error: "dados inválidos" });
    // Releases are approved by approvers; the other checkpoints by the product owner.
    const action = await engine.checkpointAction(req.params.projectId, req.params.checkpointId);
    if (!(await guard(req as Req, reply, action))) return;
    const ok = await run(reply, () =>
      engine.decide(req.params.projectId, req.params.checkpointId, req.user!.id, body.data.decision, body.data.note),
    );
    if (!ok) return;
    return { ok: true };
  });
}

const SEVERITY_ORDER = ["critical", "high", "medium", "low"];

/** Scores and findings of the last round behind a checkpoint: a document review, or the QA gate of a milestone ("gate:<id>"). */
async function lastRound(c: { query: (q: string, v: unknown[]) => Promise<{ rows: any[] }> }, projectId: string, stage: string) {
  const gate = stage.startsWith("gate:");
  const def = STAGES.find((s) => s.key === stage);
  const target = gate || !def || def.kind !== "review" ? null : def.target;
  if (!gate && !target) return null;
  const row = gate
    ? (await c.query("SELECT round, overall, cutoff, scores, findings FROM gates WHERE project_id = $1 AND milestone_id = $2 ORDER BY round DESC LIMIT 1", [projectId, stage.slice(5)])).rows[0]
    : (await c.query("SELECT round, overall, cutoff, scores, findings FROM reviews WHERE project_id = $1 AND target = $2 ORDER BY round DESC LIMIT 1", [projectId, target])).rows[0];
  if (!row) return null;
  const scores = Object.entries((row.scores ?? {}) as Record<string, number>).map(([dimension, score]) => {
    const min = DIMENSION_MIN[dimension] ?? DEFAULT_MIN;
    return { dimension, score, min, ok: score >= min };
  });
  const findings = ((row.findings ?? []) as { id: string; dimension: string; severity: string; artifact: string; file?: string; section?: string; title: string; detail?: string; suggestion?: string }[])
    .slice()
    .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
  return { round: row.round, overall: row.overall, cutoff: row.cutoff, scores, findings };
}
