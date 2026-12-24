/**
 * The tools Claude uses, as an in-process MCP server: each call becomes an
 * operation on the step's machine. Claude Code's own file and shell tools are
 * turned off, and their names are aliased to these, so nothing a run does
 * touches the server's disk.
 */
import { lookedInVain } from "../step-timing.js";
import { NO_SLEEP, waitsBySleeping } from "./waits.js";
import { shellQuote } from "./project-commands.js";
import { randomUUID } from "node:crypto";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { programs, type OpResult } from "@auto-pilot/protocol";
import type { StepContext } from "./executor.js";
import { trustFolder } from "./git.js";
import { MachineError } from "./machine.js";
import { SUBJECTS } from "../conventions.js";
import { ownToolNames, ownTools, type BasicTools, type OwnToolOptions } from "./own-tools.js";

export const REMOTE_SERVER = "maquina";
const PREFIX = `mcp__${REMOTE_SERVER}__`;

/** Claude Code's names → ours. Used to pick tools and as toolAliases. */
export const REMOTE_TOOL_NAMES: Record<string, string> = {
  Read: "read",
  Write: "write",
  Edit: "edit",
  Glob: "glob",
  Grep: "grep",
  Bash: "bash",
  BashOutput: "process",
  KillShell: "process",
};
export const remoteName = (short: string) => PREFIX + short;
/** "mcp__maquina__read" → "read"; anything else → null. */
export const shortName = (toolName: string) => (toolName.startsWith(PREFIX) ? toolName.slice(PREFIX.length) : null);

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const READ_LINES = 2000;
const LINE_CHARS = 2000;
/** The most of a command's output the AI is sent; the whole of it stays on the machine. */
export const BASH_OUTPUT = 12_000;
/** Content of one text read: about what the model takes in one tool answer (~25k tokens). */
const READ_BYTES = 96_000;
/** Images are shrunk on the machine to what the model uses (it resizes past ~1568 px anyway). */
const IMAGE_EDGE = 1568;
/** Base64 of at most 5 MB reaches the model. */
const IMAGE_BYTES = 3_750_000;

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
export const fail = (t: string) => ({ content: [{ type: "text" as const, text: t }], isError: true });

/** A command that did nothing for this long is shown to Claude as idle (it is not stopped). */
export const IDLE_MS = 60_000;
/** A command still working after this long comes back to Claude, to decide with what it printed so far. */
export const REMIND_MS = 10 * 60_000;
/** Agents that do not follow commands need a limit: the longest they take. */
const LONGEST_MS = 2 * 3600_000;

/** `pkill -f x` also matches the shell that runs it ("bash -c '… x …'"), and dies with exit 143. */
export const killsItself = (cmd: string) => /\bpkill\b/.test(cmd) && /\bpkill\s+(-\S+\s+)*-\w*f/.test(cmd) && programs(cmd)?.includes("pkill") !== false;

/** grep and rg answer 1 when nothing matched: an answer, not a failure. */
const foundNothing = (cmd: string, code: number | null, stderr: string) => code === 1 && !stderr.trim() && /^([ef]?grep|rg)$/.test(programs(cmd)?.at(-1) ?? "");

export const howLong = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

/** What Claude is told about a command that goes on, with what to do next. */
export function goesOn(jobId: string, state: "idle" | "working" | "done" | undefined) {
  return state === "idle"
    ? `(o comando continua como ${jobId}, sem fazer nada há ${howLong(IDLE_MS)}: se ele espera algo que ainda vem, use process com action wait; se travou ou pede uma resposta, use action stop e rode de outro jeito)`
    : `(o comando continua como ${jobId} e está trabalhando: use process com action wait para esperar o fim, ou siga com outra coisa e volte depois; não rode de novo)`;
}

export const PROCESS_SHAPE = {
  action: z.enum(["list", "wait", "output", "stop"]),
  job_id: z.string().optional().describe("Needed for wait, output and stop"),
  file: z.string().optional().describe("wait without job_id: returns as soon as this file exists, with what it holds. For what runs on its own, outside your jobs"),
  log: z.string().optional().describe("With file: also returns the end of this log"),
};

