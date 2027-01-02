/**
 * Runs Claude (Agent SDK) on the server for one step. The session's own file
 * and shell tools are off; the remote tools (remote-tools.ts) do that work on
 * the step's machine. The session starts in an empty folder of the server and
 * loads no settings from disk.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, SYSTEM_PROMPT_DYNAMIC_BOUNDARY, type HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { StepContext, StepUsage } from "./executor.js";
import { withPictures } from "./pictures.js";
import { claudeEnv } from "./claude-env.js";
import { makeCanUseTool } from "./permissions.js";
import { OAUTH_EXPIRED } from "../databricks-oauth.js";
import { KINDS, MissingCredentialError, modelFor, providerRefused, refusalNote, REJECTED_CREDENTIAL, type ProviderPause, type ProviderSession } from "../model-provider.js";
import { CHANGE_TOOLS, changeEvents } from "./change-event.js";
import { addSpend, roundSpend, spendOf, spendTotals, type ModelSpend, type RunModelUsage } from "../usage-cost.js";
import { ProgressTracker } from "./progress.js";
import { asList, ownToolNames, scriptCommand, type OwnToolOptions } from "./own-tools.js";
import { ownWords, toolRule, type OwnTool } from "./tool-texts.js";
import { REMOTE_TOOL_NAMES, RunState, remoteName, remoteTools, shortName } from "./remote-tools.js";

export interface ClaudeRunOptions extends OwnToolOptions {
  /** Claude Code tool names: Read, Write, Edit, Glob, Grep, Bash, AskUserQuestion. */
  tools: string[];
  autoAnswer: boolean;
  /** Folder on the machine Claude works in (default: the step's workspace). */
  cwd?: string;
  /** Asks Claude once more when it ends with a test file whose last run failed. */
  testsMustPass?: boolean;
  /** Lets Bash run without asking, except risky commands. */
  allowBash?: boolean;
  /** Nobody is asked for a permission: what needs one is refused with the reason, and the run goes on another way. */
  neverAsk?: boolean;
  /** Model for this run, over the step's own (an auditor's tier). */
  model?: string;
  /** What this kind of work is told on top of the rule, when it has Auto Pilot's own tools. */
  role?: string;
  /** What runs side by side or one after the other has in common (documents, a gate's changes): it goes in the cached part of the system prompt. */
  context?: string;
  /** Pictures the person sent with the request (request_images), shown right after the prompt. */
  images?: string[];
  /** Called once, when the model first answers: what it was sent is in the cache from then on. */
  onReply?: () => void;
}

