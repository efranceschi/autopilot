import { allowedByRule } from "./allow-rules.js";
import type { Picture } from "./pictures.js";
import { AskFileError, type AskFile, putInFolder } from "./ask-files.js";
import { withFiles } from "./runner/asking.js";
import { storeTiming } from "./step-timing.js";
import { createPublicKey, randomBytes, randomUUID, sign, verify, type KeyObject } from "node:crypto";
import { effortForStep, modelForStep, projectStrategy } from "./tuning.js";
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
import type { Client, Db } from "./db/db.js";
import { FINAL_STATES, audit, loadStep, type FinalState, type PublicStep } from "./steps-repo.js";
import { STREAM_KINDS, pathFor, type AskAnswer, type EventKind, type PermissionRisk, type StepContext, type StepHold } from "./runner/executor.js";
import type { StepProgress } from "./runner/progress.js";
import type { Executors } from "./runner/index.js";
import { MachineError, type CallOptions, type Machine } from "./runner/machine.js";
import type { RunCredentialOrMissing } from "./model-provider.js";
import { ReadCache, TrafficMeter, clipOutput, type CallMeter } from "./traffic.js";
import { CANNOT_ISOLATE, isolationOf, limitOf, type Limits } from "./isolation.js";
import { NO_FOLDER } from "./project-folder.js";
import { suiteMemory } from "./suite-runs.js";
import { imagesById } from "./ideas.js";
import { mapMemory } from "./project-map-store.js";
import { toolMode } from "./tool-mode.js";
import { conventionMemory } from "./conventions.js";

export const HEARTBEAT_SEC = 15;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A call younger than this may not be in a heartbeat yet. */
const LOST_AFTER_MS = 2_000;

export type StepNotifier = (step: PublicStep) => void;
/** One line of a step's log, as stored. */
export interface StepEvent {
  seq: number;
  kind: EventKind;
  text: string;
  at: string;
}
/** Called for each line a running step adds to its log (sent to the pages without the whole step). */
export type StepEventNotifier = (projectId: string, stepId: string, event: StepEvent) => void;

/** Called when a running step starts to think or write, and while it writes (null: neither). Nothing of it is stored. */
export type StepProgressNotifier = (projectId: string, stepId: string, progress: StepProgress | null) => void;
/** While Claude writes, the pages hear of it at most this often. */
const PROGRESS_MS = 1000;

/** Command output is stored in pieces of at most this size, or every FLUSH_MS. */
const STREAM_PIECE = 8 * 1024;
const FLUSH_MS = 250;
/** Command output kept per step; past it the log says so and drops the rest. */
const STREAM_LIMIT = 2 * 1024 * 1024;
/** Steps with work to lose: at their limit a person is asked, instead of the step being stopped. */
export const REVIEWED = new Set<string>(["implement_task", "qa_gate"]);
export const REVIEW_STOP = "Parar e guardar o trabalho";
/** Called once a step reached a final state (after it was stored). */
export type StepFinalHook = (projectId: string, stepId: string) => void;

export interface RelayOptions {
  heartbeatSec?: number;
  onFinal?: StepFinalHook;
  /** Explains a permission request in plain words (a small model with the task's context); null when it cannot. */
  explainPermission?: (projectId: string, step: { stepId: string; type: string; input: unknown }, ask: { tool: string; detail: string; risk?: PermissionRisk }) => Promise<string | null>;
  /** Called once a step started waiting for a person (after it was stored): other work may go on meanwhile. */
  onWaiting?: StepFinalHook;
  onEvent?: StepEventNotifier;
  onProgress?: StepProgressNotifier;
  executors: Executors;
  /** Ed25519 private key that signs every call; machines pin its public half. */
  signingKey: KeyObject;
  /** Steps running at once on this server (each one is a Claude Code process). */
  maxConcurrentSteps?: number;
  /** How long a call waits for its machine to come back before it fails. */
  reconnectGraceMs?: number;
  /** The same for a call of a running step, which has work to lose (default 30 min, or reconnectGraceMs when that is set). */
  stepGraceMs?: number;
  /** How long a question or permission waits for a person before the step times out (default 24 h). */
  askTimeoutMs?: number;
  /** The Claude credential for a step's run: the subscription of whoever pays for it. */
  claudeCredential?: (projectId: string, stepId: string) => Promise<RunCredentialOrMissing>;
  /** A machine connected (true) or went away (false). */
  onMachineStatus?: (machineId: string, online: boolean) => void;
}

/**
 * A step's time limit. It runs only while the step works: it stops while the
 * step waits for a person, so a slow answer does not eat the step's time.
 */
export class StepClock {
  private left: number;
  private since: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private paused = 0;
  constructor(
    limitMs: number,
    private readonly onExpire: () => void,
  ) {
    this.left = limitMs;
    this.run();
  }
  private run() {
    this.since = Date.now();
    this.timer = setTimeout(this.onExpire, Math.max(0, this.left));
  }
  /** Stops the clock (nested: each pause needs its resume). */
  pause() {
    if (this.paused++ > 0 || this.since === null) return;
    this.left -= Date.now() - this.since;
    this.since = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
  resume() {
    if (this.paused === 0 || --this.paused > 0) return;
    this.run();
  }
  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.since = null;
    this.paused = Number.POSITIVE_INFINITY;
  }
}

interface Live {
  ws: WebSocket;
  lastSeen: number;
  /** The connection negotiated permessage-deflate. */
  compressed: boolean;
  /** Calls and background commands the last heartbeat said still run there (null: none came yet). */
  busy: number | null;
}

interface PendingCall {
  machineId: string;
  op: ToolOp;
  /** The step it works for (null: a page asked). */
  stepId: string | null;
  sentAt: number;
  /** Heartbeats in a row that did not have it among the calls running there. */
  missing: number;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  onOutput?: CallOptions["onOutput"];
  timer: NodeJS.Timeout | null;
  meter?: CallMeter;
}

interface RunningStep {
  projectId: string;
  machineId: string;
  attempt: number;
  abort: AbortController;
  /** Why the step was stopped from outside its executor, when it was. */
  stopped?: { status: "cancelled" | "timed_out"; reason: string };
  /** Background commands this step started on its machine (stopped when it ends). */
  jobs: Set<string>;
  /** Waiting for a place on this server (more steps than it runs at once). */
  inLine?: boolean;
  /** A message to Capt. Tom: it runs in the chat's own places. */
  chat?: boolean;
  /** When it got its place (ms). */
  startedAt?: number;
  /** Waiting without working, and why (the provider refused, the plan's limit, a new sign-in): the pages show it as paused. */
  hold?: StepHold | null;
  /** Claude thinks or writes now, with nothing in the log yet. */
  progress?: StepProgress | null;
  asks: Map<string, (a: AskAnswer) => void>;
  /** Puts a file a person sent with an answer in the project's folder; returns where. */
  putFile?: (name: string, data: Buffer) => Promise<string>;
  /** Bytes and time of this step's calls to its machine. */
  traffic: TrafficMeter;
}

/**
 * Places for steps running at once on this server, and on each agent (a group):
 * a step starts when both have room. The rest wait in one line, by priority then
 * arrival; a step whose agent is full lets the steps of other agents go first.
 */
