import type { FastifyReply } from "fastify";
import { requireUser, type AppContext } from "../app.js";
import { KINDS, type ProviderKind } from "../model-provider.js";
import { familyOf, modelLabel } from "../usage-cost.js";
import { projectAccess, type Req } from "./projects.js";

const DAY = 86_400_000;
const PERIODS = [7, 30, 90, 0]; // 0: since the project started

/** A time zone the browser sent, or UTC when it is not one. */
function zoneOf(raw: unknown): string {
  const tz = typeof raw === "string" ? raw : "";
  try {
    if (tz) new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz || "UTC";
  } catch {
    return "UTC";
  }
}

const round = (n: number) => Math.round(n * 10_000) / 10_000;

type Row = {
  step: string;
  at: Date;
  stage: string | null;
  task: string | null;
  release: string | null;
  payer: string | null;
  provider: string | null;
  model: string | null;
  input: string;
  output: string;
  cache_read: string;
  cache_write: string;
  tokens: string;
  cost: string;
  duration: string;
};

type Acc = { costUsd: number; tokens: number; steps: Set<string>; durationMs: number } & Record<string, unknown>;
function bucket() {
  const m = new Map<string, Acc>();
  const add = (key: string, r: Row, extra: Record<string, unknown> = {}, more?: (x: Acc) => void) => {
    let x = m.get(key);
    if (!x) m.set(key, (x = { costUsd: 0, tokens: 0, steps: new Set(), durationMs: 0, ...extra }));
    x.costUsd += Number(r.cost) || 0;
    x.tokens += Number(r.tokens) || 0;
    // A step with several models counts its time once.
    if (!x.steps.has(r.step)) { x.steps.add(r.step); x.durationMs += Number(r.duration) || 0; }
    more?.(x);
  };
  const list = (limit = Infinity) =>
    [...m.values()]
      .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens)
      .slice(0, limit)
      .map(({ steps, ...x }) => ({ ...x, costUsd: round(x.costUsd), steps: steps.size }) as Record<string, unknown> & { costUsd: number; tokens: number; steps: number; durationMs: number });
  return { add, list, size: () => m.size };
}

/**
 * The project's Custos tab: what its steps spent (every provider; a gateway's money
 * is an estimate, the subscription's is what the API would charge), per day, model,
 * stage, task, release, person who paid and provider, against the period before.
 */
