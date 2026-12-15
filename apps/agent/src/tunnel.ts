import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { hostname, platform } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { PROTOCOL_VERSION, ServerMessage, ToolCallPayload, parseFrame, type AgentMessage } from "@auto-pilot/protocol";
import { AGENT_VERSION, agentHome, type AgentConfig } from "./config.js";
import { Denied, Ops } from "./ops.js";

export interface TunnelOptions {
  config: AgentConfig;
  log?: (msg: string) => void;
  /** Called when the server key is pinned for the first time (machines paired before protocol 2); save the config. */
  onPin?: (config: AgentConfig) => void;
  /** JSONL log of every operation; null turns it off. Default: <agent home>/audit.jsonl. */
  auditFile?: string | null;
  /** Backoff bounds for reconnecting, in ms. */
  minBackoffMs?: number;
  maxBackoffMs?: number;
}

/** Calls whose timestamp is further than this from the server clock are refused (replays). */
const MAX_SKEW_MS = 5 * 60 * 1000;

/**
 * Outbound-only connection to the relay. Authenticates by signing the
 * server's nonce, then runs the operations the server sends, each one signed
 * by the server key this machine pinned. Results produced while disconnected
 * are kept and sent after reconnecting.
 */
export class Tunnel {
  private ws: WebSocket | null = null;
  private authed = false;
  private stopped = false;
  private backoff: number;
  private heartbeat: NodeJS.Timeout | null = null;
  private clockOffset = 0;
  private readonly outbox: AgentMessage[] = [];
  private readonly running = new Map<string, AbortController>();
  private readonly seen = new Map<string, number>();
  private readonly log: (m: string) => void;
  readonly ops: Ops;

  constructor(private readonly opts: TunnelOptions) {
    this.backoff = opts.minBackoffMs ?? 1000;
    this.log = opts.log ?? ((m) => console.log(`[agent] ${m}`));
    this.ops = new Ops(opts.config, { auditFile: opts.auditFile === undefined ? join(agentHome(), "audit.jsonl") : opts.auditFile });
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    for (const a of this.running.values()) a.abort();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.ws?.close(1000, "agent stopping");
  }

  get connected() {
    return this.authed;
  }

  private connect() {
    const ws = new WebSocket(this.opts.config.wsUrl, { maxPayload: 64 * 1024 * 1024 });
    this.ws = ws;
    ws.on("message", (raw) => this.onMessage(raw.toString()));
    ws.on("close", () => this.onClose());
    ws.on("error", (err) => this.log(`connection error: ${err.message}`));
  }

  private onClose() {
    this.authed = false;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (this.stopped) return;
    const wait = Math.round(this.backoff * (0.75 + Math.random() * 0.5));
    this.backoff = Math.min(this.backoff * 2, this.opts.maxBackoffMs ?? 60_000);
    this.log(`disconnected; reconnecting in ${wait} ms`);
    setTimeout(() => this.connect(), wait).unref();
  }

  private sendNow(m: AgentMessage) {
    this.ws?.send(JSON.stringify(m));
  }

  private send(m: AgentMessage) {
    if (this.authed && this.ws?.readyState === WebSocket.OPEN) this.sendNow(m);
    else if (m.type === "tool.result") this.outbox.push(m); // output chunks are not worth keeping
  }

  private onMessage(raw: string) {
    const msg = parseFrame(ServerMessage, raw);
    if (!msg) return;
    const { config } = this.opts;
    switch (msg.type) {
      case "challenge": {
        const key = createPrivateKey(config.privateKeyPem);
        this.sendNow({
          type: "hello",
          protocol: PROTOCOL_VERSION,
          agentId: config.agentId,
          info: { hostname: hostname(), platform: platform(), agentVersion: AGENT_VERSION, maxParallelSteps: config.maxParallelSteps },
        });
        this.sendNow({ type: "auth", signature: sign(null, Buffer.from(msg.nonce), key).toString("base64") });
        return;
      }
      case "welcome": {
        if (!config.serverPublicKey) {
          config.serverPublicKey = msg.serverKey;
          this.opts.onPin?.(config);
          this.log("pinned the server key");
        } else if (config.serverPublicKey !== msg.serverKey) {
          this.log("the server key changed: refusing to connect (pair this machine again if this is expected)");
          this.stop();
          return;
        }
        this.clockOffset = msg.serverTime - Date.now();
        this.authed = true;
        this.backoff = this.opts.minBackoffMs ?? 1000;
        this.log(`connected as ${msg.agentId}`);
        this.heartbeat = setInterval(() => this.sendNow({ type: "heartbeat", runningCalls: this.running.size }), msg.heartbeatSec * 1000);
        this.heartbeat.unref();
        for (const m of this.outbox.splice(0)) this.sendNow(m);
        return;
      }
      case "tool.call":
        void this.runCall(msg.payload, msg.sig);
        return;
      case "tool.cancel":
        this.running.get(msg.callId)?.abort();
        return;
      case "error":
        this.log(`server error: ${msg.message}`);
        return;
    }
  }

  /** Verifies the server's signature and freshness; returns the call or null. */
  private verifyCall(payload: string, sig: string) {
    const pub = this.opts.config.serverPublicKey;
    if (!pub) return null;
    try {
      const key = createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" });
      if (!verify(null, Buffer.from(payload), key, Buffer.from(sig, "base64"))) return null;
    } catch {
      return null;
    }
    const call = parseFrame(ToolCallPayload, payload);
    if (!call) return null;
    const now = Date.now() + this.clockOffset;
    if (Math.abs(now - call.ts) > MAX_SKEW_MS) return null;
    for (const [id, t] of this.seen) if (now - t > 2 * MAX_SKEW_MS) this.seen.delete(id);
    if (this.seen.has(call.callId)) return null;
    this.seen.set(call.callId, call.ts);
    return call;
  }

  private async runCall(payload: string, sig: string) {
    const call = this.verifyCall(payload, sig);
    if (!call) {
      this.log("refused a call that is not signed by the pinned server key (or is a replay)");
      let callId = "unknown";
      try {
        callId = String(JSON.parse(payload).callId ?? "unknown").slice(0, 128) || "unknown";
      } catch {
        // keep unknown
      }
      return this.send({ type: "tool.result", callId, ok: false, denied: true, error: "call refused: bad signature or replay" });
    }
    const abort = new AbortController();
    this.running.set(call.callId, abort);
    try {
      const result = await this.ops.run(call.op, call.args, {
        stepId: call.stepId,
        signal: abort.signal,
        onOutput: (stream, chunk) => this.send({ type: "tool.output", callId: call.callId, stream, chunk }),
      });
      this.send({ type: "tool.result", callId: call.callId, ok: true, result });
    } catch (e) {
      const denied = e instanceof Denied;
      if (denied) this.log(`denied ${call.op}: ${(e as Error).message}`);
      this.send({ type: "tool.result", callId: call.callId, ok: false, denied, error: (e as Error).message.slice(0, 4000) });
    } finally {
      this.running.delete(call.callId);
    }
  }
}
