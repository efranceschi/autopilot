/**
 * Steps that have not started: why they wait (machine away, no place on the
 * server), and what a person does from the page: cancel, move to another
 * machine, put ahead.
 */
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import type { Executor } from "../src/runner/executor.js";
import { STEP_LIMITS } from "../src/lifecycle/flow.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();

/** Sleeps on the machine for the seconds in its description. */
const nap: Executor = async (ctx) => {
  const sec = Number(ctx.step.input.description ?? "0");
  if (sec) await ctx.machine.call("exec", { command: `sleep ${sec}`, cwd: ctx.cwd, timeoutMs: 60_000 }, { signal: ctx.signal });
  return { output: { slept: sec } };
};

describe.skipIf(!pgUp || !agentBuilt())("queued steps", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  let projectId: string;
  const agents: AgentHandle[] = [];
  const saved = STEP_LIMITS.echo;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: { echo: nap }, maxConcurrentSteps: 1, reconnectGraceMs: 500 });
    owner = srv.client();
    await owner.signup("dono@example.com");
    projectId = (await owner.post(`/api/projects`, { key: "fila", name: "Fila" })).body.id;
    for (let i = 0; i < 2; i++) {
      const code = (await owner.post(`/api/pairing-codes`)).body.code;
      const a = await pairAgent(srv.base, code, realpathSync(mkdtempSync(join(tmpdir(), "ap-q-"))));
      await owner.put(`/api/machines/${a.agentId}/projects`, { projectIds: [projectId] });
      agents.push(a);
    }
  });
  afterAll(async () => {
    if (saved) STEP_LIMITS.echo = saved;
    else delete STEP_LIMITS.echo;
    for (const a of agents) a.stop();
    await srv?.app.close();
    await env?.drop();
  });

  const send = async (seconds: number, machineId: string) =>
    (await owner.post(`/api/projects/${projectId}/steps`, { type: "echo", input: { description: String(seconds) }, machineId })).body;
  const step = (id: string) => owner.get(`/api/projects/${projectId}/steps/${id}`).then((r) => r.body);
  const final = (id: string, ms = 15_000) =>
    until(async () => {
      const s = await step(id);
      return ["succeeded", "failed", "cancelled", "timed_out"].includes(s.state) && s;
    }, ms);

  it("says a step waits for its machine, cancels it there, and moves it to another machine", async () => {
    const [a, b] = agents as [AgentHandle, AgentHandle];
    b.start();
    await until(() => srv.relay.isOnline(b.agentId));
    // a never connected: its step waits in its queue
    const waiting = await send(0, a.agentId);
    expect(waiting.state).toBe("queued");
    // The top bar's counter and the dashboard see it in the queue.
    expect((await owner.get("/api/live")).body).toMatchObject({ queued: 1 });
    const dash = (await owner.get("/api/dashboard")).body;
    expect(dash.totals.queued).toBe(1);
    expect(dash.inFlight.map((x: any) => x.stepId)).toContain(waiting.stepId);
    expect((await srv.client().get("/api/live")).status).toBe(401);
    expect(waiting.live.machineOnline).toBe(false);
    expect(waiting.machine.hostname).toBeTruthy();

    expect((await owner.post(`/api/projects/${projectId}/steps/${waiting.stepId}/cancel`)).status).toBe(200);
    const cancelled = await final(waiting.stepId);
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.error).toMatch(/cancelado na fila/);

    const other = await send(0, a.agentId);
    const machines = (await owner.get(`/api/projects/${projectId}/machines`)).body;
    expect(machines.find((m: { id: string }) => m.id === b.agentId).online).toBe(true);
    const moved = await owner.post(`/api/projects/${projectId}/steps/${other.stepId}/reassign`, { machineId: b.agentId });
    expect(moved.status).toBe(200);
    const done = await final(other.stepId);
    expect(done.state).toBe("succeeded");
    expect(done.machineId).toBe(b.agentId);
  });

  it("puts steps in line when the server is full, shows their place, and lets one go ahead", async () => {
    const b = agents[1]!;
    STEP_LIMITS.echo = { maxTurns: 1, timeoutSec: 3 };
    const first = await send(5, b.agentId);
    await until(async () => (await step(first.stepId)).state === "dispatched");
    const second = await send(0, b.agentId);
    const third = await send(0, b.agentId);
    const fourth = await send(0, b.agentId);
    const line = await until(async () => {
      const s = await step(fourth.stepId);
      return s.live.line?.position === 3 && s;
    });
    expect(line.live.line).toEqual({ position: 3, running: 1, capacity: 1 });
    // The Agentes page shows what is in progress on each agent, and what waits in line.
    const ms = (await owner.get("/api/machines")).body;
    expect(ms.find((m: { id: string }) => m.id === b.agentId)).toMatchObject({ running: 1, waiting: 3 });
    expect(ms.find((m: { id: string }) => m.id === agents[0]!.agentId)).toMatchObject({ running: 0, waiting: 0 });

    // the third goes ahead of the second; the fourth leaves the line
    expect((await owner.post(`/api/projects/${projectId}/steps/${third.stepId}/prioritize`)).status).toBe(200);
    expect((await step(third.stepId)).live.line.position).toBe(1);
    await owner.post(`/api/projects/${projectId}/steps/${fourth.stepId}/cancel`);
    expect((await final(fourth.stepId)).state).toBe("cancelled");

    // waiting in line does not use a step's time (limit 3 s, the line took about 5 s)
    const t = await final(third.stepId);
    const s2 = await final(second.stepId);
    expect([t.state, s2.state]).toEqual(["succeeded", "succeeded"]);
    // Compared in the database: both can finish within the same millisecond, which the API's dates cannot tell apart.
    const order = await env.db.tx(projectId, async (c) =>
      (await c.query<{ id: string }>("SELECT id FROM steps WHERE id = ANY($1) ORDER BY finished_at", [[third.stepId, second.stepId]])).rows.map((r) => r.id),
    );
    expect(order).toEqual([third.stepId, second.stepId]);
  });

  it("while an update waits, the running step finishes and new ones stay queued until released", async () => {
    const [, b] = agents as [AgentHandle, AgentHandle];
    b.start();
    await until(() => srv.relay.isOnline(b.agentId));
    const running = await send(1, b.agentId);
    await until(() => srv.relay.runningCount === 1);
    srv.relay.hold();
    const idle = srv.relay.whenIdle();
    const held = await send(0, b.agentId);
    expect(held.state).toBe("queued");
    await idle;
    // The result is stored before the step leaves the running ones: a restart now loses nothing.
    expect((await step(running.stepId)).state).toBe("succeeded");
    expect((await step(held.stepId)).state).toBe("queued");
    await srv.relay.release();
    expect((await final(held.stepId)).state).toBe("succeeded");
  });
});