/** Built-in tools that touch the local disk or shell: never offered. */
const LOCAL_TOOLS = ["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "Bash", "BashOutput", "KillShell", "LSP", "Monitor", "EnterWorktree", "ExitWorktree"];

/** Project instructions from the machine (CLAUDE.md), when there are any. */
async function projectInstructions(ctx: StepContext, root: string) {
  try {
    const r = await ctx.machine.call("read_file", { path: ctx.path.join(root, "CLAUDE.md"), maxBytes: 200_000 }, { signal: ctx.signal });
    return r.content.trim();
  } catch {
    return "";
  }
}

/** How Claude is told to use the code index. */
const EXPLORE_INSTRUCTIONS =
  "## Finding code\nTo understand code, call the explore tool first, before grep, find, cat or read: one call returns a definition with its line numbers, who uses it and its tests; a file or folder returns its outline. Ask for several names at once. You can edit straight from what it shows. Use grep only for free text (messages, strings) and read for what explore did not show.";

/**
 * In two parts, for the prompt cache: what is the same for every run of a kind
 * comes first and is read from the cache by the next one; the folder, which
 * changes from task to task, comes after the boundary.
 */
const ISOLATED =
  "Commands run isolated: of this machine they see only the system's programs, the tools of the PATH and the workspace. The home folder (`~`) and /tmp are the project's own, git's configuration and hooks are read-only, and Docker and the ssh-agent are not reachable. A tool that starts a sandbox of its own (a browser, a package manager) may need its option to turn it off. On macOS, `couldn't create cache file ... xcrun_db` is harmless, and a temporary file goes in $TMPDIR. When something is missing because of it, do not look for a way around: go on without it, or say which folder the person should free in the project's settings.";

export function systemPrompt(root: string, platform: string, instructions: string, explore = false, own?: { tools: readonly OwnTool[]; role?: string }, context = "", conventions = "", isolated = false) {
  const shared = [
    "You are a software engineer working through Auto Pilot. The project lives on a remote machine; your tools act there.",
    own ? "Do not use git to commit, push or change branches unless the task says so." : "Look at a file before you change it, and read it with the read tool before you overwrite it with write. Do not use git to commit, push or change branches unless the task says so.",
    own ? [toolRule(own.tools), own.role].filter(Boolean).join("\n\n") : explore ? EXPLORE_INSTRUCTIONS : "",
    instructions ? `## Project instructions (CLAUDE.md)\n${instructions}` : "",
    context,
  ]
    .filter(Boolean)
    .join("\n\n");
  return [
    shared,
    SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
    `Workspace on the machine: ${root} (platform: ${platform}). Use absolute paths inside it, or paths relative to it; never change files outside it.${isolated ? ` ${ISOLATED}` : ""}`,
    // They grow while a milestone is built: before the boundary, each note would undo the cache of what comes with it.
    ...(conventions ? [conventions] : []),
  ];
}

/**
 * The JSON Schema Claude Code takes for the structured output. Zod writes a
 * `$schema` of draft 2020-12, which Claude Code's validator does not know
 * ("--json-schema is not a valid JSON Schema: no schema with key or ref ..."),
 * so the process exits before the run starts. The draft key is left out.
 */
export function outputSchema(output: z.ZodType) {
  // What Claude must send, not what is read from it: a field with a default may be left out.
  const { $schema: _draft, ...schema } = z.toJSONSchema(output, { io: "input" }) as Record<string, unknown>;
  return schema;
}

/** Longest shell command kept in the step log; the screen shows one line and opens the rest on a click. */
const COMMAND_MAX = 8000;

/**
 * What a tool was called with, for the step log (long values cut). A shell command keeps its
 * lines, so the step page can show it whole; anything else is folded into one line.
 */
export function toolSummary(name: string, input: unknown) {
  if (!input || typeof input !== "object") return name;
  const o = input as Record<string, unknown>;
  if (name === "process") return `process: ${[o.action, o.job_id ?? o.file].filter((x) => typeof x === "string").join(" ")}`;
  const listed = listSummary(name, o);
  const asked = listed ?? (Array.isArray(o.queries) ? o.queries.join(", ") : undefined);
  const main = asked ?? (name === "run_script" ? scriptCommand(o) : undefined) ?? o.command ?? o.file_path ?? o.path ?? o.pattern ?? o.job_id ?? o.description ?? o.prompt;
  if (typeof main !== "string") return name;
  const shell = (typeof o.command === "string" && isShell(name)) || name === "run_script";
  const line = shell ? main.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim() : main.replace(/\s+/g, " ").trim();
  const max = shell ? COMMAND_MAX : name === "edit" || name === "run_tests" ? 4000 : 200;
  return `${name}${commandTitle(name, o)}: ${line.length > max ? `${line.slice(0, max)}…` : line}`;
}

/** What a call to one of Auto Pilot's own tools asks for, in one line; undefined for the others. */
function listSummary(name: string, o: Record<string, unknown>): string | undefined {
  const list = (k: string) => (Array.isArray(o[k]) ? (o[k] as Record<string, unknown>[]).filter((x) => x && typeof x === "object") : []);
  const words = (...x: unknown[]) => x.flat().filter((w) => typeof w === "string" && w).join(" ");
  let said: string[] = [];
  if (name === "inspect") said = list("queries").map((q) => (q.text ? words(`"${q.text}"`, (q.in || q.files) && `(${words(q.in, q.files)})`) : words(q.symbol, q.file, q.folder, q.lines && `(${q.lines})`)));
  else if (name === "git") said = list("operations").map((g) => words(g.op, g.ref, g.paths, g.repo && `in ${g.repo}`));
  else if (name === "edit" && Array.isArray(o.changes)) said = [...new Set(list("changes").map((c) => words(c.path)))];
  else if (name === "http_request") said = list("requests").map((r) => words(r.method ?? "GET", String(r.url ?? "").split("?")[0]));
  else if (name === "read_conventions") said = [words(o.subjects)];
  else if (name === "note_convention") said = [words(o.title)];
  else if (name === "run_check") said = [words(Array.isArray(o.checks) ? o.checks.join(", ") : "", Object.keys((o.env as object | undefined) ?? {}).map((k) => `${k}=…`), o.command)];
  else if (name === "run_tests") said = [words(o.scope, o.paths, o.name, Object.keys((o.env as object | undefined) ?? {}).map((k) => `${k}=…`), o.command)];
  else return undefined;
  return [...new Set(said.filter(Boolean))].join(", ") || undefined;
}

const isShell = (name: string) => /(^|__)bash$/i.test(name);

/**
 * A command's own description, in brackets after the tool's name ("bash[Roda os testes]: npm test"),
 * so every screen can say what it does without a model call of its own. Empty when there is none.
 */
function commandTitle(name: string, o: Record<string, unknown>) {
  if (name !== "bash" && name !== "Bash" && name !== "run_script") return "";
  const said = name === "run_script" ? o.purpose : o.description;
  const d = typeof said === "string" ? said.replace(/[\[\]\s]+/g, " ").trim() : "";
  if (!d || d === o.command) return "";
  return `[${d.length > 60 ? `${d.slice(0, 60)}…` : d}]`;
}

/** Claude Code's tools that start a subagent. */
export const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);
/** A short, stable id for a tool call (the last 8 characters of its id). */
export const shortId = (id: string) => id.replace(/[^A-Za-z0-9]/g, "").slice(-8);
/** The tag in front of what a subagent does: "#<id> ", empty for the main agent. */
export const subTag = (parent: string | null | undefined) => (parent ? `#${shortId(parent)} ` : "");
/** A subagent starting: "agent#<id>: <description> (<type>)". */
export function agentSummary(id: string, input: unknown) {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const what = typeof o.description === "string" ? o.description : typeof o.prompt === "string" ? o.prompt : "subagente";
  const type = typeof o.subagent_type === "string" && o.subagent_type !== "general-purpose" ? ` (${o.subagent_type})` : "";
  const line = what.replace(/\s+/g, " ").trim();
  return `agent#${shortId(id)}: ${line.length > 160 ? `${line.slice(0, 160)}…` : line}${type}`;
}

