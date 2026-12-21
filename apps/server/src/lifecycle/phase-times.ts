/**
 * When each phase of the project's current journey started and ended, for the phase line.
 * The phase log (written by a trigger) is the source; projects older than the log fall back
 * to what their stages and releases recorded.
 */
export const PHASE_ORDER = ["conception", "planning", "construction", "quality", "stable"] as const;
export type PhaseName = (typeof PHASE_ORDER)[number];
export type PhaseSpan = { start: string | null; end: string | null };

type When = Date | string | null | undefined;
const ms = (x: When) => (x == null ? null : new Date(x).getTime());
const iso = (x: number | null) => (x == null || Number.isNaN(x) ? null : new Date(x).toISOString());

export function phaseTimes(input: {
  phase: string;
  startedAt: When;
  log: { phase: string; at: When }[];
  stages: { phase: string; status: string; updatedAt: When }[];
  /** The release the project works on (or the last one), for projects older than the log. */
  release?: { startedAt: When; releasedAt: When } | null;
}): Record<PhaseName, PhaseSpan> {
  const started = ms(input.startedAt);
  // A restarted lifecycle forgets what came before it.
  const log = input.log
    .map((e) => ({ phase: e.phase, at: ms(e.at)! }))
    .filter((e) => e.at != null && (started == null || e.at >= started - 1000))
    .sort((a, b) => a.at - b.at);
  const cur = Math.max(0, PHASE_ORDER.indexOf(input.phase as PhaseName));
  const latest = (phase: string, until: number) => {
    let at: number | null = null;
    for (const e of log) if (e.phase === phase && e.at <= until) at = e.at;
    return at;
  };
  const after = (phase: string, from: number) => log.find((e) => e.at > from && e.phase !== phase)?.at ?? null;
  const stagesEnd = (phase: string) => {
    const ends = input.stages.filter((s) => s.phase === phase && s.status === "done").map((s) => ms(s.updatedAt)!).filter((x) => x != null);
    return ends.length ? Math.max(...ends) : null;
  };
  const out = {} as Record<PhaseName, PhaseSpan>;
  const curStart = (PHASE_ORDER[cur] === "conception" ? null : latest(PHASE_ORDER[cur]!, Infinity)) ?? (cur === 0 ? started : null);
  let prevStart = started, prevEnd: number | null = started;
  PHASE_ORDER.forEach((ph, i) => {
    if (i > cur) { out[ph] = { start: null, end: null }; return; }
    let start = i === 0 ? started : latest(ph, curStart ?? Infinity);
    // An entry older than the phase before it belongs to an earlier round (the phase was skipped this time).
    if (start != null && prevStart != null && start < prevStart) start = null;
    let end = i === cur ? null : start != null ? after(ph, start) : null;
    if (i < cur && end == null) {
      // No log: the stages (conception, planning) or the release tell when it ended.
      if (ph === "conception" || ph === "planning") { start ??= prevEnd; end = stagesEnd(ph); }
      else if (ph === "construction") start ??= ms(input.release?.startedAt) ?? prevEnd;
      else if (ph === "quality") end = PHASE_ORDER[cur] === "stable" ? (curStart ?? ms(input.release?.releasedAt)) : null;
    }
    if (i === cur && start == null) start = ph === "stable" ? ms(input.release?.releasedAt) ?? prevEnd : ph === "construction" ? ms(input.release?.startedAt) ?? prevEnd : prevEnd;
    out[ph] = { start: iso(start), end: iso(end) };
    if (start != null) prevStart = start;
    prevEnd = end ?? prevEnd;
  });
  return out;
}
