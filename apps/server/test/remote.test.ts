/**
 * Steps run on the server and reach the machine only through signed calls:
 * real server, Postgres, relay and agent; an executor that uses the machine.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { agentBuilt, pairAgent, type AgentHandle } from "./agent.js";
import type { Executor } from "../src/runner/executor.js";
import { Client, freshDatabase, postgresAvailable, startServer, until } from "./helpers.js";

const pgUp = await postgresAvailable();

const echo: Executor = async (ctx) => {
  if (ctx.step.input.description === "releitura") return reread(ctx);
  const file = ctx.path.join(ctx.cwd, "nota.txt");
  await ctx.machine.call("write_file", { path: file, content: String(ctx.step.input.description ?? "") });
  const out: string[] = [];
  const r = await ctx.machine.call(
    "exec",
    { command: "cat nota.txt; echo; uname -s; echo aviso >&2", cwd: ctx.cwd },
    {
      onOutput: (stream, c) => {
        out.push(c);
        ctx.emit(stream, c);
      },
    },
  );
  let refused = "";
  try {
    await ctx.machine.call("read_file", { path: "/etc/hostname" });
  } catch (e) {
    refused = (e as Error).message;
  }
  return { output: { stdout: r.stdout, streamed: out.join(""), refused } };
};

// Reads a file twice and runs a command with long output: what the tunnel spares.
async function reread(ctx: Parameters<Executor>[0]): ReturnType<Executor> {
  const file = ctx.path.join(ctx.cwd, "grande.txt");
  await ctx.machine.call("write_file", { path: file, content: "linha\n".repeat(20_000) });
  const first = await ctx.machine.call("read_file", { path: file });
  const again = await ctx.machine.call("read_file", { path: file });
  await ctx.machine.call("write_file", { path: file, content: "mudou\n" });
  const changed = await ctx.machine.call("read_file", { path: file });
  const long = await ctx.machine.call("exec", { command: "seq 1 20000", cwd: ctx.cwd });
  let live = "";
  const huge = await ctx.machine.call("exec", { command: "seq 1 300000", cwd: ctx.cwd, maxStream: 100_000 }, { onOutput: (_, c) => (live += c) });
  return {
    output: {
      same: first.content === again.content && first.sha256 === again.sha256 && again.content.length === 120_000,
      changed: changed.content,
      longHead: long.stdout.slice(0, 8),
      longTail: long.stdout.slice(-12),
      longCut: long.truncated,
      longOmitted: long.stdout.includes("caracteres omitidos"),
      hugeTail: huge.stdout.slice(-14),
      hugeLiveCut: live.includes("saída ao vivo cortada") && live.length < 101_000,
    },
  };
}

describe.skipIf(!pgUp || !agentBuilt())("remote execution", () => {
  let env: Awaited<ReturnType<typeof freshDatabase>>;
  let srv: Awaited<ReturnType<typeof startServer>>;
  let owner: Client;
  let tunnel: AgentHandle;
  let root: string;
  let projectId: string;

  beforeAll(async () => {
    env = await freshDatabase();
    srv = await startServer(env.db, { executors: { echo } });
    owner = srv.client();
  });
  afterAll(async () => {
    tunnel?.stop();
    await srv?.app.close();
    await env?.drop();
  });

  it("runs the step on the server and its operations on the machine, inside the allowed folder", async () => {
    await owner.signup("dono@example.com");
    projectId = (await owner.post(`/api/projects`, { key: "notas", name: "Notas" })).body.id;
    // The agent's own fence; the project's isolation, which comes before it, has its tests in isolation.test.ts.
    expect((await owner.patch(`/api/projects/${projectId}/settings`, { isolation: { enabled: false } })).status).toBe(200);
    const code = (await owner.post(`/api/pairing-codes`)).body.code;
    root = realpathSync(mkdtempSync(join(tmpdir(), "ap-remote-")));
    const cfg = await pairAgent(srv.base, code, root);
    // The project's own folder is <shared folder>/<key>.
    root = join(root, "notas");
    mkdirSync(root);
    expect(cfg.config().serverPublicKey).toBe(srv.relay.serverKey); // pinned at pairing
    await owner.put(`/api/machines/${cfg.agentId}/projects`, { projectIds: [projectId] });
    tunnel = cfg;
    tunnel.start();
    await until(() => srv.relay.isOnline(cfg.agentId));

    // A page open on the project gets each log line as it happens.
    const page = new WebSocket(`${srv.base.replace(/^http/, "ws")}/v1/ui`, { headers: { cookie: owner.cookie } });
    const live: { kind: string; text: string }[] = [];
    page.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === "step_event") live.push(m.event);
    });
    await new Promise((r) => page.once("open", r));
    page.send(JSON.stringify({ type: "watch", projectId }));
    // A page on another screen (the dashboard) only learns that a step moved: no log lines, no details.
    const elsewhere = new WebSocket(`${srv.base.replace(/^http/, "ws")}/v1/ui`, { headers: { cookie: owner.cookie } });
    const seen: any[] = [];
    elsewhere.on("message", (raw) => seen.push(JSON.parse(raw.toString())));
    await new Promise((r) => elsewhere.once("open", r));
    const heads: any[] = [];
    page.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === "step") heads.push(m.data);
    });

    const created = await owner.post(`/api/projects/${projectId}/steps`, { type: "echo", input: { description: "olá" } });
    const path = `/api/projects/${projectId}/steps/${created.body.stepId}`;
    const done = await until(async () => {
      const s = (await owner.get(path)).body;
      return ["succeeded", "failed"].includes(s.state) && s;
    });
    expect(done.state).toBe("succeeded");
    expect(done.output.stdout).toMatch(/^olá\n\w+/);
    expect(done.output.streamed).toContain("olá");
    expect(done.output.refused).toMatch(/outside the folders allowed/);
    // A project new on an agent works in <shared folder>/<key>.
    expect(readFileSync(join(root, "nota.txt"), "utf8")).toBe("olá");
    // Command output is stored per stream and reached the page while the step ran.
    const stored = (k: string) => done.events.filter((e: { kind: string }) => e.kind === k).map((e: { text: string }) => e.text).join("");
    expect(stored("stdout")).toMatch(/^olá\n\w+\n$/);
    expect(stored("stderr")).toBe("aviso\n");
    await until(() => live.some((e) => e.kind === "stderr"));
    expect(live.filter((e) => e.kind === "stdout").map((e) => e.text).join("")).toBe(stored("stdout"));
    // The watching page gets the step's header with at most its last log line.
    await until(() => heads.some((x) => x.state === "succeeded"));
    expect(heads.every((x) => x.events.length <= 1 && x.type === "echo")).toBe(true);
    expect(heads.find((x) => x.state === "succeeded").eventCount).toBe(done.events.length);
    expect(seen.some((m) => m.type === "step_event")).toBe(false);
    const slim = seen.filter((m) => m.type === "step");
    expect(slim.length).toBeGreaterThan(0);
    expect(slim.every((m) => Object.keys(m.data).sort().join() === "projectId,state,stepId")).toBe(true);
    elsewhere.close();
    page.close();
    const audit = readFileSync(join(cfg.home, "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(audit.map((a) => [a.op, a.ok])).toEqual([["workspace", true], ["write_file", true], ["exec", true], ["read_file", false]]);

    // The step shows what its calls cost on the tunnel, which is compressed.
    expect(done.traffic.calls).toBe(4);
    expect(done.traffic.compressed).toBe(true);
    expect(Object.keys(done.traffic.ops).sort()).toEqual(["exec", "read_file", "workspace", "write_file"]);
    expect(done.traffic.ops.exec.received).toBeGreaterThan(0);
    expect(done.traffic.ops.exec.saved).toBeGreaterThan(0); // the output came live, not twice
  });

  it("does not send again a file read unchanged, nor output that came live", async () => {
    const created = await owner.post(`/api/projects/${projectId}/steps`, { type: "echo", input: { description: "releitura" } });
    const path = `/api/projects/${projectId}/steps/${created.body.stepId}`;
    expect(created.body).toMatchObject({ stepId: expect.any(String) });
    let last: any;
    const done = await until(async () => {
      const s = (await owner.get(path)).body;
      last = s;
      return ["succeeded", "failed"].includes(s.state) && s;
    }, 12_000).catch((e) => {
      console.log(JSON.stringify({ ...last, events: last?.events?.slice(-5) }).slice(0, 3000));
      throw e;
    });
    expect(done.error).toBeUndefined();
    expect(done.output).toEqual({
      same: true,
      changed: "mudou\n",
      longHead: "1\n2\n3\n4\n",
      longTail: "19999\n20000\n",
      longCut: true,
      longOmitted: true,
      hugeTail: "299999\n300000\n",
      hugeLiveCut: true,
    });
    const reads = done.traffic.ops.read_file;
    expect(reads.calls).toBe(3);
    expect(reads.saved).toBe(120_000); // the second read came from the server's copy
    expect(reads.received).toBeLessThan(2 * 120_000);
  });
});
