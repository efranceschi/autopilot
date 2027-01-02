/**
 * The interview behind "Novo pedido": before a bug, an improvement or a scope
 * change enters the backlog, the model reads what the person wrote and the
 * project's own documents, asks a few questions (each with options drawn from
 * the project and one suggestion), and then writes the card: a title, the
 * type, and a description complete enough to build from. Nothing is left
 * open: what the person did not settle becomes a stated decision.
 *
 * Stateless: the page sends the whole conversation each round.
 */
import { z } from "zod";
import type { Db } from "./db/db.js";
import type { ModelProviders } from "./model-provider.js";
import { ASKING, SKETCH_CHARS } from "./runner/asking.js";
import type { Haiku } from "./runner/explain.js";
import { analyse, answered, AREAS, complete, projectSettled, Requirements, type Requirement } from "./requirements.js";
import { projectStrategy } from "./tuning.js";
import { imageIds, imagesById, lastDrawing, MAX_IMAGES } from "./ideas.js";

/** Rounds of questions before the card is written; the last one always writes it. */
export const INTAKE_ROUNDS = 3;
const DOC_CHARS = 5000;

export const IntakeInput = z.object({
  /** What the person wants, in their words. */
  text: z.string().trim().min(10).max(5000),
  /** The questions already answered, in order. */
  answers: z.array(z.object({ question: z.string().max(3000), answer: z.string().max(5000), area: z.enum(AREAS).optional() })).max(40).default([]),
  /** Rounds of questions already asked. */
  round: z.number().int().min(0).max(INTAKE_ROUNDS + 1).default(0),
  /** What the analyst found settled when it asked its questions; with it, only the card is left to write. */
  met: Requirements.optional(),
  language: z.string().max(10).optional(),
  /** The type the person picked; without it the model proposes one. */
  kind: z.enum(["bug", "improvement", "change"]).optional(),
  /** Pictures sent with it, already uploaded. */
  images: z.array(z.uuid()).max(MAX_IMAGES).default([]),
  /** The idea it was: the prototype the person tried says what they want. */
  ideaId: z.uuid().optional(),
});
export type IntakeInput = z.infer<typeof IntakeInput>;

const Option = z.object({
  label: z.string().min(1).max(160),
  description: z.string().max(500).optional().default(""),
  /** A quick drawing of it; one too long is left out. */
  preview: z.string().optional().transform((p) => (p && p.trim() && p.length <= SKETCH_CHARS ? p : undefined)),
});
const Question = z.object({
  header: z.string().max(80).optional().default(""),
  question: z.string().min(3).max(3000),
  options: z.array(Option).min(2).max(5),
  recommended: z.number().int().min(0).max(99).optional().default(0),
  multi: z.boolean().optional().default(false),
  /** The point it settles, when the requirements analyst asks. */
  area: z.enum(AREAS).optional(),
});
const Draft = z.object({
  title: z.string().min(3).max(300),
  kind: z.enum(["bug", "improvement", "change"]),
  severity: z.enum(["critical", "high", "medium", "low"]).nullish(),
  description: z.string().min(20).max(20_000),
});
const Reply = z.union([z.object({ questions: z.array(Question).min(1).max(6) }), z.object({ draft: Draft })]);
export type IntakeReply = { questions: z.infer<typeof Question>[] } | { draft: z.infer<typeof Draft> };
/** What the page gets: the analyst's questions come with what is already settled, and the card with everything. */
export type IntakeStep = { questions: z.infer<typeof Question>[]; met?: Requirement[] } | { draft: z.infer<typeof Draft>; requirements: Requirement[] };

export class IntakeError extends Error {
  constructor(
    message: string,
    readonly status = 502,
  ) {
    super(message);
  }
}

export class Intake {
  constructor(
    private readonly db: Db,
    private readonly credentials: ModelProviders,
    private readonly ask: Haiku,
  ) {}