export class Slots {
  private used = 0;
  private seq = 0;
  private readonly waiting: { stepId: string; priority: number; seq: number; group?: string; go: () => void }[] = [];
  private readonly groupCap = new Map<string, number>();
  private readonly groupUsed = new Map<string, number>();
  constructor(
    private cap: number,
    private readonly groupDefault = Number.POSITIVE_INFINITY,
  ) {}
  get capacity() {
    return this.cap;
  }
  /**
   * Changes how many run at once. More places start the next in line now; fewer
   * stop nobody: the running ones finish and the line waits until it fits again.
   */
  resize(capacity: number) {
    this.cap = capacity;
    this.pump();
  }
  /** Changes how many run at once in one group (an agent), the same way. */
  resizeGroup(group: string, capacity: number) {
    this.groupCap.set(group, capacity);
    this.pump();
  }
  groupCapacity(group: string) {
    return this.groupCap.get(group) ?? this.groupDefault;
  }
  groupBusy(group: string) {
    return this.groupUsed.get(group) ?? 0;
  }
  private fits(group?: string) {
    return this.used < this.cap && (group === undefined || this.groupBusy(group) < this.groupCapacity(group));
  }
  private take(group?: string) {
    this.used++;
    if (group !== undefined) this.groupUsed.set(group, this.groupBusy(group) + 1);
  }
  private pump() {
    for (let i = 0; i < this.waiting.length && this.used < this.cap; ) {
      const w = this.waiting[i]!;
      if (!this.fits(w.group)) {
        i++;
        continue;
      }
      this.waiting.splice(i, 1);
      this.take(w.group);
      w.go();
    }
  }
  /** Waits for a place. Rejects if the signal aborts first (the step was cancelled in line). */
  async acquire(stepId: string, priority = 0, signal?: AbortSignal, group?: string) {
    await new Promise<void>((resolve, reject) => {
      const entry = { stepId, priority, seq: this.seq++, group, go: () => (signal?.removeEventListener("abort", onAbort), resolve()) };
      const onAbort = () => {
        const i = this.waiting.indexOf(entry);
        if (i >= 0) this.waiting.splice(i, 1);
        reject(new Error("cancelado na fila"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(entry);
      this.sort();
      this.pump();
    });
  }
  release(group?: string) {
    this.used = Math.max(0, this.used - 1);
    if (group !== undefined) this.groupUsed.set(group, Math.max(0, this.groupBusy(group) - 1));
    this.pump();
  }
  /** 1-based place in line, or null when the step is not waiting. */
  position(stepId: string) {
    const i = this.waiting.findIndex((w) => w.stepId === stepId);
    return i < 0 ? null : i + 1;
  }
  /** A waiting step that the server has room for: its agent is full. */
  heldByGroup(stepId: string) {
    const w = this.waiting.find((x) => x.stepId === stepId);
    return w?.group !== undefined && this.used < this.cap ? w.group : null;
  }
  /** 1-based place among the steps waiting for the same group. */
  groupPosition(stepId: string) {
    const w = this.waiting.find((x) => x.stepId === stepId);
    if (!w || w.group === undefined) return null;
    return this.waiting.filter((x) => x.group === w.group).indexOf(w) + 1;
  }
  waitingIds() {
    return this.waiting.map((w) => w.stepId);
  }
  get busy() {
    return this.used;
  }
  /** Moves a waiting step ahead of the others. */
  prioritize(stepId: string, priority: number) {
    const w = this.waiting.find((x) => x.stepId === stepId);
    if (!w) return false;
    w.priority = priority;
    this.sort();
    return true;
  }
  private sort() {
    this.waiting.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
  }
}

/** Steps one agent runs at once when no one chose (the agent's own config says 2 unless changed). */
export const MACHINE_PARALLEL_DEFAULT = 2;
export const MACHINE_PARALLEL_LIMIT = 16;

/**
 * Messages to Capt. Tom each agent answers at once, besides its steps: a person
 * talking never waits for a task to finish. Short runs on a small model.
 */
export const CHAT_PARALLEL = 2;
/** The latest answers whose time gives the estimate for a message in line. */
const CHAT_TIMES = 20;

/**
 * About how long until the message at `position` in line starts: the answers under way
 * end at the usual time, oldest first. Null when no answer was timed yet.
 */
export function chatWait(position: number, elapsedMs: number[], timesMs: number[], capacity = CHAT_PARALLEL) {
  if (!timesMs.length) return null;
  const usual = [...timesMs].sort((a, b) => a - b)[Math.floor(timesMs.length / 2)]!;
  const left = elapsedMs.map((e) => Math.max(5_000, usual - e)).sort((a, b) => a - b);
  const first = left[(position - 1) % capacity] ?? left.at(-1) ?? 5_000;
  return Math.ceil((first + Math.floor((position - 1) / capacity) * usual) / 1000);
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
  /** Background commands being stopped now. */
  private readonly killing = new Set<string>();
  /** What machines sent back for reads, to answer a re-read of an unchanged file from here. */
  readonly reads = new ReadCache();
  private readonly sweeper: NodeJS.Timeout;
  private readonly heartbeatSec: number;
  private readonly graceMs: number;
  private readonly stepGraceMs: number;
  readonly slots: Slots;
  /** The chat's own places on each agent, outside the server's and the agent's limits. */
  readonly chatSlots = new Slots(Number.POSITIVE_INFINITY, CHAT_PARALLEL);
  /** How long the latest answers of the chat took (ms). */
  private readonly chatTimes: number[] = [];
  readonly serverKey: string;

  constructor(
    private readonly db: Db,
    private readonly notify: StepNotifier,
    private readonly opts: RelayOptions,
  ) {
    this.heartbeatSec = opts.heartbeatSec ?? HEARTBEAT_SEC;
    this.graceMs = opts.reconnectGraceMs ?? 60_000;
    this.stepGraceMs = opts.stepGraceMs ?? opts.reconnectGraceMs ?? 30 * 60_000;
    this.slots = new Slots(opts.maxConcurrentSteps ?? 4, MACHINE_PARALLEL_DEFAULT);
    this.serverKey = createPublicKey(opts.signingKey).export({ format: "der", type: "spki" }).toString("base64");
    this.sweeper = setInterval(() => this.sweep(), Math.min(1000 * Math.max(1, Math.floor(this.heartbeatSec / 3)), this.graceMs));
    this.sweeper.unref();
  }

  /** Steps executing right now on this server (a restart interrupts them). */
  get runningCount() {
    return this.running.size;
  }

  /** Per machine: steps executing now and steps waiting for a place on this server. */
  activityByMachine() {
    const by = new Map<string, { running: number; waiting: number }>();
    for (const r of this.running.values()) {
      const a = by.get(r.machineId) ?? { running: 0, waiting: 0 };
      if (r.inLine) a.waiting++;
      else a.running++;
      by.set(r.machineId, a);
    }
    return by;
  }

  private closed = false;
  /** While the server waits to restart for an update, no new step starts; the ones already started finish. */
  private holding = false;
  private readonly idleWaiters = new Set<() => void>();

  /** Steps among the running ones that wait for a person's answer (they may take long). */
  get waitingOnPeople() {
    let n = 0;
    for (const r of this.running.values()) if (r.asks.size > 0) n++;
    return n;
  }

  /** Stops starting new steps: they stay queued and start once released (or on the next server). */
  hold() {
    this.holding = true;
  }

  /** Starts again the steps queued while held. */
  async release() {
    if (!this.holding) return;
    this.holding = false;
    for (const machineId of this.live.keys()) await this.flushQueue(machineId).catch(() => {});
  }

  /** Resolves once no step runs here; rejects if the signal aborts first. */
  whenIdle(signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      if (this.running.size === 0) return resolve();
      const done = () => {
        this.idleWaiters.delete(done);
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        this.idleWaiters.delete(done);
        reject(signal!.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.idleWaiters.add(done);
    });
  }

  close() {
    this.closed = true;
    clearInterval(this.sweeper);
    for (const r of this.running.values()) r.abort.abort();
    for (const l of this.live.values()) l.ws.close(1001, "server shutting down");
  }

  isOnline(machineId: string) {
    return this.live.has(machineId);
  }

  /**
   * Nothing runs on the machine now: no call waits for it here, and its last
   * heartbeat had no call nor background command (a restart would lose them).
   */
  isIdle(machineId: string) {
    const l = this.live.get(machineId);
    if (!l || l.busy !== 0) return false;
    for (const p of this.pending.values()) if (p.machineId === machineId) return false;
    return true;
  }

  /** Closes the tunnel of a revoked machine at once. */
  disconnect(machineId: string) {
    this.live.get(machineId)?.ws.close(4003, "machine revoked");
  }

  /** Steps interrupted by a restart of the server are failed (they cannot resume). */
  async failInterrupted() {
    const r = await this.db.pool.query("SELECT project_id, step_id FROM fail_interrupted_steps($1)", ["o servidor reiniciou durante o passo"]);
    for (const row of r.rows) this.opts.onFinal?.(row.project_id, row.step_id);
    return r.rowCount ?? 0;
  }

  // ---- machine connections -------------------------------------------------

  handleConnection(ws: WebSocket) {
    const nonce = randomBytes(32).toString("base64");
    let claimed: string | null = null;
    let info: Extract<AgentMessage, { type: "hello" }>["info"] | null = null;
    let machineId: string | null = null;
    let queue = Promise.resolve();
    const send = (m: ServerMessage) => ws.send(JSON.stringify(m));
    send({ type: "challenge", nonce });
    const authTimer = setTimeout(() => {
      if (!machineId) ws.close(4001, "auth timeout");
    }, 10_000);

    const onFrame = async (raw: string, bytes: number) => {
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
          info = msg.info;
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
            this.live.set(machineId, { ws, lastSeen: Date.now(), compressed: /permessage-deflate/.test(ws.extensions ?? ""), busy: null });
            this.offlineSince.delete(machineId);
            this.opts.onMachineStatus?.(machineId, true);
            // What the agent says about itself (its version, for updates) is kept with the machine.
            const m = await this.db.one<{ max_parallel: number | null }>(
              "UPDATE machines SET last_seen = now(), info = info || $2::jsonb WHERE id = $1 RETURNING max_parallel",
              // An agent from before a capability says nothing about it: it does not have it.
              [machineId, JSON.stringify({ explore: false, follow: false, tools: false, isolate: false, ...info })],
            );
            this.setMachineMax(machineId, machineParallel(m?.max_parallel, info?.maxParallelSteps));
            send({ type: "welcome", agentId: machineId, heartbeatSec: this.heartbeatSec, serverKey: this.serverKey, serverTime: Date.now() });
            await this.flushQueue(machineId);
            return;
          }
        }
        ws.close(4003, "authentication failed");
        return;
      }
      this.onAgentMessage(machineId, msg, bytes);
    };
    ws.on("message", (raw) => {
      // Frames from one machine are handled in order.
      const text = raw.toString();
      const bytes = Buffer.byteLength(text);
      queue = queue.then(() => onFrame(text, bytes)).catch(() => ws.close(1011, "internal error"));
    });
    ws.on("close", () => {
      clearTimeout(authTimer);
      if (machineId && this.live.get(machineId)?.ws === ws) {
        this.live.delete(machineId);
        this.offlineSince.set(machineId, Date.now());
        this.opts.onMachineStatus?.(machineId, false);
        this.notifyMachineQueue(machineId);
      }
    });
  }