/**
 * One line for the live console of what a tool answered. A command's output was
 * already shown as it printed, so only how it ended is repeated.
 */
export function resultSummary(tool: string, content: string, isError: boolean) {
  const t = content.trim();
  if (tool === "start_service" && /^Rodando em segundo plano/.test(t)) return t.split("\n")[0]!;
  if (tool === "run_tests" || tool === "run_check") {
    const goesOn = t.match(/^\(o comando continua.*$/m);
    if (goesOn) return goesOn[0];
  }
  if (tool === "bash" || tool === "run_script") {
    const end = t.split("\n").at(-1) ?? "";
    if (/^Rodando em segundo plano/.test(t)) return t;
    const goesOn = t.match(/^\(o comando continua.*$/m);
    if (goesOn) return goesOn[0];
    if (!isError) return "ok";
    // It did not run (refused, the machine is away): nothing was printed, so the reason goes here.
    return /^\(.*\)$/.test(end) ? `falhou ${end}` : `falhou: ${t.slice(0, 500)}`;
  }
  const cut = t.length > 1500 ? `${t.slice(0, 1500)}… (${t.length} caracteres)` : t;
  return isError ? `falhou: ${cut}` : cut || "ok";
}

function resultText(content: unknown) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === "object" && "text" in c ? String(c.text) : "")).join("\n");
  return "";
}

const stillFailing = (files: string) =>
  `Not finished: the last run of these tests failed: ${files}. Read why in its output, fix it and run them again with run_tests (scope paths). If it cannot be fixed in this task (it already failed before your change, or something is missing on this machine), answer again and say in your summary which tests did not pass and why.`;

