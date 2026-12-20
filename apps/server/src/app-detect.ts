/**
 * Finds the command that starts the project's app for development (Detectar,
 * beside the command on the settings page). First from the project's files,
 * the way a person would guess (package.json scripts, Procfile, manage.py...);
 * when they say nothing, a small model reads the listing and the README.
 */
import type { Machine } from "./runner/machine.js";

export interface RunCandidate {
  command: string;
  /** files: read from the project's files; pilot: suggested by the model. */
  source: "files" | "pilot";
}

type Read = (name: string) => Promise<string | null>;

const has = (names: Set<string>, ...any: string[]) => any.some((n) => names.has(n));

function nodeManager(names: Set<string>) {
  if (has(names, "pnpm-lock.yaml")) return "pnpm";
  if (has(names, "yarn.lock")) return "yarn";
  if (has(names, "bun.lockb", "bun.lock")) return "bun";
  return "npm";
}

function scriptCommand(pm: string, script: string) {
  if (script === "start" && pm !== "bun") return `${pm} start`;
  return pm === "yarn" ? `yarn ${script}` : `${pm} run ${script}`;
}

function json(text: string | null): any {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The commands the files of the project's top folder suggest, most likely first. */
export async function runFromFiles(names: Set<string>, read: Read): Promise<string[]> {
  const out: string[] = [];
  const add = (c: string | null | undefined) => {
    const t = c?.trim();
    if (t && !t.includes("\n") && t.length <= 500 && !out.includes(t)) out.push(t);
  };

  if (names.has("package.json")) {
    const pkg = json(await read("package.json"));
    const scripts = pkg && typeof pkg.scripts === "object" && pkg.scripts ? (pkg.scripts as Record<string, unknown>) : {};
    const pm = nodeManager(names);
    for (const s of ["dev", "start", "serve", "develop"]) if (typeof scripts[s] === "string") add(scriptCommand(pm, s));
  }
  if (names.has("deno.json") || names.has("deno.jsonc")) {
    const deno = json(await read(names.has("deno.json") ? "deno.json" : "deno.jsonc"));
    for (const t of ["dev", "start"]) if (deno?.tasks?.[t]) add(`deno task ${t}`);
  }
  if (names.has("Procfile.dev") && names.has("bin")) add("bin/dev");
  if (names.has("Procfile")) {
    const web = (await read("Procfile"))?.split("\n").find((l) => /^web:\s*/.test(l));
    if (web) add(web.replace(/^web:\s*/, ""));
  }
  if (names.has("manage.py")) add("python manage.py runserver");
  if (names.has("Gemfile") && /\brails\b/.test((await read("Gemfile")) ?? "")) add("bin/rails server");
  if (names.has("mix.exs") && /:phoenix\b/.test((await read("mix.exs")) ?? "")) add("mix phx.server");

  // Python web apps without a manage.py: FastAPI and Flask, from the dependencies and the entry file.
  const pyDeps = [names.has("requirements.txt") ? await read("requirements.txt") : null, names.has("pyproject.toml") ? await read("pyproject.toml") : null].join("\n").toLowerCase();
  const pyEntry = ["main.py", "app.py"].find((f) => names.has(f));
  if (pyEntry && /\bfastapi\b/.test(pyDeps)) add(`uvicorn ${pyEntry.slice(0, -3)}:app --reload`);
  else if (pyEntry && /\bflask\b/.test(pyDeps)) add(`flask --app ${pyEntry.slice(0, -3)} run --debug`);

  if (names.has("go.mod") && names.has("main.go")) add("go run .");
  if (names.has("Cargo.toml")) add("cargo run");
  if ([...names].some((n) => n.endsWith(".csproj"))) add("dotnet run");

  if (names.has("Makefile")) {
    const make = (await read("Makefile")) ?? "";
    for (const t of ["dev", "run", "serve", "start"]) if (new RegExp(`^${t}\\s*:`, "m").test(make)) add(`make ${t}`);
  }
  if (has(names, "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml")) add("docker compose up");
  return out.slice(0, 6);
}

/** The project's top folder on its machine, read through the agent (its policy applies). */
export async function runFromMachine(machine: Machine, cwd: string, join: (...p: string[]) => string, signal: AbortSignal) {
  const list = await machine.call("list_dir", { path: cwd, limit: 500 }, { signal });
  const names = new Set(list.entries.filter((e) => !e.denied).map((e) => e.name));
  const read: Read = async (name) => {
    try {
      return (await machine.call("read_file", { path: join(cwd, name), maxBytes: 256 * 1024 }, { signal })).content;
    } catch {
      return null;
    }
  };
  return { names, read, commands: await runFromFiles(names, read) };
}

/** What the model is asked when the files say nothing clear. */
export function runPrompt(names: Set<string>, readme: string | null) {
  return [
    "Which single shell command starts this project's app for local development, run from the project's top folder?",
    "Answer with the command alone on one line, nothing else. If the project has no app to run (a library, a CLI tool, docs) or you cannot tell, answer NONE.",
    "",
    "Files and folders at the top of the project:",
    [...names].slice(0, 200).join("\n"),
    readme ? `\nREADME (start):\n${readme.slice(0, 6000)}` : "",
  ].join("\n");
}

/** The command in the model's answer, or null. */
export function runFromAnswer(text: string | null) {
  const line = (text ?? "").trim().replace(/^```\w*\s*|\s*```$/g, "").split("\n")[0]?.trim().replace(/^`|`$/g, "") ?? "";
  if (!line || /^none\.?$/i.test(line) || line.length > 300) return null;
  return line;
}
