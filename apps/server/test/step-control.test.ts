/**
 * Control of running steps: the clock stops while a person is asked, time
 * limits end a step as timed_out (apart from a cancel), failed steps run again,
 * and nothing a step started keeps running on the machine after it.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import type { Executor } from "../src/runner/executor.js";
import { STEP_LIMITS } from "../src/lifecycle/flow.js";
import { REVIEWED, REVIEW_STOP, StepClock } from "../src/relay.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();

describe("step clock", () => {
  it("does not run while paused", () => {
    vi.useFakeTimers();
    try {
      let expired = false;
      const clock = new StepClock(1000, () => (expired = true));
      vi.advanceTimersByTime(600);
      clock.pause();
      clock.pause(); // two questions at once
      vi.advanceTimersByTime(10_000);
      clock.resume();
      vi.advanceTimersByTime(10_000);
      expect(expired).toBe(false);
      clock.resume();
      vi.advanceTimersByTime(399);
      expect(expired).toBe(false);
      vi.advanceTimersByTime(1);
      expect(expired).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const pidIn = (file: string) => until(() => existsSync(file) && Number(readFileSync(file, "utf8").trim()) > 0 && Number(readFileSync(file, "utf8").trim()));

/** What the step does depends on its description. */
const control: Executor = async (ctx) => {
  const mode = String(ctx.step.input.description ?? "");
  const run = (command: string, extra: { background?: boolean; timeoutMs?: number } = {}) =>
    ctx.machine.call("exec", { command, cwd: ctx.cwd, timeoutMs: extra.timeoutMs ?? 60_000, background: extra.background ?? false }, { signal: ctx.signal });
  if (mode === "slow") await run("sleep 30");
  if (mode === "ask") {
    const a = await ctx.askQuestions([{ question: "Segue?", header: "Segue", multiSelect: false, options: [{ label: "Sim", description: "" }] }]);
    return { output: { answer: a.answers["Segue?"] ?? null } };
  }
  if (mode === "lost") await ctx.machine.call("exec", { command: "echo $$ > lost.pid; exec sleep 30", cwd: ctx.cwd, follow: true, idleMs: 60_000, remindMs: 60_000 }, { signal: ctx.signal });
  if (mode === "long") {
    const r = await ctx.machine.call("exec", { command: "sleep 3; echo fim", cwd: ctx.cwd, follow: true, idleMs: 60_000, remindMs: 60_000 }, { signal: ctx.signal });
    return { output: { out: r.stdout.trim(), follow: ctx.follow } };
  }
  if (mode === "fail") throw new Error("quebrou de propósito");
  if (mode === "background") {
    const r = await run("echo $$ > job.pid; exec sleep 30", { background: true });
    // Ends only once the command is surely running.
    while (!(await ctx.machine.call("stat", { path: ctx.path.join(ctx.cwd, "job.pid") })).exists) await new Promise((res) => setTimeout(res, 50));
    return { output: { jobId: r.jobId } };
  }
  return { output: { ok: true } };
};

