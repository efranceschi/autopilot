/**
 * What a run cost, per model: the tokens Claude Code counted and their price.
 *
 * Every provider gets a price now, even when it is only an estimate. Claude
 * Code prices each model itself (it knows Anthropic's list prices and maps a
 * provider's own model names, such as Databricks', to them); when it could not
 * match a model, the table below prices it by its family. A gateway's price is
 * then adjusted by the percentage its owner set (their contract is not the
 * list price). On the subscription the money is only what the same work would
 * cost on the API: the plan itself is a flat fee.
 */

/** Tokens and money for one model. */
export interface ModelSpend {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
}

/** The part of Claude Code's per-model usage that we read. */
export interface RunModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  costUSD?: number;
  costBasis?: "list" | "managed" | "unknown";
  canonicalModel?: string;
}

/** US$ per million tokens: input, cache write (5 min), cache read, output. */
type Price = [number, number, number, number];

/**
 * Anthropic's list prices (platform.claude.com/docs/en/about-claude/pricing, 2026-12),
 * newest first within each family. Only used when Claude Code could not price a model.
 */
const PRICES: { family: string; version: number; price: Price }[] = [
  { family: "fable", version: 5.2, price: [8, 10, 0.2, 40] },
  { family: "fable", version: 5.1, price: [10, 12.5, 0.25, 50] },
  { family: "fable", version: 5, price: [10, 12.5, 1, 50] },
  { family: "mythos", version: 5.2, price: [8, 10, 0.2, 40] },
  { family: "mythos", version: 5, price: [10, 12.5, 1, 50] },
  { family: "opus", version: 5.5, price: [4, 5, 0.2, 20] },
  { family: "opus", version: 4.5, price: [5, 6.25, 0.5, 25] },
  { family: "opus", version: 4, price: [15, 18.75, 1.5, 75] },
  { family: "sonnet", version: 5.5, price: [2, 2.5, 0.1, 10] },
  { family: "sonnet", version: 5, price: [2, 2.5, 0.2, 10] },
  { family: "sonnet", version: 3, price: [3, 3.75, 0.3, 15] },
  { family: "haiku", version: 5.5, price: [0.1, 0.125, 0.01, 0.5] },
  { family: "haiku", version: 4.5, price: [1, 1.25, 0.1, 5] },
  { family: "haiku", version: 3, price: [0.8, 1, 0.08, 4] },
];
const FAMILIES = ["fable", "mythos", "opus", "sonnet", "haiku"] as const;

/** A model's family as the panel shows it ("Opus"), or null for a name we do not know. */
export function familyOf(model: string): string | null {
  const name = model.toLowerCase();
  const f = FAMILIES.find((x) => name.includes(x));
  return f ? f[0]!.toUpperCase() + f.slice(1) : null;
}

/** The version written after (or, in older names, before) the family: 5.5 in "claude-opus-5-5", 3.5 in "claude-3-5-sonnet". */
function versionOf(name: string, family: string): number | null {
  // "opus-4-5", "opus-4.5", "opus-5", "opus-4-5-20251101": the number right after the family.
  const m = name.slice(name.indexOf(family) + family.length).match(/^[-._ ]?(\d+)(?:[-._](\d)(?!\d))?/);
  // An older spelling puts the version first ("claude-3-5-sonnet").
  const before = m ? null : name.slice(0, name.indexOf(family)).match(/(\d+)(?:[-._](\d))?[-._ ]*$/);
  const v = m ?? before;
  return v ? Number(`${v[1]}.${v[2] ?? 0}`) : null;
}

/** A model as people name it ("Opus 5.5", "Sonnet"), whatever the provider calls it; null for one we do not know. */
export function modelLabel(model: string): string | null {
  const name = model.toLowerCase();
  const family = FAMILIES.find((x) => name.includes(x));
  if (!family) return null;
  const v = versionOf(name, family);
  const label = family[0]!.toUpperCase() + family.slice(1);
  return v === null ? label : `${label} ${Number.isInteger(v) ? v : v.toFixed(1)}`;
}

