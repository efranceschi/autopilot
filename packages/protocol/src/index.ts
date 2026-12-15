/**
 * Wire protocol between the Auto Pilot server (relay) and the agents that run
 * on users' machines. Every frame is JSON with a `type` field and is validated
 * with zod on both sides before it is acted on.
 */
import { z } from "zod";

export const PROTOCOL_VERSION = 1;

/** Step types the agent is willing to run. Anything else is refused. */
export const STEP_TYPES = [
  "echo",
  "write_prd",
  "interview",
  "write_artifact",
  "review_artifact",
  "write_plan",
  "implement_task",
  "qa_gate",
  "release_review",
  "finalize_release",
  "deploy_release",
] as const;
export const StepType = z.enum(STEP_TYPES);
export type StepType = z.infer<typeof StepType>;

const Id = z.string().min(1).max(128);

/** A question the executor needs a person to answer (mirrors AskUserQuestion). */
export const Question = z.object({
  question: z.string().min(1),
  header: z.string().max(40).default(""),
  multiSelect: z.boolean().default(false),
  options: z
    .array(z.object({ label: z.string().min(1), description: z.string().default("") }))
    .min(2)
    .max(4),
});
export type Question = z.infer<typeof Question>;

/** What the server asks an agent to run. */
export const StepEnvelope = z.object({
  stepId: Id,
  attempt: z.number().int().min(1),
  projectId: Id,
  type: StepType,
  /** Inputs of the step; each step type validates its own (see lifecycle.ts). */
  input: z.record(z.string(), z.unknown()).default({}),
  limits: z
    .object({
      maxTurns: z.number().int().min(1).max(200).default(30),
      timeoutSec: z.number().int().min(10).max(4 * 3600).default(1800),
    })
    .prefault({}),
});
export type StepEnvelope = z.infer<typeof StepEnvelope>;

export const StepStatus = z.enum(["succeeded", "failed", "cancelled"]);

// ---- agent -> server -------------------------------------------------------

export const AgentHello = z.object({
  type: z.literal("hello"),
  protocol: z.literal(PROTOCOL_VERSION),
  agentId: Id,
  info: z.object({
    hostname: z.string(),
    platform: z.string(),
    agentVersion: z.string(),
    maxParallelSteps: z.number().int().min(1).max(16),
  }),
});

export const AgentAuth = z.object({
  type: z.literal("auth"),
  /** base64 Ed25519 signature of the server's nonce. */
  signature: z.string().min(1),
});

export const AgentHeartbeat = z.object({ type: z.literal("heartbeat"), runningSteps: z.array(Id) });

export const StepEvent = z.object({
  type: z.literal("step.event"),
  stepId: Id,
  attempt: z.number().int(),
  seq: z.number().int().min(0),
  kind: z.enum(["status", "assistant_text", "tool_use", "log"]),
  text: z.string(),
});

export const StepAsk = z.object({
  type: z.literal("step.ask"),
  stepId: Id,
  attempt: z.number().int(),
  askId: Id,
  kind: z.enum(["question", "permission"]),
  questions: z.array(Question).default([]),
  /** For permission asks: the tool and a short description of the call. */
  tool: z.string().optional(),
  detail: z.string().optional(),
});

export const StepResult = z.object({
  type: z.literal("step.result"),
  stepId: Id,
  attempt: z.number().int(),
  status: StepStatus,
  output: z.unknown().optional(),
  error: z.string().optional(),
  usage: z
    .object({ costUsd: z.number().optional(), durationMs: z.number().optional(), turns: z.number().optional() })
    .optional(),
});

export const AgentMessage = z.discriminatedUnion("type", [
  AgentHello,
  AgentAuth,
  AgentHeartbeat,
  StepEvent,
  StepAsk,
  StepResult,
]);
export type AgentMessage = z.infer<typeof AgentMessage>;

// ---- server -> agent -------------------------------------------------------

export const ServerChallenge = z.object({ type: z.literal("challenge"), nonce: z.string().min(16) });
export const ServerWelcome = z.object({ type: z.literal("welcome"), agentId: Id, heartbeatSec: z.number().int() });
export const ServerDispatch = z.object({ type: z.literal("step.dispatch"), step: StepEnvelope });
export const ServerCancel = z.object({ type: z.literal("step.cancel"), stepId: Id, attempt: z.number().int() });
export const ServerAnswer = z.object({
  type: z.literal("step.answer"),
  stepId: Id,
  askId: Id,
  /** question text -> chosen label(s) or free text. */
  answers: z.record(z.string(), z.string()).default({}),
  allow: z.boolean().optional(),
});
export const ServerError = z.object({ type: z.literal("error"), message: z.string() });

export const ServerMessage = z.discriminatedUnion("type", [
  ServerChallenge,
  ServerWelcome,
  ServerDispatch,
  ServerCancel,
  ServerAnswer,
  ServerError,
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

// ---- pairing (HTTP) --------------------------------------------------------

export const PairRequest = z.object({
  code: z.string().regex(/^[A-Z0-9]{8}$/),
  /** base64 SPKI DER of the agent's Ed25519 public key. */
  publicKey: z.string().min(40),
  hostname: z.string().max(255),
});
export const PairResponse = z.object({ agentId: Id, wsUrl: z.string() });

/** Parse a raw frame; returns null (never throws) when it is not valid JSON or fails the schema. */
export function parseFrame<T>(schema: z.ZodType<T>, raw: unknown): T | null {
  let data: unknown = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const r = schema.safeParse(data);
  return r.success ? r.data : null;
}

export * from "./lifecycle.js";