/** Runs Claude with a structured output and returns it validated. */
export async function runClaude(ctx: StepContext, prompt: string, output: z.ZodType, o: ClaudeRunOptions) {
  const abortController = new AbortController();
  ctx.signal.addEventListener("abort", () => abortController.abort(), { once: true });
  ctx.emit("status", "starting Claude");
  // Claude Code's own stderr: startup errors, crashes and warnings land here.
  let stderrTail = "";
  let replied = false;
  const stderr = (data: string) => {
    stderrTail = (stderrTail + data).slice(-4000);
    for (const line of data.split("\n")) if (line.trim()) ctx.emit("log", `[claude stderr] ${line.trimEnd()}`);
  };
  const root = o.cwd ?? ctx.cwd;
  const state = new RunState(root);
  // A worktree of Auto Pilot inside the person's checkout: their files stay out of reach.
  if (root !== ctx.cwd && root.startsWith(ctx.cwd + ctx.path.sep)) state.checkout = ctx.cwd;
  // Conventions out of reach never stop a step: it works as it did before them.
  const conventions = await ctx.conventions?.prompt().catch((e: Error) => (ctx.emit("log", `convenções não lidas: ${e.message.slice(0, 300)}`), null));
  const { server } = remoteTools(conventions === null ? { ...ctx, conventions: undefined } : ctx, state, o.tools, o);
  /** Once: a step does not end with a failed test left behind without a word. */
  let reminded = false;
  const beforeAnswer: HookCallback = async () => {
    if (!state.failing.size) return {};
    const files = [...state.failing.keys()].slice(0, 20).join(", ");
    if (reminded) {
      ctx.emit("log", `aviso: a tarefa terminou com testes que não passaram: ${files}`);
      return {};
    }
    reminded = true;
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: stillFailing(files) } };
  };
  if (ctx.ownTools) prompt = ownWords(prompt);
  const pictures = o.images?.length && ctx.pictures ? await ctx.pictures(o.images) : [];
  const context = o.context && ctx.ownTools ? ownWords(o.context) : o.context;
  const builtins = o.tools.filter((t) => !(t in REMOTE_TOOL_NAMES));
  /** tool_use id → our tool name, to describe each answer. */
  const toolNames = new Map<string, string>();
  /** What an edit or a write was called with, until its answer says it worked: then it becomes a "change" line. */
  const changeInputs = new Map<string, unknown>();
  const found = ctx.claudeCredential ? await ctx.claudeCredential() : undefined;
  if (found === null) throw new MissingCredentialError();
  if (found && "missing" in found) throw new MissingCredentialError(found.name);
  const credential = found;
  if (credential) ctx.emit("status", `Model provider: ${KINDS[credential.kind ?? "subscription"].label} of whoever asked for this step`);
  const picked = o.model ?? ctx.claudeModel?.();
  const model = credential?.model ? credential.model(picked) : modelFor("subscription", KINDS.subscription.models, picked);
  if (model) ctx.emit("log", `modelo escolhido na administração: ${picked === model ? model : `${picked} → ${model}`}`);
  const effort = ctx.claudeEffort?.();
  if (effort) ctx.emit("log", `esforço do nível de rigor: ${effort}`);
  /** Only the Claude subscription has a plan whose limit the run waits for; a gateway's refusals fail the step. */
  const hasPlan = (credential?.kind ?? "subscription") === "subscription";
  /** What the page shows while nothing reaches the log: Claude thinking or writing. */
  const progress = ctx.progress ? new ProgressTracker(ctx.progress) : undefined;
  const scratch = await mkdtemp(join(tmpdir(), "autopilot-run-"));
  // OAuth (Databricks): the access token lasts an hour and steps last longer, so Claude Code
  // reads it from a file the server keeps fresh (apiKeyHelper) instead of getting it once.
  const oauth = credential?.oauth;
  const tokenFile = oauth ? await oauth.tokenFile() : undefined;
  let env = credential?.env;
  let settings: { apiKeyHelper: string } | undefined;
  if (tokenFile) {
    env = { ...credential!.env, CLAUDE_CODE_API_KEY_HELPER_TTL_MS: "60000" };
    delete env.ANTHROPIC_AUTH_TOKEN;
    settings = { apiKeyHelper: `cat '${tokenFile.path}'` };
  }
  try {
    const platform = ctx.path.sep === "\\" ? "win32" : "posix";
    const system = systemPrompt(root, platform, await projectInstructions(ctx, root), ctx.codeSearch, ctx.ownTools ? { tools: ownToolNames(o.tools), role: o.role } : undefined, context, conventions ?? "", ctx.isolated);
    /** Claude Code's session, to continue it after the plan's limit resets. */
    let sessionId: string | undefined;
    /** What the earlier rounds spent (a round ends at the plan's limit or when its turns run out). */
    const spent: StepUsage & { costUsd: number; durationMs: number; turns: number; tokens: number } = {
      costUsd: 0, durationMs: 0, turns: 0, tokens: 0,
      provider: credential?.kind ?? "subscription",
      ...(credential?.userId ? { payer: credential.userId } : {}),
    };
    /** What the session had spent by the end of the last round: a resumed session counts from its start. */
    let sessionSpend: Record<string, ModelSpend> | undefined;
    /** A gateway's price adjustment (their contract is not the list price). */
    const priceFactor = credential?.priceFactor ?? 1;
    /** Why the next round continues the conversation: the plan's limit or the turns ran out. */
    let resumeWhy: "plan" | "turns" | "login" = "plan";
    let planWaits = 0;
    /** Rounds cut by a 401 whose token was renewed: a gateway that keeps refusing a fresh token fails the step. */
    let reauths = 0;
    /** Rounds the provider refused for good (a budget): each one paused until the person continued. */
    let refusals = 0;
    let extensions = 0;
    for (;;) {
      // The plan is at its limit already: wait for it before starting (when its payer lets steps go on by themselves).
      const autoResume = credential?.autoResume !== false;
      if (autoResume) await waitForPlan(ctx, credential?.limitedUntil?.() ?? 0);
      if (oauth && tokenFile) await waitForLogin(ctx, oauth, tokenFile.refresh);
      // The provider refused the person's requests (a budget ran out): wait for them instead of trying again.
      if (credential?.pause) await waitForResume(ctx, credential.pause, credential.userId);
      const roundAbort = new AbortController();
      if (abortController.signal.aborted) roundAbort.abort();
      abortController.signal.addEventListener("abort", () => roundAbort.abort(), { once: true });
      /** The plan refused this round: when it takes requests again (epoch ms), if it said. */
      const limit: { hit: boolean; until?: number } = { hit: false };
      /** The round used all its turns without finishing: it goes on in the same conversation. */
      let outOfTurns = false;
      /** OAuth: the gateway refused the token; renew it (or wait for a new sign-in) and go on. */
      let reauth = false;
      /** The provider refused for a reason a retry does not fix (a 403, a budget): what it said. */
      let refused: string | null = null;
      /** This round continues the session, whose result counts the earlier rounds too. */
      const resumed = !!sessionId;
      const run = query({
        prompt: sessionId ? (resumeWhy === "turns" ? CONTINUE_TURNS_PROMPT : resumeWhy === "login" ? CONTINUE_LOGIN_PROMPT : CONTINUE_PROMPT) : withPictures(prompt, pictures),
        options: {
          cwd: scratch,
          maxTurns: ctx.step.limits.maxTurns,
          abortController: roundAbort,
          ...(progress ? { includePartialMessages: true } : {}),
          ...(sessionId ? { resume: sessionId } : {}),
          permissionMode: "default",
          tools: builtins,
          disallowedTools: LOCAL_TOOLS,
          // With its own tools the arguments differ from Claude Code's: only the shell's names still fit.
          toolAliases: Object.fromEntries(Object.entries(REMOTE_TOOL_NAMES).filter(([, short]) => !ctx.ownTools || short === "bash" || short === "process").map(([native, short]) => [native, remoteName(short)])),
          // The drawings that come with a question are shown on the page.
          toolConfig: { askUserQuestion: { previewFormat: "html" } },
          mcpServers: { [server.name]: server },
          strictMcpConfig: true,
          ...(o.testsMustPass ? { hooks: { PreToolUse: [{ matcher: "StructuredOutput", hooks: [beforeAnswer] }] } } : {}),
          canUseTool: makeCanUseTool(ctx, state, { autoAnswer: o.autoAnswer, allowBash: o.allowBash, neverAsk: o.neverAsk }),
          outputFormat: { type: "json_schema", schema: outputSchema(output) },
          stderr,
          env: claudeEnv(env),
          ...(settings ? { settings } : {}),
          settingSources: [],
          model,
          ...(effort ? { effort } : {}),
          systemPrompt: system,
        },
      });
      try {
        for await (const msg of run) {
          if (msg.type === "stream_event") {
            if (!msg.parent_tool_use_id) progress?.onEvent(msg.event);
            continue;
          }
          credential?.observe?.(msg);
          // What the plan reported, as it came: the top bar's plan usage is read from it.
          if (msg.type === "rate_limit_event") {
            ctx.emit("log", `plan rate limit: ${JSON.stringify(msg.rate_limit_info).slice(0, 1500)}`);
            if (hasPlan && msg.rate_limit_info?.status === "rejected") {
              limit.hit = true;
              if (msg.rate_limit_info.resetsAt) limit.until = msg.rate_limit_info.resetsAt * 1000;
            }
          }
          if (msg.type === "system" && msg.subtype === "init") {
            sessionId = msg.session_id;
            progress?.thinking();
            if (msg.model && !spent.models?.includes(msg.model)) spent.models = [...(spent.models ?? []), msg.model];
            const mcp = msg.mcp_servers.map((m) => `${m.name}=${m.status}`).join(", ");
            ctx.emit("status", `Claude Code ${msg.claude_code_version} · model ${msg.model} · credential ${msg.apiKeySource} · MCP ${mcp || "none"}`);
            for (const m of msg.mcp_servers) if (m.status !== "connected") ctx.emit("log", `MCP server ${m.name} is ${m.status}: the remote tools may be missing`);
          } else if (msg.type === "system" && msg.subtype === "api_retry") {
            const why = msg.no_response ? `no response in ${msg.no_response.waited_ms} ms` : `HTTP ${msg.error_status ?? "?"} ${msg.error ?? ""}`;
            ctx.emit("log", `API call failed (${why}); retry ${msg.attempt}/${msg.max_retries} in ${Math.round(msg.retry_delay_ms / 1000)} s`);
            // A refused credential does not get better by retrying: fail now, with the way out.
            if (msg.error_status === 401 && oauth) {
              roundAbort.abort();
              reauth = true;
              break;
            }
            if (msg.error_status === 401) {
              roundAbort.abort();
              throw new Error(`${REJECTED_CREDENTIAL}\n\nHTTP 401 ${msg.error ?? ""}`.trim());
            }
            if (msg.error_status === 403) {
              roundAbort.abort();
              // Claude Code would retry it for minutes, and the gateway's reason (a budget) does not come with the retry.
              refused = `HTTP 403${model ? ` (modelo ${model})` : ""}: o provedor recusou o acesso (por exemplo, o orçamento acabou ou falta permissão para o modelo). ${msg.error ?? ""}`.trim();
              break;
            }
          } else if (msg.type === "assistant") {
            if (!replied && !msg.error) {
              replied = true;
              o.onReply?.();
            }
            if (msg.error) ctx.emit("log", `assistant error: ${msg.error}`);
            if (msg.error) {
              const said = msg.message.content.map((b) => (b.type === "text" ? b.text : "")).join(" ");
              if (providerRefused(said)) {
                roundAbort.abort();
                refused = said;
                break;
              }
            }
            if (hasPlan && msg.error === "rate_limit" && planLimitReached(msg.message.content.map((b) => (b.type === "text" ? b.text : "")).join(" "))) limit.hit = true;
            // What a subagent does is tagged with the agent's id ("#ab12cd34 read: …"), so the page can group it under that agent.
            const sub = subTag(msg.parent_tool_use_id);
            for (const block of msg.message.content) {
              if (block.type === "text" && block.text.trim()) ctx.emit("assistant_text", sub + block.text);
              if (block.type === "tool_use") {
                const name = shortName(block.name) ?? block.name;
                toolNames.set(block.id, name);
                // As it will run (see asList), so the page says what was asked.
                const input = ctx.ownTools && block.input && typeof block.input === "object" ? asList(name, block.input as Record<string, unknown>) : block.input;
                if (CHANGE_TOOLS.has(name)) changeInputs.set(block.id, input);
                if (SUBAGENT_TOOLS.has(name)) ctx.emit("tool_use", sub + agentSummary(block.id, block.input));
                else ctx.emit("tool_use", sub + toolSummary(name, input));
              }
            }
          } else if (msg.type === "user" && Array.isArray(msg.message.content)) {
            const sub = subTag(msg.parent_tool_use_id);
            for (const block of msg.message.content) {
              if (block.type !== "tool_result") continue;
              const name = toolNames.get(block.tool_use_id) ?? "";
              const isError = block.is_error === true;
              if (SUBAGENT_TOOLS.has(name)) ctx.emit("tool_result", `${sub}agent#${shortId(block.tool_use_id)} ${isError ? `falhou: ${resultText(block.content).slice(0, 500)}` : "ok"}`);
              else ctx.emit("tool_result", sub + resultSummary(name, resultText(block.content), isError));
              const input = changeInputs.get(block.tool_use_id);
              if (input !== undefined) {
                changeInputs.delete(block.tool_use_id);
                for (const change of isError ? [] : changeEvents(name, input, resultText(block.content), root, ctx.path)) ctx.emit("change", sub + JSON.stringify(change));
              }
            }
          } else if (msg.type === "result") {
            // Per model, subagents included (msg.usage is the main loop's only). Every provider is priced:
            // the subscription as what the API would charge, a gateway as an estimate at list price times its adjustment.
            const cumulative = spendOf(msg.modelUsage as Record<string, RunModelUsage> | undefined, priceFactor);
            const round = roundSpend(cumulative, resumed ? sessionSpend : undefined);
            sessionSpend = cumulative;
            let { tokens, costUsd } = spendTotals(round);
            if (!Object.keys(round).length) {
              const u = msg.usage;
              tokens = (u?.input_tokens ?? 0) + (u?.output_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0);
              costUsd = (msg.total_cost_usd ?? 0) * priceFactor;
            }
            const byModel = addSpend(spent.byModel, Object.keys(round).length ? round : undefined);
            const usage: typeof spent = {
              ...spent,
              costUsd: spent.costUsd + costUsd,
              durationMs: spent.durationMs + msg.duration_ms,
              turns: spent.turns + msg.num_turns,
              tokens: spent.tokens + tokens,
              ...(byModel ? { byModel } : {}),
            };
            const said = msg.subtype === "success" ? msg.result : (msg.errors ?? []).join("; ");
            if (msg.is_error && providerRefused(said)) {
              Object.assign(spent, usage);
              refused = said;
              break;
            }
            if (limit.hit || (hasPlan && msg.is_error && planLimitReached(said))) {
              limit.hit = true;
              Object.assign(spent, usage);
              break;
            }
            ctx.emit("status", `Claude finished: ${msg.subtype} after ${msg.num_turns} turn(s), ${Math.round(msg.duration_ms / 1000)} s, ${tokens} tokens, ${hasPlan ? "" : "~"}US$ ${costUsd.toFixed(4)}`);
            // Out of turns while still working: a big task, not a stuck one. The step's clock still bounds it.
            if (msg.subtype === "error_max_turns" && sessionId && extensions < MAX_TURN_EXTENSIONS) {
              outOfTurns = true;
              Object.assign(spent, usage);
              break;
            }
            if (msg.subtype === "error_max_turns") {
              throw Object.assign(new Error(`A IA usou ${usage.turns} passos (${extensions + 1} rodadas de ${ctx.step.limits.maxTurns}) e não terminou. Divida a tarefa em partes menores ou tente de novo com uma nota. (Claude run ended with error_max_turns)`), { usage });
            }
            if (msg.subtype !== "success") {
              const detail = msg.errors?.length ? `: ${msg.errors.join("; ")}` : "";
              for (const d of msg.permission_denials ?? []) ctx.emit("log", `permission denied: ${toolSummary(d.tool_name, d.tool_input)}`);
              throw Object.assign(new Error(`Claude run ended with ${msg.subtype}${detail}`), { usage });
            }
            const parsed = output.safeParse(msg.structured_output);
            if (!parsed.success) {
              ctx.emit("log", `structured output: ${JSON.stringify(msg.structured_output ?? null).slice(0, 2000)}`);
              throw Object.assign(new Error(`structured output invalid: ${parsed.error.issues[0]?.message ?? ""}`), { usage });
            }
            return { output: parsed.data as Record<string, unknown>, usage };
          }
        }
      } catch (e) {
        const err = e as Error;
        if ((reauth || refused) && !abortController.signal.aborted) {
          // The round was cut on purpose: the token is renewed, or the steps pause, below.
        } else if (!abortController.signal.aborted && providerRefused(err.message)) refused = err.message;
        else if (!abortController.signal.aborted && (limit.hit || (hasPlan && planLimitReached(err.message)))) limit.hit = true;
        else {
          // The SDK puts only part of stderr in its error; the step's error keeps the tail too.
          if (stderrTail && !err.message.includes(stderrTail.trim().slice(-200))) err.message = `${err.message}\n--- Claude Code stderr (tail) ---\n${stderrTail.trim()}`;
          if (credentialRejected(err.message) && !err.message.startsWith(REJECTED_CREDENTIAL)) err.message = `${REJECTED_CREDENTIAL}\n\n${err.message}`;
          throw err;
        }
      } finally {
        progress?.clear();
      }
      if (refused) {
        const note = refusalNote(refused);
        if (!credential?.pause || refusals++ >= MAX_REFUSALS) throw Object.assign(new Error(`${PROVIDER_REFUSED}\n\n${note}`), { usage: { ...spent } });
        await credential.pause.pause(note);
        ctx.emit("log", `o provedor recusou o pedido: ${note}`);
        resumeWhy = "login";
        continue;
      }
      if (reauth) {
        if (reauths++ >= MAX_REAUTHS) throw Object.assign(new Error(`${REJECTED_CREDENTIAL}\n\nO gateway recusou o token mesmo renovado.`), { usage: { ...spent } });
        ctx.emit("status", "O Databricks recusou o token: renovando o login e continuando a mesma conversa");
        if (await oauth!.renew()) await tokenFile!.refresh();
        resumeWhy = "login";
        continue;
      }
      if (outOfTurns) {
        extensions++;
        resumeWhy = "turns";
        ctx.emit("status", `Limite de ${ctx.step.limits.maxTurns} passos atingido: continuando a mesma conversa (prorrogação ${extensions} de ${MAX_TURN_EXTENSIONS})`);
        continue;
      }
      if (!limit.hit) throw new Error("Claude run ended without a result");
      resumeWhy = "plan";
      if (!autoResume) throw Object.assign(new Error(PLAN_LIMIT_STOPPED), { usage: { ...spent } });
      if (planWaits++ >= MAX_PLAN_WAITS) throw new Error(`O plano Claude continuou no limite depois de ${MAX_PLAN_WAITS} esperas.`);
      // The plan's limit: wait for the reset and go on with the same conversation.
      const until = limit.until ?? credential?.limitedUntil?.() ?? null;
      await waitForPlan(ctx, until && until > Date.now() ? until : Date.now() + UNKNOWN_RESET_WAIT_MS);
      ctx.emit("status", sessionId ? "Plano Claude renovado: continuando de onde parou" : "Plano Claude renovado: começando de novo");
    }
  } finally {
    await tokenFile?.stop();
    await credential?.dispose();
    await rm(scratch, { recursive: true, force: true });
  }
}

