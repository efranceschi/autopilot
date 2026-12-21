/**
 * The most tasks the server runs at once: administrators change it from the
 * interface, it survives a restart, and the line follows a new size at once.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHAT_PARALLEL, MACHINE_PARALLEL_DEFAULT, Slots, chatWait, machineParallel } from "../src/relay.js";
import type { Executor } from "../src/runner/executor.js";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();

describe("Slots.resize", () => {
  it("starts the next in line when it grows and holds the line when it shrinks", async () => {
    const s = new Slots(1);
    const started: string[] = [];
    const take = (id: string) => s.acquire(id).then(() => started.push(id));
    await take("a");
    void take("b");
    void take("c");
    await Promise.resolve();
    expect(started).toEqual(["a"]);
    s.resize(3);
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toEqual(["a", "b", "c"]);
    expect(s.busy).toBe(3);

    // Down to 1 with 3 running: nobody stops; a new one waits until only 0 are left running.
    s.resize(1);
    void take("d");
    s.release();
    s.release();
    await new Promise((r) => setTimeout(r, 0));
    expect(started).not.toContain("d");
    s.release();
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toContain("d");
    expect(s.busy).toBe(1);
  });
});

describe("Slots per agent", () => {
  it("starts a step only when its agent has room, letting other agents' steps go first", async () => {
    const s = new Slots(3, 1);
    const started: string[] = [];
    const take = (id: string, group: string) => s.acquire(id, 0, undefined, group).then(() => started.push(id));
    void take("a1", "a");
    void take("a2", "a");
    void take("b1", "b");
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toEqual(["a1", "b1"]);
    expect(s.heldByGroup("a2")).toBe("a");
    expect(s.groupPosition("a2")).toBe(1);
    s.resizeGroup("a", 2);
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toEqual(["a1", "b1", "a2"]);
    expect(s.busy).toBe(3);
    s.release("a");
    expect(s.groupBusy("a")).toBe(1);
  });
});

describe.skipIf(!pgUp)("server parallelism setting", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  let other: Client;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { maxConcurrentSteps: 3 });
    admin = srv.client();
    await admin.signup("admin@example.com");
    other = srv.client();
    await other.signup("pessoa@example.com");
  });
  afterAll(async () => {
    await srv?.app.close();
    await env?.drop();
  });

  it("starts from the server's default and only administrators change it", async () => {
    expect((await admin.get("/api/admin/execution")).body).toMatchObject({ maxParallel: 3 });
    expect((await other.get("/api/admin/execution")).status).toBe(403);
    expect((await other.put("/api/admin/execution", { maxParallel: 8 })).status).toBe(403);
    expect((await admin.put("/api/admin/execution", { maxParallel: 0 })).status).toBe(400);
    expect((await admin.put("/api/admin/execution", { maxParallel: 99 })).status).toBe(400);
  });

  it("applies a new value at once, tells the project page, and keeps it after a restart", async () => {
    const r = await admin.put("/api/admin/execution", { maxParallel: 8 });
    expect(r.body).toMatchObject({ maxParallel: 8 });
    expect(srv.relay.slots.capacity).toBe(8);
    const projectId = (await admin.post(`/api/projects`, { key: "par", name: "Par" })).body.id;
    expect((await admin.get(`/api/projects/${projectId}/lifecycle`)).body.maxParallel).toBe(8);
    expect((await admin.patch(`/api/projects/${projectId}/settings`, { parallel: 8 })).status).toBe(200);

    await srv.app.close();
    srv = await startServer(env.db, { maxConcurrentSteps: 3 });
    expect(srv.relay.slots.capacity).toBe(8);
  });
});

/** Sleeps on the machine for the seconds in its description. */
const nap: Executor = async (ctx) => {
  const sec = Number(ctx.step.input.description ?? "0");
  if (sec) await ctx.machine.call("exec", { command: `sleep ${sec}`, cwd: ctx.cwd, timeoutMs: 60_000 }, { signal: ctx.signal });
  return { output: { slept: sec } };
};

