/**
 * "Entendi assim. Confere?": what the AI understood of an answer given in the person's own words (and pictures),
 * said back before anything is built on it, with the one doubt that is left. Best effort: null, and the person
 * confirms their own words.
 */
import { z } from "zod";
import type { ModelProviders } from "./model-provider.js";
import type { AskFile } from "./ask-files.js";
import type { Haiku } from "./runner/explain.js";

const Understood = z.object({
  points: z.array(z.object({ about: z.string().trim().min(1).max(80), text: z.string().trim().min(1).max(400) })).min(1).max(6),
  doubt: z.object({ question: z.string().trim().min(3).max(300), options: z.array(z.string().trim().min(1).max(160)).min(2).max(4) }).nullish(),
});
export type Understood = z.infer<typeof Understood>;

export function understandPrompt(i: { language: string; question: string; answer: string; files: AskFile[] }) {
  const texts = i.files.filter((f) => !f.mime.startsWith("image/"));
  return [
    `A person answered a question about a product that is being built. Say back what you understood, so that they can confirm it before it is built.`,
    `Reply with one JSON object and nothing else, its texts in ${i.language}: {"points":[{"about":"","text":""}],"doubt":null}.`,
    `- points: 1 to 6, one for each thing they decided. "about" is the subject in 1 to 4 words; "text" is what will happen, in one short plain sentence. Only what they wrote or what their pictures and files show; never add rules of your own, and never leave out something they said.`,
    `- doubt: null, or the one thing their answer leaves open that would change what gets built: {"question":"one short question","options":["2 to 4 short answers"]}. Most answers leave none. Never ask about technical matters.`,
    `- Plain words, no ids, file names or technical terms.`,
    `<question>\n${i.question}\n</question>`,
    `<answer>\n${i.answer || "(only the pictures or files)"}\n</answer>`,
    ...texts.map((f) => `<file name="${f.name}">\n${f.data.toString("utf8").slice(0, 12_000)}\n</file>`),
  ].join("\n");
}

export function parseUnderstood(text: string | null): Understood | null {
  const from = text?.indexOf("{") ?? -1;
  const to = text?.lastIndexOf("}") ?? -1;
  if (!text || from < 0 || to <= from) return null;
  try {
    const r = Understood.safeParse(JSON.parse(text.slice(from, to + 1)));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

export async function understand(credentials: ModelProviders, ask: Haiku, payer: string, model: string | undefined, i: Parameters<typeof understandPrompt>[0]) {
  const credential = await credentials.forUser(payer);
  if (!credential) return null;
  try {
    const pictures = i.files.filter((f) => f.mime.startsWith("image/"));
    return parseUnderstood(await ask(credential.env, understandPrompt(i), credential.observe, credential.model?.(model), { maxChars: 8000, pictures }));
  } finally {
    await credential.dispose();
  }
}
