/**
 * A Claude run that hits the plan's limit waits for the reset and goes on with
 * the same conversation, instead of failing the step.
 */
import { posix } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const calls: { prompt: unknown; resume?: string }[] = [];
let rounds: unknown[][] = [];
vi.mock("@anthropic-ai/claude-agent-sdk", async (orig) => {
  const real = await orig<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return {
    ...real,
    query: ({ prompt, options }: { prompt: unknown; options: { resume?: string } }) => {
      calls.push({ prompt, resume: options.resume });
      const msgs = rounds.shift() ?? [];
      return (async function* () {
        for (const m of msgs) yield m;
      })();
    },
  };
});

const { runClaude, planLimitReached, MAX_TURN_EXTENSIONS } = await import("../src/runner/claude.js");
import type { StepContext } from "../src/runner/executor.js";

const init = { type: "system", subtype: "init", session_id: "sess-1", mcp_servers: [], claude_code_version: "x", model: "m", apiKeySource: "none" };
const result = (o: Record<string, unknown>) => ({ type: "result", total_cost_usd: 0.5, duration_ms: 1000, num_turns: 2, is_error: false, ...o });

function makeCtx(limitedUntil: () => number | null = () => 0, autoResume = true) {
  const statuses: string[] = [];
  const idled: number[] = [];
  const ctx = {
    step: { limits: { maxTurns: 5 } },
    machine: { call: async () => { throw new Error("no file"); } },
    cwd: "/w",
    path: posix,
    signal: new AbortController().signal,
    emit: (kind: string, text: string) => kind === "status" && statuses.push(text),
    claudeCredential: async () => ({ source: "oauth_token", env: {}, limitedUntil, autoResume, dispose: async () => {} }),
    idle: async (ms: number) => void idled.push(ms),
  } as unknown as StepContext;
  return { ctx, statuses, idled };
}

describe("the plan's limit during a run", () => {
  beforeEach(() => {
    calls.length = 0;
    rounds = [];
  });

  it("recognises Claude Code's ways of saying the plan is used up", () => {
    expect(planLimitReached("Claude AI usage limit reached|1900000000")).toBe(true);
    expect(planLimitReached("You've hit your limit · resets 3pm")).toBe(true);
    expect(planLimitReached("structured output invalid: expected string")).toBe(false);
    expect(planLimitReached("Claude run ended with error_max_turns")).toBe(false);
  });

  it("waits for the reset and continues the same conversation", async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    rounds = [
      [init, { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt } }, result({ subtype: "success", is_error: true, result: "Claude AI usage limit reached" })],
      [init, result({ subtype: "success", structured_output: { ok: true } })],
    ];
    const { ctx, statuses, idled } = makeCtx();
    const out = await runClaude(ctx, "faça", z.object({ ok: z.boolean() }), { tools: [], autoAnswer: true });
    expect(out).toEqual({ output: { ok: true }, usage: { costUsd: 1, durationMs: 2000, turns: 4, tokens: 0, models: ["m"], provider: "subscription" } });
    expect(calls).toEqual([{ prompt: "faça", resume: undefined }, { prompt: expect.stringMatching(/Continue exatamente de onde parou/), resume: "sess-1" }]);
    expect(idled).toHaveLength(1);
    expect(idled[0]).toBeGreaterThan(3600_000);
    expect(idled[0]).toBeLessThan(3600_000 + 120_000);
    expect(statuses.some((t) => t.startsWith("Limite do plano Claude atingido"))).toBe(true);
    expect(statuses).toContain("Plano Claude renovado: continuando de onde parou");
  });

  it("does not start while the plan is known to be at its limit", async () => {
    let until = Date.now() + 600_000;
    rounds = [[init, result({ subtype: "success", structured_output: { ok: true } })]];
    const { ctx, idled } = makeCtx(() => until);
    const wrapped = { ...ctx, idle: async (ms: number) => { idled.push(ms); until = 0; } } as StepContext;
    await runClaude(wrapped, "faça", z.object({ ok: z.boolean() }), { tools: [], autoAnswer: true });
    expect(idled).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("with \"Retomar sozinho\" off, the step stops at the limit and says so", async () => {
    rounds = [[init, { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day" } }, result({ subtype: "success", is_error: true, result: "limit" })]];
    const { ctx, idled } = makeCtx(() => Date.now() + 600_000, false);
    await expect(runClaude(ctx, "faça", z.object({ ok: z.boolean() }), { tools: [], autoAnswer: true })).rejects.toThrow(/retomada automática está desligada/);
    expect(idled).toHaveLength(0);
    expect(calls).toHaveLength(1);
  });

  it("out of turns while working, the same conversation gets more turns", async () => {
    rounds = [
      [init, result({ subtype: "error_max_turns", is_error: true, num_turns: 5 })],
      [init, result({ subtype: "success", structured_output: { ok: true } })],
    ];
    const { ctx, statuses, idled } = makeCtx();
    const out = await runClaude(ctx, "faça", z.object({ ok: z.boolean() }), { tools: [], autoAnswer: true });
    expect(out.usage).toEqual({ costUsd: 1, durationMs: 2000, turns: 7, tokens: 0, models: ["m"], provider: "subscription" });
    expect(calls).toEqual([{ prompt: "faça", resume: undefined }, { prompt: expect.stringMatching(/usou todos os passos/), resume: "sess-1" }]);
    expect(statuses).toContain(`Limite de 5 passos atingido: continuando a mesma conversa (prorrogação 1 de ${MAX_TURN_EXTENSIONS})`);
    expect(idled).toHaveLength(0);
  });

  it("after the extra rounds, running out of turns fails the step with a plain reason", async () => {
    rounds = Array.from({ length: MAX_TURN_EXTENSIONS + 1 }, () => [init, result({ subtype: "error_max_turns", is_error: true, num_turns: 5 })]);
    const { ctx, idled } = makeCtx();
    await expect(runClaude(ctx, "faça", z.object({ ok: z.boolean() }), { tools: [], autoAnswer: true })).rejects.toThrow(/usou 20 passos \(4 rodadas de 5\).*error_max_turns/);
    expect(calls).toHaveLength(MAX_TURN_EXTENSIONS + 1);
    expect(idled).toHaveLength(0);
  });

  it("other failures still fail the step", async () => {
    rounds = [[init, result({ subtype: "error_during_execution", is_error: true, errors: ["boom"] })]];
    const { ctx, idled } = makeCtx();
    await expect(runClaude(ctx, "faça", z.object({ ok: z.boolean() }), { tools: [], autoAnswer: true })).rejects.toThrow(/error_during_execution/);
    expect(calls).toHaveLength(1);
    expect(idled).toHaveLength(0);
  });
});
