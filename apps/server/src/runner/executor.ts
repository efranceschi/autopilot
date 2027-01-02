import type { StepProgress } from "./progress.js";
import type { ModelStrategy } from "../tuning.js";
import { posix, win32 } from "node:path";
import { addSpend, type ModelSpend } from "../usage-cost.js";
import type { Question, StepEnvelope } from "@auto-pilot/protocol";
import type { Picture } from "../pictures.js";
import type { Machine } from "./machine.js";
import type { MapMemory } from "./project-map.js";
import type { ConventionMemory } from "../conventions.js";
import type { SuiteMemory } from "./suite.js";
import type { RunCredentialOrMissing } from "../model-provider.js";

/**
 * What a step tells the people watching it. `stdout`/`stderr` is what a command
 * prints on the machine, as it prints it; `tool_result` is a tool's answer, cut short.
 */
export type EventKind = "status" | "assistant_text" | "tool_use" | "tool_result" | "stdout" | "stderr" | "log" | "change";

/** Kinds that arrive in many small pieces: the relay joins them before storing. */
export const STREAM_KINDS: readonly EventKind[] = ["stdout", "stderr"];

export interface AskAnswer {
  answers: Record<string, string>;
  allow?: boolean;
}

/**
 * What a step runs with. Steps run on the server; everything that touches the
 * project (files, git, commands) goes to the machine through `machine`.
 */
/** Why a tool call needs a person: shown first on the card. */
export interface PermissionRisk {
  title: string;
  /** The part of the command that triggered it, when there is one. */
  command?: string;
  /** high: can destroy the machine or run code from the internet; the page shows it in red. */
  level?: "high" | "medium" | "low";
  /** A call to other addresses: the sites a person may allow reading from for good (empty: none can be). */
  sites?: string[];
}

/** Why a step waits without working. */
export interface StepHold {
  /** provider: the model provider refused (a budget, a 403); plan: the Claude plan's limit; login: a new sign-in is needed. */
  kind: "provider" | "plan" | "login";
  /** Whose provider or plan it waits for. */
  payer?: string | null;
  /** When it goes on by itself (epoch ms), when known. */
  until?: number | null;
  /** What the provider said. */
  note?: string | null;
}

export interface StepContext {
  step: StepEnvelope;
  machine: Machine;
  /** The machine has the code index and the project uses it: Claude gets the explore tool and command. */
  codeSearch?: boolean;
  /** The machine follows commands without a time limit (it tells when one ends or goes idle). */
  follow?: boolean;
  /** Commands on the machine see only the project's folder (isolation.ts). */
  isolated?: boolean;
  /** Whole test runs already made on the same content, to not repeat them. */
  suites?: SuiteMemory;
  /** How the project builds and tests, kept between steps (project-map.ts). */
  projectMap?: MapMemory;
  /** What people decided and earlier work learned, by subject (conventions.ts). */
  conventions?: ConventionMemory;
  /** The pictures a request came with (request_images), to show to Claude. */
  pictures?(ids: string[]): Promise<Picture[]>;
  /** Claude works with Auto Pilot's own tools and bash is the exception; strict refuses in bash what a tool covers. */
  ownTools?: "guide" | "strict";
  /** The project's workspace folder on the machine. */
  cwd: string;
  /** Path functions for the machine's platform. */
  path: typeof posix;
  signal: AbortSignal;
  emit(kind: EventKind, text: string): void;
  askQuestions(questions: Question[]): Promise<AskAnswer>;
  /** Keeps the answers the recommendation gave instead of a person, as decisions they can see and correct. Absent: only the log says it. */
  answeredByPolicy?(questions: Question[], answers: Record<string, string>): Promise<void>;
  /** Keeps a picture of the running product (captures); returns its id. */
  keepCapture?(shot: Picture & { title: string }): Promise<string>;
  /** Asks a person to allow a tool call; risk says, in plain words, what could happen. */
  askPermission(tool: string, detail: string, risk?: PermissionRisk): Promise<boolean>;
  /** Whether the project's people already allowed this kind of call ("Permitir sempre"), without asking anyone. */
  allowedAlways?(tool: string, detail: string, risk?: PermissionRisk): Promise<boolean>;
  /** The Claude credential for a run: its payer's subscription; null or `missing` when they have none. Absent: the server's own environment. */
  claudeCredential?: () => Promise<RunCredentialOrMissing | null>;
  /**
   * Waits without working: the step's clock stops and its place goes to other
   * steps until it is back. Absent: a plain wait.
   */
  idle?: (ms: number) => Promise<void>;
  /** Marks the step as waiting without working, and why (null: working again). Shown on the pages; set before the status event that says it. */
  hold?: (hold: StepHold | null) => void;
  /** Tells the pages that Claude thinks or writes, while nothing reaches the log (null: neither). Absent: nobody shows it. */
  progress?: (p: StepProgress | null) => void;
  /** The model this step's Claude runs with (the project's model strategy); undefined: Claude Code's own choice. */
  claudeModel?: () => string | undefined;
  /** The project's model strategy (auditor models, conflict attempts); absent: the balanced one. */
  modelStrategy?: ModelStrategy;
  /** How hard Claude thinks (the project's quality level); undefined is the model's default. */
  claudeEffort?: () => "low" | "medium" | "high" | "xhigh" | "max" | undefined;
}

