/**
 * Operations the server asks a machine to run. The agent is a plain executor:
 * it knows nothing about the lifecycle, only these operations, each checked
 * against the policy set on the machine (allowed folders, unreadable files,
 * risky commands) before it runs.
 *
 * Every call travels as a JSON string signed with the server's Ed25519 key,
 * which the agent pinned at pairing, so a relay or a TLS-inspecting proxy in
 * the path cannot inject a command.
 */
import { z } from "zod";

const Path = z.string().min(1).max(4096);
const MAX_TIMEOUT_MS = 2 * 3600 * 1000;

const FollowMs = z.number().int().min(100).max(24 * 3600 * 1000).optional();
/** Where a command is: ended, alive without doing anything, or working. */
export const JobState = z.enum(["done", "idle", "working"]);
export type JobState = z.infer<typeof JobState>;

export const ExecArgs = z
  .object({
    /** A shell command line (run with bash, or sh when bash is missing). */
    command: z.string().min(1).max(100_000).optional(),
    /** A program and its arguments, run without a shell. */
    argv: z.array(z.string().max(100_000)).min(1).max(1000).optional(),
    cwd: Path,
    timeoutMs: z.number().int().min(100).max(MAX_TIMEOUT_MS).default(120_000),
    env: z.record(z.string(), z.string()).default({}),
    stdin: z.string().max(10_000_000).optional(),
    /** Reports the shell's folder at the end (shell commands only), so the next command can start there. */
    trackCwd: z.boolean().default(false),
    /** Keeps running after the call returns; read it with job_output. */
    background: z.boolean().default(false),
    /** A person approved this command in Auto Pilot (needed for risky commands). */
    approved: z.boolean().default(false),
    /** Characters kept of each stream (head and tail). */
    maxOutput: z.number().int().min(1000).max(10_000_000).default(30_000),
    /** Bytes of output sent live while it runs (both streams); past it only the result carries head and tail. Agents before it: unlimited. */
    maxStream: z.number().int().min(0).max(100_000_000).optional(),
    /**
     * The caller rebuilds stdout and stderr from the live output: when all of it
     * arrived, the result leaves them out and says `streamed`. Older agents ignore it.
     */
    omitStreamed: z.boolean().optional(),
    /** When the result has to cut the output, the whole of it stays in this file on the machine (up to 50 MB). */
    saveFullTo: z.string().max(4096).optional(),
    /**
     * No time limit: the call lasts as long as the command (agents whose hello
     * says `follow`). When the command does nothing for idleMs, or still works
     * after remindMs, the call returns and the command goes on in the background.
     */
    follow: z.boolean().optional(),
    idleMs: FollowMs,
    remindMs: FollowMs,
    /** What the command leaves running when it ends is followed too, and stopped with the step. */
    trackLeft: z.boolean().optional(),
  })
  .refine((a) => Boolean(a.command) !== Boolean(a.argv), "give either command or argv");
export const ExecResult = z.object({
  code: z.number().int().nullable(),
  signal: z.string().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean(),
  durationMs: z.number(),
  timedOut: z.boolean(),
  /** The shell's folder after the command (trackCwd). */
  cwd: z.string().optional(),
  /** Set for background commands. */
  jobId: z.string().optional(),
  /** stdout and stderr were sent live in full and are left out here (omitStreamed). */
  streamed: z.boolean().optional(),
  /** The file on the machine with the whole output, when the result cut it (saveFullTo). */
  fullOutput: z.string().optional(),
  /** Set when a followed command goes on in the background (jobId). */
  state: JobState.optional(),
  /** The command ended and left something running, followed as jobId. */
  left: z.boolean().optional(),
});

export const JobOutputArgs = z.object({ jobId: z.string().min(1).max(128) });
export const JobOutputResult = z.object({
  running: z.boolean(),
  code: z.number().int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  /** Agents before `follow` leave it out. */
  state: JobState.optional(),
  fullOutput: z.string().optional(),
});
/** Waits for a background command to end or go idle, or for remindMs. */
export const JobWaitArgs = z.object({ jobId: z.string().min(1).max(128), idleMs: FollowMs, remindMs: FollowMs });
export const JobListResult = z.object({
  jobs: z.array(z.object({ jobId: z.string(), command: z.string(), state: JobState, code: z.number().int().nullable(), ageMs: z.number(), idleMs: z.number() })),
});
export const JobKillArgs = z.object({ jobId: z.string().min(1).max(128) });

