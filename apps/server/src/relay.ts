import { createPublicKey, randomBytes, verify } from "node:crypto";
import type { WebSocket } from "ws";
import { AgentMessage, PROTOCOL_VERSION, parseFrame, type ServerMessage, type StepType } from "@auto-pilot/protocol";
import { STEP_LIMITS } from "./lifecycle/flow.js";
import type { Db } from "./db/db.js";
import { FINAL_STATES, audit, loadStep, type PublicStep } from "./steps-repo.js";

export const HEARTBEAT_SEC = 15;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type StepNotifier = (step: PublicStep) => void;
/** Called once a step reached a final state (after it was stored). */
export type StepFinalHook = (projectId: string, stepId: string) => void;

interface Live {
  ws: WebSocket;
  lastSeen: number;
}

/**
 * Terminates machine tunnels. A machine proves it holds the key it registered
 * at pairing by signing a fresh nonce. Everything it reports is written under
 * the step's project (RLS) and only for steps assigned to it.
 */
export class Relay {
  private readonly live = new Map<string, Live>();
  private readonly sweeper: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    private readonly notify: StepNotifier,
    private readonly heartbeatSec = HEARTBEAT_SEC,
    private readonly onFinal: StepFinalHook = () => {},
  ) {
    this.sweeper = setInterval(() => this.sweep(), 1000 * Math.max(1, Math.floor(heartbeatSec / 3)));
    this.sweeper.unref();
  }

  close() {
    clearInterval(this.sweeper);
    for (const l of this.live.values()) l.ws.close(1001, "server shutting down");
  }

  isOnline(machineId: string) {
    return this.live.has(machineId);
  }

  /** Closes the tunnel of a revoked machine at once. */
  disconnect(machineId: string) {
    this.live.get(machineId)?.ws.close(4003, "machine revoked");
  }

  handleConnection(ws: WebSocket) {
    const nonce = randomBytes(32).toString("base64");
    let claimed: string | null = null;
    let machineId: string | null = null;
    let queue = Promise.resolve();
    const send = (m: ServerMessage) => ws.send(JSON.stringify(m));
    send({ type: "challenge", nonce });
    const authTimer = setTimeout(() => {
      if (!machineId) ws.close(4001, "auth timeout");
    }, 10_000);

    const onFrame = async (raw: string) => {
      const msg = parseFrame(AgentMessage, raw);
      if (!msg) return send({ type: "error", message: "invalid frame" });
      if (!machineId) {
        if (msg.type === "hello" && msg.protocol === PROTOCOL_VERSION && UUID.test(msg.agentId)) {
          claimed = msg.agentId;
          return;
        }
        if (msg.type === "auth" && claimed) {
          const id = await this.db.one<{ public_key: string; revoked: boolean }>(
            "SELECT public_key, revoked_at IS NOT NULL AS revoked FROM machines WHERE id = $1",
            [claimed],
          );
          if (id && !id.revoked && verifySignature(id.public_key, nonce, msg.signature)) {
            machineId = claimed;
            clearTimeout(authTimer);
            this.live.get(machineId)?.ws.close(4009, "replaced by a newer connection");
            this.live.set(machineId, { ws, lastSeen: Date.now() });
            await this.db.one("UPDATE machines SET last_seen = now() WHERE id = $1", [machineId]);
            send({ type: "welcome", agentId: machineId, heartbeatSec: this.heartbeatSec });
            await this.flushQueue(machineId);
            return;
          }
        }
        ws.close(4003, "authentication failed");
        return;
      }
      await this.onAgentMessage(machineId, msg);
    };
    ws.on("message", (raw) => {
      // Frames from one machine are handled in order.
      queue = queue.then(() => onFrame(raw.toString())).catch(() => ws.close(1011, "internal error"));
    });
    ws.on("close", () => {
      clearTimeout(authTimer);
      if (machineId && this.live.get(machineId)?.ws === ws) this.live.delete(machineId);
    });

  }

  /** Sends a queued step to its machine if it is online. */
  async dispatch(projectId: string, stepId: string) {
    const step = await this.db.tx(projectId, async (c) => {
      const s = await loadStep(c, stepId);
      if (!s || s.state !== "queued" || !this.live.has(s.machineId)) return null;
      await c.query("UPDATE steps SET state = 'dispatched' WHERE id = $1", [stepId]);
      return { ...s, state: "dispatched" };
    });
    if (!step) return false;
    this.send(step.machineId, {
      type: "step.dispatch",
      step: {
        stepId: step.stepId,
        attempt: step.attempt,
        projectId: step.projectKey,
        type: step.type as StepType,
        input: step.input,
        limits: STEP_LIMITS[step.type] ?? { maxTurns: 30, timeoutSec: 1800 },
      },
    });
    this.notify(step);
    return true;
  }

  /** Records an answer and forwards it. Returns false if already answered, unknown, or the machine is offline. */
  async answer(projectId: string, stepId: string, askId: string, answers: Record<string, string>, allow: boolean | undefined, userId: string) {
    const step = await this.db.tx(projectId, async (c) => {
      const s = await loadStep(c, stepId);
      if (!s || !this.live.has(s.machineId) || FINAL_STATES.includes(s.state)) return null;
      const r = await c.query(
        `UPDATE step_asks SET answer = $3, answered_by = $4, answered_at = now()
          WHERE step_id = $1 AND ask_id = $2 AND answered_at IS NULL RETURNING kind`,
        [stepId, askId, JSON.stringify({ answers, allow }), userId],
      );
      if (!r.rowCount) return null;
      const open = await c.query("SELECT 1 FROM step_asks WHERE step_id = $1 AND answered_at IS NULL", [stepId]);
      if (!open.rowCount) await c.query("UPDATE steps SET state = 'dispatched' WHERE id = $1 AND state = 'waiting'", [stepId]);
      await audit(c, projectId, r.rows[0].kind === "permission" ? "step.permission_answered" : "step.question_answered", {
        userId,
        target: stepId,
        detail: { askId, allow },
      });
      return loadStep(c, stepId);
    });
    if (!step) return false;
    this.send(step.machineId, { type: "step.answer", stepId, askId, answers, ...(allow === undefined ? {} : { allow }) });
    this.notify(step);
    return true;
  }

  async cancel(projectId: string, stepId: string) {
    const s = await this.db.tx(projectId, (c) => loadStep(c, stepId));
    if (!s) return false;
    this.send(s.machineId, { type: "step.cancel", stepId, attempt: s.attempt });
    return true;
  }

  private send(machineId: string, m: ServerMessage) {
    this.live.get(machineId)?.ws.send(JSON.stringify(m));
  }

  private async flushQueue(machineId: string) {
    if (!this.live.has(machineId)) return;
    const rows = (await this.db.pool.query("SELECT id, project_id FROM machine_queued_steps($1)", [machineId])).rows;
    for (const r of rows) await this.dispatch(r.project_id as string, r.id as string);
  }

  private sweep() {
    const limit = Date.now() - this.heartbeatSec * 3 * 1000;
    for (const [id, l] of this.live) {
      if (l.lastSeen < limit) {
        l.ws.terminate();
        this.live.delete(id);
      }
    }
  }

  private async onAgentMessage(machineId: string, msg: AgentMessage) {
    const l = this.live.get(machineId);
    if (!l) return;
    l.lastSeen = Date.now();
    if (msg.type === "heartbeat" || msg.type === "hello" || msg.type === "auth") return;
    if (!UUID.test(msg.stepId)) return;
    const projectId = (await this.db.one<{ p: string | null }>("SELECT machine_step_project($1, $2) AS p", [msg.stepId, machineId]))?.p;
    if (!projectId) return;

    const step = await this.db.tx(projectId, async (c) => {
      // A machine may only report on its own, unfinished steps, for the current attempt.
      const own = await c.query(
        "SELECT state FROM steps WHERE id = $1 AND machine_id = $2 AND attempt = $3",
        [msg.stepId, machineId, msg.attempt],
      );
      const state = own.rows[0]?.state as string | undefined;
      if (!state || FINAL_STATES.includes(state)) return null;

      switch (msg.type) {
        case "step.event":
          await c.query(
            "INSERT INTO step_events(project_id, step_id, seq, kind, text) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
            [projectId, msg.stepId, msg.seq, msg.kind, msg.text],
          );
          break;
        case "step.ask":
          await c.query(
            "INSERT INTO step_asks(project_id, step_id, ask_id, kind, payload) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
            [projectId, msg.stepId, msg.askId, msg.kind, JSON.stringify({ questions: msg.questions, tool: msg.tool, detail: msg.detail })],
          );
          await c.query("UPDATE steps SET state = 'waiting' WHERE id = $1", [msg.stepId]);
          break;
        case "step.result":
          await c.query(
            "UPDATE steps SET state = $2, output = $3, error = $4, usage = $5, finished_at = now() WHERE id = $1",
            [msg.stepId, msg.status, msg.output === undefined ? null : JSON.stringify(msg.output), msg.error ?? null, msg.usage ? JSON.stringify(msg.usage) : null],
          );
          await audit(c, projectId, `step.${msg.status}`, { machineId, target: msg.stepId });
          break;
      }
      return loadStep(c, msg.stepId);
    });
    if (!step) return;
    this.notify(step);
    if (msg.type === "step.result") this.onFinal(projectId, msg.stepId);
  }
}

function verifySignature(publicKey: string, nonce: string, signature: string) {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    return verify(null, Buffer.from(nonce), key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}