/** State one run keeps: hashes of what Claude read (to write only over what it saw), the shell's folder, approvals. */
export class RunState {
  readonly hashes = new Map<string, string>();
  /** Commands a person approved in this run (risky commands need it on the machine too). */
  readonly approved = new Set<string>();
  /** Test files whose last run in this step failed; own: the project's own command is known to run them. */
  /** Tests the project map's command did not run. */
  readonly wrongMap = new Set<string>();
  readonly failing = new Map<string, { own: boolean }>();
  /**
   * The person's checkout, when the run works in one of Auto Pilot's worktrees
   * inside it. Claude often learns the checkout's paths (from the project's
   * documents, CLAUDE.md or a search) and writes there: the files then change
   * outside any commit and the release cannot be published. Such paths are
   * taken to the same file in the worktree.
   */
  checkout?: string;
  constructor(
    readonly root: string,
    public shellCwd: string = root,
  ) {}
}

/** A path inside the person's checkout (outside .autopilot/) → the same path in the run's worktree; others unchanged. */
export function intoWorktree(state: RunState, p: string, sep = "/") {
  const co = state.checkout;
  if (!co || state.root === co) return p;
  if (p !== co && !p.startsWith(co + sep)) return p;
  const own = co + sep + ".autopilot";
  if (p === own || p.startsWith(own + sep)) return p;
  return state.root + p.slice(co.length);
}

/** The same for every mention of the checkout's folder in a shell command. */
export function commandIntoWorktree(state: RunState, command: string) {
  const co = state.checkout;
  if (!co || state.root === co || !command.includes(co)) return command;
  const esc = co.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // The folder itself, or a path under it other than .autopilot/, ending where a path ends.
  return command.replace(new RegExp(`${esc}(?![\\w.-])(?!/\\.autopilot(?:[/\\s'"\`;|&)]|$))`, "g"), state.root);
}

function numbered(content: string, firstLine: number) {
  return content
    .split("\n")
    .map((l, i) => `${String(firstLine + i).padStart(6)}\t${l.length > LINE_CHARS ? `${l.slice(0, LINE_CHARS)}…` : l}`)
    .join("\n");
}