export function registerProjectCostRoutes({ app, db }: AppContext) {
  app.get<{ Params: { projectId: string }; Querystring: Record<string, string> }>("/api/projects/:projectId/costs", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const projectId = req.params.projectId;
    if (!(await projectAccess(db, req as Req, reply as FastifyReply, projectId, "view"))) return;
    const q = req.query ?? {};
    const days = PERIODS.includes(Number(q.days)) && q.days !== "" ? Number(q.days) : 30;
    const tz = zoneOf(q.tz);
    const dayOf = (() => {
      const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
      return (d: Date) => f.format(d);
    })();
    const now = new Date();
    // The period and the one just before it, to compare.
    const since = days ? new Date(now.getTime() - (2 * days + 1) * DAY) : null;

    return db.tx(projectId, async (c) => {
      const rows = (
        await c.query<Row>(
          `SELECT s.id AS step, s.finished_at AS at, s.stage, s.stage_meta->>'key' AS task, s.stage_meta->>'releaseId' AS release,
                  coalesce(s.usage->>'payer', s.created_by::text) AS payer, s.usage->>'provider' AS provider,
                  coalesce(m.key, s.usage->'models'->>0) AS model,
                  coalesce((m.value->>'input')::numeric, 0) AS input, coalesce((m.value->>'output')::numeric, 0) AS output,
                  coalesce((m.value->>'cacheRead')::numeric, 0) AS cache_read, coalesce((m.value->>'cacheWrite')::numeric, 0) AS cache_write,
                  CASE WHEN m.key IS NULL THEN usage_tokens(s.usage)
                       ELSE coalesce((m.value->>'input')::numeric, 0) + coalesce((m.value->>'output')::numeric, 0)
                          + coalesce((m.value->>'cacheRead')::numeric, 0) + coalesce((m.value->>'cacheWrite')::numeric, 0) END AS tokens,
                  CASE WHEN m.key IS NULL THEN usage_cost(s.usage) ELSE coalesce((m.value->>'costUsd')::numeric, 0) END AS cost,
                  usage_duration(s.usage) AS duration,
                  m.key IS NULL AS unmeasured
             FROM steps s
             LEFT JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(s.usage->'byModel') = 'object' THEN s.usage->'byModel' ELSE '{}'::jsonb END) m ON true
            WHERE s.project_id = $1 AND s.usage IS NOT NULL AND s.finished_at IS NOT NULL AND ($2::timestamptz IS NULL OR s.finished_at >= $2)
            ORDER BY s.finished_at`,
          [projectId, since],
        )
      ).rows as (Row & { unmeasured: boolean })[];

      // The days (or months, for a long life) on the chart, oldest first.
      const today = dayOf(now);
      let first = today;
      if (days) {
        first = dayOf(new Date(now.getTime() - (days - 1) * DAY));
      } else if (rows.length) first = dayOf(rows[0]!.at);
      const span = Math.round((Date.parse(today) - Date.parse(first)) / DAY) + 1;
      const unit: "day" | "month" = span > 92 ? "month" : "day";
      const keyOf = (d: string) => (unit === "month" ? d.slice(0, 7) : d);
      const series = new Map<string, { key: string; costUsd: number; tokens: number; byFamily: Record<string, number> }>();
      for (let t = Date.parse(first); t <= Date.parse(today); t += DAY) {
        const k = keyOf(new Date(t).toISOString().slice(0, 10));
        if (!series.has(k)) series.set(k, { key: k, costUsd: 0, tokens: 0, byFamily: {} });
      }
      const before = days ? dayOf(new Date(now.getTime() - (2 * days - 1) * DAY)) : null;

      const models = bucket(), stages = bucket(), tasks = bucket(), releases = bucket(), payers = bucket(), providers = bucket();
      const total = { costUsd: 0, tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, durationMs: 0 };
      const steps = new Set<string>();
      const unmeasured = { costUsd: 0, tokens: 0 };
      let previous = 0;
      for (const r of rows) {
        const d = dayOf(r.at);
        const cost = Number(r.cost) || 0;
        const tokens = Number(r.tokens) || 0;
        if (d < first) {
          if (before && d >= before) previous += cost;
          continue;
        }
        total.costUsd += cost;
        total.tokens += tokens;
        total.input += Number(r.input) || 0;
        total.output += Number(r.output) || 0;
        total.cacheRead += Number(r.cache_read) || 0;
        total.cacheWrite += Number(r.cache_write) || 0;
        if (!steps.has(r.step)) { steps.add(r.step); total.durationMs += Number(r.duration) || 0; }
        if (r.unmeasured) { unmeasured.costUsd += cost; unmeasured.tokens += tokens; }
        const family = (r.model && familyOf(r.model)) ?? null;
        const p = series.get(keyOf(d));
        if (p) {
          p.costUsd += cost;
          p.tokens += tokens;
          p.byFamily[family ?? ""] = (p.byFamily[family ?? ""] ?? 0) + cost;
        }
        const label = (r.model && modelLabel(r.model)) ?? null;
        models.add(r.unmeasured ? "" : (label ?? "?"), r, { label: r.unmeasured ? null : label, family: r.unmeasured ? null : family, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, (x) => {
          (x.input as number) += Number(r.input) || 0;
          (x.output as number) += Number(r.output) || 0;
          (x.cacheRead as number) += Number(r.cache_read) || 0;
          (x.cacheWrite as number) += Number(r.cache_write) || 0;
        });
        stages.add(r.stage ?? "avulso", r, { stage: r.stage ?? "avulso" });
        if (r.task) tasks.add(r.task, r, { key: r.task });
        if (r.release) releases.add(r.release, r, { id: r.release });
        payers.add(r.payer ?? "", r, { id: r.payer });
        const kind = r.provider as ProviderKind | null;
        providers.add(kind ?? "", r, { provider: kind, label: kind && KINDS[kind] ? KINDS[kind].label : null, estimated: !!(kind && KINDS[kind]?.gateway) });
      }

      // Names for the ids: task titles, release titles, people.
      const byTask = tasks.list(50);
      const byRelease = releases.list();
      const byPayer = payers.list();
      const names = async (sql: string, ids: unknown[], args: unknown[] = [projectId]) => {
        const list = ids.filter((x): x is string => typeof x === "string" && /^[0-9a-f-]{36}$|^T-\d+$/i.test(x));
        if (!list.length) return new Map<string, Record<string, unknown>>();
        return new Map((await c.query(sql, [...args, list])).rows.map((x) => [x.id as string, x]));
      };
      const taskNames = await names("SELECT key AS id, title FROM tasks WHERE project_id = $1 AND key = ANY($2::text[])", byTask.map((x) => x.key));
      const releaseNames = await names("SELECT id::text AS id, seq, title, version FROM releases WHERE project_id = $1 AND id::text = ANY($2::text[])", byRelease.map((x) => x.id));
      const people = await names("SELECT id::text AS id, name FROM users WHERE id::text = ANY($1::text[])", byPayer.map((x) => x.id), []);

      return {
        days,
        tz,
        unit,
        total: { ...total, costUsd: round(total.costUsd), steps: steps.size },
        previous: days ? round(previous) : null,
        unmeasured: { ...unmeasured, costUsd: round(unmeasured.costUsd) },
        series: [...series.values()].map((x) => ({
          ...x,
          costUsd: round(x.costUsd),
          byFamily: Object.fromEntries(Object.entries(x.byFamily).map(([k, v]) => [k, round(v)])),
        })),
        byModel: models.list(),
        byStage: stages.list(),
        byTask: byTask.map((x) => ({ ...x, title: (taskNames.get(x.key as string)?.title as string) ?? null })),
        moreTasks: Math.max(0, tasks.size() - byTask.length),
        byRelease: byRelease.map((x) => {
          const r = releaseNames.get(x.id as string);
          return { ...x, seq: r?.seq ?? null, title: r?.title ?? null, version: r?.version ?? null };
        }),
        byPayer: byPayer.map((x) => ({ ...x, name: (people.get(x.id as string)?.name as string) ?? null })),
        byProvider: providers.list(),
      };
    });
  });
}