  /** The next round: questions, or the finished card. */
  async next(projectId: string, userId: string, input: IntakeInput): Promise<IntakeStep> {
    const credential = await this.credentials.forUser(userId);
    if (!credential) throw new IntakeError("Configure seu provedor de modelos para o Cap. Tom preparar o pedido.", 409);
    const context = await this.context(projectId);
    const language = input.language || context.language;
    const settled = input.met && this.settled(input, language, context.prototype);
    const mustWrite = !!settled || input.round >= INTAKE_ROUNDS;
    const shown = await this.db.tx(projectId, async (c) => ({
      pictures: await imagesById(c, projectId, input.ideaId ? await imageIds(c, { idea: input.ideaId }) : input.images),
      prototype: input.ideaId ? (await lastDrawing(c, input.ideaId))?.content : undefined,
    }));
    const prompt = intakePrompt({ ...input, language }, context.text, mustWrite, shown.prototype);
    const model = (await this.db.tx(projectId, (c) => projectStrategy(c, projectId))).models.docs || undefined;
    let reply: IntakeReply | null = null;
    try {
      // Two tries: a reply that is not the JSON asked for is asked again once.
      for (let n = 0; n < 2 && !reply; n++) {
        const text = await this.ask(credential.env, prompt, credential.observe, credential.model?.(model), { maxChars: 80_000, timeoutMs: 240_000, pictures: shown.pictures });
        if (!text) break;
        reply = parseReply(text);
        if (reply && "questions" in reply && (mustWrite || (input.round === 0 && reply.questions.length < 2))) reply = null;
        if (reply && "draft" in reply && input.round === 0) reply = null; // the interview is never skipped
      }
    } finally {
      await credential.dispose();
    }
    if (!reply) throw new IntakeError("O Cap. Tom não conseguiu preparar o pedido. Tente de novo.");
    if ("questions" in reply) reply.questions = reply.questions.map((q) => ({ ...q, recommended: Math.min(q.recommended, q.options.length - 1) }));
    else {
      if (input.kind) reply.draft.kind = input.kind; // the person's choice wins
      if (reply.draft.kind !== "bug") reply.draft.severity = null;
      if (settled) return { ...reply, requirements: settled };
      // The card is written; before the person sees it, someone else looks for what is missing.
      const found = await analyse(this.credentials, this.ask, userId, model, {
        language, short: context.prototype, said: [input.text, ...(shown.prototype ? [`The prototype the person tried and approved:\n${shown.prototype.slice(0, 15_000)}`] : [])], answers: input.answers, project: await projectSettled(this.db, projectId), draft: reply.draft.description,
      });
      if (!found) throw new IntakeError("O Cap. Tom não conseguiu conferir o pedido. Tente de novo.");
      if (!found.missing.length) return { ...reply, requirements: found.settled };
      return { questions: found.missing.map(({ multiSelect: _, ...q }) => ({ ...q, options: q.options.map((o) => ({ ...o, preview: o.preview })), recommended: 0, multi: false })), met: found.settled };
    }
    return reply;
  }

  /** What was settled when the analyst asked plus its answers; undefined when a point is still open. */
  private settled(input: IntakeInput, language: string, short: boolean) {
    const given = input.answers.flatMap((a) => (a.area ? [{ area: a.area, question: a.question, answer: a.answer }] : []));
    const all = [...input.met!, ...(answered(given, Object.fromEntries(given.map((g) => [g.question, g.answer])), language) ?? [])];
    return complete(all, short) ? all : undefined;
  }

  /** What the model knows of the project: its description, documents, what was delivered and what is already asked. */
  private async context(projectId: string) {
    return this.db.tx(projectId, async (c) => {
      const p = (await c.query("SELECT name, description, language, quality_preset FROM projects WHERE id = $1", [projectId])).rows[0];
      if (!p) throw new IntakeError("projeto não encontrado", 404);
      const docs = (
        await c.query<{ kind: string; title: string | null; content: string; summary: string | null }>(
          `SELECT DISTINCT ON (kind) kind, title, content, summary FROM artifacts
            WHERE project_id = $1 AND kind IN ('brief','prd','architecture','ux') ORDER BY kind, version DESC`,
          [projectId],
        )
      ).rows;
      const releases = (await c.query("SELECT seq, title, status FROM releases WHERE project_id = $1 ORDER BY seq DESC LIMIT 10", [projectId])).rows;
      const issues = (
        await c.query("SELECT key, title, kind, status FROM issues WHERE project_id = $1 AND status IN ('open','scheduled') ORDER BY created_at DESC LIMIT 30", [projectId])
      ).rows;
      const parts = [`Project: ${p.name}`, p.description ? `Description: ${p.description}` : ""];
      for (const d of docs) parts.push(`<document kind="${d.kind}"${d.title ? ` title="${d.title}"` : ""}>\n${(d.content || d.summary || "").slice(0, DOC_CHARS)}\n</document>`);
      if (releases.length) parts.push(`Releases: ${releases.map((r) => `R${r.seq} ${r.title} (${r.status})`).join("; ")}`);
      if (issues.length) parts.push(`Requests already in the backlog: ${issues.map((i) => `${i.key} ${i.title} (${i.kind})`).join("; ")}`);
      return { language: p.language as string, prototype: p.quality_preset === "prototype", text: parts.filter(Boolean).join("\n") };
    });
  }
}

