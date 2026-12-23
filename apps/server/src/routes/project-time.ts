import type { FastifyReply } from "fastify";
import { requireUser, type AppContext } from "../app.js";
import { storeTiming, TIMING_VERSION, type StepTiming } from "../step-timing.js";
import { projectAccess, type Req } from "./projects.js";
import { DAY, periodOf } from "./project-costs.js";

/** Steps from before the measure that one request counts; the page asks again for the rest. */
const COUNT_AT_ONCE = 150;
const PARTS = ["testsMs", "toolsMs", "aiMs", "waitMs"] as const;
type Parts = Record<(typeof PARTS)[number], number>;
const zero = (): Parts => ({ testsMs: 0, toolsMs: 0, aiMs: 0, waitMs: 0 });

interface Row {
  id: string;
  at: Date;
  stage: string | null;
  state: string;
  task: string | null;
  kind: string | null;
  timing: StepTiming;
}

/**
 * The project's Tempo tab: where its steps' time went (tests, other tools, the
 * AI, waiting), per day and stage, what was wasted, and how each tool did,
 * against the period before.
 */
export function registerProjectTimeRoutes({ app, db }: AppContext) {
  app.get<{ Params: { projectId: string }; Querystring: Record<string, string> }>("/api/projects/:projectId/time", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const projectId = req.params.projectId;
    if (!(await projectAccess(db, req as Req, reply as FastifyReply, projectId, "view"))) return;
    const { days, tz, now, dayOf, start } = periodOf(req.query ?? {});
    const since = days ? new Date(now.getTime() - (2 * days + 1) * DAY) : null;
    const cond = "s.project_id = $1 AND s.finished_at IS NOT NULL AND ($2::timestamptz IS NULL OR s.finished_at >= $2)";

    return db.tx(projectId, async (c) => {
      const missing = (
        await c.query(`SELECT s.id FROM steps s WHERE ${cond} AND coalesce((s.timing->>'v')::int, 0) <> $3 ORDER BY s.finished_at DESC LIMIT $4`, [projectId, since, TIMING_VERSION, COUNT_AT_ONCE + 1])
      ).rows as { id: string }[];
      for (const s of missing.slice(0, COUNT_AT_ONCE)) await storeTiming(c, s.id);

      const rows = (
        await c.query(
          `SELECT s.id, s.finished_at AS at, s.stage, s.state::text AS state, s.stage_meta->>'key' AS task, t.kind, s.timing
             FROM steps s LEFT JOIN tasks t ON t.project_id = s.project_id AND t.key = s.stage_meta->>'key'
            WHERE ${cond} AND s.timing IS NOT NULL ORDER BY s.finished_at`,
          [projectId, since],
        )
      ).rows as Row[];
      const today = dayOf(now);
      const first = start ?? (rows.length ? dayOf(rows[0]!.at) : today);
      const before = days ? dayOf(new Date(now.getTime() - (2 * days - 1) * DAY)) : null;
      const span = Math.round((Date.parse(today) - Date.parse(first)) / DAY) + 1;
      const unit: "day" | "month" = span > 92 ? "month" : "day";
      const keyOf = (d: string) => (unit === "month" ? d.slice(0, 7) : d);
      const series = new Map<string, { key: string; totalMs: number } & Parts>();
      for (let t = Date.parse(first); t <= Date.parse(today); t += DAY) {
        const k = keyOf(new Date(t).toISOString().slice(0, 10));
        if (!series.has(k)) series.set(k, { key: k, totalMs: 0, ...zero() });
      }

      const total = { totalMs: 0, queueMs: 0, steps: 0, ...zero() };
      const stages = new Map<string, { stage: string; steps: number; totalMs: number } & Parts>();
      const tools = new Map<string, { name: string; n: number; ms: number; errors: number }>();
      const commands = new Map<string, { kind: string; n: number; ms: number }>();
      const errors = new Map<string, number>();
      const waste = { cut: { n: 0, ms: 0 }, failed: { n: 0, ms: 0 }, fixes: { n: 0, ms: 0 } };
      /** Time each task took, now and before: the tasks finished in each period. */
      const perTask = { now: new Map<string, number>(), before: new Map<string, number>() };
      const done = { now: new Set<string>(), before: new Set<string>() };
      let previousMs = 0;
      for (const r of rows) {
        const d = dayOf(r.at);
        const t = r.timing;
        const old = d < first;
        if (old && !(before && d >= before)) continue;
        const work = t.totalMs - t.waitMs;
        if (r.task) {
          const m = perTask[old ? "before" : "now"];
          m.set(r.task, (m.get(r.task) ?? 0) + work);
          if (r.stage === "implement" && r.state === "succeeded") done[old ? "before" : "now"].add(r.task);
        }
        if (old) {
          previousMs += t.totalMs;
          continue;
        }
        const st = r.stage ?? "avulso";
        const s = stages.get(st) ?? { stage: st, steps: 0, totalMs: 0, ...zero() };
        stages.set(st, s);
        const p = series.get(keyOf(d));
        s.steps++;
        total.steps++;
        total.queueMs += t.queueMs;
        for (const x of [total, s, p]) {
          if (!x) continue;
          x.totalMs += t.totalMs;
          for (const k of PARTS) x[k] += t[k];
        }
        for (const [name, v] of Object.entries(t.tools)) {
          const x = tools.get(name) ?? { name, n: 0, ms: 0, errors: 0 };
          tools.set(name, { name, n: x.n + v.n, ms: x.ms + v.ms, errors: x.errors + v.errors });
        }
        for (const [kind, v] of Object.entries(t.commands)) {
          const x = commands.get(kind) ?? { kind, n: 0, ms: 0 };
          commands.set(kind, { kind, n: x.n + v.n, ms: x.ms + v.ms });
        }
        for (const [cause, n] of Object.entries(t.errors)) errors.set(cause, (errors.get(cause) ?? 0) + n);
        waste.cut.n += t.cut.n;
        waste.cut.ms += t.cut.ms;
        if (r.state !== "succeeded") {
          waste.failed.n++;
          waste.failed.ms += work;
        } else if (r.stage === "implement" && r.kind === "fix") {
          waste.fixes.n++;
          waste.fixes.ms += work;
        }
      }
      const average = (k: "now" | "before") => (done[k].size ? Math.round([...done[k]].reduce((n, key) => n + (perTask[k].get(key) ?? 0), 0) / done[k].size) : null);
      const gates = (await c.query("SELECT passed, created_at AS at FROM gates WHERE project_id = $1 AND round = 1 AND ($2::timestamptz IS NULL OR created_at >= $2)", [projectId, since])).rows.filter(
        (g) => dayOf(g.at) >= first,
      );

      return {
        days,
        tz,
        unit,
        /** Steps still to count: the numbers are partial until the page asks again. */
        partial: missing.length > COUNT_AT_ONCE,
        total,
        previousMs: days ? previousMs : null,
        perTask: { tasks: done.now.size, ms: average("now"), previousMs: days ? average("before") : null },
        gates: { first: gates.length, passed: gates.filter((g) => g.passed).length },
        waste,
        series: [...series.values()],
        byStage: [...stages.values()].sort((a, b) => b.totalMs - a.totalMs),
        tools: [...tools.values()].sort((a, b) => b.ms - a.ms || b.n - a.n),
        commands: [...commands.values()].sort((a, b) => b.ms - a.ms),
        errors: [...errors].map(([cause, n]) => ({ cause, n })).sort((a, b) => b.n - a.n),
      };
    });
  });
}
