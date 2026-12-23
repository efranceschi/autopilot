/**
 * Finds the command that starts the project's app for development (Detectar,
 * beside the command on the settings page). A small model reads the listing of
 * the project's top folder and its small files (README, manifests, task files):
 * no language or framework is known here.
 */
import type { Machine } from "./runner/machine.js";

export interface RunCandidate {
  command: string;
  source: "pilot";
}

const FILE_BYTES = 24_000;
const ALL_CHARS = 60_000;

/** The project's top folder on its machine, read through the agent (its policy applies). */
export async function readTop(machine: Machine, cwd: string, join: (...p: string[]) => string, signal: AbortSignal) {
  const list = (await machine.call("list_dir", { path: cwd, limit: 500 }, { signal })).entries.filter((e) => !e.denied);
  const names = list.map((e) => (e.type === "dir" ? `${e.name}/` : e.name));
  // Hidden files may carry secrets; big ones (lock files, data) say nothing about how to start.
  const small = list.filter((e) => e.type === "file" && !e.name.startsWith(".") && (e.size ?? 0) > 0 && (e.size ?? 0) <= FILE_BYTES).slice(0, 25);
  const files: { name: string; content: string }[] = [];
  let left = ALL_CHARS;
  for (const f of small) {
    const content = await machine.call("read_file", { path: join(cwd, f.name), maxBytes: FILE_BYTES }, { signal }).then((r) => r.content, () => "");
    if (!content || content.includes("\0") || content.length > left) continue;
    left -= content.length;
    files.push({ name: f.name, content });
  }
  return { names, files };
}

export function runPrompt(names: readonly string[], files: readonly { name: string; content: string }[]) {
  return [
    "Which single shell command starts this project's app for local development, run from the project's top folder?",
    "Take it from what the project's files say. Answer with the command alone on one line, nothing else. If the project has no app to run (a library, a CLI tool, docs) or you cannot tell, answer NONE.",
    "",
    "Files and folders at the top of the project:",
    names.slice(0, 200).join("\n"),
    ...files.map((f) => `\n<file name=${JSON.stringify(f.name)}>\n${f.content}\n</file>`),
  ].join("\n");
}

/** The command in the model's answer, or null. */
export function runFromAnswer(text: string | null) {
  const line = (text ?? "").trim().replace(/^```\w*\s*|\s*```$/g, "").split("\n")[0]?.trim().replace(/^`|`$/g, "") ?? "";
  if (!line || /^none\.?$/i.test(line) || line.length > 300) return null;
  return line;
}
