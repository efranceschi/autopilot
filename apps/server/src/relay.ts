import { createPublicKey, randomBytes, verify } from "node:crypto";
import type { WebSocket } from "ws";
import {
  AgentMessage,
  PROTOCOL_VERSION,
  parseFrame,
  type ServerMessage,
  type StepEnvelope,
} from "@auto-pilot/protocol";
import { publicStep, type Store, type StepRecord } from "./store.js";

export const HEARTBEAT_SEC = 15;

type Broadcast = (msg: { type: string; data: unknown }) => void;

/**
 * Terminates agent tunnels. An agent proves it holds the private key it
 * registered at pairing by signing a fresh nonce; until then every other
 * frame closes the connection.
 */
export class Relay {
  private readonly sockets = new Map<string, WebSocket>();
  private sweeper: NodeJS.Timeout;

  constructor(
    private readonly store: Store,
    private readonly broadcast: Broadcast,
    private readonly heartbeatSec = HEARTBEAT_SEC,
  ) {
    this.sweeper = setInterval(() => this.sweep(), 1000 * Math.max(1, Math.floor(heartbeatSec / 3)));
    this.sweeper.unref();
  }

  close() {
    clearInterval(this.sweeper);
    for (const ws of this.sockets.values()) ws.close(1001, "server shutting down");
  }

  isOnline(agentId: string) {
    return this.sockets.has(agentId);
  }

  handleConnection(ws: WebSocket) {
    const nonce = randomBytes(32).toString("base64");
    let claimedId: string | null = null;
    let agentId: string | null = null;
    const send = (m: ServerMessage) => ws.send(JSON.stringify(m));
    send({ type: "challenge", nonce });

    const authTimer = setTimeout(() => {
      if (!agentId) ws.close(4001, "auth timeout");
    }, 10_000);

    ws.on("message", (raw) => {
      const msg = parseFrame(AgentMessage, raw.toString());
      if (!msg) {
        send({ type: "error", message: "invalid frame" });
        return;
      }
      if (!agentId) {
        if (msg.type === "hello" && msg.protocol === PROTOCOL_VERSION) {
          claimedId = msg.agentId;
          const rec = this.store.agents.get(claimedId);
          if (rec) rec.info = { platform: msg.info.platform, agentVersion: msg.info.agentVersion, maxParallelSteps: msg.info.maxParallelSteps };
          return;
        }
        if (msg.type === "auth" && claimedId && this.verifySignature(claimedId, nonce, msg.signature)) {
          agentId = claimedId;
          clearTimeout(authTimer);
          this.attach(agentId, ws);
          send({ type: "welcome", agentId, heartbeatSec: this.heartbeatSec });
          this.flushQueue(agentId);
          return;
        }
        ws.close(4003, "authentication failed");
        return;
      }
      this.onAgentMessage(agentId, msg);
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      if (agentId && this.sockets.get(agentId) === ws) this.detach(agentId);
    });
  }

  /** Sends a step to its agent now if online; otherwise it stays queued. */
  dispatch(step: StepRecord) {
    const ws = this.sockets.get(step.agentId);
    if (!ws) return false;
    ws.send(JSON.stringify({ type: "step.dispatch", step: step.envelope } satisfies ServerMessage));
    step.state = "dispatched";
    this.emitStep(step);
    return true;
  }

  answer(step: StepRecord, askId: string, answers: Record<string, string>, allow?: boolean) {
    const ask = step.asks.get(askId);
    if (!ask || ask.answered) return false;
    const ws = this.sockets.get(step.agentId);
    if (!ws) return false;
    ws.send(
      JSON.stringify({
        type: "step.answer",
        stepId: step.envelope.stepId,
        askId,
        answers,
        ...(allow === undefined ? {} : { allow }),
      } satisfies ServerMessage),
    );
    ask.answered = true;
    if (![...step.asks.values()].some((a) => !a.answered)) step.state = "dispatched";
    this.emitStep(step);
    return true;
  }

