import type { Question, StepEnvelope } from "@auto-pilot/protocol";

export type EventKind = "status" | "assistant_text" | "tool_use" | "log";

export interface AskAnswer {
  answers: Record<string, string>;
  allow?: boolean;
}

export interface StepContext {
  step: StepEnvelope;
  /** Workspace folder for this step, inside an allowed root. */
  cwd: string;
  signal: AbortSignal;
  emit(kind: EventKind, text: string): void;
  askQuestions(questions: Question[]): Promise<AskAnswer>;
  askPermission(tool: string, detail: string): Promise<boolean>;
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