/** What Claude is told when its conversation goes on after the plan's limit reset. */
const CONTINUE_PROMPT =
  "O limite de uso do plano interrompeu o trabalho e já foi renovado. Continue exatamente de onde parou, sem refazer o que já está feito, e termine a tarefa com a resposta estruturada pedida.";
/** What Claude is told when its conversation goes on after it used all the turns of a round. */
const CONTINUE_TURNS_PROMPT =
  "Você usou todos os passos desta rodada e ganhou mais. Continue exatamente de onde parou, sem refazer o que já está feito. Priorize terminar: conclua o essencial, rode os testes uma vez e entregue a resposta estruturada pedida.";
/** What Claude is told when its conversation goes on after the provider's sign-in was renewed. */
const CONTINUE_LOGIN_PROMPT =
  "O acesso ao modelo foi interrompido e já foi renovado. Continue exatamente de onde parou, sem refazer o que já está feito, e termine a tarefa com a resposta estruturada pedida.";
/** The error of a step whose provider kept refusing (a 403, a budget) even after the person continued. */
export const PROVIDER_REFUSED = "O provedor de modelos recusou o pedido (por exemplo, o orçamento acabou). Confira em Provedor de modelos e tente de novo.";
/** What a paused step says while it waits for its payer. */
export const PROVIDER_PAUSED =
  "Pausado: o provedor de modelos recusou o pedido (por exemplo, o orçamento acabou). O passo confere sozinho a cada 10 minutos e segue de onde parou quando o provedor voltar a responder; também dá para continuar em Provedor de modelos (menu da conta).";
