/**
 * Wire protocol between the Auto Pilot server (relay) and the agents that run
 * on users' machines. Every frame is JSON with a `type` field and is validated
 * with zod on both sides before it is acted on.
 */
import { z } from "zod";

export const PROTOCOL_VERSION = 2;

/** Step types the agent is willing to run. Anything else is refused. */
export const STEP_TYPES = [
  "echo",
  "write_prd",
  "interview",
  "write_mockup",
  "write_artifact",
  "review_artifact",
  "write_plan",
  "implement_task",
  "qa_gate",
  "diagnose_gate",
  "release_review",
  "finalize_release",
  "deploy_release",
  "organize_release",
  "draw_diagrams",
  "import_conventions",
  "pilot_chat",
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
    .array(
      z.object({
        label: z.string().min(1),
        description: z.string().default(""),
        /** A quick drawing of the option: a fragment of HTML the page shows sealed (no scripts, nothing from outside). */
        preview: z.string().optional(),
      }),
    )
    .min(2)
    .max(4),
});
export type Question = z.infer<typeof Question>;

/** A step as the server's step runner sees it. */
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
//
// Since protocol 2 the machine runs no steps and no Claude: the server runs
// each step and sends the machine one operation at a time (tools.ts).

export const AgentHello = z.object({
  type: z.literal("hello"),
  protocol: z.literal(PROTOCOL_VERSION),
  agentId: Id,
  info: z.object({
    hostname: z.string(),
    platform: z.string(),
    agentVersion: z.string(),
    /** CPU architecture in Go's names (amd64, arm64); agents that update themselves send it. */
    arch: z.string().max(32).optional(),
    /** The agent pins the server's TLS certificate when the machine does not trust it, and learns a new one from a signed statement. */
    tlsTrust: z.boolean().optional(),
    /** The agent has the code index (the explore operation and command). */
    explore: z.boolean().optional(),
    /** The agent follows commands without a time limit (exec follow, job_wait, job_list). */
    follow: z.boolean().optional(),
    /** The agent has the operations of Auto Pilot's own tools (edit_files, port, port_wait, http). */
    tools: z.boolean().optional(),
    /** The agent can limit what a command sees to the project's folder (isolate in a call). */
    isolate: z.boolean().optional(),
    maxParallelSteps: z.number().int().min(1).max(16),
  }),
});

export const AgentAuth = z.object({
  type: z.literal("auth"),
  /** base64 Ed25519 signature of the server's nonce. */
  signature: z.string().min(1),
});

export const AgentHeartbeat = z.object({
  type: z.literal("heartbeat"),
  runningCalls: z.number().int().min(0).default(0),
  /** Calls still running on the machine; the server cancels those it does not know (it restarted, or gave up on them). */
  calls: z.array(Id).max(1000).nullish(),
  /** Background commands still running, with the step that started each; the server stops those of finished steps. */
  jobs: z.array(z.object({ jobId: Id, stepId: Id.nullable() })).max(1000).nullish(),
});

/** Output of a running command, as it comes. */
export const ToolOutput = z.object({
  type: z.literal("tool.output"),
  callId: Id,
  stream: z.enum(["stdout", "stderr"]),
  chunk: z.string().max(64 * 1024),
});

export const ToolResultMsg = z.object({
  type: z.literal("tool.result"),
  callId: Id,
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
  /** The machine's policy refused the call (as opposed to the call failing). */
  denied: z.boolean().optional(),
});

export const AgentMessage = z.discriminatedUnion("type", [AgentHello, AgentAuth, AgentHeartbeat, ToolOutput, ToolResultMsg]);
export type AgentMessage = z.infer<typeof AgentMessage>;

// ---- server -> agent -------------------------------------------------------

export const ServerChallenge = z.object({ type: z.literal("challenge"), nonce: z.string().min(16) });
export const ServerWelcome = z.object({
  type: z.literal("welcome"),
  agentId: Id,
  heartbeatSec: z.number().int(),
  /** base64 SPKI DER of the server's Ed25519 signing key. */
  serverKey: z.string().min(40),
  serverTime: z.number(),
});
export const ToolCallMsg = z.object({
  type: z.literal("tool.call"),
  /** JSON of a ToolCallPayload, exactly as signed. */
  payload: z.string().max(60 * 1024 * 1024),
  /** base64 Ed25519 signature of payload by the server key. */
  sig: z.string().min(1),
});
export const ToolCancel = z.object({ type: z.literal("tool.cancel"), callId: Id });
export const ServerError = z.object({ type: z.literal("error"), message: z.string() });

export const ServerMessage = z.discriminatedUnion("type", [ServerChallenge, ServerWelcome, ToolCallMsg, ToolCancel, ServerError]);
export type ServerMessage = z.infer<typeof ServerMessage>;

// ---- pairing (HTTP) --------------------------------------------------------

export const PairRequest = z.object({
  code: z.string().regex(/^[A-Z0-9]{8}$/),
  /** base64 SPKI DER of the agent's Ed25519 public key. */
  publicKey: z.string().min(40),
  hostname: z.string().max(255),
});
export const PairResponse = z.object({ agentId: Id, wsUrl: z.string(), serverKey: z.string().min(40) });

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
export * from "./tools.js";
