import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildServer } from "../src/app.js";
import { echoExecutor } from "../../agent/src/executor.js";
import { pair } from "../../agent/src/pair.js";
import { Tunnel } from "../../agent/src/tunnel.js";
import { allowRoot } from "../../agent/src/config.js";

const TOKEN = "test-admin-token";
const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

async function until<T>(fn: () => T | undefined | false, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("phase 0: pairing, tunnel, step with a question answered over HTTP", () => {
  let server: Awaited<ReturnType<typeof buildServer>>;
  let base: string;
  const tunnels: Tunnel[] = [];

  beforeEach(async () => {
    // publicUrl is fixed after listen, so build with a placeholder and patch it once the port is known.
    const opts = { adminToken: TOKEN, publicUrl: "http://127.0.0.1:0", heartbeatSec: 1 };
    server = await buildServer(opts);
    await server.app.listen({ port: 0, host: "127.0.0.1" });
    const addr = server.app.server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    opts.publicUrl = base;
  });

  afterEach(async () => {
    for (const t of tunnels.splice(0)) t.stop();
    await server.app.close();
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = auth) =>
    fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });

  it("rejects the API without the admin token", async () => {
    const r = await fetch(base + "/api/agents");
    expect(r.status).toBe(401);
  });

  it("pairing codes are single use", async () => {
    const { code } = await (await post("/api/pairing-codes", {})).json();
    await pair(base, code);
    await expect(pair(base, code)).rejects.toThrow(/403/);
  });

  it("runs an echo step end to end", async () => {
    const { code } = await (await post("/api/pairing-codes", {})).json();
    const cfg = allowRoot(await pair(base, code), mkdtempSync(join(tmpdir(), "ap-ws-")));
    const tunnel = new Tunnel({ config: cfg, executors: { echo: echoExecutor }, log: () => {}, minBackoffMs: 50 });
    tunnels.push(tunnel);
    tunnel.start();
    await until(() => server.relay.isOnline(cfg.agentId));

    const created = await (await post("/api/steps", { agentId: cfg.agentId, type: "echo", input: { description: "app de tarefas" } })).json();
    const stepId: string = created.stepId;

    const ask = await until(() => {
      const s = server.store.steps.get(stepId);
      return s && [...s.asks.values()].find((a) => !a.answered);
    });
    expect(server.store.steps.get(stepId)?.state).toBe("waiting");

    const r = await post(`/api/steps/${stepId}/answers`, { askId: ask.askId, answers: { "Seguimos com esta descrição?": "Sim" } });
    expect(r.status).toBe(200);
    // answering twice is refused
    expect((await post(`/api/steps/${stepId}/answers`, { askId: ask.askId, answers: {} })).status).toBe(409);

    const done = await until(() => {
      const s = server.store.steps.get(stepId);
      return s?.state === "succeeded" && s;
    });
    expect(done.output).toEqual({ description: "app de tarefas", answer: "Sim" });
    expect(done.events.map((e) => e.kind)).toEqual(["status", "log"]);
  });

  it("queues a step for an offline agent and dispatches it on connect", async () => {
    const { code } = await (await post("/api/pairing-codes", {})).json();
    const cfg = allowRoot(await pair(base, code), mkdtempSync(join(tmpdir(), "ap-ws-")));
    const created = await (await post("/api/steps", { agentId: cfg.agentId, type: "echo", input: {} })).json();
    expect(created.state).toBe("queued");

    const tunnel = new Tunnel({ config: cfg, executors: { echo: echoExecutor }, log: () => {}, minBackoffMs: 50 });
    tunnels.push(tunnel);
    tunnel.start();
    await until(() => server.store.steps.get(created.stepId)?.state === "waiting");
  });

  it("refuses an agent that cannot sign with the paired key", async () => {
    const { code } = await (await post("/api/pairing-codes", {})).json();
    const cfg = await pair(base, code);
    const other = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const tunnel = new Tunnel({ config: { ...cfg, privateKeyPem: other }, executors: {}, log: () => {}, minBackoffMs: 5000 });
    tunnels.push(tunnel);
    tunnel.start();
    await new Promise((r) => setTimeout(r, 400));
    expect(server.relay.isOnline(cfg.agentId)).toBe(false);
  });

  it("fails a step whose type is not enabled on the machine", async () => {
    const { code } = await (await post("/api/pairing-codes", {})).json();
    const cfg = allowRoot(await pair(base, code), mkdtempSync(join(tmpdir(), "ap-ws-")));
    const tunnel = new Tunnel({ config: cfg, executors: {}, log: () => {}, minBackoffMs: 50 });
    tunnels.push(tunnel);
    tunnel.start();
    await until(() => server.relay.isOnline(cfg.agentId));
    const created = await (await post("/api/steps", { agentId: cfg.agentId, type: "write_prd", input: {} })).json();
    const s = await until(() => server.store.steps.get(created.stepId)?.state === "failed" && server.store.steps.get(created.stepId));
    expect(s.error).toMatch(/not enabled/);
  });
});