export const ReadFileArgs = z.object({
  path: Path,
  /** First line, from 1 (text only). */
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(100_000).optional(),
  encoding: z.enum(["utf8", "base64"]).default("utf8"),
  maxBytes: z.number().int().min(1).max(50 * 1024 * 1024).default(10 * 1024 * 1024),
  /** The hash of the content the caller already holds: if the file still has it, only `unchanged` comes back. */
  ifSha256: z.string().max(128).optional(),
  /** Lines longer than this are cut on the machine (minified files). */
  maxLineChars: z.number().int().min(0).max(10_000_000).optional(),
  /** Text: bytes of content at most (whole lines); the rest is read with offset. */
  maxContentBytes: z.number().int().min(0).max(50 * 1024 * 1024).optional(),
  /** base64: images larger than this on a side are shrunk on the machine (PNG, JPEG, GIF). */
  maxImageEdge: z.number().int().min(0).max(100_000).optional(),
});
export const ReadFileResult = z.object({
  content: z.string(),
  sha256: z.string(),
  size: z.number(),
  totalLines: z.number().optional(),
  /** The file still has the hash given in ifSha256: content is empty. */
  unchanged: z.boolean().optional(),
  /** Set when the machine shrank an image (maxImageEdge): its type and size now. */
  mimeType: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
});

export const WriteFileArgs = z.object({
  path: Path,
  content: z.string().max(50 * 1024 * 1024),
  encoding: z.enum(["utf8", "base64"]).default("utf8"),
  /**
   * Hash the file must have now. null: the file must not exist. Absent: no check
   * (used by the server's own exports, never by Claude's writes).
   */
  expectedSha256: z.string().nullable().optional(),
});
export const WriteFileResult = z.object({ sha256: z.string(), size: z.number() });

export const EditFileArgs = z.object({
  path: Path,
  oldString: z.string().min(1),
  newString: z.string(),
  replaceAll: z.boolean().default(false),
  expectedSha256: z.string().optional(),
});
export const EditFileResult = z.object({ sha256: z.string(), replacements: z.number().int() });

/** Changes to files, applied all or none (agents whose hello says `tools`). */
export const EditChange = z.object({
  kind: z.enum(["replace", "create", "overwrite", "move", "delete"]),
  path: Path,
  old: z.string().optional(),
  new: z.string().optional(),
  all: z.boolean().optional(),
  content: z.string().max(50 * 1024 * 1024).optional(),
  /** overwrite: the hash the file had when it was seen. */
  expectedSha256: z.string().optional(),
  to: Path.optional(),
});
export const EditFilesArgs = z.object({ changes: z.array(EditChange).min(1).max(200) });
export const EditFilesResult = z.object({
  changes: z.array(
    z.object({
      kind: z.string(),
      path: z.string(),
      replacements: z.number().int().optional(),
      sha256: z.string().optional(),
      /** The changed lines, as the file ended up. */
      excerpts: z.array(z.object({ line: z.number().int(), text: z.string() })).optional(),
    }),
  ),
});

/** Port 0: a free one. */
export const PortArgs = z.object({ port: z.number().int().min(0).max(65535).default(0) });
export const PortResult = z.object({ port: z.number().int(), free: z.boolean() });
/** Waits for a background command to accept connections, to end or to go idle. */
export const PortWaitArgs = z.object({ jobId: z.string().min(1).max(128), port: z.number().int().min(1).max(65535), idleMs: FollowMs, remindMs: FollowMs });

export const HttpArgs = z.object({
  requests: z
    .array(z.object({ url: z.string().min(1).max(8000), method: z.string().max(20).optional(), headers: z.record(z.string(), z.string()).optional(), body: z.string().max(5_000_000).optional() }))
    .min(1)
    .max(50),
  /** A person approved it (needed to change something outside the machine). */
  approved: z.boolean().default(false),
  timeoutMs: z.number().int().min(100).max(3_600_000).optional(),
  maxBody: z.number().int().min(100).max(1_000_000).optional(),
});
export const HttpResult = z.object({
  answers: z.array(
    z.object({
      method: z.string(),
      url: z.string(),
      status: z.number().int(),
      headers: z.record(z.string(), z.string()),
      body: z.string(),
      bytes: z.number(),
      truncated: z.boolean(),
      error: z.string().optional(),
      ms: z.number(),
    }),
  ),
});

