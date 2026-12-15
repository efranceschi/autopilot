import { posix, win32 } from "node:path";
import type { Question, StepEnvelope } from "@auto-pilot/protocol";
import type { Machine } from "./machine.js";
import type { RunCredential } from "../anthropic-credential.js";

/**
 * What a step tells the people watching it. `stdout`/`stderr` is what a command
 * prints on the machine, as it prints it; `tool_result` is a tool's answer, cut short.
 */
export type EventKind = "status" | "assistant_text" | "tool_use" | "tool_result" | "stdout" | "stderr" | "log";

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
export interface StepContext {
  step: StepEnvelope;
  machine: Machine;
  /** The project's workspace folder on the machine. */
  cwd: string;
  /** Path functions for the machine's platform. */
  path: typeof posix;
  signal: AbortSignal;
  emit(kind: EventKind, text: string): void;
  askQuestions(questions: Question[]): Promise<AskAnswer>;
  askPermission(tool: string, detail: string): Promise<boolean>;
  /**
   * The Anthropic credential for a Claude run, given the run's private folder;
   * null when the server has none. Absent: the server's own environment.
   */
  claudeCredential?: (dir: string) => Promise<RunCredential | null>;
}

export interface StepOutcome {
  output: unknown;
  usage?: { costUsd?: number; durationMs?: number; turns?: number };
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
