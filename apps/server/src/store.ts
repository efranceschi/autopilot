import { randomBytes, randomUUID } from "node:crypto";
import type { StepEnvelope } from "@auto-pilot/protocol";

/**
 * In-memory store for the phase 0 spike. Phase 1 replaces it with Postgres
 * (organizations, RLS, audit), keeping the same method names.
 */

export interface PairingCode {
  code: string;
  expiresAt: number;
  used: boolean;
}

export interface AgentRecord {
  agentId: string;
  publicKey: string; // base64 SPKI DER
  hostname: string;
  pairedAt: number;
  online: boolean;
  lastSeen: number;
  info?: { platform: string; agentVersion: string; maxParallelSteps: number };
}

export interface AskRecord {
  askId: string;
  kind: "question" | "permission";
  questions: unknown[];
  tool?: string;
  detail?: string;
  answered: boolean;
}

export type StepState = "queued" | "dispatched" | "waiting" | "succeeded" | "failed" | "cancelled";

export interface StepRecord {
  envelope: StepEnvelope;
  agentId: string;
  state: StepState;
  events: { seq: number; kind: string; text: string; at: number }[];
  asks: Map<string, AskRecord>;
  output?: unknown;
  error?: string;
  createdAt: number;
  finishedAt?: number;
}

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const PAIRING_TTL_MS = 10 * 60 * 1000;

export class Store {
  readonly codes = new Map<string, PairingCode>();
  readonly agents = new Map<string, AgentRecord>();
  readonly steps = new Map<string, StepRecord>();

  createPairingCode(now = Date.now()): PairingCode {
    const bytes = randomBytes(8);
    let code = "";
    for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
    const rec = { code, expiresAt: now + PAIRING_TTL_MS, used: false };
    this.codes.set(code, rec);
    return rec;
  }

  /** Consumes a pairing code. Returns false when it is unknown, used or expired. */
  consumePairingCode(code: string, now = Date.now()): boolean {
    const rec = this.codes.get(code);
    if (!rec || rec.used || rec.expiresAt < now) return false;
    rec.used = true;
    return true;
  }

  addAgent(publicKey: string, hostname: string): AgentRecord {
    const rec: AgentRecord = {
      agentId: `ag_${randomUUID()}`,
      publicKey,
      hostname,
      pairedAt: Date.now(),
      online: false,
      lastSeen: 0,
    };
    this.agents.set(rec.agentId, rec);
    return rec;
  }

  createStep(agentId: string, envelope: Omit<StepEnvelope, "stepId" | "attempt">): StepRecord {
    const rec: StepRecord = {
      envelope: { ...envelope, stepId: `st_${randomUUID()}`, attempt: 1 },
      agentId,
      state: "queued",
      events: [],
      asks: new Map(),
      createdAt: Date.now(),
    };
    this.steps.set(rec.envelope.stepId, rec);
    return rec;
  }
}

export function publicStep(s: StepRecord) {
  return {
    stepId: s.envelope.stepId,
    attempt: s.envelope.attempt,
    type: s.envelope.type,
    projectId: s.envelope.projectId,
    agentId: s.agentId,
    state: s.state,
    events: s.events,
    asks: [...s.asks.values()],
    output: s.output,
    error: s.error,
    createdAt: s.createdAt,
    finishedAt: s.finishedAt,
  };
}