  private onAgentMessage(machineId: string, msg: AgentMessage, bytes: number) {
    const l = this.live.get(machineId);
    if (!l) return;
    l.lastSeen = Date.now();
    if (msg.type === "heartbeat") return this.reconcile(machineId, msg);
    if (msg.type === "tool.output") {
      const p = this.pending.get(msg.callId);
      if (p && p.machineId === machineId) {
        p.meter?.add(bytes);
        p.onOutput?.(msg.stream, msg.chunk);
      }
      return;
    }
    if (msg.type !== "tool.result") return;
    const p = this.pending.get(msg.callId);
    if (!p || p.machineId !== machineId) return; // a machine answers only its own calls
    p.meter?.add(bytes);
    this.pending.delete(msg.callId);
    if (p.timer) clearTimeout(p.timer);
    if (!msg.ok) return p.reject(new MachineError(msg.error ?? "operation failed", msg.denied === true));
    const parsed = TOOL_OPS[p.op].result.safeParse(msg.result);
    if (!parsed.success) return p.reject(new MachineError(`invalid answer from the machine for ${p.op}`));
    p.resolve(parsed.data);
  }

  /**
   * What the machine says still runs there, against what this server waits for:
   * calls nobody waits for (the server restarted, or gave up on them) are
   * cancelled, and background commands of steps that ended are stopped.
   */
  private reconcile(machineId: string, hb: Extract<AgentMessage, { type: "heartbeat" }>) {
    const l = this.live.get(machineId);
    if (l) l.busy = (hb.calls?.length ?? hb.runningCalls) + (hb.jobs?.length ?? 0);
    for (const callId of hb.calls ?? []) {
      const p = this.pending.get(callId);
      if (p && p.machineId === machineId) continue;
      this.sendTo(machineId, { type: "tool.cancel", callId });
    }
    // The other way around: a call the machine no longer has (its agent restarted) never answers.
    // Two heartbeats in a row, so one that crossed the call on the way does not count.
    if (hb.calls) {
      const there = new Set(hb.calls);
      const now = Date.now();
      for (const [callId, p] of this.pending) {
        if (p.machineId !== machineId) continue;
        if (there.has(callId)) p.missing = 0;
        else if (now - p.sentAt > LOST_AFTER_MS && ++p.missing >= 2) {
          this.pending.delete(callId);
          if (p.timer) clearTimeout(p.timer);
          p.reject(new MachineError("the agent restarted and lost this operation"));
        }
      }
    }
    for (const j of hb.jobs ?? []) {
      if (!j.stepId || this.running.has(j.stepId) || this.killing.has(j.jobId)) continue;
      this.killing.add(j.jobId);
      void this.call(machineId, j.stepId, "job_kill", { jobId: j.jobId })
        .catch(() => {})
        .finally(() => this.killing.delete(j.jobId));
    }
  }