describe.skipIf(!pgUp || !agentBuilt())("running steps", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  let tunnel: AgentHandle;
  let root: string;
  let projectId: string;
  let agentId: string;
  const saved = STEP_LIMITS.echo;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: { echo: control }, askTimeoutMs: 1500, heartbeatSec: 1 });
    owner = srv.client();
    await owner.signup("dono@example.com");
    projectId = (await owner.post(`/api/projects`, { key: "ctl", name: "Controle" })).body.id;
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    root = realpathSync(mkdtempSync(join(tmpdir(), "ap-ctl-")));
    tunnel = await pairAgent(srv.base, code, root);
    // The project's own folder is <shared folder>/<key>.
    root = join(root, "ctl");
    mkdirSync(root);
    agentId = tunnel.agentId;
    await owner.put(`/api/machines/${agentId}/projects`, { projectIds: [projectId] });
    tunnel.start();
    await until(() => srv.relay.isOnline(agentId));
  });
  afterAll(async () => {
    if (saved) STEP_LIMITS.echo = saved;
    else delete STEP_LIMITS.echo;
    tunnel?.stop();
    await srv?.app.close();
    await env?.drop();
  });

  const send = async (description: string) => (await owner.post(`/api/projects/${projectId}/steps`, { type: "echo", input: { description } })).body.stepId as string;
  const step = (id: string) => owner.get(`/api/projects/${projectId}/steps/${id}`).then((r) => r.body);
  const final = (id: string, ms = 10_000) => until(async () => {
    const s = await step(id);
    return ["succeeded", "failed", "cancelled", "timed_out"].includes(s.state) && s;
  }, ms);

  it("ends a step past its time as timed_out, and one a person stops as cancelled", async () => {
    STEP_LIMITS.echo = { maxTurns: 1, timeoutSec: 1 };
    const slow = await final(await send("slow"));
    expect(slow.state).toBe("timed_out");
    expect(slow.error).toMatch(/tempo esgotado/);

    STEP_LIMITS.echo = { maxTurns: 1, timeoutSec: 60 };
    const id = await send("slow");
    await until(async () => (await step(id)).state === "dispatched");
    await new Promise((r) => setTimeout(r, 300));
    await owner.post(`/api/projects/${projectId}/steps/${id}/cancel`);
    const s = await final(id);
    expect(s.state).toBe("cancelled");
    expect(s.error).toMatch(/cancelado por/);
  });

  it("asks about a task past its time instead of stopping it, and it goes on meanwhile", async () => {
    STEP_LIMITS.echo = { maxTurns: 1, timeoutSec: 1 };
    REVIEWED.add("echo");
    try {
      const id = await send("long");
      const asked = await until(async () => (await step(id)).asks?.find((a: any) => a.kind === "question" && !a.answered));
      expect(JSON.stringify(asked)).toMatch(/já trabalha há 1 s/);
      const done = await final(id);
      expect(done.state).toBe("succeeded");
      expect(done.output).toEqual({ out: "fim", follow: true });

      const other = await send("long");
      const ask = await until(async () => (await step(other)).asks?.find((a: any) => a.kind === "question"));
      const r = await owner.post(`/api/projects/${projectId}/steps/${other}/answers`, { askId: ask.askId, answers: { [ask.questions[0].question]: REVIEW_STOP } });
      expect(r.status).toBeLessThan(300);
      const s = await final(other);
      expect(s.state).toBe("cancelled");
      expect(s.error).toMatch(/parado por uma pessoa/);
    } finally {
      REVIEWED.delete("echo");
    }
  });

  it("tells at once that a command without a time limit was lost when its agent restarted", async () => {
    STEP_LIMITS.echo = { maxTurns: 1, timeoutSec: 60 };
    const id = await send("lost");
    await pidIn(join(root, "lost.pid"));
    await new Promise((r) => setTimeout(r, 2100)); // old enough to be missed
    tunnel.stop();
    await until(() => !srv.relay.isOnline(agentId));
    tunnel.start();
    const s = await final(id, 15_000);
    expect(s.state).toBe("failed");
    expect(s.error).toMatch(/restarted and lost/);
  }, 25_000);

  it("stops the clock while a question waits, and times out a question nobody answers", async () => {
    STEP_LIMITS.echo = { maxTurns: 1, timeoutSec: 1 };
    const id = await send("ask");
    const ask = await until(async () => (await step(id)).asks.find((a: { answered: boolean }) => !a.answered));
    await new Promise((r) => setTimeout(r, 1200)); // longer than the step's own limit
    await owner.post(`/api/projects/${projectId}/steps/${id}/answers`, { askId: ask.askId, answers: { "Segue?": "Sim" } });
    const answered = await final(id);
    expect(answered.state).toBe("succeeded");
    expect(answered.output.answer).toBe("Sim");

    STEP_LIMITS.echo = { maxTurns: 1, timeoutSec: 60 };
    const unanswered = await final(await send("ask"));
    expect(unanswered.state).toBe("timed_out");
    expect(unanswered.error).toMatch(/pergunta sem resposta/);
    // Its ask is closed: the page stops showing it, and a late click gets the step as it is now.
    expect(unanswered.asks.every((a: { answered: boolean }) => a.answered)).toBe(true);
    const late = await owner.post(`/api/projects/${projectId}/steps/${unanswered.stepId}/answers`, { askId: unanswered.asks[0].askId, answers: { "Segue?": "Sim" } });
    expect(late.status).toBe(409);
    expect(late.body.step.asks[0].answered).toBe(true);
  });

  it("runs a failed step again as a new attempt", async () => {
    const failed = await final(await send("fail"));
    expect(failed.state).toBe("failed");
    const again = await owner.post(`/api/projects/${projectId}/steps/${failed.stepId}/retry`);
    expect(again.status).toBe(201);
    expect(again.body.attempt).toBe(2);
    expect((await final(again.body.stepId)).state).toBe("failed");
    const ok = await final(await send("ok"));
    expect((await owner.post(`/api/projects/${projectId}/steps/${ok.stepId}/retry`)).status).toBe(409);
  });

  it("stops the background commands of a step when it ends", async () => {
    const done = await final(await send("background"));
    expect(done.state).toBe("succeeded");
    const pid = await pidIn(join(root, "job.pid"));
    await until(() => !alive(pid));
  });

  it("cancels on the machine a call the server no longer waits for", async () => {
    const ws = await srv.relay.call(agentId, null, "workspace", { projectKey: "ctl" });
    const file = join(ws.path, "orphan.pid");
    // A call the server forgets about (as after a restart): the next heartbeat names it, and it is cancelled.
    const pending = (srv.relay as unknown as { pending: Map<string, unknown> }).pending;
    const call = srv.relay.call(agentId, null, "exec", { command: "echo $$ > orphan.pid; exec sleep 30", cwd: ws.path, timeoutMs: 60_000 }).catch(() => null);
    const pid = await pidIn(file);
    pending.clear();
    await until(() => !alive(pid), 8000);
    void call;
  });
});