/** Bytes a glob or grep answer may have (the machine stops there; default 100 KB). */
const SearchBytes = z.number().int().min(1000).max(50_000_000).optional();
export const GlobArgs = z.object({
  pattern: z.string().min(1).max(1000),
  path: Path,
  limit: z.number().int().min(1).max(10_000).default(1000),
  maxBytes: SearchBytes,
  /** Leaves out hidden files and does not walk into hidden folders (agents before this flag ignore it). */
  skipHidden: z.boolean().optional(),
});
export const GlobResult = z.object({ files: z.array(z.string()), truncated: z.boolean() });

export const GrepArgs = z.object({
  pattern: z.string().min(1).max(10_000),
  path: Path,
  glob: z.string().max(1000).optional(),
  ignoreCase: z.boolean().default(false),
  mode: z.enum(["files", "content", "count"]).default("files"),
  context: z.number().int().min(0).max(20).default(0),
  limit: z.number().int().min(1).max(10_000).default(500),
  maxBytes: SearchBytes,
});
export const GrepResult = z.object({ output: z.string(), truncated: z.boolean() });

export const StatArgs = z.object({ path: Path });
export const StatResult = z.object({
  exists: z.boolean(),
  type: z.enum(["file", "dir", "other"]).optional(),
  size: z.number().optional(),
  mtimeMs: z.number().optional(),
});

export const MkdirArgs = z.object({ path: Path });
export const RemoveArgs = z.object({ path: Path, recursive: z.boolean().default(false) });

/** The project's folder on this machine (created inside the first allowed folder). */
export const WorkspaceArgs = z.object({
  projectKey: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  /**
   * The project's folder chosen for this agent: relative to the first allowed
   * folder ("." is that folder itself), or absolute inside an allowed folder.
   * Absent: <first allowed>/<projectKey> (older servers).
   */
  path: z.string().min(1).max(4096).optional(),
});
export const WorkspaceResult = z.object({
  path: z.string(),
  platform: z.string(),
  shell: z.string(),
  sandbox: z.string(),
});

/**
 * Lists (or, with create, makes) a folder named like a project's folder:
 * relative to the first allowed folder, or absolute inside an allowed one.
 * Empty: the first allowed folder. Never touches anything outside them.
 */
export const FoldersArgs = z.object({
  path: z.string().max(4096).default(""),
  create: z.boolean().default(false),
});
export const FoldersResult = z.object({
  root: z.string(),
  path: z.string(),
  exists: z.boolean(),
  notFolder: z.boolean().optional(),
  created: z.boolean().optional(),
  folders: z.array(z.string()),
  truncated: z.boolean().optional(),
});

/** A ref and a path inside the repository, for reading a branch the folder does not have checked out. */
const GitRef = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/).refine((r) => !r.includes(".."));
const RepoPath = z.string().max(4096).refine((p) => p === "" || (!p.startsWith("/") && !p.includes("\\") && p.split("/").every((x) => x && x !== "." && x !== "..")));

/**
 * A folder's entries for the file viewer (git's and Auto Pilot's own folders
 * left out). With ref, the tree of that git ref inside the repository at path.
 */
export const ListDirArgs = z.object({
  path: Path,
  ref: GitRef.optional(),
  sub: RepoPath.optional(),
  limit: z.number().int().min(1).max(10_000).default(2000),
});
export const DirEntry = z.object({
  name: z.string(),
  type: z.enum(["file", "dir", "link", "other"]),
  size: z.number().optional(),
  /** Named like a secret on this machine: listed, never read. */
  denied: z.boolean().optional(),
});
export const ListDirResult = z.object({ entries: z.array(DirEntry), truncated: z.boolean() });