/** How many times one run pauses for a refusing provider before failing. */
const MAX_REFUSALS = 5;
/** How often a paused run checks whether its payer continued. */
const RESUME_POLL_MS = 20_000;
/** How many times in a row a run renews a refused OAuth token before failing. */
const MAX_REAUTHS = 3;
/** How often a run waiting for a new sign-in checks for it. */
const LOGIN_POLL_MS = 60_000;
/** How many more rounds of turns one run gets when it runs out of turns while working. */
export const MAX_TURN_EXTENSIONS = 3;
/** The error of a step stopped by the plan's limit when its payer turned "Retomar sozinho" off. */
export const PLAN_LIMIT_STOPPED = "O limite de uso do plano Claude foi atingido. A retomada automática está desligada: rode o passo de novo depois que o plano renovar.";
/** How many times one run waits for the plan before giving up. */
const MAX_PLAN_WAITS = 6;
/** The wait when the plan said it is at its limit but not until when. */
const UNKNOWN_RESET_WAIT_MS = 15 * 60_000;

/** Claude Code's ways of saying the subscription's usage limit was reached. */
export function planLimitReached(message: string) {
  return /usage limit|hit your (usage )?limit|limit reached|rate_limit_error|out of extra usage|\b5-hour limit|weekly limit/i.test(message ?? "");
}

