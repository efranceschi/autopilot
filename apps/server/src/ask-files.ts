/**
 * What a person sends with an answer besides words: pictures, and files whose text the AI can read (text and PDF).
 * Kept in the database while they write; when the answer goes, each one is put in the project's folder
 * (.autopilot/anexos, which never reaches git), where this step and the next ones open it.
 */
import { randomUUID } from "node:crypto";
import type { posix } from "node:path";
import type { Client } from "./db/db.js";
import type { Machine } from "./runner/machine.js";
import { PICTURE_EXT, pictureType, type Picture } from "./pictures.js";

export const ASK_FILES_MAX = 6;
export const ASK_FILE_BYTES = 5_000_000;
/** Uploads of one question, sent or not. */
const PER_ASK = 40;
/** How long putting a file in the project's folder may take before the person is told it failed. */
const FILE_WAIT_MS = 60_000;

export class AskFileError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** A name that is only a name: no folders, no odd characters, not hidden. */
export function safeName(name: string) {
  const base = name.split(/[\\/]/).pop()!.normalize("NFC").replace(/[^\p{L}\p{N}._ -]+/gu, "_").replace(/\s+/g, "-").replace(/^[.-]+/, "");
  return base.slice(-80) || "arquivo";
}

/** The file as the AI can open it: a picture as it is, text as it is, a PDF as its text. */
export async function readable(name: string, data: Buffer): Promise<{ name: string; mime: string; data: Buffer }> {
  if (data.length > ASK_FILE_BYTES) throw new AskFileError("O arquivo é grande demais.", 413);
  const clean = safeName(name);
  const picture = pictureType(data);
  if (picture) return { name: `${clean.replace(/\.[^.]*$/, "")}.${PICTURE_EXT[picture]}`, mime: picture, data };
  if (data.subarray(0, 5).toString("latin1") === "%PDF-") {
    const text = await pdfText(data);
    if (!text) throw new AskFileError("Este PDF não tem texto. Mande uma imagem da página.");
    return { name: `${clean}.txt`, mime: "text/plain", data: Buffer.from(text) };
  }
  // A program of another kind (Word, a spreadsheet, a zip) is not text: the AI would open noise.
  if (!data.length || data.includes(0)) throw new AskFileError("Use uma imagem, um PDF ou um arquivo de texto.");
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new AskFileError("Use uma imagem, um PDF ou um arquivo de texto.");
  }
  return { name: /\.[^.]+$/.test(clean) && !/\.(png|jpe?g|gif|webp)$/i.test(clean) ? clean : `${clean}.txt`, mime: "text/plain", data };
}

async function pdfText(data: Buffer) {
  const { extractText, getDocumentProxy } = await import("unpdf");
  try {
    const { text } = await extractText(await getDocumentProxy(new Uint8Array(data)), { mergePages: false });
    const pages = text.map((t) => t.trim());
    return pages.some(Boolean) ? pages.map((t, i) => `--- ${i + 1} ---\n${t}`).join("\n\n") : null;
  } catch {
    throw new AskFileError("Não foi possível abrir este PDF.");
  }
}

/** Puts a file in the project's folder on its machine, out of git's sight; returns where. */
export async function putInFolder(machine: Machine, path: typeof posix, ws: string, f: { name: string; data: Buffer }) {
  const to = path.join(ws, ".autopilot", "anexos", `${randomUUID().slice(0, 8)}-${f.name}`);
  await machine.call("mkdir", { path: path.dirname(to) }, { signal: AbortSignal.timeout(FILE_WAIT_MS) });
  await machine.call("write_file", { path: to, content: f.data.toString("base64"), encoding: "base64" }, { signal: AbortSignal.timeout(FILE_WAIT_MS) });
  return to;
}

export async function keepAskFile(c: Client, of: { projectId: string; stepId: string; askId: string; userId: string }, f: { name: string; mime: string; data: Buffer }) {
  const n = (await c.query("SELECT count(*)::int AS n FROM ask_files WHERE step_id = $1 AND ask_id = $2", [of.stepId, of.askId])).rows[0].n as number;
  if (n >= PER_ASK) throw new AskFileError("Muitos arquivos nesta pergunta.", 429);
  return (
    await c.query("INSERT INTO ask_files(project_id, step_id, ask_id, name, mime, data, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, name", [
      of.projectId, of.stepId, of.askId, f.name, f.mime, f.data, of.userId,
    ])
  ).rows[0] as { id: string; name: string };
}

export interface AskFile extends Picture {
  id: string;
  name: string;
}

/** The files named, all of this question's, in that order; null when one of them is not. */
export async function askFiles(c: Client, stepId: string, askId: string, ids: string[]): Promise<AskFile[] | null> {
  if (!ids.length) return [];
  const rows = (await c.query("SELECT id, name, mime, data FROM ask_files WHERE step_id = $1 AND ask_id = $2 AND id = ANY($3::uuid[]) ORDER BY array_position($3::uuid[], id)", [stepId, askId, ids])).rows as AskFile[];
  return rows.length === new Set(ids).size ? rows : null;
}
