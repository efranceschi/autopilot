/** What the runs say, in numbers a person can decide with, and no more than so few runs allow. */
import type { RunResult, Variant } from "./run.js";

export interface BenchFile {
  label: string;
  at: string;
  /** The harness that ran: its commit, and whether it had changes on top. */
  commit: string;
  dirty: boolean;
  variants: Variant[];
  results: RunResult[];
}

export interface Side {
  name: string;
  results: RunResult[];
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** Fisher's exact test, two-sided: how likely such a difference in passes is by chance alone. */
export function fisher(passA: number, a: number, passB: number, b: number): number {
  const lf = [0];
  for (let i = 1; i <= a + b; i++) lf[i] = lf[i - 1]! + Math.log(i);
  const choose = (n: number, k: number) => lf[n]! - lf[k]! - lf[n - k]!;
  const k = passA + passB;
  const p = (x: number) => Math.exp(choose(a, x) + choose(b, k - x) - choose(a + b, k));
  const seen = p(passA);
  let sum = 0;
  for (let x = Math.max(0, k - b); x <= Math.min(a, k); x++) if (p(x) <= seen * (1 + 1e-9)) sum += p(x);
  return Math.min(1, sum);
}

const MIN_RUNS = 3;
/** Below this, chance alone is an unlikely reason for the difference. */
const UNLIKELY = 0.1 + 1e-9;

export type Verdict = "melhor" | "pior" | "sem diferença clara" | "poucas execuções";
/** Passes first: cost only counts when both do the job. */
export function passVerdict(before: RunResult[], after: RunResult[]): Verdict {
  if (Math.min(before.length, after.length) < MIN_RUNS) return "poucas execuções";
  const ok = (r: RunResult[]) => r.filter((x) => x.state === "passed").length;
  if (fisher(ok(before), before.length, ok(after), after.length) > UNLIKELY) return "sem diferença clara";
  return ok(after) / after.length > ok(before) / before.length ? "melhor" : "pior";
}
/** Less is better, and it is said only when no run of one side reaches the other's. */
export function lessVerdict(before: number[], after: number[]): Verdict {
  if (Math.min(before.length, after.length) < MIN_RUNS) return "poucas execuções";
  if (Math.max(...after) < Math.min(...before)) return "melhor";
  if (Math.min(...after) > Math.max(...before)) return "pior";
  return "sem diferença clara";
}

const valid = (rs: RunResult[]) => rs.filter((r) => r.state !== "invalid");
const usd = (n: number) => `US$ ${n.toFixed(2)}`;
const min = (s: number) => `${(s / 60).toFixed(1)} min`;
const k = (n: number) => (n < 1000 ? `${n}` : n < 1e6 ? `${Math.round(n / 1000)} mil` : `${(n / 1e6).toFixed(1)} mi`);
const spread = (xs: number[], f: (n: number) => string) => (xs.length ? (xs.length > 1 ? `${f(median(xs))} (${f(Math.min(...xs))} a ${f(Math.max(...xs))})` : f(xs[0]!)) : "-");

const METRICS: [string, (r: RunResult) => number, (n: number) => string][] = [
  ["Custo", (r) => r.costUsd, usd],
  ["Tokens", (r) => r.tokens, k],
  ["Tempo", (r) => r.seconds, min],
  ["Turnos", (r) => r.turns, (n) => `${n}`],
];

/** One table per case: each side in a row, and what changed from the first side to each of the others. */
export function report(sides: Side[]): string {
  const out: string[] = [];
  const cases = [...new Set(sides.flatMap((s) => s.results.map((r) => r.case)))].sort();
  for (const id of cases) {
    out.push(`## ${id}`, "");
    const rows = sides.map((s) => ({ name: s.name, all: s.results.filter((r) => r.case === id) })).map((s) => ({ ...s, runs: valid(s.all) })).filter((s) => s.all.length);
    out.push(`| | Passou | ${METRICS.map(([n]) => n).join(" | ")} | Perguntas |`, `|---|---|---|${METRICS.map(() => "---|").join("")}`);
    for (const s of rows) {
      out.push(`| ${s.name} | ${s.runs.filter((r) => r.state === "passed").length} de ${s.runs.length} | ${METRICS.map(([, of, f]) => spread(s.runs.map(of), f)).join(" | ")} | ${spread(s.runs.map((r) => r.asked), (n) => `${n}`)} |`);
    }
    out.push("");
    const [first, ...others] = rows;
    for (const s of others) {
      if (new Set([...first!.all, ...s.all].map((r) => r.caseHash)).size > 1) {
        out.push(`- **${first!.name} → ${s.name}:** o caso mudou entre as duas; não dá para comparar`);
        continue;
      }
      if (Math.min(first!.runs.length, s.runs.length) < MIN_RUNS) {
        out.push(`- **${first!.name} → ${s.name}:** poucas execuções para dizer (são precisas ${MIN_RUNS} de cada lado)`);
        continue;
      }
      const cost = METRICS.map(([n, of]) => `${n.toLowerCase()} ${lessVerdict(first!.runs.map(of), s.runs.map(of))}`);
      out.push(`- **${first!.name} → ${s.name}:** acerto ${passVerdict(first!.runs, s.runs)}; ${cost.join("; ")}`);
    }
    for (const s of rows) {
      const lost = s.all.length - s.runs.length;
      if (lost) out.push(`- ${s.name}: ${lost} sem resposta do modelo, fora da conta (${s.all.find((r) => r.state === "invalid")!.error?.split("\n")[0] ?? "interrompida"})`);
      const why = new Map<string, number>();
      for (const r of s.runs) for (const w of r.error ? [r.error.split("\n")[0]!] : r.checks.filter((x) => !x.ok).map((x) => x.name)) why.set(w, (why.get(w) ?? 0) + 1);
      for (const [w, n] of [...why].sort((a, b) => b[1] - a[1])) out.push(`- ${s.name} reprovou ${n}×: ${w}`);
    }
    out.push("");
  }
  if (sides.length > 1) {
    const total = sides.map((s) => ({ name: s.name, runs: valid(s.results) }));
    out.push("## Todos os casos", "", ...total.map((s) => `- ${s.name}: ${s.runs.filter((r) => r.state === "passed").length} de ${s.runs.length} passaram, ${usd(s.runs.reduce((a, r) => a + r.costUsd, 0))}`), "");
  }
  return out.join("\n").trimEnd() + "\n";
}

/** The sides of one or more result files: each variant of each file. */
export function sidesOf(files: BenchFile[]): Side[] {
  return files.flatMap((f) =>
    f.variants.map((v) => ({ name: files.length === 1 ? v.name : f.variants.length === 1 && v.name === "padrao" ? f.label : `${f.label} · ${v.name}`, results: f.results.filter((r) => r.variant === v.name) })),
  );
}
