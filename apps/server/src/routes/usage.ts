import { z } from "zod";
import { requireUser, type AppContext } from "../app.js";
import { KINDS, type ProviderKind } from "../model-provider.js";
import { audit } from "../steps-repo.js";
import { familyOf } from "../usage-cost.js";

const DAY = 86_400_000;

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

/** The day a moment falls on in a time zone, as YYYY-MM-DD. */
const dayIn = (tz: string) => {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  return (d: Date) => f.format(d);
};

const round = (n: number) => Math.round(n * 10_000) / 10_000;

type Sum = { costUsd: number; tokens: number };
const add = (m: Map<string, Sum & Record<string, unknown>>, key: string, cost: number, tokens: number, extra: Record<string, unknown> = {}) => {
  const x = m.get(key) ?? { costUsd: 0, tokens: 0, ...extra };
  x.costUsd += cost;
  x.tokens += tokens;
  m.set(key, x);
};
const sorted = (m: Map<string, Sum & Record<string, unknown>>) =>
  [...m.values()].sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens).map((x) => ({ ...x, costUsd: round(x.costUsd) }));

/**
 * The usage button in the top bar: the tokens and the money the person's steps
 * spent (every provider; a gateway's money is an estimate), per day, provider,
 * project and model, and their month against the reference they set for
 * themselves (a soft limit: it only shows). Administrators may see everyone's.
 */
export function registerUsageRoutes({ app, db }: AppContext) {
  app.get("/api/usage", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const q = req.query as Record<string, unknown>;
    const days = [1, 7, 30].includes(Number(q.days)) ? Number(q.days) : 1;
    const everyone = q.who === "all" && req.user.isAdmin;
    const tz = zoneOf(q.tz);
    const dayOf = dayIn(tz);
    const now = new Date();
    const today = dayOf(now);
    const monthStart = `${today.slice(0, 8)}01`;
    // The last 30 days, in the person's time zone, oldest first.
    const last: string[] = [];
    for (let i = 29; i >= 0; i--) last.push(dayOf(new Date(now.getTime() - i * DAY)));
    const from = [...new Set(last)].slice(-30);
    const since = new Date(now.getTime() - 32 * DAY);
    const rows = (
      await db.pool.query<{ at: Date; project_id: string; project_name: string; provider: string | null; model: string | null; tokens: string; cache_read: string; cost: string }>(
        "SELECT at, project_id, project_name, provider, model, tokens, cache_read, cost FROM usage_rows($1, $2)",
        [everyone ? null : req.user.id, since],
      )
    ).rows;
    const me = await db.one<{ limit: string | null }>("SELECT usage_limit_usd AS limit FROM users WHERE id = $1", [req.user.id]);

    const period = new Set(from.slice(-days));
    // The same length of time just before (yesterday for today), to compare.
    const before = new Set(from.slice(-2 * days, -days));
    const daily = new Map(from.slice(-Math.max(days, 7)).map((d) => [d, { day: d, costUsd: 0, tokens: 0 }]));
    const byProvider = new Map<string, Sum & Record<string, unknown>>();
    const byProject = new Map<string, Sum & Record<string, unknown>>();
    const byModel = new Map<string, Sum & Record<string, unknown>>();
    const total = { costUsd: 0, tokens: 0, cacheRead: 0 };
    let previous = 0, month = 0, todayCost = 0, todayTokens = 0;
    for (const r of rows) {
      const d = dayOf(r.at);
      const cost = Number(r.cost) || 0;
      const tokens = Number(r.tokens) || 0;
      if (d >= monthStart) month += cost;
      if (d === today) { todayCost += cost; todayTokens += tokens; }
      const bar = daily.get(d);
      if (bar) { bar.costUsd += cost; bar.tokens += tokens; }
      if (before.has(d)) previous += cost;
      if (!period.has(d)) continue;
      total.costUsd += cost;
      total.tokens += tokens;
      total.cacheRead += Number(r.cache_read) || 0;
      const kind = r.provider as ProviderKind | null;
      add(byProvider, kind ?? "", cost, tokens, { provider: kind, label: kind && KINDS[kind] ? KINDS[kind].label : null, estimated: !!(kind && KINDS[kind]?.gateway) });
      add(byProject, r.project_id, cost, tokens, { id: r.project_id, name: r.project_name });
      const family = (r.model && familyOf(r.model)) ?? null;
      add(byModel, family ?? "", cost, tokens, { family });
    }
    const limit = me?.limit ? Number(me.limit) : null;
    return {
      days,
      tz,
      everyone,
      canSeeEveryone: req.user.isAdmin,
      today: { costUsd: round(todayCost), tokens: todayTokens },
      total: { ...total, costUsd: round(total.costUsd) },
      previous: round(previous),
      daily: [...daily.values()].map((x) => ({ ...x, costUsd: round(x.costUsd) })),
      byProvider: sorted(byProvider),
      byProject: sorted(byProject).slice(0, 8),
      byModel: sorted(byModel),
      // The month's reference is always the person's own, even when they look at everyone's.
      month: { costUsd: round(everyone ? await ownMonth(db, req.user.id, since, dayOf, monthStart) : month), limitUsd: limit },
    };
  });

  app.put("/api/me/usage-limit", async (req, reply) => {
    if (!requireUser(req, reply)) return;
    const body = z.object({ limitUsd: z.number().positive().max(10_000_000).nullable() }).strict().safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "valor inválido" });
    await db.tx(null, async (c) => {
      await c.query("UPDATE users SET usage_limit_usd = $2 WHERE id = $1", [req.user.id, body.data.limitUsd]);
      await audit(c, null, "user.usage_limit", { userId: req.user.id, target: req.user.id, detail: { limitUsd: body.data.limitUsd } });
    });
    return { limitUsd: body.data.limitUsd };
  });
}

async function ownMonth(db: AppContext["db"], userId: string, since: Date, dayOf: (d: Date) => string, monthStart: string) {
  const rows = (await db.pool.query<{ at: Date; cost: string }>("SELECT at, cost FROM usage_rows($1, $2)", [userId, since])).rows;
  return rows.reduce((n, r) => (dayOf(r.at) >= monthStart ? n + (Number(r.cost) || 0) : n), 0);
}
