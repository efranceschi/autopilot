/**
 * A short explanation of a permission request, written by a small model with
 * the task's own context, so the person can decide without reading the whole
 * command. Best effort: no credential, a timeout or an error just means no
 * explanation; the card works without it.
 */
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Picture } from "../pictures.js";
import { claudeEnv } from "./claude-env.js";
import { withPictures } from "./pictures.js";

const TIMEOUT_MS = 60_000;

export interface ExplainInput {
  /** What the step is doing, e.g. "Implementar T-006: Conferir amostra do AC-02". */
  task: string;
  /** The task's description, when there is one. */
  description?: string;
  /** What Claude said just before asking, most recent last. */
  recent: string[];
  tool: string;
  detail: string;
  risk?: { title: string; command?: string };
  language?: string;
}

export function explainPrompt(i: ExplainInput) {
  return [
    `A coding agent paused and is asking a person to allow a tool call. Explain the request to that person so they can decide.`,
    PLAIN(i.language),
    `Say: 1) what the call does, in practice; 2) why the agent most likely needs it for this task; 3) what could go wrong if allowed, and say so plainly if it looks harmless.`,
    `Do not tell the person what to choose. Do not repeat the command.`,
    ``,
    `<task>${i.task}${i.description ? `\n${i.description.slice(0, 1500)}` : ""}</task>`,
    i.recent.length ? `<agent_notes>\n${i.recent.join("\n").slice(-3000)}\n</agent_notes>` : "",
    i.risk ? `<flagged_risk>${i.risk.title}${i.risk.command ? `: ${i.risk.command}` : ""}</flagged_risk>` : "",
    `<request tool="${i.tool}">\n${i.detail.slice(0, 6000)}\n</request>`,
  ]
    .filter((l) => l !== "")
    .join("\n");
}

/** Asks the small model once (no tools) and returns its text, or null when it cannot answer. `model`: the provider's name for it. */
export type Haiku = (
  env: Record<string, string> | undefined,
  prompt: string,
  observe?: (msg: SDKMessage) => void,
  model?: string,
  limits?: { maxChars?: number; timeoutMs?: number; pictures?: Picture[] },
) => Promise<string | null>;

/** One turn of Claude Code with no tools. Returns null when it cannot answer. */
export const askHaiku: Haiku = async (env, prompt, observe, model, limits) => {
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), limits?.timeoutMs ?? TIMEOUT_MS);
  try {
    for await (const m of query({
      prompt: withPictures(prompt, limits?.pictures),
      options: { env: claudeEnv(env), model: model || undefined, abortController, maxTurns: 1, tools: [], settingSources: [], stderr: () => {} },
    })) {
      observe?.(m);
      if (m.type === "system" && m.subtype === "api_retry" && m.error_status === 401) {
        abortController.abort();
        return null;
      }
      if (m.type === "result") return m.subtype === "success" && m.result.trim() ? m.result.trim().slice(0, limits?.maxChars ?? 4000) : null;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

/** The longer explanation behind "Me explique": for a person unsure how to answer. */
export const DETAILED = (language = "pt-BR") =>
  [
    `Write in ${language} for a person who did not follow the work and does not feel sure how to answer. 150 to 300 words of Markdown in four short parts, each opening with a bold lead-in written in ${language}:`,
    `what is happening; why it needs the person; what each option on the screen would do, including what happens next; what to check before deciding.`,
    `Plain words; explain any technical term in a few words the first time. Never invent facts: say so when the material does not tell. Do not choose for them.`,
  ].join(" ");

/** How every summary reads: the person's language, plain words, short. */
export const PLAIN = (language = "pt-BR", sentences = 3) =>
  `Write in ${language}, plain friendly words for a person who did not follow the work, at most ${sentences} short sentences and ${sentences * 22} words, no Markdown headings or lists, no preamble. Never invent facts that are not in the material.`;

/** How a finding is told to the person who decides it, whoever writes it (the reviewer or a small model): the fields of FindingFrame. */
export const FINDING_TEXT = [
  '`area` and `feature`: where it is in the product, as its users call it (for example "Conta" and "Esqueci a senha"), 1 to 4 words each.',
  '`headline`: the subject as a short title of at most 8 plain words, not the conclusion ("O e-mail de senha que chega atrasado").',
  "`context`: 2 or 3 short paragraphs, 60 to 120 words in all, told the way you would tell a friend. First how this works for who uses the product and when the problem shows up; then, when it helps, an example with a named person and what happens to them, step by step; last, what is still undecided, without taking a side.",
  "`question`: one short sentence at the end of that story, which the option labels answer directly.",
  "Each option: `label` is the answer in a few words; `description` is one sentence with what then happens to the people of the example, good and bad.",
  "In none of them: ids, document names, version or section numbers, or technical terms. Leave out how the documents or the review work, beyond saying that they disagree or do not tell.",
].join("\n");
