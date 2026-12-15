import { resolve } from "node:path";
import { query, type CanUseTool, type PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import type { Question } from "@auto-pilot/protocol";
import { isInside } from "./config.js";
import type { Executor, StepContext } from "./executor.js";

/** Tools the step may use without asking. Write and Edit are allowed only inside the workspace. */
const READ_TOOLS = new Set(["Read", "Glob", "Grep"]);
const WRITE_TOOLS = new Set(["Write", "Edit"]);

const PRD_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "prd_markdown", "open_questions"],
  properties: {
    title: { type: "string" },
    prd_markdown: { type: "string" },
    open_questions: { type: "array", items: { type: "string" } },
  },
} as const;

function prdPrompt(description: string) {
  return [
    "Você é o redator de PRD do Auto Pilot.",
    "Escreva um PRD para a aplicação descrita abaixo, em português do Brasil.",
    "Antes de escrever, faça UMA rodada de até 3 perguntas ao usuário com a ferramenta AskUserQuestion,",
    "só sobre o que mudaria o PRD (público, escopo do MVP, restrições). Cada pergunta deve ter uma opção recomendada.",
    "O PRD deve conter: visão, personas, histórias de usuário com prioridade, critérios de aceite testáveis e o que está fora do escopo.",
    "Não crie nem altere arquivos. Devolva o resultado no formato estruturado pedido.",
    "",
    "Descrição da aplicação:",
    description,
  ].join("\n");
}

/** Turns AskUserQuestion input into protocol questions, defensively. */
export function toQuestions(input: Record<string, unknown>): Question[] {
  const raw = Array.isArray(input.questions) ? input.questions : [];
  return raw.map((q: any) => ({
    question: String(q?.question ?? ""),
    header: String(q?.header ?? "").slice(0, 40),
    multiSelect: Boolean(q?.multiSelect),
    options: (Array.isArray(q?.options) ? q.options : []).slice(0, 4).map((o: any) => ({
      label: String(o?.label ?? ""),
      description: String(o?.description ?? ""),
    })),
  }));
}

/**
 * Permission callback. Questions go to the web page (or, with autoAnswer, get
 * the first option, which the prompts make the recommended one). Reads and
 * writes inside the workspace are allowed; anything else needs a person.
 */
/** Commands never run without a person, even when Bash is otherwise allowed. */
const RISKY_BASH = [
  /\bsudo\b/, /\bgit\s+push\b/, /\bgit\s+remote\b/, /\brm\s+-[a-z]*r[a-z]*f?\s+(\/|~|\$HOME)(\s|$)/i, /\b(curl|wget)\b[^|]*\|\s*(ba|z)?sh\b/,
  /\b(ssh|scp|rsync)\b/, /\bchmod\s+-R\s+777\b/, /\bdocker\s+(push|login)\b/, /\bnpm\s+publish\b/, /\bmkfs\b/, /\bdd\s+if=/,
];
export function isRiskyCommand(cmd: string) {
  return RISKY_BASH.some((r) => r.test(cmd));
}

export function makeCanUseTool(ctx: StepContext, opts: { autoAnswer?: boolean; root?: string; allowBash?: boolean } = {}): CanUseTool {
  const root = opts.root ?? ctx.cwd;
  return async (toolName, input): Promise<PermissionResult> => {
    if (toolName === "AskUserQuestion") {
      const questions = toQuestions(input);
      if (opts.autoAnswer) {
        const answers = Object.fromEntries(questions.map((q) => [q.question, q.options[0]?.label ?? ""]));
        ctx.emit("log", `answered by policy: ${JSON.stringify(answers)}`);
        return { behavior: "allow", updatedInput: { ...input, answers } };
      }
      const { answers } = await ctx.askQuestions(questions);
      return { behavior: "allow", updatedInput: { ...input, answers } };
    }
    if (READ_TOOLS.has(toolName) || WRITE_TOOLS.has(toolName)) {
      const p = typeof input.file_path === "string" ? input.file_path : typeof input.path === "string" ? input.path : root;
      if (isInside(root, resolve(root, p))) return { behavior: "allow" };
    }
    if (toolName === "Bash" && opts.allowBash && typeof input.command === "string" && !isRiskyCommand(input.command)) {
      return { behavior: "allow" };
    }
    const ok = await ctx.askPermission(toolName, JSON.stringify(input).slice(0, 500));
    return ok ? { behavior: "allow" } : { behavior: "deny", message: "Denied by the project owner in Auto Pilot." };
  };
}

export const writePrdExecutor: Executor = async (ctx) => {
  const description = String(ctx.step.input.description ?? "").trim();
  if (!description) throw new Error("write_prd needs input.description");

  const abortController = new AbortController();
  ctx.signal.addEventListener("abort", () => abortController.abort(), { once: true });

  ctx.emit("status", "starting Claude Code");
  const run = query({
    prompt: prdPrompt(description),
    options: {
      cwd: ctx.cwd,
      maxTurns: ctx.step.limits.maxTurns,
      abortController,
      permissionMode: "default",
      tools: ["Read", "Glob", "Grep", "AskUserQuestion"],
      canUseTool: makeCanUseTool(ctx),
      outputFormat: { type: "json_schema", schema: PRD_SCHEMA as unknown as Record<string, unknown> },
      settingSources: [],
    },
  });

  for await (const msg of run) {
    if (msg.type === "assistant") {
      for (const block of msg.message.content) {
        if (block.type === "text" && block.text.trim()) ctx.emit("assistant_text", block.text);
        if (block.type === "tool_use") ctx.emit("tool_use", block.name);
      }
    } else if (msg.type === "result") {
      const usage = { costUsd: msg.total_cost_usd, durationMs: msg.duration_ms, turns: msg.num_turns };
      if (msg.subtype !== "success") throw Object.assign(new Error(`Claude run ended with ${msg.subtype}`), { usage });
      if (msg.structured_output === undefined) throw Object.assign(new Error("no structured output"), { usage });
      return { output: msg.structured_output, usage };
    }
  }
  throw new Error("Claude run ended without a result");
};
