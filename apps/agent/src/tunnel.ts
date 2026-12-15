import { createPrivateKey, randomUUID, sign } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { hostname, platform } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import {
  PROTOCOL_VERSION,
  STEP_TYPES,
  ServerMessage,
  parseFrame,
  type AgentMessage,
  type StepEnvelope,
} from "@auto-pilot/protocol";
import { AGENT_VERSION, isInside, type AgentConfig } from "./config.js";
import type { AskAnswer, Executor, StepContext } from "./executor.js";

export type Executors = Partial<Record<(typeof STEP_TYPES)[number], Executor>>;

interface Running {
  step: StepEnvelope;
  abort: AbortController;
  seq: number;
  pending: Map<string, (a: AskAnswer) => void>;
}

export interface TunnelOptions {
  config: AgentConfig;
  executors: Executors;
  log?: (msg: string) => void;
  /** Backoff bounds for reconnecting, in ms. */
  minBackoffMs?: number;
  maxBackoffMs?: number;
}

/**
 * Outbound-only connection to the relay. Authenticates by signing the
 * server's nonce, runs dispatched steps, and keeps frames produced while
 * disconnected in a buffer that is flushed after reconnecting (the server
 * drops duplicates by sequence number and ignores a second result).
 */
export class Tunnel {
  private ws: WebSocket | null = null;
  private authed = false;
  private stopped = false;
  private backoff: number;
  private heartbeat: NodeJS.Timeout | null = null;
  private readonly outbox: AgentMessage[] = [];
  readonly running = new Map<string, Running>();
  private readonly log: (m: string) => void;

  constructor(private readonly opts: TunnelOptions) {
    this.backoff = opts.minBackoffMs ?? 1000;
    this.log = opts.log ?? ((m) => console.log(`[agent] ${m}`));
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    for (const r of this.running.values()) r.abort.abort();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.ws?.close(1000, "agent stopping");
  }

  get connected() {
    return this.authed;
  }

  private connect() {
    const { config } = this.opts;
    const ws = new WebSocket(config.wsUrl, { maxPayload: 1024 * 1024 });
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
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, this.opts.maxBackoffMs ?? 60_000);
    this.log(`disconnected; reconnecting in ${wait} ms`);
    setTimeout(() => this.connect(), wait).unref();
  }

  private sendNow(m: AgentMessage) {
    this.ws?.send(JSON.stringify(m));
  }

  private send(m: AgentMessage) {
    if (this.authed && this.ws?.readyState === WebSocket.OPEN) this.sendNow(m);
    else this.outbox.push(m);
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
        this.authed = true;
        this.backoff = this.opts.minBackoffMs ?? 1000;
        this.log(`connected as ${msg.agentId}`);
        this.heartbeat = setInterval(
          () => this.sendNow({ type: "heartbeat", runningSteps: [...this.running.keys()] }),
          msg.heartbeatSec * 1000,
        );
        this.heartbeat.unref();
        for (const m of this.outbox.splice(0)) this.sendNow(m);
        return;
      }
      case "step.dispatch":
        void this.runStep(msg.step);
        return;
      case "step.answer": {
        const r = this.running.get(msg.stepId);
        const resolveAnswer = r?.pending.get(msg.askId);
        if (r && resolveAnswer) {
          r.pending.delete(msg.askId);
          resolveAnswer({ answers: msg.answers, allow: msg.allow });
        }
        return;
      }
      case "step.cancel":
        this.running.get(msg.stepId)?.abort.abort();
        return;
      case "error":
        this.log(`server error: ${msg.message}`);
        return;
    }
  }

  /** Workspace for a project: <first allowed root>/<projectId>, refused if it escapes the root. */
  private workspaceFor(projectId: string) {
    const root = this.opts.config.allowedRoots[0];
    if (!root) throw new Error("no allowed folder configured on this machine (run: autopilot-agent allow <dir>)");
    if (!/^[A-Za-z0-9._-]+$/.test(projectId)) throw new Error("invalid project id");
    const dir = join(root, projectId);
    mkdirSync(dir, { recursive: true });
    const real = realpathSync(dir);
    if (!isInside(root, real)) throw new Error("workspace escapes the allowed folder");
    return real;
  }

  private async runStep(step: StepEnvelope) {
    const { stepId, attempt } = step;
    const fail = (error: string) => this.send({ type: "step.result", stepId, attempt, status: "failed", error });
    if (this.running.has(stepId)) return; // already running (redelivery after reconnect)
    const executor = this.opts.executors[step.type];
    if (!executor) return fail(`step type ${step.type} is not enabled on this machine`);
    if (this.running.size >= this.opts.config.maxParallelSteps) return fail("machine is at capacity");

    let cwd: string;
    try {
      cwd = this.workspaceFor(step.projectId);
    } catch (e) {
      return fail((e as Error).message);
    }

    const r: Running = { step, abort: new AbortController(), seq: 0, pending: new Map() };
    this.running.set(stepId, r);
    const timer = setTimeout(() => r.abort.abort(), step.limits.timeoutSec * 1000);

    const ask = (kind: "question" | "permission", extra: Partial<Extract<AgentMessage, { type: "step.ask" }>>) =>
      new Promise<AskAnswer>((resolveAsk, rejectAsk) => {
        const askId = `ask_${randomUUID()}`;
        r.pending.set(askId, resolveAsk);
        r.abort.signal.addEventListener("abort", () => rejectAsk(new Error("step cancelled")), { once: true });
        this.send({ type: "step.ask", stepId, attempt, askId, kind, questions: [], ...extra });
      });

    const ctx: StepContext = {
      step,
      cwd,
      signal: r.abort.signal,
      emit: (kind, text) => this.send({ type: "step.event", stepId, attempt, seq: r.seq++, kind, text: text.slice(0, 16_000) }),
      askQuestions: (questions) => ask("question", { questions }),
      askPermission: async (tool, detail) => (await ask("permission", { tool, detail })).allow === true,
    };

    try {
      const out = await executor(ctx);
      this.send({ type: "step.result", stepId, attempt, status: "succeeded", output: out.output, usage: out.usage });
    } catch (e) {
      const status = r.abort.signal.aborted ? "cancelled" : "failed";
      this.send({ type: "step.result", stepId, attempt, status, error: (e as Error).message, usage: (e as { usage?: never }).usage });
    } finally {
      clearTimeout(timer);
      this.running.delete(stepId);
    }
  }
}
