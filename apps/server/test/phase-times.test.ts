/** When each phase started and ended, for the phase line (Início · phases · Pronto). */
import { describe, expect, it } from "vitest";
import { phaseTimes } from "../src/lifecycle/phase-times.js";

const t = (min: number) => new Date(Date.UTC(2026, 11, 20, 10, min)).toISOString();

describe("phaseTimes", () => {
  it("reads starts and ends from the phase log", () => {
    const r = phaseTimes({
      phase: "quality", startedAt: t(0), stages: [],
      log: [{ phase: "conception", at: t(0) }, { phase: "planning", at: t(10) }, { phase: "construction", at: t(15) }, { phase: "quality", at: t(50) }],
    });
    expect(r.conception).toEqual({ start: t(0), end: t(10) });
    expect(r.planning).toEqual({ start: t(10), end: t(15) });
    expect(r.construction).toEqual({ start: t(15), end: t(50) });
    expect(r.quality).toEqual({ start: t(50), end: null });
    expect(r.stable).toEqual({ start: null, end: null });
  });

  it("takes the latest round of construction, and a phase skipped this round has no start", () => {
    const r = phaseTimes({
      phase: "stable", startedAt: t(0), stages: [],
      log: [{ phase: "planning", at: t(5) }, { phase: "construction", at: t(10) }, { phase: "quality", at: t(20) }, { phase: "stable", at: t(30) },
        { phase: "construction", at: t(40) }, { phase: "stable", at: t(55) }],
    });
    expect(r.construction).toEqual({ start: t(40), end: t(55) });
    expect(r.quality.start).toBeNull();
    expect(r.stable.start).toBe(t(55));
  });

  it("falls back to stages and the release for projects older than the log", () => {
    const r = phaseTimes({
      phase: "stable", startedAt: t(0), log: [],
      stages: [{ phase: "conception", status: "done", updatedAt: t(8) }, { phase: "conception", status: "skipped", updatedAt: t(30) }, { phase: "planning", status: "done", updatedAt: t(12) }],
      release: { startedAt: t(13), releasedAt: t(60) },
    });
    expect(r.conception).toEqual({ start: t(0), end: t(8) });
    expect(r.planning).toEqual({ start: t(8), end: t(12) });
    expect(r.construction.start).toBe(t(13));
    expect(r.quality.end).toBe(t(60));
    expect(r.stable.start).toBe(t(60));
  });

  it("forgets what came before a restarted lifecycle", () => {
    const r = phaseTimes({ phase: "planning", startedAt: t(30), stages: [], log: [{ phase: "planning", at: t(5) }, { phase: "conception", at: t(30) }, { phase: "planning", at: t(40) }] });
    expect(r.conception).toEqual({ start: t(30), end: t(40) });
    expect(r.planning).toEqual({ start: t(40), end: null });
  });
});