/** The list price for a model name in any provider's spelling ("databricks-claude-opus-4-5", "claude-sonnet-5-5"). */
export function listPrice(model: string): Price | null {
  const name = model.toLowerCase();
  const family = FAMILIES.find((x) => name.includes(x));
  if (!family) return null;
  const rows = PRICES.filter((p) => p.family === family);
  const version = versionOf(name, family) ?? Infinity;
  return (rows.find((r) => version >= r.version) ?? rows[rows.length - 1]!).price;
}

/** What one model's tokens cost at list price (US$). */
export function priceTokens(model: string, t: { input: number; output: number; cacheRead: number; cacheWrite: number }): number | null {
  const p = listPrice(model);
  if (!p) return null;
  return (t.input * p[0] + t.cacheWrite * p[1] + t.cacheRead * p[2] + t.output * p[3]) / 1e6;
}

const n = (x: number | undefined) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x : 0);

/**
 * One round's spend per model, from Claude Code's `modelUsage`. `factor` multiplies
 * the price (a gateway's adjustment; 1 = list price).
 */
export function spendOf(modelUsage: Record<string, RunModelUsage> | undefined, factor = 1): Record<string, ModelSpend> {
  const out: Record<string, ModelSpend> = {};
  for (const [model, u] of Object.entries(modelUsage ?? {})) {
    const t = { input: n(u.inputTokens), output: n(u.outputTokens), cacheRead: n(u.cacheReadInputTokens), cacheWrite: n(u.cacheCreationInputTokens) };
    const ours = priceTokens(u.canonicalModel ?? model, t) ?? priceTokens(model, t);
    // Claude Code's price when it knew the model; ours when it guessed; its guess when we cannot tell either.
    const base = u.costBasis === "unknown" ? ours ?? n(u.costUSD) : n(u.costUSD) || ours || 0;
    out[model] = { ...t, costUsd: base * factor };
  }
  return out;
}

/** Spend added up per model. */
export function addSpend(a: Record<string, ModelSpend> | undefined, b: Record<string, ModelSpend> | undefined): Record<string, ModelSpend> | undefined {
  if (!a || !b) return a ?? b;
  const out: Record<string, ModelSpend> = { ...a };
  for (const [m, s] of Object.entries(b)) {
    const x = out[m];
    out[m] = x
      ? { input: x.input + s.input, output: x.output + s.output, cacheRead: x.cacheRead + s.cacheRead, cacheWrite: x.cacheWrite + s.cacheWrite, costUsd: x.costUsd + s.costUsd }
      : { ...s };
  }
  return out;
}

/**
 * A resumed session's result counts from the start of the session (when its transcript kept the total),
 * so the round's own spend is what grew since the last round. A smaller count started over: it is all new.
 */
export function roundSpend(now: Record<string, ModelSpend>, before: Record<string, ModelSpend> | undefined): Record<string, ModelSpend> {
  if (!before || !Object.keys(before).length) return now;
  const grew = Object.entries(before).every(([m, b]) => {
    const x = now[m];
    return x && x.input >= b.input && x.output >= b.output && x.cacheRead >= b.cacheRead && x.cacheWrite >= b.cacheWrite;
  });
  if (!grew) return now;
  const out: Record<string, ModelSpend> = {};
  for (const [m, x] of Object.entries(now)) {
    const b = before[m];
    const d = b
      ? { input: x.input - b.input, output: x.output - b.output, cacheRead: x.cacheRead - b.cacheRead, cacheWrite: x.cacheWrite - b.cacheWrite, costUsd: Math.max(0, x.costUsd - b.costUsd) }
      : x;
    if (d.input || d.output || d.cacheRead || d.cacheWrite) out[m] = d;
  }
  return out;
}

/** Totals of a spend. */
export function spendTotals(s: Record<string, ModelSpend> | undefined): { tokens: number; costUsd: number } {
  let tokens = 0, costUsd = 0;
  for (const x of Object.values(s ?? {})) {
    tokens += x.input + x.output + x.cacheRead + x.cacheWrite;
    costUsd += x.costUsd;
  }
  return { tokens, costUsd };
}