describe("machineParallel", () => {
  it("uses the administrator's choice, else the agent's config, else 2, never unlimited", () => {
    expect(machineParallel(null)).toBe(MACHINE_PARALLEL_DEFAULT);
    expect(MACHINE_PARALLEL_DEFAULT).toBe(2);
    expect(machineParallel(null, 3)).toBe(3);
    expect(machineParallel(5, 3)).toBe(5);
    expect(machineParallel(999)).toBe(16);
  });
});

describe("chatWait", () => {
  it("estimates from the usual time of the answers and what is under way", () => {
    expect(chatWait(1, [10_000, 2_000], [])).toBeNull();
    expect(chatWait(1, [10_000, 2_000], [30_000, 20_000, 90_000])).toBe(20);
    expect(chatWait(2, [10_000, 2_000], [30_000])).toBe(28);
    expect(chatWait(3, [10_000, 2_000], [30_000])).toBe(50);
    // Longer than usual already: any moment now.
    expect(chatWait(1, [60_000], [30_000])).toBe(5);
  });
});

describe.skipIf(!pgUp || !agentBuilt())("steps at once per agent", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let admin: Client;
  let other: Client;
  let projectId: string;
  let agent: AgentHandle;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: { echo: nap }, maxConcurrentSteps: 4 });
    admin = srv.client();
    await admin.signup("admin@example.com");
    other = srv.client();
    await other.signup("pessoa@example.com");
    projectId = (await admin.post(`/api/projects`, { key: "agpar", name: "AgPar" })).body.id;
    const code = (await admin.post(`/api/pairing-codes`)).body.code;
    agent = await pairAgent(srv.base, code, realpathSync(mkdtempSync(join(tmpdir(), "ap-par-"))));
    await admin.put(`/api/machines/${agent.agentId}/projects`, { projectIds: [projectId] });
    agent.start();
    await until(() => srv.relay.isOnline(agent.agentId));
  });
  afterAll(async () => {
    agent?.stop();
    await srv?.app.close();
    await env?.drop();
  });

  const send = async (seconds: number) =>
    (await admin.post(`/api/projects/${projectId}/steps`, { type: "echo", input: { description: String(seconds) }, machineId: agent.agentId })).body;
  const step = (id: string) => admin.get(`/api/projects/${projectId}/steps/${id}`).then((r) => r.body);

  it("starts at the recommended 2 and only administrators change it", async () => {
    const m = (await admin.get("/api/machines")).body.find((x: any) => x.id === agent.agentId);
    expect(m).toMatchObject({ maxParallel: 2, maxParallelChosen: false });
    expect((await other.put(`/api/machines/${agent.agentId}/parallel`, { maxParallel: 3 })).status).toBe(403);
    expect((await admin.put(`/api/machines/${agent.agentId}/parallel`, { maxParallel: 0 })).status).toBe(400);
    expect((await admin.put(`/api/machines/${agent.agentId}/parallel`, { maxParallel: 17 })).status).toBe(400);
  });

  it("holds a step in the agent's line while it is full, and starts it when the limit grows", async () => {
    expect((await admin.put(`/api/machines/${agent.agentId}/parallel`, { maxParallel: 1 })).body).toMatchObject({ maxParallel: 1, maxParallelChosen: true });
    expect(srv.relay.machineMax(agent.agentId)).toBe(1);
    const first = await send(3);
    await until(async () => (await step(first.stepId)).state === "dispatched" && !(await step(first.stepId)).live?.line);
    const second = await send(3);
    const waiting = await until(async () => {
      const s = await step(second.stepId);
      return s.live?.line && s;
    });
    expect(waiting.live.line).toMatchObject({ agent: true, position: 1, running: 1, capacity: 1 });
    // The server has room (4): only the agent's limit holds it.
    expect(srv.relay.slots.busy).toBe(1);

    await admin.put(`/api/machines/${agent.agentId}/parallel`, { maxParallel: 2 });
    await until(async () => !(await step(second.stepId)).live?.line);
    expect(srv.relay.slots.busy).toBe(2);
  });

  it("goes back to the agent's own config with null", async () => {
    expect((await admin.put(`/api/machines/${agent.agentId}/parallel`, { maxParallel: null })).body).toMatchObject({ maxParallel: 2, maxParallelChosen: false });
    expect(srv.relay.machineMax(agent.agentId)).toBe(2);
  });
});
