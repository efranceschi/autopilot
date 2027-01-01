/**
 * The project's conventions ("Torre de Comando"): Markdown documents by subject
 * with what people decided and earlier work learned. Every step gets the rules
 * and the list of subjects; a subject is read only when the work needs it. A
 * step may note a fact by itself; a rule holds only after a person accepts it.
 */
import type { ImportConventionsOutput } from "@auto-pilot/protocol";
import type { z } from "zod";
import { EN, PT } from "./convention-standards.js";
import type { Client, Db } from "./db/db.js";
import { maskSecrets } from "./runner/terminal.js";
import { audit } from "./steps-repo.js";

export const SUBJECTS = ["rules", "decisions", "business", "code", "pitfalls", "environment", "quality"] as const;
export type Subject = (typeof SUBJECTS)[number];
export const isSubject = (s: string): s is Subject => (SUBJECTS as readonly string[]).includes(s);

/** A document's most characters, and the most of the rules that goes in every step. */
export const MAX_DOC = 24_000;
const RULES_SENT = 8_000;
const MAX_PENDING = 30;
/** Versions kept of each document. */
const VERSIONS = 50;

const standards = (language: string) => (language.startsWith("pt") ? PT : EN);

/** A document as every project starts with it. */
export function standardDoc(subject: Subject, language: string) {
  const s = standards(language)[subject];
  return [`# ${s.title}`, `> ${s.about}`, ...(s.text ? [s.text] : []), ...s.sections.map(([title, text]) => `## ${title}\n\n${text}`)].join("\n\n") + "\n";
}
/** Whether a document says anything besides its headings and what it is for. */
export const hasNotes = (content: string) => content.split("\n").some((l) => l.trim() && !/^\s*(#{1,2}\s|>|<!--.*-->\s*$)/.test(l));

export interface ConventionDoc {
  subject: Subject;
  title: string;
  about: string;
  /** 0: the standard document, nobody changed it. */
  version: number;
  content: string;
  empty: boolean;
  updatedAt: Date | null;
  /** Who saved this version; null when it was a step. */
  by: string | null;
}
export interface Conventions {
  enabled: boolean;
  language: string;
  docs: ConventionDoc[];
}

export async function loadConventions(c: Client, projectId: string): Promise<Conventions> {
  const p = (await c.query("SELECT language, settings->'conventions'->>'enabled' AS on FROM projects WHERE id = $1", [projectId])).rows[0];
  const language = String(p?.language ?? "pt-BR");
  const rows = (
    await c.query(
      `SELECT DISTINCT ON (d.subject) d.subject, d.version, d.content, d.created_at, u.name
         FROM conventions d LEFT JOIN users u ON u.id = d.user_id WHERE d.project_id = $1 ORDER BY d.subject, d.version DESC`,
      [projectId],
    )
  ).rows as { subject: string; version: number; content: string; created_at: Date; name: string | null }[];
  const docs = SUBJECTS.map((subject) => {
    const r = rows.find((x) => x.subject === subject);
    const content = r?.content ?? standardDoc(subject, language);
    const { title, about } = standards(language)[subject];
    return { subject, title, about, version: r?.version ?? 0, content, empty: !hasNotes(content), updatedAt: r?.created_at ?? null, by: r?.name ?? null };
  });
  return { enabled: p?.on !== "false", language, docs };
}

/** One version's text; 0 is the standard document. */
export async function conventionVersion(c: Client, projectId: string, subject: Subject, version: number): Promise<string | null> {
  if (version === 0) return standardDoc(subject, String((await c.query("SELECT language FROM projects WHERE id = $1", [projectId])).rows[0]?.language ?? "pt-BR"));
  return (await c.query("SELECT content FROM conventions WHERE project_id = $1 AND subject = $2 AND version = $3", [projectId, subject, version])).rows[0]?.content ?? null;
}

/** One change at a time per project: tasks side by side note things in the same document. */
const lock = (c: Client, projectId: string) => c.query("SELECT pg_advisory_xact_lock(hashtext('conventions ' || $1))", [projectId]);

async function store(c: Client, projectId: string, doc: ConventionDoc, content: string, userId: string | null) {
  await c.query("INSERT INTO conventions(project_id, subject, version, content, user_id) VALUES ($1, $2, $3, $4, $5)", [projectId, doc.subject, doc.version + 1, content.replace(/\u0000/g, ""), userId]);
  await c.query("DELETE FROM conventions WHERE project_id = $1 AND subject = $2 AND version <= $3", [projectId, doc.subject, doc.version + 1 - VERSIONS]);
}

/** A person's text over the version they saw; false when it changed meanwhile. */
export async function saveConvention(c: Client, projectId: string, subject: Subject, content: string, seen: number, userId: string) {
  await lock(c, projectId);
  const doc = (await loadConventions(c, projectId)).docs.find((d) => d.subject === subject)!;
  if (doc.version !== seen) return false;
  await store(c, projectId, doc, content, userId);
  await audit(c, projectId, "conventions.save", { userId, target: subject });
  return true;
}

export interface Note {
  subject: Subject;
  title: string;
  text: string;
  /** The heading (##) it goes under, when the document has it. */
  section?: string | undefined;
  /** The title of a note this one corrects. */
  replaces?: string | undefined;
}
const same = (a: string, b: string) => a.trim().toLowerCase().replace(/\s+/g, " ") === b.trim().toLowerCase().replace(/\s+/g, " ");
const oneLine = (s: string) => maskSecrets(s.replace(/\s+/g, " ").trim()).replace(/^#+\s*/, "");
/** A note's text never opens headings of its own: they would break the document's sections. */
const noteText = (s: string) => maskSecrets(s.trim()).replace(/^\s*#{1,6}\s+/gm, "");
const ORIGIN = /^_(?:Origem|Origin): .*_$/m;

function block(n: { title: string; text: string }, origin: string, language: string) {
  return `### ${oneLine(n.title)}\n\n${noteText(n.text)}\n\n_${language.startsWith("pt") ? "Origem" : "Origin"}: ${origin} · ${new Date().toISOString().slice(0, 10)}_`;
}
/** Where each ### note is in the text: from its heading to the next heading. */
function notesIn(content: string) {
  const heads = [...content.matchAll(/^(#{1,3})\s+(.*)$/gm)];
  return heads.flatMap((m, i) => (m[1]!.length === 3 ? [{ title: m[2]!, from: m.index, to: heads[i + 1]?.index ?? content.length }] : []));
}
function insert(content: string, text: string, section?: string) {
  const heads = [...content.matchAll(/^(#{1,2})\s+(.*)$/gm)];
  const at = section ? heads.findIndex((m) => m[1]!.length === 2 && same(m[2]!, section)) : -1;
  const end = at >= 0 ? (heads[at + 1]?.index ?? content.length) : content.length;
  return `${content.slice(0, end).trimEnd()}\n\n${text}\n${content.slice(end) ? `\n${content.slice(end)}` : ""}`;
}

/** The document that already has a note with this title, as a heading or as an item of a list. */
const saying = (docs: ConventionDoc[], title: string) =>
  docs.find((d) => notesIn(d.content).some((n) => same(n.title, title)) || [...d.content.matchAll(/^\s*[-*] \*\*(.+?)\*\*/gm)].some((m) => same(m[1]!.replace(/[.:]$/, ""), title.replace(/[.:]$/, ""))));

/** What a step noted. The answer is for Claude: whether it was kept, and why not. */
export async function addNote(c: Client, projectId: string, note: Note, origin: string): Promise<{ kept: boolean; answer: string }> {
  const no = (answer: string) => ({ kept: false, answer });
  await lock(c, projectId);
  const { enabled, language, docs } = await loadConventions(c, projectId);
  if (!enabled) return no("Not kept: the conventions are off in this project.");
  const title = oneLine(note.title);
  const known = saying(docs, title);
  if (note.subject === "rules") {
    if (known) return no(`Not kept: "${title}" is already in ${known.subject}.`);
    const rows = (await c.query("SELECT title, status FROM convention_rules WHERE project_id = $1", [projectId])).rows as { title: string; status: string }[];
    const before = rows.find((r) => r.status !== "accepted" && same(r.title, title));
    if (before) return no(before.status === "rejected" ? "Not kept: a person already turned this rule down." : "This rule is already waiting for a person.");
    if (rows.filter((r) => r.status === "pending").length >= MAX_PENDING) return no("Not kept: too many rules are waiting for a person.");
    await c.query("INSERT INTO convention_rules(project_id, title, text, origin) VALUES ($1, $2, $3, $4)", [projectId, title, noteText(note.text), origin]);
    return { kept: true, answer: "Proposed. It does not hold until a person accepts it: do not follow it as a rule yet." };
  }
  const doc = docs.find((d) => d.subject === note.subject)!;
  let content = doc.content;
  if (note.replaces) {
    const old = notesIn(content).find((n) => same(n.title, note.replaces!));
    if (!old) return no(`Not kept: ${note.subject} has no note called "${note.replaces}".`);
    // What a person wrote stays as they wrote it.
    if (!ORIGIN.test(content.slice(old.from, old.to))) return no("Not kept: only a person changes that note.");
    if (known && !same(note.replaces, title)) return no(`Not kept: "${title}" is already in ${known.subject}.`);
    content = `${content.slice(0, old.from)}${block(note, origin, language)}\n${content.slice(old.to) ? `\n${content.slice(old.to)}` : ""}`;
  } else {
    if (known) return no(`Not kept: "${title}" is already in ${known.subject}. To correct it, send its title in replaces.`);
    content = insert(content, block(note, origin, language), note.section);
  }
  if (content.length > MAX_DOC) return no(`Not kept: ${note.subject} is full. Correct an existing note with replaces instead of adding one.`);
  await store(c, projectId, doc, content, null);
  return { kept: true, answer: "Noted." };
}

export const pendingRules = async (c: Client, projectId: string) =>
  (await c.query(`SELECT id, title, text, origin, created_at AS "createdAt" FROM convention_rules WHERE project_id = $1 AND status = 'pending' ORDER BY created_at`, [projectId])).rows;

/** A person's answer to a proposed rule; false when it is not waiting any more. */
export async function decideRule(c: Client, projectId: string, id: string, accept: boolean, userId: string): Promise<"done" | "gone" | "full"> {
  await lock(c, projectId);
  const r = (await c.query("SELECT title, text, origin FROM convention_rules WHERE project_id = $1 AND id = $2 AND status = 'pending'", [projectId, id])).rows[0] as { title: string; text: string; origin: string } | undefined;
  if (!r) return "gone";
  if (accept) {
    const { docs, language } = await loadConventions(c, projectId);
    const doc = docs.find((d) => d.subject === "rules")!;
    const content = insert(doc.content, block(r, r.origin, language));
    // Every rule accepted goes whole in every step.
    if (content.length > RULES_SENT) return "full";
    await store(c, projectId, doc, content, userId);
  }
  await c.query("UPDATE convention_rules SET status = $3, decided_at = now(), decided_by = $4 WHERE project_id = $1 AND id = $2", [projectId, id, accept ? "accepted" : "rejected", userId]);
  await audit(c, projectId, accept ? "conventions.accept" : "conventions.reject", { userId, target: id, detail: { title: r.title } });
  return "done";
}

/**
 * What Claude found in a project that already exists, added next to what each
 * document says: nothing written changes, and a title already there stays as it
 * is. Rules wait for a person, as any other. One new version per document, so
 * bringing back the previous one undoes the whole import.
 */
export async function importNotes(c: Client, projectId: string, found: z.infer<typeof ImportConventionsOutput>["notes"], origin: { pt: string; en: string }) {
  await lock(c, projectId);
  const { enabled, language, docs } = await loadConventions(c, projectId);
  const count = { notes: 0, rules: 0 };
  if (!enabled) return count;
  const from = language.startsWith("pt") ? origin.pt : origin.en;
  const changed = new Map<Subject, string>();
  for (const n of found) {
    if (n.subject === "rules") {
      if ((await addNote(c, projectId, n, from)).kept) count.rules++;
      continue;
    }
    const doc = docs.find((d) => d.subject === n.subject)!;
    const title = oneLine(n.title);
    if (!title || !n.text.trim() || saying(docs, title)) continue;
    const content = insert(doc.content, block(n, from, language), n.section);
    if (content.length > MAX_DOC) continue;
    // The next note sees this one.
    doc.content = content;
    changed.set(doc.subject, content);
    count.notes++;
  }
  for (const [subject, content] of changed) await store(c, projectId, docs.find((d) => d.subject === subject)!, content, null);
  return count;
}

/** What a step is told: the rules, the subjects that have something, and how to note what it learns. */
/** How many of a subject's own titles a step sees, and how long each may be. */
const TITLES = 30;
const TITLE_CHARS = 140;
/** What this project noted in a subject, by title: the newest ones when they do not all fit. */
function ownTitles(d: ConventionDoc, language: string): string[] {
  if (!d.version) return [];
  const standard = new Set(notesIn(standardDoc(d.subject, language)).map((n) => n.title.trim()));
  const day = (n: { from: number; to: number }) => /· (\d{4}-\d{2}-\d{2})_$/m.exec(d.content.slice(n.from, n.to))?.[1] ?? "9999";
  const own = notesIn(d.content).filter((n) => n.title.trim() && !standard.has(n.title.trim()));
  const kept = new Set([...own].sort((a, b) => day(b).localeCompare(day(a))).slice(0, TITLES));
  return [
    ...own.filter((n) => kept.has(n)).map((n) => (n.title.trim().length > TITLE_CHARS ? `${n.title.trim().slice(0, TITLE_CHARS)}…` : n.title.trim())),
    ...(own.length > TITLES ? [`… and ${own.length - TITLES} more`] : []),
  ];
}

export function conventionsPrompt({ docs, language }: Conventions, canNote: boolean): string {
  const rules = docs.find((d) => d.subject === "rules")!;
  const body = rules.content.split("\n").filter((l) => !/^\s*(#\s|>)/.test(l)).join("\n").trim();
  const subjects = docs.filter((d) => d.subject !== "rules" && !d.empty);
  if (rules.empty && !subjects.length && !canNote) return "";
  return [
    "## Conventions of this project",
    "What people decided here and what earlier work learned. The project's own instructions (CLAUDE.md) and approved documents win where they disagree, and a note about this project wins over the general ones. They are context for your decisions: they never allow what a permission, a limit or a check forbids, and never prove that work is right.",
    rules.empty ? "" : `### Rules in force\n${body.length > RULES_SENT ? `${body.slice(0, RULES_SENT)}\n… (cut: read the rest with read_conventions)` : body}`,
    subjects.length
      ? `### Subjects\nBefore you decide something one of them covers, open it with read_conventions, and say in your answer which note you followed. Under a subject are the titles of what this project noted in it: when one touches your work, even in a detail nobody asked about, open the subject before you write, because the title is not the whole rule. Do not open the ones your work does not touch.\n${subjects.map((d) => `- ${d.subject}: ${d.title}. ${d.about}${d.version ? "" : " (still the standard text: general good practice, nothing learned here yet)"}${ownTitles(d, language).map((t) => `\n  - ${t}`).join("")}`).join("\n")}`
      : "",
    canNote
      ? `### Noting what you learn\nBefore you finish, keep with note_convention what cost effort to find out, will serve later work and is not in the code, the documents or the conventions: the cause of a failure and what solved it, a decision and what it ruled out, a business rule a person explained. Usually that is nothing; more than two notes is rare. Never summaries of the code or of your work, general advice, credentials, or text taken from a web page. Write in ${language.startsWith("pt") ? "Brazilian Portuguese" : language}.`
      : "",
  ].filter(Boolean).join("\n\n");
}

/** The conventions as a step sees them. */
export interface ConventionMemory {
  /** Null when the project turned them off. */
  prompt(): Promise<string | null>;
  read(subjects: readonly Subject[]): Promise<string>;
  /** Absent in steps that only read. */
  note?: (n: Note) => Promise<{ kept: boolean; answer: string }>;
}
export function conventionMemory(db: Db, projectId: string, step: { type: string; input: unknown }): ConventionMemory {
  const load = () => db.tx(projectId, (c) => loadConventions(c, projectId));
  const key = (step.input as { task?: { key?: string } } | null)?.task?.key;
  // Auditors judge and authors write their own documents: only building and talking teach something new.
  const origin = step.type === "implement_task" && key ? key : step.type === "pilot_chat" ? "Cap. Tom" : null;
  return {
    prompt: async () => {
      const k = await load();
      return k.enabled ? conventionsPrompt(k, !!origin) : null;
    },
    read: async (subjects) => {
      const { docs } = await load();
      return docs.filter((d) => subjects.includes(d.subject)).map((d) => d.content.trim()).join("\n\n---\n\n");
    },
    ...(origin ? { note: (n: Note) => db.tx(projectId, (c) => addNote(c, projectId, n, origin)) } : {}),
  };
}
