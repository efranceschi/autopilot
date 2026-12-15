import { createPublicKey, randomBytes, randomUUID, sign, verify, type KeyObject } from "node:crypto";
import type { WebSocket } from "ws";
import {
  AgentMessage,
  PROTOCOL_VERSION,
  TOOL_OPS,
  parseFrame,
  type OpArgs,
  type OpResult,
  type Question,
  type ServerMessage,
  type StepType,
  type ToolOp,
} from "@auto-pilot/protocol";
import { STEP_LIMITS } from "./lifecycle/flow.js";
import type { Db } from "./db/db.js";
import { FINAL_STATES, audit, loadStep, type PublicStep } from "./steps-repo.js";
import { pathFor, type AskAnswer, type EventKind, type StepContext } from "./runner/executor.js";
import type { Executors } from "./runner/index.js";
import { MachineError, type CallOptions, type Machine } from "./runner/machine.js";

export const HEARTBEAT_SEC = 15;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type StepNotifier = (orgId: string, step: PublicStep) => void;
/** Called once a step reached a final state (after it was stored). */
export type StepFinalHook = (orgId: string, stepId: string) => void;

export interface RelayOptions {
  heartbeatSec?: number;
  onFinal?: StepFinalHook;
  executors: Executors;
  /** Ed25519 private key that signs every call; machines pin its public half. */
  signingKey: KeyObject;
  /** Steps running at once on this server (each one is a Claude Code process). */
  maxConcurrentSteps?: number;
  /** How long a call waits for its machine to come back before it fails. */
  reconnectGraceMs?: number;
}

interface Live {
  ws: WebSocket;
  orgId: string;
  lastSeen: number;
}

interface PendingCall {
  machineId: string;
  op: ToolOp;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  onOutput?: CallOptions["onOutput"];
  timer: NodeJS.Timeout;
}

interface RunningStep {
  orgId: string;
  machineId: string;
  attempt: number;
  abort: AbortController;
  asks: Map<string, (a: AskAnswer) => void>;
}

class Slots {
  private free: number;
  private readonly waiting: (() => void)[] = [];
  constructor(n: number) {
    this.free = n;
  }
  async acquire() {
    if (this.free > 0) {
      this.free--;
      return;
    }
    await new Promise<void>((r) => this.waiting.push(r));
  }
  release() {
    const next = this.waiting.shift();
    if (next) next();
    else this.free++;
  }
}

/**
 * Terminates machine tunnels and runs steps. A machine proves it holds the key
 * it registered at pairing by signing a fresh nonce. Steps run here, on the
 * server; each operation they need on the project goes to the machine as a
 * call signed with the server key, and its answer is validated before use.
 */
export class Relay {
  private readonly live = new Map<string, Live>();
  private readonly offlineSince = new Map<string, number>();
  private readonly pending = new Map<string, PendingCall>();
  private readonly running = new Map<string, RunningStep>();
  private readonly sweeper: NodeJS.Timeout;
  private readonly heartbeatSec: number;
  private readonly graceMs: number;
  private readonly slots: Slots;
  readonly serverKey: string;

  constructor(
    private readonly db: Db,
    private readonly notify: StepNotifier,
    private readonly opts: RelayOptions,
  ) {
    this.heartbeatSec = opts.heartbeatSec ?? HEARTBEAT_SEC;
    this.graceMs = opts.reconnectGraceMs ?? 60_000;
    this.slots = new Slots(opts.maxConcurrentSteps ?? 4);
    this.serverKey = createPublicKey(opts.signingKey).export({ format: "der", type: "spki" }).toString("base64");
    this.sweeper = setInterval(() => this.sweep(), Math.min(1000 * Math.max(1, Math.floor(this.heartbeatSec / 3)), this.graceMs));
    this.sweeper.unref();
  }

  private closed = false;

  close() {
    this.closed = true;
    clearInterval(this.sweeper);
    for (const r of this.running.values()) r.abort.abort();
    for (const l of this.live.values()) l.ws.close(1001, "server shutting down");
  }

  isOnline(machineId: string) {
    return this.live.has(machineId);
  }

  /** Closes the tunnel of a revoked machine at once. */
  disconnect(machineId: string) {
    this.live.get(machineId)?.ws.close(4003, "machine revoked");
  }

  /** Steps interrupted by a restart of the server are failed (they cannot resume). */
  async failInterrupted() {
    const r = await this.db.pool.query("SELECT org_id, step_id FROM fail_interrupted_steps($1)", ["o servidor reiniciou durante o passo"]);
    for (const row of r.rows) this.opts.onFinal?.(row.org_id, row.step_id);
    return r.rowCount ?? 0;
  }