/** One file of a git ref (read only; same unreadable names as read_file). */
export const ReadRefArgs = z.object({ path: Path, ref: GitRef, sub: RepoPath.refine((p) => p !== ""), maxBytes: z.number().int().min(1).max(50 * 1024 * 1024).default(1 << 20) });
export const ReadRefResult = z.object({ content: z.string(), size: z.number(), binary: z.boolean().optional(), tooLarge: z.boolean().optional() });

/** git grep -E in a ref: lines "path:line:text", paths relative to the repository. */
export const GrepRefArgs = z.object({ path: Path, ref: GitRef, pattern: z.string().min(1).max(1000), limit: z.number().int().min(1).max(1000).default(50) });

/** Runs the deploy configured on this machine for the project; the server only names the version. */
export const DeployArgs = z.object({
  projectKey: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  version: z.string(),
  tag: z.string(),
  previousTag: z.string().nullable().optional(),
  /** The project's folder (as in workspace). Absent: <first allowed>/<projectKey>, as older servers expect. */
  path: z.string().min(1).max(4096).optional(),
});
export const DeployResult = z.object({
  deployed: z.boolean(),
  skipped: z.boolean(),
  healthy: z.boolean().optional(),
  rolledBack: z.boolean(),
  log: z.string(),
});

/**
 * Replaces the agent with the version the server hands out and restarts it.
 * The hash travels in the signed call, so the agent installs only that exact
 * file. The machine can refuse it (autopilot-agent policy --updates manual), and
 * answers "busy" while calls or background commands still run there.
 */
