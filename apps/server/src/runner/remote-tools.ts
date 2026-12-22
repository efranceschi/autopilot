/**
 * The tools Claude uses, as an in-process MCP server: each call becomes an
 * operation on the step's machine. Claude Code's own file and shell tools are
 * turned off, and their names are aliased to these, so nothing a run does
 * touches the server's disk.
 */
import { randomUUID } from "node:crypto";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { StepContext } from "./executor.js";
import { trustFolder } from "./git.js";
import { MachineError } from "./machine.js";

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
  BashOutput: "bash_output",
  KillShell: "kill_shell",
};
export const remoteName = (short: string) => PREFIX + short;
/** "mcp__maquina__read" → "read"; anything else → null. */
export const shortName = (toolName: string) => (toolName.startsWith(PREFIX) ? toolName.slice(PREFIX.length) : null);

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const READ_LINES = 2000;
const LINE_CHARS = 2000;
/** Content of one text read: about what the model takes in one tool answer (~25k tokens). */
const READ_BYTES = 96_000;
/** Images are shrunk on the machine to what the model uses (it resizes past ~1568 px anyway). */
const IMAGE_EDGE = 1568;
/** Base64 of at most 5 MB reaches the model. */
const IMAGE_BYTES = 3_750_000;

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (t: string) => ({ content: [{ type: "text" as const, text: t }], isError: true });

/** State one run keeps: hashes of what Claude read (to write only over what it saw), the shell's folder, approvals. */
export class RunState {
  readonly hashes = new Map<string, string>();
  /** Commands a person approved in this run (risky commands need it on the machine too). */
  readonly approved = new Set<string>();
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
export function remoteTools(ctx: StepContext, state: RunState, names: string[]) {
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
      "Runs a shell command on the machine, in the project. The folder carries over between calls; environment variables do not. Use run_in_background for servers and watchers. Always fill description: the person follows your work by it, not by the command.",
      {
        command: z.string(),
        timeout: z.number().int().min(1000).max(600_000).optional().describe("ms, default 120000"),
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
          const r = await m.call(
            "exec",
            {
              command: commandIntoWorktree(state, a.command),
              cwd: state.shellCwd,
              // git works in the project even when its folder belongs to another user.
              env: trustFolder(state.root),
              timeoutMs: a.timeout ?? 120_000,
              trackCwd: true,
              background: a.run_in_background ?? false,
              approved: state.approved.has(a.command),
              // Long output is cut in the answer, but stays whole on the machine to be read in parts.
              saveFullTo: ctx.path.join(state.root, ".autopilot", "saidas", `${randomUUID()}.log`),
            },
            {
              signal,
              // Shown live on the step's page while the command runs.
              onOutput: (stream, c) => ctx.emit(stream, c),
            },
          );
          if (r.jobId) return text(`Rodando em segundo plano: ${r.jobId}. Leia a saída com bash_output.`);
          // A `cd` into the checkout carries on in the worktree.
          if (r.cwd) state.shellCwd = intoWorktree(state, r.cwd, ctx.path.sep);
          const parts = [r.stdout, r.stderr ? `[stderr]\n${r.stderr}` : ""].filter(Boolean);
          const full = r.fullOutput ? `\n(saída longa cortada no meio; completa na máquina em ${r.fullOutput}: use grep, ou read com offset)` : "";
          const tail = full + (r.timedOut ? `\n(tempo esgotado após ${a.timeout ?? 120_000} ms)` : r.code !== 0 ? `\n(saída ${r.code ?? r.signal})` : "");
          return { content: [{ type: "text" as const, text: (parts.join("\n") || "(sem saída)") + tail }], isError: r.code !== 0 };
        }),
    ),
    bash_output: tool("bash_output", "Reads new output of a background command.", { job_id: z.string() }, async (a) =>
      guard(async () => {
        const r = await m.call("job_output", { jobId: a.job_id }, { signal });
        return text(`${r.running ? "rodando" : `terminou (saída ${r.code})`}\n${r.stdout}${r.stderr ? `\n[stderr]\n${r.stderr}` : ""}`);
      }),
    ),
    kill_shell: tool("kill_shell", "Stops a background command.", { job_id: z.string() }, async (a) =>
      guard(async () => text((await m.call("job_kill", { jobId: a.job_id }, { signal })).killed ? "Parado." : "Não estava rodando.")),
    ),
  };

  const wanted = new Set(names.map((n) => REMOTE_TOOL_NAMES[n]).filter(Boolean) as string[]);
  if (wanted.has("bash")) wanted.add("bash_output").add("kill_shell");
  if (ctx.codeSearch && wanted.has("read")) wanted.add("explore");
  const tools = Object.entries(all)
    .filter(([k]) => wanted.has(k))
    .map(([, t]) => t);
  return { server: createSdkMcpServer({ name: REMOTE_SERVER, version: "1.0.0", tools }), tools, all };
}