  // ---- machine connections -------------------------------------------------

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
      if (!msg) {
        let loose: { type?: unknown; protocol?: unknown } | null = null;
        try {
          loose = JSON.parse(raw);
        } catch {
          // not JSON
        }
        if (loose?.type === "hello" && loose.protocol !== PROTOCOL_VERSION) {
          send({ type: "error", message: `protocol ${PROTOCOL_VERSION} required: update autopilot-agent` });
          return ws.close(4010, "protocol version not supported");
        }
        return send({ type: "error", message: "invalid frame" });
      }
      if (!machineId) {
        if (msg.type === "hello" && UUID.test(msg.agentId)) {
          claimed = msg.agentId;
          return;
        }
        if (msg.type === "auth" && claimed) {
          const id = await this.db.one<{ org_id: string; public_key: string; revoked: boolean }>("SELECT * FROM machine_identity($1)", [claimed]);
          if (id && !id.revoked && verifySignature(id.public_key, nonce, msg.signature)) {
            machineId = claimed;
            clearTimeout(authTimer);
            this.live.get(machineId)?.ws.close(4009, "replaced by a newer connection");
            this.live.set(machineId, { ws, orgId: id.org_id, lastSeen: Date.now() });
            this.offlineSince.delete(machineId);
            await this.db.tx(id.org_id, (c) => c.query("UPDATE machines SET last_seen = now() WHERE id = $1", [machineId]));
            send({ type: "welcome", agentId: machineId, heartbeatSec: this.heartbeatSec, serverKey: this.serverKey, serverTime: Date.now() });
            await this.flushQueue(machineId);
            return;
          }
        }
        ws.close(4003, "authentication failed");
        return;
      }
      this.onAgentMessage(machineId, msg);
    };
    ws.on("message", (raw) => {
      // Frames from one machine are handled in order.
      queue = queue.then(() => onFrame(raw.toString())).catch(() => ws.close(1011, "internal error"));
    });
    ws.on("close", () => {
      clearTimeout(authTimer);
      if (machineId && this.live.get(machineId)?.ws === ws) {
        this.live.delete(machineId);
        this.offlineSince.set(machineId, Date.now());
      }
    });
  }

  private onAgentMessage(machineId: string, msg: AgentMessage) {
    const l = this.live.get(machineId);
    if (!l) return;
    l.lastSeen = Date.now();
    if (msg.type === "tool.output") {
      const p = this.pending.get(msg.callId);
      if (p && p.machineId === machineId) p.onOutput?.(msg.stream, msg.chunk);
      return;
    }
    if (msg.type !== "tool.result") return;
    const p = this.pending.get(msg.callId);
    if (!p || p.machineId !== machineId) return; // a machine answers only its own calls
    this.pending.delete(msg.callId);
    clearTimeout(p.timer);
    if (!msg.ok) return p.reject(new MachineError(msg.error ?? "operation failed", msg.denied === true));
    const parsed = TOOL_OPS[p.op].result.safeParse(msg.result);
    if (!parsed.success) return p.reject(new MachineError(`invalid answer from the machine for ${p.op}`));
    p.resolve(parsed.data);
  }

  private sweep() {
    const now = Date.now();
    const limit = now - this.heartbeatSec * 3 * 1000;
    for (const [id, l] of this.live) {
      if (l.lastSeen < limit) {
        l.ws.terminate();
        this.live.delete(id);
        this.offlineSince.set(id, now);
      }
    }
    // Calls to a machine that stayed away longer than the grace fail.
    for (const [callId, p] of this.pending) {
      const since = this.offlineSince.get(p.machineId);
      if (since !== undefined && now - since > this.graceMs) {
        this.pending.delete(callId);
        clearTimeout(p.timer);
        p.reject(new MachineError("the machine went offline"));
      }
    }
  }

  private send(machineId: string, m: ServerMessage) {
    this.live.get(machineId)?.ws.send(JSON.stringify(m));
  }

  private async waitOnline(machineId: string, signal?: AbortSignal) {
    const end = Date.now() + this.graceMs;
    while (!this.live.has(machineId)) {
      if (signal?.aborted) throw new Error("cancelled");
      if (Date.now() > end) throw new MachineError("the machine is offline");
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** Runs one operation on a machine. */
  async call<O extends ToolOp>(machineId: string, stepId: string | null, op: O, args: OpArgs<O>, opts: CallOptions = {}): Promise<OpResult<O>> {
    await this.waitOnline(machineId, opts.signal);
    if (opts.signal?.aborted) throw new Error("cancelled");
    const callId = `call_${randomUUID()}`;
    const payload = JSON.stringify({ callId, stepId, op, args, ts: Date.now() });
    const sig = sign(null, Buffer.from(payload), this.opts.signingKey).toString("base64");
    const a = args as { timeoutMs?: number };
    const limit = (op === "exec" ? (a.timeoutMs ?? 120_000) : op === "deploy" ? 2 * 3600_000 : 300_000) + this.graceMs;
    return new Promise<OpResult<O>>((resolve, reject) => {
      const done = () => {
        this.pending.delete(callId);
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        done();
        this.send(machineId, { type: "tool.cancel", callId });
        reject(new Error("cancelled"));
      };
      const timer = setTimeout(() => {
        done();
        reject(new MachineError(`no answer from the machine for ${op}`));
      }, limit);
      this.pending.set(callId, {
        machineId,
        op,
        resolve: (v) => (done(), resolve(v as OpResult<O>)),
        reject: (e) => (done(), reject(e)),
        onOutput: opts.onOutput,
        timer,
      });
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      this.send(machineId, { type: "tool.call", payload, sig });
    });
  }

  machine(machineId: string, stepId: string | null): Machine {
    return { id: machineId, call: (op, args, opts) => this.call(machineId, stepId, op, args, opts) };
  }

  // ---- steps ---------------------------------------------------------------

  /** Starts a queued step if its machine is online. The step runs on the server. */
  async dispatch(orgId: string, stepId: string) {
    const step = await this.db.tx(orgId, async (c) => {
      const s = await loadStep(c, stepId);
      if (!s || s.state !== "queued" || !this.live.has(s.machineId) || this.running.has(stepId)) return null;
      await c.query("UPDATE steps SET state = 'dispatched' WHERE id = $1", [stepId]);
      return { ...s, state: "dispatched" };
    });
    if (!step) return false;
    this.notify(orgId, step);
    void this.runStep(orgId, step).catch((e) => {
      if (!this.closed) console.error(`step ${stepId} could not be recorded: ${(e as Error).message}`);
    });
    return true;
  }

  private async runStep(orgId: string, s: PublicStep) {
    const r: RunningStep = { orgId, machineId: s.machineId, attempt: s.attempt, abort: new AbortController(), asks: new Map() };
    this.running.set(s.stepId, r);
    let seq = 0;
    let writes = Promise.resolve();
    const record = (fn: () => Promise<unknown>) => {
      writes = writes.then(fn).then(
        () => undefined,
        () => undefined,
      );
      return writes;
    };
    const limits = STEP_LIMITS[s.type] ?? { maxTurns: 30, timeoutSec: 1800 };
    const timer = setTimeout(() => r.abort.abort(), limits.timeoutSec * 1000);
    let result: { status: "succeeded" | "failed" | "cancelled"; output?: unknown; error?: string; usage?: unknown };
    await this.slots.acquire();
    try {
      const executor = this.opts.executors[s.type as StepType];
      if (!executor) throw new Error(`step type ${s.type} is not enabled on this server`);
      const machine = this.machine(s.machineId, s.stepId);
      const ws = await machine.call("workspace", { projectKey: s.projectKey }, { signal: r.abort.signal });
      const ask = (kind: "question" | "permission", extra: { questions?: Question[]; tool?: string; detail?: string }) =>
        new Promise<AskAnswer>((resolveAsk, rejectAsk) => {
          const askId = `ask_${randomUUID()}`;
          r.asks.set(askId, resolveAsk);
          r.abort.signal.addEventListener("abort", () => rejectAsk(new Error("step cancelled")), { once: true });
          void record(() => this.recordAsk(orgId, s.stepId, askId, kind, extra));
        });
      const ctx: StepContext = {
        step: { stepId: s.stepId, attempt: s.attempt, projectId: s.projectKey, type: s.type as StepType, input: s.input ?? {}, limits },
        machine,
        cwd: ws.path,
        path: pathFor(ws.platform),
        signal: r.abort.signal,
        emit: (kind: EventKind, text: string) => {
          const n = seq++;
          void record(() => this.recordEvent(orgId, s.stepId, n, kind, text.slice(0, 16_000)));
        },
        askQuestions: (questions) => ask("question", { questions }),
        askPermission: async (tool, detail) => (await ask("permission", { tool, detail })).allow === true,
      };
      const out = await executor(ctx);
      result = { status: "succeeded", output: out.output, usage: out.usage };
    } catch (e) {
      result = { status: r.abort.signal.aborted ? "cancelled" : "failed", error: (e as Error).message, usage: (e as { usage?: unknown }).usage };
    } finally {
      clearTimeout(timer);
      this.slots.release();
    }
    await writes;
    this.running.delete(s.stepId);
    if (this.closed) return; // shutting down: the step is failed at the next start
    await this.recordResult(orgId, s.machineId, s.stepId, result);
  }

  /** Writes inside the step's org, only while the step is unfinished; then tells the pages. */
  private async write(orgId: string, stepId: string, fn: (c: import("./db/db.js").Client) => Promise<unknown>) {
    const step = await this.db.tx(orgId, async (c) => {
      const own = await c.query("SELECT state FROM steps WHERE id = $1", [stepId]);
      const state = own.rows[0]?.state as string | undefined;
      if (!state || FINAL_STATES.includes(state)) return null;
      await fn(c);
      return loadStep(c, stepId);
    });
    if (step) this.notify(orgId, step);
    return step;
  }

  private recordEvent(orgId: string, stepId: string, seq: number, kind: EventKind, text: string) {
    return this.write(orgId, stepId, (c) =>
      c.query("INSERT INTO step_events(org_id, step_id, seq, kind, text) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", [orgId, stepId, seq, kind, text]),
    );
  }

  private recordAsk(orgId: string, stepId: string, askId: string, kind: string, extra: { questions?: Question[]; tool?: string; detail?: string }) {
    return this.write(orgId, stepId, async (c) => {
      await c.query("INSERT INTO step_asks(org_id, step_id, ask_id, kind, payload) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", [
        orgId,
        stepId,
        askId,
        kind,
        JSON.stringify({ questions: extra.questions ?? [], tool: extra.tool, detail: extra.detail }),
      ]);
      await c.query("UPDATE steps SET state = 'waiting' WHERE id = $1", [stepId]);
    });
  }

  private async recordResult(
    orgId: string,
    machineId: string,
    stepId: string,
    r: { status: "succeeded" | "failed" | "cancelled"; output?: unknown; error?: string; usage?: unknown },
  ) {
    const step = await this.write(orgId, stepId, async (c) => {
      await c.query("UPDATE steps SET state = $2, output = $3, error = $4, usage = $5, finished_at = now() WHERE id = $1", [
        stepId,
        r.status,
        r.output === undefined ? null : JSON.stringify(r.output),
        r.error ?? null,
        r.usage ? JSON.stringify(r.usage) : null,
      ]);
      await audit(c, orgId, `step.${r.status}`, { machineId, target: stepId });
    });
    if (step) this.opts.onFinal?.(orgId, stepId);
  }

  /** Records an answer and hands it to the running step. Returns false if already answered, unknown, or not running. */
  async answer(orgId: string, stepId: string, askId: string, answers: Record<string, string>, allow: boolean | undefined, userId: string) {
    const running = this.running.get(stepId);
    if (!running || running.orgId !== orgId) return false;
    const step = await this.db.tx(orgId, async (c) => {
      const s = await loadStep(c, stepId);
      if (!s || FINAL_STATES.includes(s.state)) return null;
      const r = await c.query(
        `UPDATE step_asks SET answer = $3, answered_by = $4, answered_at = now()
          WHERE step_id = $1 AND ask_id = $2 AND answered_at IS NULL RETURNING kind`,
        [stepId, askId, JSON.stringify({ answers, allow }), userId],
      );
      if (!r.rowCount) return null;
      const open = await c.query("SELECT 1 FROM step_asks WHERE step_id = $1 AND answered_at IS NULL", [stepId]);
      if (!open.rowCount) await c.query("UPDATE steps SET state = 'dispatched' WHERE id = $1 AND state = 'waiting'", [stepId]);
      await audit(c, orgId, r.rows[0].kind === "permission" ? "step.permission_answered" : "step.question_answered", {
        userId,
        target: stepId,
        detail: { askId, allow },
      });
      return loadStep(c, stepId);
    });
    if (!step) return false;
    const resolveAsk = running.asks.get(askId);
    running.asks.delete(askId);
    resolveAsk?.({ answers, ...(allow === undefined ? {} : { allow }) });
    this.notify(orgId, step);
    return true;
  }

  async cancel(orgId: string, stepId: string) {
    const s = await this.db.tx(orgId, (c) => loadStep(c, stepId));
    if (!s) return false;
    this.running.get(stepId)?.abort.abort();
    return true;
  }

  private async flushQueue(machineId: string) {
    const l = this.live.get(machineId);
    if (!l) return;
    const ids = await this.db.tx(l.orgId, async (c) =>
      (await c.query("SELECT id FROM steps WHERE machine_id = $1 AND state = 'queued' ORDER BY created_at", [machineId])).rows.map((r) => r.id as string),
    );
    for (const id of ids) await this.dispatch(l.orgId, id);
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