/**
 * Waits for the plan's limit to reset (epoch ms; 0 = not limited). The step's
 * clock stops and its place goes to other steps meanwhile.
 */
export async function waitForPlan(ctx: StepContext, until: number | null) {
  if (until === 0) return;
  const at = until ?? Date.now() + UNKNOWN_RESET_WAIT_MS;
  // A minute past the reset, so the first request after it is not refused again.
  const ms = Math.max(30_000, at - Date.now() + 60_000);
  const when = new Date(Date.now() + ms).toLocaleString("pt-BR", { timeZone: process.env.TZ, dateStyle: "short", timeStyle: "short" });
  ctx.hold?.({ kind: "plan", until: Date.now() + ms });
  ctx.emit("status", `Limite do plano Claude atingido: o passo espera a renovação e continua por volta de ${when}`);
  try {
    await pause(ctx, ms);
  } finally {
    ctx.hold?.(null);
  }
}

/**
 * Waits while the payer's OAuth session is over (a new sign-in is needed):
 * the step's clock stops and its place goes to other steps meanwhile. Then the
 * token file gets the new token.
 */
export async function waitForLogin(ctx: StepContext, oauth: ProviderSession, refresh: () => Promise<void>) {
  if (!(await oauth.expired())) return;
  ctx.hold?.({ kind: "login" });
  ctx.emit("status", OAUTH_EXPIRED);
  try {
    while (await oauth.expired()) await pause(ctx, LOGIN_POLL_MS);
  } finally {
    ctx.hold?.(null);
  }
  await refresh();
  ctx.emit("status", "Login do Databricks renovado: continuando");
}

