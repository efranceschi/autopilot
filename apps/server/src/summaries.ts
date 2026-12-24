/**
 * Plain-words summaries of the dense screens: why the project is blocked, what
 * a review out of rounds found, what a merge conflict is about. A small model
 * writes them from the project's own data; they are kept while that data stays
 * the same. Best effort: without a Claude credential, or on any error, there is
 * no summary and the screen shows what it always did.
 */
import { createHash } from "node:crypto";
import type { Db } from "./db/db.js";
import type { ModelProviders } from "./model-provider.js";
import { DETAILED, PLAIN, type Haiku } from "./runner/explain.js";
import { projectStrategy } from "./tuning.js";

export type SummaryKind = "blocked" | "checkpoint" | "finding" | "conflict" | "ask" | "command" | "agent" | "agent_result";

export interface SummaryMaterial {
  /** What the model is asked to do with the material. */
  ask: string;
  /** The data, as text. Its hash decides when a kept summary is stale. */
  material: string;
  language?: string;
  /** The longer explanation ("Me explique") instead of the short summary. */
  detailed?: boolean;
  /** How to write it, in place of the short summary or the longer explanation. */
  style?: string;
}

const MAX_MATERIAL = 24_000;

export class Summaries {
  private readonly pending = new Map<string, Promise<string | null>>();
  constructor(
    private readonly db: Db,
    private readonly credentials: ModelProviders,
    private readonly haiku: Haiku,
  ) {}

  /** The summary for this material: kept, or written now with the reader's own subscription (`payer`). null when there is none. */
  async get(projectId: string, key: string, m: SummaryMaterial, payer: string): Promise<string | null> {
    const material = m.material.slice(0, MAX_MATERIAL);
    const hash = createHash("sha256").update(m.ask).update(m.detailed ? "\0detailed\0" : "\0").update(m.style ?? "").update(material).digest("hex");
    const kept = await this.db.tx(projectId, async (c) =>
      (await c.query<{ text: string }>("SELECT text FROM summaries WHERE project_id = $1 AND key = $2 AND input_hash = $3", [projectId, key, hash])).rows[0]?.text,
    );
    if (kept !== undefined) return kept;
    const id = `${projectId}:${key}:${hash}`;
    let job = this.pending.get(id);
    if (!job) {
      job = this.write(projectId, key, hash, m.ask, material, m.style ?? (m.detailed ? DETAILED(m.language) : PLAIN(m.language)), payer).finally(() => this.pending.delete(id));
      this.pending.set(id, job);
    }
    return job;
  }

  private async write(projectId: string, key: string, hash: string, ask: string, material: string, style: string, payer: string) {
    const credential = await this.credentials.forUser(payer);
    if (!credential) return null;
    let text: string | null;
    try {
      text = await this.haiku(credential.env, [ask, style, "", "<material>", material, "</material>"].join("\n"), credential.observe, credential.model?.((await this.db.tx(projectId, (c) => projectStrategy(c, projectId))).models.summary || undefined));
    } finally {
      await credential.dispose();
    }
    if (!text) return null;
    await this.db.tx(projectId, (c) =>
      c.query(
        `INSERT INTO summaries(project_id, key, input_hash, text) VALUES ($1,$2,$3,$4)
         ON CONFLICT (project_id, key) DO UPDATE SET input_hash = $3, text = $4, created_at = now()`,
        [projectId, key, hash, text],
      ),
    );
    return text;
  }
}

/** Prompts for each dense screen. */
export const SUMMARY_ASK: Record<SummaryKind, string> = {
  blocked:
    "An automatic software-development project stopped. Explain to its owner what went wrong, the most likely cause, and what they can do now with the options on the screen.",
  checkpoint:
    "An automatic software-development project waits for a person's decision (a document to confirm, a release to approve, or a review that ran out of rounds without reaching the minimum score). Explain to the person who must decide what is being decided, what is still missing or at stake, and what each option on the screen would mean. Do not choose for them.",
  finding:
    "A review of a software project's documents found a problem and a person must choose how to solve it. The person handles many subjects and does not remember this one. Turn the problem into one plain question, with where it is in the product and a concrete example.",
  ask: "A coding agent paused its task and asks a person to answer a question or to allow an action. Explain to that person what is being asked and what each answer would lead to.",
  command:
    "A coding agent ran a shell command on the project's machine while working on a task. Explain to a person who may not read shell or code what the command does and why the agent most likely ran it for this task.",
  agent:
    "A coding agent started a subagent (a helper that works in parallel on one part of the job). Say what this subagent is doing, from its task and its first actions.",
  agent_result: "A subagent (a helper of a coding agent) finished its part of the job. Say what it concluded, from its final message.",
  conflict:
    "Two pieces of work changed the same parts of the code and could not be merged automatically. Explain to the person what each side did in the conflicting parts and what each option on the screen would mean. Do not choose for them.",
};

/** How a finding becomes a question: the fields of FindingFrame. */
export const FINDING_STYLE = (language = "pt-BR") =>
  [
    `Answer with one JSON object and nothing else, its texts in ${language}: {"area": "", "feature": "", "question": "", "scene": [{"when": "", "what": ""}]}.`,
    `area and feature: the part of the product and the feature in it, as its users call them, 1 to 4 words each.`,
    `question: one sentence, at most 16 words, about what happens to who uses the product; the options in the material must answer it.`,
    `scene: 2 or 3 moments of a concrete example that leads to the question; when is a time or one word, what is one short sentence.`,
    `No ids, document names, version numbers or technical terms. Never invent rules that are not in the material.`,
  ].join(" ");

/** How a command is explained ("Me explique" on a step's command): its purpose, then its parts. */
export const COMMAND_STYLE = (language = "pt-BR") =>
  [
    `Write in ${language}, 60 to 220 words of Markdown, no headings and no preamble.`,
    `Open with one sentence on what the command is for, in practice. Then a short list that walks through its parts in order (folder changes, each program, each script, what it reads or changes), joining trivial parts; for an inline script, say what it does, not line by line.`,
    `End with one sentence on whether it changes files or only reads, when the material shows it.`,
    `Plain words; explain any technical term in a few words the first time. Put names of files and programs in backticks. Do not repeat the whole command. Never invent facts: say so when the material does not tell.`,
  ].join(" ");

/** One short line for the list of subagents: what it does (`agent`) or what it concluded (`agent_result`). */
export const AGENT_LINE_STYLE = (kind: "agent" | "agent_result", language = "pt-BR") =>
  [
    `Write in ${language} one single line, ${kind === "agent" ? "at most 8 words" : "at most 12 words"}, no period at the end, no quotes, no Markdown, no preamble.`,
    kind === "agent"
      ? `Name the activity as it goes on, specific to this task (for example, in English, "Reviewing accessibility of the Administration menu"; in Portuguese, "Revisando acessibilidade do menu Administração").`
      : `Say the conclusion itself, not that it finished (for example, in English, "Nothing grows with the data"; in Portuguese, "Nada cresce com os dados"). If it failed, say why in plain words.`,
    `Never invent facts that are not in the material.`,
  ].join(" ");

/** The model's line, cleaned: the first line, without quotes, Markdown or a final period, at most 120 characters. */
export function oneLineOf(text: string | null): string | null {
  if (!text) return null;
  const line = (text.split("\n").map((l) => l.trim()).find(Boolean) ?? "")
    .replace(/^[-*#>\s]+/, "")
    .replace(/[*_`]/g, "")
    .replace(/^["“'«]+|["”'»]+$/g, "")
    .replace(/\.$/, "")
    .trim();
  if (!line) return null;
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}