export const AgentUpdateArgs = z.object({
  version: z.string().min(1).max(128),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export const AgentUpdateResult = z.object({ updated: z.boolean(), from: z.string(), to: z.string() });

/**
 * The project's own app (a dev server), started and stopped by a person like
 * the Run button of an IDE. It does not end with a step; the machine keeps the
 * tail of its output, and app_attach sends it and then follows it live.
 */
const AppKey = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
export const AppInfo = z.object({
  key: z.string(),
  command: z.string(),
  running: z.boolean(),
  /** Ended by a person (or the agent stopping), not by itself. */
  stopped: z.boolean(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  code: z.number().int().nullable(),
  signal: z.string().nullable(),
});
export type AppInfo = z.infer<typeof AppInfo>;
export const AppStartArgs = z.object({ key: AppKey, cwd: Path, command: z.string().min(1).max(10_000), approved: z.boolean().default(false) });
export const AppKeyArgs = z.object({ key: AppKey });

/** One command typed in the project's terminal (Terminal tab); the agent sandboxes it to its allowed folders. */
export const TerminalArgs = z.object({
  command: z.string().min(1).max(4000),
  cwd: Path,
  approved: z.boolean().default(false),
  timeoutMs: z.number().int().min(1000).max(600_000).default(600_000),
});

/** The code index: where the names, files or folders asked about are defined and used (agents whose hello says `explore`). */
export const ExploreArgs = z.object({
  /** The checkout or worktree. */
  path: Path,
  queries: z.array(z.string().trim().min(1).max(500)).min(1).max(10),
  maxBytes: z.number().int().min(1000).max(100_000).default(12 * 1024),
});
export const ExploreResult = z.object({ output: z.string(), truncated: z.boolean() });

export const TOOL_OPS = {
  explore: { args: ExploreArgs, result: ExploreResult },
  exec: { args: ExecArgs, result: ExecResult },
  job_output: { args: JobOutputArgs, result: JobOutputResult },
  job_wait: { args: JobWaitArgs, result: JobOutputResult },
  /** The background commands of the step that asks. */
  job_list: { args: z.object({}), result: JobListResult },
  job_kill: { args: JobKillArgs, result: z.object({ killed: z.boolean() }) },
  read_file: { args: ReadFileArgs, result: ReadFileResult },
  write_file: { args: WriteFileArgs, result: WriteFileResult },
  edit_file: { args: EditFileArgs, result: EditFileResult },
  edit_files: { args: EditFilesArgs, result: EditFilesResult },
  port: { args: PortArgs, result: PortResult },
  port_wait: { args: PortWaitArgs, result: JobOutputResult.extend({ ready: z.boolean() }) },
  http: { args: HttpArgs, result: HttpResult },
  glob: { args: GlobArgs, result: GlobResult },
  grep: { args: GrepArgs, result: GrepResult },
  stat: { args: StatArgs, result: StatResult },
  mkdir: { args: MkdirArgs, result: z.object({}) },
  remove: { args: RemoveArgs, result: z.object({}) },
  workspace: { args: WorkspaceArgs, result: WorkspaceResult },
  folders: { args: FoldersArgs, result: FoldersResult },
  list_dir: { args: ListDirArgs, result: ListDirResult },
  read_ref: { args: ReadRefArgs, result: ReadRefResult },
  grep_ref: { args: GrepRefArgs, result: GrepResult },
  deploy: { args: DeployArgs, result: DeployResult },
  agent_update: { args: AgentUpdateArgs, result: AgentUpdateResult },
  /** Restarts the agent (Reiniciar on the Agentes page); refused while steps run there unless forced. */
  agent_restart: { args: z.object({ force: z.boolean().default(false) }), result: z.object({ restarting: z.boolean() }) },
  terminal_run: { args: TerminalArgs, result: ExecResult },
  app_start: { args: AppStartArgs, result: z.object({ already: z.boolean(), app: AppInfo }) },
  app_stop: { args: AppKeyArgs, result: z.object({ stopped: z.boolean(), app: AppInfo.nullable() }) },
  app_status: { args: z.object({}), result: z.object({ apps: z.array(AppInfo) }) },
  /** Ends when the app ends (how it ended) or when cancelled. */
  app_attach: { args: AppKeyArgs, result: AppInfo },
} as const;
export type ToolOp = keyof typeof TOOL_OPS;
export const ToolOpName = z.enum(Object.keys(TOOL_OPS) as [ToolOp, ...ToolOp[]]);
export type OpArgs<O extends ToolOp> = z.input<(typeof TOOL_OPS)[O]["args"]>;
export type OpResult<O extends ToolOp> = z.infer<(typeof TOOL_OPS)[O]["result"]>;

/** Limits a call to one project: its folder and the ones freed for it (agents whose hello says `isolate`). */
export const Isolation = z.object({ root: Path, extra: z.array(Path).max(50).default([]) });
export type Isolation = z.input<typeof Isolation>;

/** What the server signs. Sent as a JSON string so both sides verify the same bytes. */
export const ToolCallPayload = z.object({
  callId: z.string().min(1).max(128),
  /** The step this call belongs to (for the machine's own log). */
  stepId: z.string().max(128).nullable(),
  op: ToolOpName,
  args: z.unknown(),
  /** Server clock, ms. The agent refuses calls too far from it. */
  ts: z.number(),
  isolate: Isolation.optional(),
});
export type ToolCallPayload = z.infer<typeof ToolCallPayload>;

export { commandRisk, isRiskyCommand, parseShell, siteOf, type CommandRisk } from "./risk.js";
export { isReadOnlyCommand, programs } from "./reads.js";

/** `cat > f <<'EOF'` (or tee): the start of a heredoc that only writes text to a file. */
const WRITE_HEREDOC = /\b(?:cat|tee)\b[^<|]*<<-?\s*(?:'(\w+)'|"(\w+)"|(\w+))([^\n]*)$/;

/**
 * The command without the text it only writes to files: the body of a heredoc
 * fed to cat or tee. That text is a document ("run `git push` to publish"),
 * not something the shell runs, so it must not make the command look risky.
 * A body the shell expands ($(…) or `…` with an unquoted delimiter) is kept,
 * and so is one whose output is piped onwards. Same rule as the machine's.
 */
export function withoutWrittenText(cmd: string) {
  const lines = cmd.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    out.push(line);
    const m = WRITE_HEREDOC.exec(line);
    if (!m || m[4]!.includes("|")) continue;
    const delim = m[1] ?? m[2] ?? m[3]!;
    const end = lines.findIndex((l, j) => j > i && l.trim() === delim);
    if (end < 0) continue;
    const body = lines.slice(i + 1, end);
    const literal = m[3] === undefined || !body.some((l) => l.includes("$(") || l.includes("`"));
    if (!literal) continue;
    out.push(lines[end]!);
    i = end;
  }
  return out.join("\n");
}