/**
 * Waits while the payer's provider is paused (it refused for a reason a retry
 * does not fix, like a budget): no step request goes to it until the person
 * continues, signs in again or saves the provider, or until a small check now
 * and then finds it answering again (a daily budget renewed). The step's clock stops.
 */
export async function waitForResume(ctx: StepContext, hold: ProviderPause, payer?: string | null) {
  if (!(await hold.paused())) return;
  ctx.hold?.({ kind: "provider", payer: payer ?? null, note: (await hold.note?.()) ?? null });
  ctx.emit("status", PROVIDER_PAUSED);
  try {
    while (await hold.paused()) {
      await pause(ctx, RESUME_POLL_MS);
      if (hold.recheck) await hold.recheck();
    }
  } finally {
    ctx.hold?.(null);
  }
  ctx.emit("status", "Provedor liberado: continuando de onde parou");
}

async function pause(ctx: StepContext, ms: number) {
  if (ctx.idle) return ctx.idle(ms);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    ctx.signal.addEventListener("abort", () => (clearTimeout(t), reject(new Error("step cancelled"))), { once: true });
  });
}

/** Claude Code's ways of saying the API refused (or never got) a credential. */
export function credentialRejected(message: string) {
  return /invalid api key|not logged in|please run \/login|authentication_error|oauth token has expired|invalid x-api-key|\b401\b|federation|token exchange/i.test(message);
}