  private sweep() {
    const now = Date.now();
    const limit = now - this.heartbeatSec * 3 * 1000;
    for (const [id, l] of this.live) {
      if (l.lastSeen < limit) {
        l.ws.terminate();
        this.live.delete(id);
        this.offlineSince.set(id, now);
        this.opts.onMachineStatus?.(id, false);
        this.notifyMachineQueue(id);
      }
    }
    // Calls to a machine that stayed away longer than the grace fail.
    for (const [callId, p] of this.pending) {
      const since = this.offlineSince.get(p.machineId);
      if (since !== undefined && now - since > this.graceOf(p.stepId)) {
        this.pending.delete(callId);
        if (p.timer) clearTimeout(p.timer);
        p.reject(new MachineError("the machine went offline"));
      }
    }
  }

  private sendTo(machineId: string, m: ServerMessage) {
    this.live.get(machineId)?.ws.send(JSON.stringify(m));
  }

  /** A running step waits longer for its machine than a page does: its work would be lost. */
  private graceOf(stepId: string | null) {
    const step = stepId ? this.running.get(stepId) : undefined;
    // A stopped step only tidies up: it does not hold the page for a machine that is away.
    if (step?.abort.signal.aborted) return Math.min(this.graceMs, 5_000);
    return step ? Math.max(this.stepGraceMs, this.graceMs) : this.graceMs;
  }

