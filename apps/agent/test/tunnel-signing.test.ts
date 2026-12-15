/** The machine runs only calls signed by the server key it pinned, once each. */
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { AgentConfig } from "../src/config.js";
import { Tunnel } from "../src/tunnel.js";

const spki = (k: import("node:crypto").KeyObject) => k.export({ format: "der", type: "spki" }).toString("base64");

async function fakeServer(serverKey: string) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.on("listening", r));
  const results: any[] = [];
  let sock!: WebSocket;
  const ready = new Promise<void>((res) =>
    wss.on("connection", (ws) => {
      sock = ws;
      ws.send(JSON.stringify({ type: "challenge", nonce: "n".repeat(32) }));
      ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === "auth") ws.send(JSON.stringify({ type: "welcome", agentId: "a", heartbeatSec: 30, serverKey, serverTime: Date.now() }));
        if (m.type === "heartbeat") return;
        if (m.type === "tool.result") results.push(m);
        if (m.type === "hello") setTimeout(res, 50);
      });
    }),
  );
  const port = (wss.address() as { port: number }).port;
  return { wss, results, ready, send: (m: object) => sock.send(JSON.stringify(m)), url: `ws://127.0.0.1:${port}` };
}

describe("signed calls", () => {
  it("runs a signed call once, and refuses a forged, replayed or stale one", async () => {
    const server = generateKeyPairSync("ed25519");
    const forger = generateKeyPairSync("ed25519");
    const me = generateKeyPairSync("ed25519");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ap-sig-")));
    const srv = await fakeServer(spki(server.publicKey));
    const config: AgentConfig = {
      serverUrl: "",
      wsUrl: srv.url,
      agentId: "a",
      privateKeyPem: me.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      allowedRoots: [root],
      maxParallelSteps: 1,
      serverPublicKey: spki(server.publicKey),
    };
    const tunnel = new Tunnel({ config, log: () => {}, auditFile: null });
    tunnel.start();
    await srv.ready;
    await new Promise((r) => setTimeout(r, 50));

    const call = (key: typeof server.privateKey, callId: string, ts = Date.now()) => {
      const payload = JSON.stringify({ callId, stepId: null, op: "workspace", args: { projectKey: "p" }, ts });
      srv.send({ type: "tool.call", payload, sig: sign(null, Buffer.from(payload), key).toString("base64") });
    };
    call(server.privateKey, "ok-1");
    call(server.privateKey, "ok-1"); // replay
    call(forger.privateKey, "forged");
    call(server.privateKey, "stale", Date.now() - 60 * 60 * 1000);
    await new Promise((r) => setTimeout(r, 300));
    tunnel.stop();
    srv.wss.close();

    const ok = srv.results.filter((r) => r.ok);
    expect(ok).toHaveLength(1);
    expect(ok[0]).toMatchObject({ callId: "ok-1", result: { path: join(root, "p") } });
    expect(srv.results.filter((r) => !r.ok && r.denied)).toHaveLength(3);
  });

  it("refuses to connect when the server key changed", async () => {
    const pinned = generateKeyPairSync("ed25519");
    const other = generateKeyPairSync("ed25519");
    const me = generateKeyPairSync("ed25519");
    const srv = await fakeServer(spki(other.publicKey));
    const logs: string[] = [];
    const tunnel = new Tunnel({
      config: { serverUrl: "", wsUrl: srv.url, agentId: "a", privateKeyPem: me.privateKey.export({ format: "pem", type: "pkcs8" }).toString(), allowedRoots: [], maxParallelSteps: 1, serverPublicKey: spki(pinned.publicKey) },
      log: (m) => logs.push(m),
      auditFile: null,
    });
    tunnel.start();
    await srv.ready;
    await new Promise((r) => setTimeout(r, 100));
    expect(tunnel.connected).toBe(false);
    expect(logs.join("\n")).toMatch(/server key changed/);
    srv.wss.close();
  });
});