/** Builds the tools for one run. `names` are Claude Code names (Read, Bash...). */
export function remoteTools(ctx: StepContext, state: RunState, names: string[], opts: OwnToolOptions = {}) {
  const abs = (p: string | undefined) =>
    p ? intoWorktree(state, ctx.path.isAbsolute(p) ? ctx.path.normalize(p) : ctx.path.join(state.root, p), ctx.path.sep) : state.root;
  const guard = async <T>(fn: () => Promise<T>) => {
    try {
      return await fn();
    } catch (e) {
      const denied = e instanceof MachineError && e.denied;
      return fail(`${denied ? "Recusado pela política da máquina: " : ""}${(e as Error).message}`);
    }
  };
  const m = ctx.machine;
  const signal = ctx.signal;

  /** Runs a command on the machine and follows it; with cwd, the shell's own folder stays as it is. */
  const shell = async (command: string, x: { background?: boolean; cwd?: string; env?: Record<string, string>; idleMs?: number; max?: number } = {}) => {
    const background = x.background ?? false;
    const r = await m.call(
      "exec",
      {
        command: commandIntoWorktree(state, command),
        cwd: x.cwd ?? state.shellCwd,
        // git works in the project even when its folder belongs to another user.
        env: { ...trustFolder(state.root), ...x.env },
        trackCwd: !x.cwd,
        background,
        ...(x.max ? { maxOutput: x.max } : {}),
        approved: state.approved.has(command),
        // Long output is cut in the answer, but stays whole on the machine to be read in parts.
        saveFullTo: ctx.path.join(state.root, ".autopilot", "saidas", `${randomUUID()}.log`),
        ...(ctx.follow && !background
          ? // What the person asked Capt. Tom to start stays after his answer.
            { follow: true, idleMs: x.idleMs ?? IDLE_MS, remindMs: REMIND_MS, trackLeft: ctx.step.type !== "pilot_chat" }
          : { timeoutMs: LONGEST_MS }),
      },
      {
        signal,
        // Shown live on the step's page while the command runs.
        onOutput: (stream, c) => ctx.emit(stream, c),
      },
    );
    // A `cd` into the checkout carries on in the worktree.
    if (!x.cwd && !background && r.cwd) state.shellCwd = intoWorktree(state, r.cwd, ctx.path.sep);
    return r;
  };
  /** What Claude is told of a command: what it printed and how it ended, or that it goes on. */
  const answer = (command: string, r: OpResult<"exec">, background = false) => {
    if (background && r.jobId) return text(`Rodando em segundo plano: ${r.jobId}. Acompanhe com process.`);
    const parts = [r.stdout, r.stderr ? `[stderr]\n${r.stderr}` : ""].filter(Boolean);
    const full = r.fullOutput ? `\n(saída longa cortada no meio; completa na máquina em ${r.fullOutput}: ${ctx.ownTools ? "leia ou busque nela com inspect" : "use grep, ou read com offset"})` : "";
    if (r.jobId && !r.left) return text(`${parts.join("\n") || "(sem saída até agora)"}${full}\n${goesOn(r.jobId, r.state)}`);
    const left = r.left ? `\n(o comando terminou e deixou algo rodando: ${r.jobId}, que para no fim deste passo ou com process stop)` : "";
    if (foundNothing(command, r.code, r.stderr)) return text((parts.join("\n") || "Nada encontrado.") + full + left);
    if (lookedInVain(command, r.code)) return text(`${parts.join("\n") || "(sem saída)"}${full}${left}\n(saída ${r.code})`);
    const tail = full + left + (r.timedOut ? `\n(interrompido após ${howLong(LONGEST_MS)})` : r.code !== 0 ? `\n(saída ${r.code ?? r.signal})` : "");
    return { content: [{ type: "text" as const, text: (parts.join("\n") || "(sem saída)") + tail }], isError: r.code !== 0 };
  };

  const all = {
    explore: tool(
      "explore",
      "Looks up the project's code in one call, from an index kept up to date on the machine. Give names (function, class, method as Class.method, variable, attribute), file paths or folders. A name returns its whole definition with line numbers, where it is used (with the enclosing function) and the tests that use it; a file returns its outline; a folder returns what each file defines. Full analysis for Python; other files get an approximate text search.",
      { queries: z.array(z.string()).min(1).max(10).describe("Names, files or folders; ask for several at once") },
      async (a) =>
        guard(async () => {
          const queries = a.queries.map((q) => q.trim()).filter(Boolean).map((q) => (ctx.path.isAbsolute(q) ? abs(q) : q));
          const r = await m.call("explore", { path: state.root, queries }, { signal });
          return text(r.output || "Nada encontrado.");
        }),
    ),
    read: tool(
      "read",
      "Reads a file of the project on the machine. Returns lines numbered from 1 (cat -n). Use offset and limit for long files. Images come back as images.",
      { file_path: z.string().describe("Absolute path, or relative to the workspace"), offset: z.number().int().min(1).optional(), limit: z.number().int().min(1).optional() },
      async (a) =>
        guard(async () => {
          const path = abs(a.file_path);
          if (IMAGE.test(path)) {
            const r = await m.call("read_file", { path, encoding: "base64", maxBytes: 50 * 1024 * 1024, maxImageEdge: IMAGE_EDGE }, { signal });
            state.hashes.set(path, r.sha256);
            // An agent from before maxImageEdge sends the file as it is.
            if (!r.mimeType && r.size > IMAGE_BYTES) return fail(`Imagem grande demais (${(r.size / 1024 / 1024).toFixed(1)} MB). Atualize o agente da máquina para que ele a reduza.`);
            const ext = path.split(".").pop()!.toLowerCase();
            const size = r.width ? ` (reduzida na máquina para ${r.width}×${r.height})` : "";
            return { content: [{ type: "image", data: r.content, mimeType: r.mimeType ?? MIME[ext] ?? "image/png" }, ...(size ? [{ type: "text" as const, text: `${path}${size}` }] : [])] as Content[] };
          }
          const r = await m.call("read_file", { path, offset: a.offset, limit: a.limit ?? READ_LINES, maxLineChars: LINE_CHARS, maxContentBytes: READ_BYTES }, { signal });
          state.hashes.set(path, r.sha256);
          if (!r.content && (r.totalLines ?? 0) <= 1) return text("(arquivo vazio)");
          const from = a.offset ?? 1;
          const shown = r.content.split("\n").length;
          const next = from + shown;
          const more = r.totalLines && next - 1 < r.totalLines ? `\n\n(${r.totalLines} linhas no total; continue com offset ${next})` : "";
          return text(numbered(r.content, from) + more);
        }),
    ),
    write: tool(
      "write",
      "Writes a whole file on the machine. An existing file must have been read first in this run.",
      { file_path: z.string(), content: z.string() },
      async (a) =>
        guard(async () => {
          const path = abs(a.file_path);
          const before = state.hashes.get(path) ?? null;
          const r = await m.call("write_file", { path, content: a.content, expectedSha256: before }, { signal });
          state.hashes.set(path, r.sha256);
          // "Criado": a new file (an existing one must be read first); the run's story shows it as all new lines.
          return text(`${before ? "Gravado" : "Criado"} ${path} (${r.size} bytes).`);
        }),
    ),
    edit: tool(
      "edit",
      "Replaces exact text in a file on the machine. old_string must be unique unless replace_all.",
      { file_path: z.string(), old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() },
      async (a) =>
        guard(async () => {
          const path = abs(a.file_path);
          const seen = state.hashes.get(path);
          const r = await m.call(
            "edit_file",
            // No read is asked for first: old_string must match exactly (and only once), whatever it was read with.
            { path, oldString: a.old_string, newString: a.new_string, replaceAll: a.replace_all ?? false, expectedSha256: seen },
            { signal },
          );
          // Only a file seen whole may be overwritten by write later.
          if (seen) state.hashes.set(path, r.sha256);
          return text(`Editado ${path} (${r.replacements} substituição(ões)).`);
        }),
    ),
    glob: tool(
      "glob",
      "Finds files by glob pattern (e.g. src/**/*.ts) under a folder of the project, newest first.",
      { pattern: z.string(), path: z.string().optional() },
      async (a) =>
        guard(async () => {
          const r = await m.call("glob", { pattern: a.pattern, path: abs(a.path) }, { signal });
          if (!r.files.length) return text("Nenhum arquivo encontrado.");
          return text(r.files.join("\n") + (r.truncated ? "\n(lista cortada)" : ""));
        }),
    ),
    grep: tool(
      "grep",
      "Searches file contents with a regular expression (ripgrep syntax). output_mode: files_with_matches (default), content (with line numbers) or count.",
      {
        pattern: z.string(),
        path: z.string().optional(),
        glob: z.string().optional(),
        output_mode: z.enum(["files_with_matches", "content", "count"]).optional(),
        case_insensitive: z.boolean().optional(),
        context: z.number().int().min(0).max(20).optional(),
        head_limit: z.number().int().min(1).max(10_000).optional(),
      },
      async (a) =>
        guard(async () => {
          const mode = a.output_mode === "content" ? "content" : a.output_mode === "count" ? "count" : "files";
          const r = await m.call(
            "grep",
            { pattern: a.pattern, path: abs(a.path), glob: a.glob, mode, ignoreCase: a.case_insensitive ?? false, context: a.context ?? 0, limit: a.head_limit ?? 500 },
            { signal },
          );
          return text((r.output || "Nada encontrado.") + (r.truncated ? "\n(resultado cortado)" : ""));
        }),
    ),
    bash: tool(
      "bash",
      "Runs a shell command on the machine, in the project. There is no time limit: the answer comes when the command ends. Never wait with sleep, nor detach a command with nohup or & to look at its log later. One that stops doing anything, or works for very long, goes on by itself and you get its job id to use with process. The folder carries over between calls; environment variables do not. Use run_in_background for servers and watchers. Always fill description: the person follows your work by it, not by the command.",
      {
        command: z.string(),
        run_in_background: z.boolean().optional(),
        description: z
          .string()
          .optional()
          .describe(
            "What the command does, for a person who does not read shell: 2 to 5 words in the language of the task, verb first, no path or flag (e.g. 'Confere o status do git', 'Roda os testes da API').",
          ),
      },
      async (a) =>
        guard(async () => {
          if (killsItself(a.command)) {
            return fail("Não executado: pkill -f também encerra o próprio comando que o chama. Para parar o que você iniciou, use process com action list e depois stop.");
          }
          if (ctx.follow && waitsBySleeping(a.command)) return fail(NO_SLEEP);
          const r = await shell(a.command, { background: a.run_in_background, max: BASH_OUTPUT });
          return answer(a.command, r, a.run_in_background);
        }),
    ),
    process: tool(
      "process",
      "The commands of this step that run in the background. list: which ones, and whether each is working, idle or done. wait: returns when it ends (or stops doing anything), with its new output; prefer it over sleep and over asking for output again and again. output: what it printed since the last time, without waiting. stop: ends it and everything it started.",
      PROCESS_SHAPE,
      async (a) =>
        guard(async () => {
          if (a.action === "list") {
            if (!ctx.follow) return fail("O agente desta máquina ainda não lista os comandos: use o id que o bash informou, com action output.");
            const { jobs } = await m.call("job_list", {}, { signal });
            if (!jobs.length) return text("Nada roda em segundo plano neste passo.");
            const say = { done: "terminou", idle: "parado", working: "trabalhando" };
            return text(jobs.map((j) => `${j.jobId}  ${say[j.state]}${j.code !== null ? ` (saída ${j.code})` : ""}  há ${howLong(j.ageMs)}  ${j.command.split("\n")[0]!.slice(0, 200)}`).join("\n"));
          }
          if (a.action === "wait" && !a.job_id && a.file) {
            if (!ctx.follow || ctx.path.sep === "\\") return fail("Esta máquina não espera por um arquivo: rode o comando direto e use o id dele.");
            const [file, log] = [a.file, a.log].map((f) => f && shellQuote(ctx.path.isAbsolute(f) ? f : ctx.path.join(state.root, f)));
            const command = `until [ -e ${file} ]; do sleep 1; done; head -c 2000 ${file}${log ? `; echo; echo "--- end of the log"; tail -n 80 ${log}` : ""}`;
            // It only looks: having nothing to do meanwhile does not mean it is stuck.
            return answer(command, await shell(command, { cwd: state.root, idleMs: 2 * REMIND_MS }));
          }
          if (!a.job_id) return fail(`Informe job_id para ${a.action}. Use action list para ver os comandos deste passo.`);
          const jobId = a.job_id;
          if (a.action === "stop") return text((await m.call("job_kill", { jobId }, { signal })).killed ? "Parado." : "Não estava rodando.");
          const r: OpResult<"job_output"> =
            a.action === "wait" && ctx.follow ? await m.call("job_wait", { jobId, idleMs: IDLE_MS, remindMs: REMIND_MS }, { signal }) : await m.call("job_output", { jobId }, { signal });
          const out = [r.stdout, r.stderr ? `[stderr]\n${r.stderr}` : ""].filter(Boolean).join("\n") || "(sem saída nova)";
          const full = r.fullOutput ? `\n(saída longa cortada no meio; completa na máquina em ${r.fullOutput}: use grep, ou read com offset)` : "";
          if (r.running) return text(`rodando ${goesOn(jobId, r.state)}\n${out}${full}`);
          return { content: [{ type: "text" as const, text: `terminou (saída ${r.code})\n${out}${full}` }], isError: false };
        }),
    ),
  };

  const memory = ctx.conventions;
  const conventions = memory
    ? [
        tool("read_conventions", "Reads subjects of the project's conventions: what people decided and earlier work learned. Ask for all the ones you need in one call.", { subjects: z.array(z.enum(SUBJECTS)).min(1).max(SUBJECTS.length) }, (a) =>
          guard(async () => text(await memory.read(a.subjects)))),
        ...(memory.note
          ? [
              tool(
                "note_convention",
                "Keeps something this work taught, for the next ones. Subject rules is for how work must be done from now on: it only holds after a person accepts it. The other subjects take facts you checked.",
                {
                  subject: z.enum(SUBJECTS),
                  title: z.string().min(3).max(120).describe("What it says, in one line"),
                  text: z.string().min(3).max(800).describe("The fact or rule, why it is so, and what it applies to. Short."),
                  section: z.string().max(80).optional().describe("The ## heading of the subject it belongs under"),
                  replaces: z.string().max(120).optional().describe("The title of the note this one corrects"),
                },
                (a) => guard(async () => {
                  const r = await memory.note!(a);
                  return r.kept ? text(r.answer) : fail(r.answer);
                }),
              ),
            ]
          : []),
      ]
    : [];

  if (ctx.ownTools) {
    const own = ownTools({ ctx, state, basic: all as unknown as BasicTools, shell, answer, abs, guard }, ownToolNames(names), opts);
    const tools = [...Object.values(own), ...conventions];
    return { server: createSdkMcpServer({ name: REMOTE_SERVER, version: "1.0.0", tools }), tools, all, own };
  }
  const wanted = new Set(names.map((n) => REMOTE_TOOL_NAMES[n]).filter(Boolean) as string[]);
  if (wanted.has("bash")) wanted.add("process");
  if (ctx.codeSearch && wanted.has("read")) wanted.add("explore");
  const tools = Object.entries(all)
    .filter(([k]) => wanted.has(k))
    .map(([, t]) => t);
  tools.push(...(conventions as unknown as typeof tools));
  return { server: createSdkMcpServer({ name: REMOTE_SERVER, version: "1.0.0", tools }), tools, all, own: undefined };
}