const KIND_WORDS = { bug: "a bug", improvement: "an improvement (not a scope change)", change: "a scope change" } as const;

export function intakePrompt(i: Omit<IntakeInput, "images" | "ideaId">, context: string, mustWrite: boolean, prototype?: string) {
  const lang = i.language || "pt-BR";
  const qa = i.answers.map((a) => `Q: ${a.question}\nA: ${a.answer}`).join("\n\n");
  const step = mustWrite
    ? `Write the card now: reply with {"draft": …}.`
    : i.round === 0
      ? `This is the first round: reply with {"questions": …}, 3 to 5 questions. The interview cannot be skipped.`
      : `If something that changes what gets built is still open, reply with {"questions": …} (at most 3 new questions, never one already answered). Otherwise write the card: reply with {"draft": …}.`;
  return [
    `You are the product analyst of a software project that is built automatically. A person is filing a new request (a bug, an improvement or a scope change). Interview them briefly so the request has everything a developer needs to build it without asking again.`,
    `Rules:`,
    `- Ask about what is really unclear in what they wrote, about this project: who uses it, where in the app, expected behaviour, edge cases, data, permissions, how to know it is done. Skip what the documents already answer.`,
    `- Every question comes with 2 to 4 concrete options drawn from the project's context, never vague ones like "other". Mark the one you suggest with its index in "recommended".`,
    ASKING,
    `- Draw (\`preview\`) at most two of the questions of a round, the ones where seeing it helps most.`,
    `- Use "multi": true only when several options can hold at once.`,
    `- The card leaves no technical matter open: what the person did not settle becomes a decision, stated as such. What changes the product (who, rules, exceptions, permissions, limits) and nobody settled is never decided for them: ask while there are rounds left, or leave it out of the card.`,
    prototype ? `- The person already tried this as a clickable prototype and approved it. What it shows is settled: never ask about it, write it in the card. Ask only what it does not tell.` : "",
    `- If it duplicates a request already in the backlog, say so in a question with options (join it, keep both, …).`,
    i.kind ? `- The person says this request is ${KIND_WORDS[i.kind]}: the card's "kind" is "${i.kind}". Do not ask about its type.${i.kind === "bug" ? " Ask how serious it is if that is not clear." : ""}` : "",
    `- Write everything (questions, options, title, description) in ${lang}. Short, plain words.`,
    `- The card: "title" (at most 80 characters, says the outcome), "kind" (bug | improvement | change; change only when it alters the product's scope), "severity" (bug only: critical | high | medium | low, else null), "description" in Markdown with these sections, headings in ${lang}: context and goal; what to do; acceptance criteria as a checklist (- [ ]); out of scope; decisions taken in the interview.`,
    `- Reply with JSON only, no prose and no code fence: {"questions":[{"header":"…","question":"…","options":[{"label":"…","description":"…","preview":"…"}],"recommended":0,"multi":false}]} or {"draft":{"title":"…","kind":"improvement","severity":null,"description":"…"}}.`,
    step,
    ``,
    `<project>\n${context}\n</project>`,
    `<request>\n${i.text}\n</request>`,
    prototype ? `<prototype>\n${prototype.slice(0, 15_000)}\n</prototype>` : "",
    qa ? `<interview>\n${qa}\n</interview>` : "",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

/** The model's reply as questions or a card; null when it is not what was asked. */
export function parseReply(text: string): IntakeReply | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const r = Reply.safeParse(JSON.parse(text.slice(start, end + 1)));
    return r.success ? (r.data as IntakeReply) : null;
  } catch {
    return null;
  }
}