  private async waitOnline(machineId: string, stepId: string | null, signal?: AbortSignal) {
    const end = Date.now() + this.graceOf(stepId);
    while (!this.live.has(machineId)) {
      if (signal?.aborted) throw new Error("cancelled");
      if (Date.now() > end) throw new MachineError("the machine is offline");
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /**
   * Runs one operation on a machine. Counts its bytes and time for the step,
   * and spares the tunnel what the server already has: a file read again that
   * did not change, and command output that already came live.
   */
  async call<O extends ToolOp>(machineId: string, stepId: string | null, op: O, args: OpArgs<O>, opts: CallOptions = {}): Promise<OpResult<O>> {
    const meterOf = (sent: number) => {
      const t = stepId ? this.running.get(stepId)?.traffic : undefined;
      return t?.start(op, sent, this.live.get(machineId)?.compressed === true);
    };
    if (op === "read_file") {
      const a = args as OpArgs<"read_file">;
      const key = ReadCache.key(machineId, a);
      const held = this.reads.get(key);
      const { result: r, meter } = await this.send(machineId, stepId, "read_file", held ? { ...a, ifSha256: held.sha256 } : a, opts, meterOf);
      if (r.unchanged && held && held.sha256 === r.sha256) {
        meter?.save(held.content.length);
        meter?.end();
        return held as OpResult<O>;
      }
      meter?.end();
      if (r.unchanged) {
        // Answered unchanged for a hash this server no longer holds: read it whole.
        this.reads.delete(key);
        return this.call(machineId, stepId, op, args, opts);
      }
      this.reads.set(key, r);
      return r as OpResult<O>;
    }
    if (op === "exec" && !(args as OpArgs<"exec">).background) {
      const a = args as OpArgs<"exec">;
      const got = { stdout: [] as string[], stderr: [] as string[] };
      const { result: r, meter } = await this.send(
        machineId,
        stepId,
        "exec",
        { ...a, omitStreamed: true },
        {
          ...opts,
          onOutput: (stream, chunk) => {
            got[stream].push(chunk);
            opts.onOutput?.(stream, chunk);
          },
        },
        meterOf,
      );
      if (!r.streamed) {
        meter?.end();
        return r as OpResult<O>;
      }
      // Every byte came live: the result is rebuilt from it, as the machine would have cut it.
      const max = a.maxOutput ?? 30_000;
      const so = clipOutput(got.stdout.join(""), max);
      const se = clipOutput(got.stderr.join(""), max);
      meter?.save(so.text.length + se.text.length);
      meter?.end();
      return { ...r, stdout: so.text, stderr: se.text, truncated: r.truncated || so.cut || se.cut } as OpResult<O>;
    }
    const { result, meter } = await this.send(machineId, stepId, op, args, opts, meterOf);
    meter?.end();
    return result;
  }

  private async send<O extends ToolOp>(
    machineId: string,
    stepId: string | null,
    op: O,
    args: OpArgs<O>,
    opts: CallOptions,
    meterOf: (sent: number) => CallMeter | undefined,
  ): Promise<{ result: OpResult<O>; meter?: CallMeter }> {
    await this.waitOnline(machineId, stepId, opts.signal);
    if (opts.signal?.aborted) throw new Error("cancelled");
    const callId = `call_${randomUUID()}`;
    const payload = JSON.stringify({ callId, stepId, op, args, ts: Date.now(), ...(opts.isolate ? { isolate: opts.isolate } : {}) });
    const sig = sign(null, Buffer.from(payload), this.opts.signingKey).toString("base64");
    const frame = JSON.stringify({ type: "tool.call", payload, sig } satisfies ServerMessage);
    const meter = meterOf(Buffer.byteLength(frame));
    const a = args as { timeoutMs?: number; follow?: boolean };
    // A followed command lasts as long as it lasts: the machine tells when it ends, and its heartbeats that it is there.
    const endless = op === "job_wait" || op === "port_wait" || (op === "exec" && a.follow === true);
    // Following an app's output lasts as long as the app (the caller cancels it).
    const limit = (op === "exec" ? (a.timeoutMs ?? 120_000) : op === "deploy" ? 2 * 3600_000 : op === "app_attach" ? 7 * 24 * 3600_000 : 300_000) + this.graceOf(stepId);
    const result = await new Promise<OpResult<O>>((resolve, reject) => {
      const done = () => {
        this.pending.delete(callId);
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        done();
        this.sendTo(machineId, { type: "tool.cancel", callId });
        reject(new Error("cancelled"));
      };
      const timer = endless
        ? null
        : setTimeout(() => {
            done();
            this.sendTo(machineId, { type: "tool.cancel", callId }); // gave up on it: it must not keep running there
            reject(new MachineError(`no answer from the machine for ${op}`));
          }, limit);
      this.pending.set(callId, {
        machineId,
        op,
        stepId,
        sentAt: Date.now(),
        missing: 0,
        resolve: (v) => (done(), resolve(v as OpResult<O>)),
        reject: (e) => (done(), reject(e)),
        onOutput: opts.onOutput,
        timer,
        meter,
      });
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      this.live.get(machineId)?.ws.send(frame);
    }).catch((e) => {
      meter?.end();
      throw e;
    });
    return { result, meter };
  }

  /** A machine as one step sees it; background commands it starts are noted in `jobs`. */
  machine(machineId: string, stepId: string | null, jobs?: Set<string>, limits?: Limits): Machine {
    return {
      id: machineId,
      call: async (op, args, opts) => {
        const res = await this.call(machineId, stepId, op, args, { ...opts, isolate: limitOf(limits, op) });
        if (jobs && op === "exec") {
          const jobId = (res as { jobId?: string }).jobId;
          if (jobId) jobs.add(jobId);
        }
        if (jobs && (op === "job_kill" || op === "job_output" || op === "job_wait")) {
          const a = args as { jobId: string };
          if (op === "job_kill" || !(res as { running?: boolean }).running) jobs.delete(a.jobId);
        }
        return res;
      },
    };
  }

  // ---- steps ---------------------------------------------------------------

  /** Starts a queued step if its machine is online. The step runs on the server. */
  async dispatch(projectId: string, stepId: string) {
    if (this.holding) return false;
    const step = await this.db.tx(projectId, async (c) => {
      const s = await loadStep(c, stepId);
      if (!s || s.state !== "queued" || !this.live.has(s.machineId) || this.running.has(stepId)) return null;
      await c.query("UPDATE steps SET state = 'dispatched' WHERE id = $1", [stepId]);
      return { ...s, state: "dispatched" };
    });
    if (!step) return false;
    this.notify(step);
    void this.runStep(projectId, step).catch((e) => {
      if (!this.closed) console.error(`step ${stepId} could not be recorded: ${(e as Error).message}`);
    });
    return true;
  }

  private async runStep(projectId: string, s: PublicStep) {
    const r: RunningStep = { projectId, machineId: s.machineId, attempt: s.attempt, abort: new AbortController(), asks: new Map(), jobs: new Set(), traffic: new TrafficMeter(), chat: s.type === "pilot_chat" };
    const slots = r.chat ? this.chatSlots : this.slots;
    const stop = (status: "cancelled" | "timed_out", reason: string) => {
      if (r.abort.signal.aborted) return;
      r.stopped = { status, reason };
      r.abort.abort();
    };
    this.running.set(s.stepId, r);
    // Asks of an earlier run of this step (a restart, a retry) can no longer be answered.
    await this.db.tx(projectId, (c) => closeOpenAsks(c, s.stepId)).catch(() => undefined);
    let seq = 0;
    let writes = Promise.resolve();
    const record = (fn: () => Promise<unknown>) => {
      writes = writes.then(fn).then(
        () => undefined,
        (e) => {
          if (!this.closed) console.error(`step ${s.stepId}: could not record: ${(e as Error).message}`);
        },
      );
      return writes;
    };
    const put = (kind: EventKind, text: string) => {
      const n = seq++;
      void record(() => this.recordEvent(projectId, s.stepId, n, kind, text));
    };
    // Command output comes in many small chunks: joined per stream, stored a few times a second.
    let pending: { kind: EventKind; text: string } | null = null;
    let flushTimer: NodeJS.Timeout | null = null;
    let streamed = 0;
    const flush = () => {
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = null;
      if (pending) put(pending.kind, pending.text);
      pending = null;
    };
    const stream = (kind: EventKind, text: string) => {
      if (streamed >= STREAM_LIMIT) return;
      streamed += text.length;
      if (streamed >= STREAM_LIMIT) text += `\n[saída cortada: mais de ${STREAM_LIMIT / 1024 / 1024} MB neste passo]\n`;
      if (pending && pending.kind !== kind) flush();
      pending = { kind, text: (pending?.text ?? "") + text };
      while (pending && pending.text.length >= STREAM_PIECE) {
        const rest = pending.text.slice(STREAM_PIECE);
        put(kind, pending.text.slice(0, STREAM_PIECE));
        pending = rest ? { kind, text: rest } : null;
      }
      if (pending && !flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
    };
    const limits = STEP_LIMITS[s.type] ?? { maxTurns: 50, timeoutSec: 3600 };
    const askLimit = this.opts.askTimeoutMs ?? 24 * 3600_000;
    let result: { status: FinalState; output?: unknown; error?: string; usage?: unknown };
    let acquired = false;
    // The clock starts once the step has a place: waiting in line does not use its time.
    let clock: StepClock | null = null;
    // A place on the server and on its agent, taken and given back together (a message to Capt. Tom: one of the chat's).
    const take = async (priority: number, show: boolean) => {
      const place = slots.acquire(s.stepId, priority, r.abort.signal, s.machineId);
      if (show && slots.position(s.stepId) !== null) {
        r.inLine = true;
        this.notifyLine();
      }
      await place;
    };
    const give = () => slots.release(s.machineId);
    try {
      await take(s.priority ?? 0, true);
      acquired = true;
      r.startedAt = Date.now();
      if (r.inLine) {
        r.inLine = false;
        this.notifyLine();
        // Its own page too: it is no longer in line.
        void this.db
          .tx(projectId, (c) => loadStep(c, s.stepId))
          .then((st) => st && this.notify(st))
          .catch(() => {});
      }
      const limitMs = limits.timeoutSec * 1000;
      const review = () => {
        // Work under way is not thrown away for being long: a person says whether it goes on, and it goes on meanwhile.
        const askId = `ask_${randomUUID()}`;
        r.asks.set(askId, (a) => {
          if (Object.values(a.answers ?? {}).includes(REVIEW_STOP)) return stop("cancelled", `parado por uma pessoa depois de ${fmtDuration(worked)}`);
          clock?.stop();
          worked += limitMs;
          clock = theClock = new StepClock(limitMs, review);
        });
        const questions: Question[] = [
          {
            question: `Este passo já trabalha há ${fmtDuration(worked)}. Ele continua?`,
            header: "Passo longo",
            multiSelect: false,
            options: [
              { label: "Continuar", description: "" },
              { label: REVIEW_STOP, description: "" },
            ],
          },
        ];
        void record(() => this.recordAsk(projectId, s.stepId, askId, "question", { questions })).then(() => this.opts.onWaiting?.(projectId, s.stepId));
      };
      let worked = limitMs;
      clock = new StepClock(limitMs, REVIEWED.has(s.type) ? review : () => stop("timed_out", `tempo esgotado: o passo passou de ${fmtDuration(limits.timeoutSec * 1000)} trabalhando`));
      let theClock = clock;
      const executor = this.opts.executors[s.type as StepType];
      if (!executor) throw new Error(`step type ${s.type} is not enabled on this server`);
      const fence: Limits = {};
      const machine = this.machine(s.machineId, s.stepId, r.jobs, fence);
      // The project's folder chosen for this agent; empty means the agent's allowed folder itself
      // ("." relative to it, which older agents understand too). The agent checks it.
      const chosen = await this.db.tx(s.projectId, async (c) =>
        (await c.query<{ path: string | null }>("SELECT path FROM machine_projects WHERE machine_id = $1 AND project_id = $2", [s.machineId, s.projectId])).rows[0]?.path,
      );
      // Never in the agent's whole shared folder: a project without a folder of its own does not run.
      if (!chosen) throw new Error(NO_FOLDER);
      const ws = await machine.call("workspace", { projectKey: s.projectKey, path: chosen }, { signal: r.abort.signal });
      const isolation = await this.db.tx(projectId, (c) => isolationOf(c, projectId, s.machineId));
      if (isolation?.must && !isolation.able) throw new Error(CANNOT_ISOLATE);
      if (isolation?.able) fence.isolate = { root: ws.path, extra: isolation.extra };
      r.putFile = (name, data) => putInFolder(machine, pathFor(ws.platform), ws.path, { name, data });
      // While a person is asked, the step gives its place to other steps and takes one again when answered.
      let asking = 0;
      const ask = (kind: "question" | "permission", extra: { questions?: Question[]; tool?: string; detail?: string; risk?: PermissionRisk }) =>
        new Promise<AskAnswer>((resolveAsk, rejectAsk) => {
          const askId = `ask_${randomUUID()}`;
          // While a person is asked, the step's clock stops; the question has its own deadline.
          theClock.pause();
          if (asking++ === 0 && acquired) {
            acquired = false;
            give();
          }
          const back = async () => {
            if (--asking > 0 || acquired) return;
            await take(Number.MAX_SAFE_INTEGER, false);
            acquired = true;
          };
          const deadline = setTimeout(
            () => stop("timed_out", `${kind === "question" ? "pergunta" : "pedido de permissão"} sem resposta em ${fmtDuration(askLimit)}`),
            askLimit,
          );
          const settle = () => {
            clearTimeout(deadline);
            theClock.resume();
          };
          r.asks.set(askId, (a) => {
            settle();
            back().then(() => resolveAsk(a), rejectAsk);
          });
          r.abort.signal.addEventListener(
            "abort",
            () => {
              settle();
              asking--;
              rejectAsk(new Error(r.stopped?.reason ?? "step cancelled"));
            },
            { once: true },
          );
          void record(() => this.recordAsk(projectId, s.stepId, askId, kind, extra)).then(() => {
            this.opts.onWaiting?.(projectId, s.stepId);
            if (kind === "permission" && this.opts.explainPermission) void this.explainAsk(projectId, s, askId, extra);
          });
        });
      const strategy = await this.db.tx(projectId, (c) => projectStrategy(c, projectId));
      // The code index: on unless the project turned it off, and only on an agent that has it.
      const codeSearch = await this.db.tx(projectId, async (c) =>
        (
          await c.query(
            `SELECT coalesce((SELECT info->>'explore' = 'true' FROM machines WHERE id = $2), false)
                AND coalesce(settings->'codeSearch'->>'enabled', 'true') <> 'false' AS on
               FROM projects WHERE id = $1`,
            [projectId, s.machineId],
          )
        ).rows[0]?.on === true,
      );
      const follow = (await this.db.pool.query("SELECT info->>'follow' = 'true' AS on FROM machines WHERE id = $1", [s.machineId])).rows[0]?.on === true;
      const ownTools = await this.db.tx(projectId, (c) => toolMode(c, projectId, s.machineId));
      // A rule the project's people left ("Permitir sempre") answers it, never for a high risk.
      const allowedAlways = async (tool: string, detail: string, risk?: PermissionRisk) => {
        const rules = await this.db.tx(projectId, async (c) => (await c.query("SELECT settings->'allowRules' AS r FROM projects WHERE id = $1", [projectId])).rows[0]?.r);
        const rule = allowedByRule(rules, tool, detail, risk?.level, risk?.sites);
        if (rule) put("log", `permitido pela regra do projeto: ${rule.match === "prefix" ? `${rule.text} …` : rule.text}`);
        return !!rule;
      };
      let toldAt = 0;
      const ctx: StepContext = {
        step: { stepId: s.stepId, attempt: s.attempt, projectId: s.projectKey, type: s.type as StepType, input: s.input ?? {}, limits },
        machine,
        codeSearch,
        follow,
        isolated: !!isolation?.able,
        suites: suiteMemory(this.db, projectId, s.machineId),
        projectMap: mapMemory(this.db, projectId),
        conventions: conventionMemory(this.db, projectId, s),
        pictures: (ids) => this.db.tx(projectId, (c) => imagesById(c, projectId, ids)),
        ownTools,
        cwd: ws.path,
        path: pathFor(ws.platform),
        signal: r.abort.signal,
        emit: (kind: EventKind, text: string) => {
          if (STREAM_KINDS.includes(kind)) return stream(kind, text);
          flush();
          put(kind, text.slice(0, 16_000));
        },
        askQuestions: (questions) => ask("question", { questions }),
        keepCapture: (shot) => this.keepCapture(projectId, s.stepId, shot),
        answeredByPolicy: (questions, answers) => record(() => this.recordPolicyAnswer(projectId, s.stepId, questions, answers)),
        allowedAlways,
        askPermission: async (tool, detail, risk) => (await allowedAlways(tool, detail, risk)) || (await ask("permission", { tool, detail, risk })).allow === true,
        claudeCredential: this.opts.claudeCredential && (() => this.opts.claudeCredential!(projectId, s.stepId)),
        // Waiting for the plan's limit to reset: no clock, no place, back in line after.
        idle: async (ms) => {
          theClock.pause();
          const held = acquired && asking === 0;
          if (held) {
            acquired = false;
            give();
            this.notifyLine();
          }
          try {
            await new Promise<void>((resolve, reject) => {
              if (r.abort.signal.aborted) return reject(new Error(r.stopped?.reason ?? "step cancelled"));
              const t = setTimeout(resolve, ms);
              r.abort.signal.addEventListener("abort", () => (clearTimeout(t), reject(new Error(r.stopped?.reason ?? "step cancelled"))), { once: true });
            });
            if (held) {
              await take(Number.MAX_SAFE_INTEGER, false);
              acquired = true;
            }
          } finally {
            theClock.resume();
          }
        },
        // The event that says why goes right after, and carries the hold to the pages.
        hold: (h) => {
          r.hold = h;
        },
        progress: (p) => {
          const phase = p?.phase !== r.progress?.phase;
          r.progress = p;
          if (!phase && Date.now() - toldAt < PROGRESS_MS) return;
          toldAt = Date.now();
          this.opts.onProgress?.(projectId, s.stepId, p);
        },
        claudeModel: () => modelForStep({ type: s.type as StepType, attempt: s.attempt, input: s.input ?? {} }, strategy),
        modelStrategy: strategy,
        claudeEffort: () => effortForStep(strategy, { type: s.type as StepType, attempt: s.attempt, input: s.input ?? {} }),
      };
      ctx.emit("status", `machine ${s.machineId} · workspace ${ws.path} (${ws.platform})`);
      const out = await executor(ctx);
      result = { status: "succeeded", output: out.output, usage: out.usage };
      if (r.chat) {
        this.chatTimes.push(Date.now() - r.startedAt);
        if (this.chatTimes.length > CHAT_TIMES) this.chatTimes.shift();
      }
    } catch (e) {
      const usage = (e as { usage?: unknown }).usage;
      if (r.stopped) result = { status: r.stopped.status, error: r.stopped.reason, usage };
      else result = { status: r.abort.signal.aborted ? "cancelled" : "failed", error: (e as Error).message, usage };
      // Also in the server's own log, so a failure on a remote machine shows up where the operator looks.
      console.error(`step ${s.stepId} (${s.type}, project ${s.projectKey}, machine ${s.machineId}) ${result.status}: ${result.error}`);
    } finally {
      clock?.stop();
      flush();
      if (acquired) give();
      r.inLine = false;
      this.notifyLine(); // the others moved up
    }
    // Background commands do not outlive their step.
    for (const jobId of r.jobs) void this.call(s.machineId, s.stepId, "job_kill", { jobId }).catch(() => {});
    await writes;
    if (this.closed) {
      this.running.delete(s.stepId);
      return; // shutting down: the step is failed at the next start
    }
    try {
      await this.recordResult(projectId, s.machineId, s.stepId, { ...result, traffic: r.traffic.empty ? undefined : r.traffic.summary() });
    } finally {
      // Gone from the running ones only once its result is stored, so a restart waiting for it loses nothing.
      this.running.delete(s.stepId);
      if (this.running.size === 0) for (const w of [...this.idleWaiters]) w();
    }
  }

  /** Writes inside the step's project, only while the step is unfinished; then tells the pages. */
  private async write(projectId: string, stepId: string, fn: (c: import("./db/db.js").Client) => Promise<unknown>) {
    const step = await this.db.tx(projectId, async (c) => {
      const own = await c.query("SELECT state FROM steps WHERE id = $1", [stepId]);
      const state = own.rows[0]?.state as string | undefined;
      if (!state || FINAL_STATES.includes(state)) return null;
      await fn(c);
      return loadStep(c, stepId);
    });
    if (step) this.notify(step);
    return step;
  }

  /** Stores one log line of an unfinished step and sends just that line to the pages. */
  private async recordEvent(projectId: string, stepId: string, seq: number, kind: EventKind, text: string) {
    const at = await this.db.tx(projectId, async (c) => {
      const r = await c.query<{ at: Date }>(
        `INSERT INTO step_events(project_id, step_id, seq, kind, text)
         SELECT $1::uuid, $2::uuid, $3::int, $4::text, $5::text FROM steps WHERE id = $2::uuid AND state::text <> ALL($6::text[])
         ON CONFLICT DO NOTHING RETURNING at`,
        [projectId, stepId, seq, kind, text, FINAL_STATES],
      );
      return r.rows[0]?.at ?? null;
    });
    if (at) this.opts.onEvent?.(projectId, stepId, { seq, kind, text, at: new Date(at).toISOString() });
  }

  /** Adds the plain-words explanation to a pending permission request ("" when there is none, so the page stops waiting for it). */
  private async explainAsk(projectId: string, s: { stepId: string; type: string; input?: unknown }, askId: string, extra: { tool?: string; detail?: string; risk?: PermissionRisk }) {
    let text: string | null = null;
    try {
      text = await this.opts.explainPermission!(projectId, { stepId: s.stepId, type: s.type, input: s.input ?? {} }, { tool: extra.tool ?? "", detail: extra.detail ?? "", risk: extra.risk });
    } catch {
      text = null;
    }
    await this.write(projectId, s.stepId, (c) =>
      c.query(`UPDATE step_asks SET payload = payload || jsonb_build_object('explain', $3::text) WHERE step_id = $1 AND ask_id = $2 AND answered_at IS NULL`, [
        s.stepId,
        askId,
        text ?? "",
      ]),
    ).catch(() => {});
  }

  /** A picture of the product, for the release or the milestone of the step. Each keeps those of its last look. */
  private keepCapture(projectId: string, stepId: string, shot: Picture & { title: string }) {
    return this.db.tx(projectId, async (c) => {
      await c.query("DELETE FROM captures x USING steps s WHERE s.id = $1 AND (x.milestone_id::text = s.stage_meta->>'milestoneId' OR (x.milestone_id IS NULL AND s.stage_meta->>'milestoneId' IS NULL AND x.release_id::text = s.stage_meta->>'releaseId')) AND x.step_id <> s.id", [stepId]);
      return (
        await c.query(
          `INSERT INTO captures(project_id, step_id, release_id, milestone_id, title, mime, data)
           SELECT project_id, id, (stage_meta->>'releaseId')::uuid, (stage_meta->>'milestoneId')::uuid, $2, $3, $4 FROM steps WHERE id = $1 RETURNING id`,
          [stepId, shot.title, shot.mime, shot.data],
        )
      ).rows[0].id as string;
    });
  }

  /** An answer nobody was asked for: the project's autonomy took the recommendation. It counts as a decision a person may correct. */
  private recordPolicyAnswer(projectId: string, stepId: string, questions: Question[], answers: Record<string, string>) {
    return this.write(projectId, stepId, (c) =>
      c.query("INSERT INTO step_asks(project_id, step_id, ask_id, kind, payload, answer, answered_at) VALUES ($1,$2,$3,'question',$4,$5,now())", [
        projectId,
        stepId,
        `ask_${randomUUID()}`,
        JSON.stringify({ questions, policy: true }),
        JSON.stringify({ answers }),
      ]),
    );
  }

  private recordAsk(projectId: string, stepId: string, askId: string, kind: string, extra: { questions?: Question[]; tool?: string; detail?: string; risk?: PermissionRisk }) {
    return this.write(projectId, stepId, async (c) => {
      await c.query("INSERT INTO step_asks(project_id, step_id, ask_id, kind, payload) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", [
        projectId,
        stepId,
        askId,
        kind,
        JSON.stringify({
          questions: extra.questions ?? [],
          tool: extra.tool,
          detail: extra.detail,
          risk: extra.risk,
          // null: an explanation is being written (the page shows a placeholder until it arrives)
          ...(kind === "permission" && this.opts.explainPermission ? { explain: null } : {}),
        }),
      ]);
      await c.query("UPDATE steps SET state = 'waiting' WHERE id = $1", [stepId]);
    });
  }

  private async recordResult(
    projectId: string,
    machineId: string,
    stepId: string,
    r: { status: FinalState; output?: unknown; error?: string; usage?: unknown; traffic?: unknown },
  ) {
    const step = await this.write(projectId, stepId, async (c) => {
      // Lock order: the project before the stage's cost row. The usage below updates step_costs (a trigger) and the
      // audit row then needs the project (its foreign key); the engine holds the project and adds steps (the same
      // cost row). Taking the project first here keeps parallel tasks from deadlocking each other.
      await c.query("SELECT 1 FROM projects WHERE id = $1 FOR KEY SHARE", [projectId]);
      await closeOpenAsks(c, stepId);
      await c.query("UPDATE steps SET state = $2, output = $3, error = $4, usage = $5, traffic = $6, finished_at = now() WHERE id = $1", [
        stepId,
        r.status,
        r.output === undefined ? null : JSON.stringify(r.output),
        r.error ?? null,
        r.usage ? JSON.stringify(r.usage) : null,
        r.traffic ? JSON.stringify(r.traffic) : null,
      ]);
      await audit(c, projectId, `step.${r.status}`, { machineId, target: stepId });
    });
    if (!step) return;
    // Where its time went, while its whole log is still here. The report counts it later if this fails.
    await this.db.tx(projectId, (c) => storeTiming(c, stepId)).catch(() => null);
    this.opts.onFinal?.(projectId, stepId);
  }

  /**
   * Records an answer and hands it to the running step. Returns false if already answered, unknown, or not running.
   * `sent`: the files of each question (ask_files). They go to the project's folder first: an answer is never
   * taken without what came with it.
   */
  async answer(projectId: string, stepId: string, askId: string, answers: Record<string, string>, allow: boolean | undefined, userId: string, sent: Record<string, AskFile[]> = {}) {
    const running = this.running.get(stepId);
    if (!running || running.projectId !== projectId) return false;
    if (!running.asks.has(askId)) {
      // Asked by an earlier run of this step: nobody waits for it anymore.
      await this.db.tx(projectId, (c) => c.query(`UPDATE step_asks SET answer = '{"expired":true}', answered_at = now() WHERE step_id = $1 AND ask_id = $2 AND answered_at IS NULL`, [stepId, askId]));
      return false;
    }
    const files: Record<string, { name: string; path: string }[]> = {};
    for (const [question, list] of Object.entries(sent)) {
      for (const f of list) {
        const path = await running.putFile?.(f.name, f.data).catch(() => undefined);
        if (!path) throw new AskFileError("Não foi possível enviar os arquivos para o agente. Tente de novo.", 409);
        (files[question] ??= []).push({ name: f.name, path });
        await this.db.tx(projectId, (c) => c.query("UPDATE ask_files SET path = $2 WHERE id = $1", [f.id, path]));
      }
    }
    const step = await this.db.tx(projectId, async (c) => {
      const s = await loadStep(c, stepId);
      if (!s || FINAL_STATES.includes(s.state)) return null;
      const r = await c.query(
        `UPDATE step_asks SET answer = $3, answered_by = $4, answered_at = now()
          WHERE step_id = $1 AND ask_id = $2 AND answered_at IS NULL RETURNING kind`,
        [stepId, askId, JSON.stringify({ answers, allow, ...(Object.keys(files).length ? { files } : {}) }), userId],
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
    const resolveAsk = running.asks.get(askId);
    running.asks.delete(askId);
    resolveAsk?.({ answers: Object.fromEntries(Object.entries(answers).map(([q, a]) => [q, withFiles(a, files[q])])), ...(allow === undefined ? {} : { allow }) });
    this.notify(step);
    return true;
  }

  /** Where a waiting step stands now: is its machine online, and its place in this server's line. */
  liveInfo(stepId: string, machineId: string) {
    const position = this.slots.position(stepId);
    const agentFull = this.slots.heldByGroup(stepId) !== null;
    const chatPosition = this.chatSlots.groupPosition(stepId);
    return {
      machineOnline: this.live.has(machineId),
      /** Since when this server has not heard from the machine (null: online, or not seen since it started). */
      machineOfflineSince: this.live.has(machineId) ? null : (this.offlineSince.get(machineId) ?? null),
      // Its place in line; on an agent already running all it may, the place among that agent's steps.
      line:
        chatPosition !== null
          ? { position: chatPosition, running: this.chatSlots.groupBusy(machineId), capacity: CHAT_PARALLEL, chat: true, waitSec: this.chatWaitSec(machineId, chatPosition) }
          : position === null
          ? null
          : agentFull
            ? { position: this.slots.groupPosition(stepId)!, running: this.slots.groupBusy(machineId), capacity: this.slots.groupCapacity(machineId), agent: true }
            : { position, running: this.slots.busy, capacity: this.slots.capacity },
      /** The step waits without working (the provider refused, the plan's limit, a new sign-in): why. */
      hold: this.running.get(stepId)?.hold ?? null,
      /** Claude thinks or writes, with nothing in the log yet. */
      progress: this.running.get(stepId)?.progress ?? null,
      /** The tunnel traffic of a running step so far (a finished step has it in `traffic`). */
      traffic: this.running.get(stepId)?.traffic.summary() ?? null,
    };
  }

  private chatWaitSec(machineId: string, position: number) {
    const now = Date.now();
    const elapsed = [...this.running.values()].filter((r) => r.chat && r.machineId === machineId && r.startedAt && !r.asks.size && !r.hold).map((r) => now - r.startedAt!);
    return chatWait(position, elapsed, this.chatTimes);
  }

  /** Tells the pages again about every step waiting for a place (their positions changed). */
  private notifyLine() {
    for (const id of [...this.slots.waitingIds(), ...this.chatSlots.waitingIds()]) {
      const r = this.running.get(id);
      if (!r) continue;
      void this.db
        .tx(r.projectId, (c) => loadStep(c, id))
        .then((st) => st && this.notify(st))
        .catch(() => {});
    }
  }

  /** Tells the pages about the steps queued for a machine (it came or went). */
  private notifyMachineQueue(machineId: string) {
    if (this.closed) return;
    void this.db.pool
      .query("SELECT id, project_id FROM machine_queued_steps($1)", [machineId])
      .then(async (q) => {
        for (const row of q.rows) {
          const st = await this.db.tx(row.project_id, (c) => loadStep(c, row.id));
          if (st) this.notify(st);
        }
      })
      .catch(() => {});
  }

  /** Changes how many steps run at once on this server; the steps in line learn their new place. */
  setMaxConcurrent(n: number) {
    this.slots.resize(n);
    this.notifyLine();
  }

  /** Changes how many steps one agent runs at once; more places start the next in line, fewer stop nobody. */
  setMachineMax(machineId: string, n: number) {
    if (this.slots.groupCapacity(machineId) === n) return;
    this.slots.resizeGroup(machineId, n);
    this.notifyLine();
  }

  /** Steps one agent runs at once now. */
  machineMax(machineId: string) {
    return this.slots.groupCapacity(machineId);
  }

  /** Moves a step ahead: first in this server's line, and first when its machine comes back. */
  prioritize(stepId: string, priority: number) {
    if (this.slots.prioritize(stepId, priority) || this.chatSlots.prioritize(stepId, priority)) this.notifyLine();
  }

  async cancel(projectId: string, stepId: string, by = "uma pessoa") {
    const s = await this.db.tx(projectId, (c) => loadStep(c, stepId));
    if (!s) return false;
    // Still queued (its machine is away): it never started, so it just ends.
    if (s.state === "queued" && !this.running.has(stepId)) {
      await this.recordResult(projectId, s.machineId, stepId, { status: "cancelled", error: `cancelado na fila por ${by}` });
      return true;
    }
    const r = this.running.get(stepId);
    if (r && !r.abort.signal.aborted) {
      r.stopped = { status: "cancelled", reason: `cancelado por ${by}` };
      r.abort.abort();
    }
    return true;
  }

  /** Stops every running step of a project at once (the project is being deleted). */
  stopProject(projectId: string, by = "uma pessoa") {
    for (const r of this.running.values()) {
      if (r.projectId !== projectId || r.abort.signal.aborted) continue;
      r.stopped = { status: "cancelled", reason: `projeto excluído por ${by}` };
      r.abort.abort();
    }
  }

  private async flushQueue(machineId: string) {
    if (!this.live.has(machineId)) return;
    const rows = (await this.db.pool.query("SELECT id, project_id FROM machine_queued_steps($1)", [machineId])).rows;
    for (const r of rows) await this.dispatch(r.project_id as string, r.id as string);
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

/** "30 min", "4 h", "24 h", "90 s". */
export function fmtDuration(ms: number) {
  const sec = Math.round(ms / 1000);
  if (sec < 120) return `${sec} s`;
  if (sec < 7200) return `${Math.round(sec / 60)} min`;
  return `${Math.round(sec / 3600)} h`;
}

/** Closes the asks no one can answer anymore, so the pages stop showing them. */
async function closeOpenAsks(c: Client, stepId: string) {
  await c.query(`UPDATE step_asks SET answer = '{"expired":true}', answered_at = now() WHERE step_id = $1 AND answered_at IS NULL`, [stepId]);
}

/** Steps an agent runs at once: the administrator's choice, else the agent's own config, else the default. */
export function machineParallel(chosen: number | null | undefined, fromAgent?: number | null) {
  const n = chosen ?? fromAgent ?? MACHINE_PARALLEL_DEFAULT;
  return Math.max(1, Math.min(MACHINE_PARALLEL_LIMIT, Math.floor(n)));
}