/**
 * What a step spent. `costUsd` is money for every provider: on the subscription
 * what the API would charge, on a gateway an estimate (list price times its
 * adjustment), on an API key the list price.
 */
export interface StepUsage {
  costUsd?: number;
  durationMs?: number;
  turns?: number;
  /** Input, output and cache tokens together. */
  tokens?: number;
  /** The models that ran (Claude Code's own name for each). */
  models?: string[];
  /** Tokens and money per model (Claude Code's name for each). */
  byModel?: Record<string, ModelSpend>;
  /** The kind of provider that paid (subscription, databricks…). */
  provider?: string;
  /** The person whose provider paid. */
  payer?: string;
  /** What each auditor of a gate's team spent, by its id. */
  auditors?: Record<string, { costUsd: number; turns: number; tokens: number }>;
}

export interface StepOutcome {
  output: unknown;
  usage?: StepUsage;
}

/** Two runs of one step, one after the other. */
export function addUsage(a: StepUsage | undefined, b: StepUsage | undefined): StepUsage | undefined {
  if (!a || !b) return a ?? b;
  return {
    costUsd: (a.costUsd ?? 0) + (b.costUsd ?? 0),
    durationMs: (a.durationMs ?? 0) + (b.durationMs ?? 0),
    turns: (a.turns ?? 0) + (b.turns ?? 0),
    tokens: (a.tokens ?? 0) + (b.tokens ?? 0),
    ...modelsOf(a, b),
    ...spendOfBoth(a, b),
  };
}
/** Per-model spend, provider and payer of several runs (the first one that says wins for the last two). */
export function spendOfBoth(...us: (StepUsage | undefined)[]): Pick<StepUsage, "byModel" | "provider" | "payer"> {
  let byModel: Record<string, ModelSpend> | undefined;
  for (const u of us) byModel = addSpend(byModel, u?.byModel);
  const provider = us.find((u) => u?.provider)?.provider;
  const payer = us.find((u) => u?.payer)?.payer;
  return { ...(byModel ? { byModel } : {}), ...(provider ? { provider } : {}), ...(payer ? { payer } : {}) };
}
/** The models of several runs, each once; nothing when none says. */
export function modelsOf(...us: (StepUsage | undefined)[]): { models?: string[] } {
  const models = [...new Set(us.flatMap((u) => u?.models ?? []))];
  return models.length ? { models } : {};
}

export type Executor = (ctx: StepContext) => Promise<StepOutcome>;

/** Exercises the whole round trip (event, question, answer, result) without calling Claude. */
export const echoExecutor: Executor = async (ctx) => {
  ctx.emit("status", "echo started");
  const q = "Seguimos com esta descrição?";
  const a = await ctx.askQuestions([
    {
      question: q,
      header: "Confirmar",
      multiSelect: false,
      options: [
        { label: "Sim", description: "Continua com a descrição enviada" },
        { label: "Não", description: "Encerra o passo" },
      ],
    },
  ]);
  ctx.emit("log", `answer: ${a.answers[q] ?? "(none)"}`);
  return { output: { description: String(ctx.step.input.description ?? ""), answer: a.answers[q] ?? null } };
};

export const pathFor = (platform: string) => (platform === "win32" ? win32 : posix);