  cancel(step: StepRecord) {
    const ws = this.sockets.get(step.agentId);
    ws?.send(JSON.stringify({ type: "step.cancel", stepId: step.envelope.stepId, attempt: step.envelope.attempt } satisfies ServerMessage));
  }

  private verifySignature(agentId: string, nonce: string, signature: string) {
    const rec = this.store.agents.get(agentId);
    if (!rec) return false;
    try {
      const key = createPublicKey({ key: Buffer.from(rec.publicKey, "base64"), format: "der", type: "spki" });
      return verify(null, Buffer.from(nonce), key, Buffer.from(signature, "base64"));
    } catch {
      return false;
    }
  }

  private attach(agentId: string, ws: WebSocket) {
    const previous = this.sockets.get(agentId);
    if (previous && previous !== ws) previous.close(4009, "replaced by a newer connection");
    this.sockets.set(agentId, ws);
    const rec = this.store.agents.get(agentId)!;
    rec.online = true;
    rec.lastSeen = Date.now();
    this.broadcast({ type: "agent", data: rec });
  }

  private detach(agentId: string) {
    this.sockets.delete(agentId);
    const rec = this.store.agents.get(agentId);
    if (rec) {
      rec.online = false;
      this.broadcast({ type: "agent", data: rec });
    }
  }

  private flushQueue(agentId: string) {
    for (const s of this.store.steps.values()) {
      if (s.agentId === agentId && s.state === "queued") this.dispatch(s);
    }
  }

  private sweep() {
    const limit = Date.now() - this.heartbeatSec * 3 * 1000;
    for (const [agentId, ws] of this.sockets) {
      const rec = this.store.agents.get(agentId);
      if (rec && rec.lastSeen < limit) {
        ws.terminate();
        this.detach(agentId);
      }
    }
  }

  private stepFor(agentId: string, stepId: string, attempt: number) {
    const s = this.store.steps.get(stepId);
    // An agent may only report on its own steps, and only for the current attempt.
    if (!s || s.agentId !== agentId || s.envelope.attempt !== attempt) return null;
    if (s.state === "succeeded" || s.state === "failed" || s.state === "cancelled") return null;
    return s;
  }

  private onAgentMessage(agentId: string, msg: AgentMessage) {
    const rec = this.store.agents.get(agentId);
    if (rec) rec.lastSeen = Date.now();
    switch (msg.type) {
      case "heartbeat":
        return;
      case "step.event": {
        const s = this.stepFor(agentId, msg.stepId, msg.attempt);
        if (!s || s.events.some((e) => e.seq === msg.seq)) return; // duplicates after reconnect are dropped
        s.events.push({ seq: msg.seq, kind: msg.kind, text: msg.text, at: Date.now() });
        this.broadcast({ type: "step.event", data: { stepId: msg.stepId, seq: msg.seq, kind: msg.kind, text: msg.text } });
        return;
      }
      case "step.ask": {
        const s = this.stepFor(agentId, msg.stepId, msg.attempt);
        if (!s) return;
        s.asks.set(msg.askId, {
          askId: msg.askId,
          kind: msg.kind,
          questions: msg.questions,
          tool: msg.tool,
          detail: msg.detail,
          answered: false,
        });
        s.state = "waiting";
        this.emitStep(s);
        return;
      }
      case "step.result": {
        const s = this.stepFor(agentId, msg.stepId, msg.attempt);
        if (!s) return; // a second delivery of the same attempt is ignored
        s.state = msg.status;
        s.output = msg.output;
        s.error = msg.error;
        s.finishedAt = Date.now();
        this.emitStep(s);
        return;
      }
      default:
        return;
    }
  }

  private emitStep(s: StepRecord) {
    this.broadcast({ type: "step", data: publicStep(s) });
  }
}

export type { StepEnvelope };
